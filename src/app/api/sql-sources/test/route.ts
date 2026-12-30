import { NextResponse } from "next/server";
import { z } from "zod";

import { guardApiRequest } from "@/server/api/guard";
import { getSqlSource, SqlConfigError } from "@/server/sql/registry";
import { SQL_TEST_TIMEOUT_MS, testSqlSourceConnection } from "@/server/sql/connection-test";
import type { SqlSourceProfile } from "@/server/sql/types";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Los mensajes de error se truncan a este largo (sin secretos). */
const MAX_ERROR_LENGTH = 200;

/** web-B3: el id se valida con Zod en el borde (400 estático si es inválido). */
const sqlSourceTestSchema = z.object({
  id: z.string().min(1),
});

/**
 * Prueba la conexión contra la fuente SQL indicada (TRINITY Fase 3).
 *
 * Consulta liviana según motor (mysql/postgres: `SELECT 1`; sqlite: abrir en
 * readOnly + `SELECT 1`), acotada a 10s con `Promise.race` (mismo patrón que
 * POST /api/projects/test). Nunca expone la password: solo ok/fallo, latencia
 * y un mensaje de error truncado.
 *
 * @param request - Body JSON `{ id: string }`.
 * @returns JSON `{ ok: true, latencyMs }` o `{ ok: false, error }` (200 en
 *   ambos casos; el fallo de conexión no es un error del endpoint).
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - El body no trae un `id` válido.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 404 - El id no existe en el registro SQL.
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request) {
  const guard = await guardApiRequest(request, { route: "POST /api/sql-sources/test", requireCsrf: true });
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = sqlSourceTestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  let profile: SqlSourceProfile | null;
  try {
    profile = getSqlSource(parsed.data.id);
  } catch (err) {
    if (err instanceof SqlConfigError) {
      return NextResponse.json({ error: "Configuración de fuentes SQL inválida", issues: err.issues }, { status: 503 });
    }
    throw err;
  }
  if (profile === null) {
    return NextResponse.json({ error: "Fuente SQL no encontrada" }, { status: 404 });
  }

  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Timeout: la prueba de conexión superó los 10 segundos"));
    }, SQL_TEST_TIMEOUT_MS);
  });

  try {
    await Promise.race([testSqlSourceConnection(profile), timeout]);
    const latencyMs = Date.now() - startedAt;
    logger.info({ sourceId: profile.id, type: profile.type, latencyMs }, "SQL connection test succeeded");
    return NextResponse.json({ ok: true, latencyMs });
  } catch (err) {
    // Mensaje truncado y sin secretos: el logger global redacta passwords,
    // pero aquí además se acota el largo por las dudas.
    const raw = err instanceof Error ? err.message : String(err);
    const error = raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH)}…` : raw;
    logger.info({ sourceId: profile.id, type: profile.type, error }, "SQL connection test failed");
    return NextResponse.json({ ok: false, error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}