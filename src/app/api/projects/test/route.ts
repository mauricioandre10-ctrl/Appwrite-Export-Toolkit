import { NextResponse } from "next/server";
import { z } from "zod";

import { guardApiRequest } from "@/server/api/guard";
import { createAppwriteServices } from "@/server/appwrite/client";
import { loadAppwriteConfig } from "@/server/appwrite/config";
import { projectToAppwriteConfig } from "@/server/projects/config-mapping";
import { getProject } from "@/server/projects/registry";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tope de la llamada autenticada de prueba (sin esto, un endpoint colgado dejaría el request abierto). */
const PROJECT_TEST_TIMEOUT_MS = 10_000;

/** Los mensajes de error se truncan a este largo (sin secretos). */
const MAX_ERROR_LENGTH = 200;

/** web-B3: el id se valida con Zod en el borde (400 estático si es inválido). */
const projectTestSchema = z.object({
  id: z.string().min(1),
});

/**
 * Prueba la conexión contra el proyecto Appwrite indicado (TRINITY Fase 1).
 *
 * Crea los servicios con las credenciales del registro y hace la llamada
 * autenticada más barata disponible (`databases.list()`), acotada a 10s con
 * `Promise.race`. Nunca expone la API key: solo ok/fallo, latencia y un
 * mensaje de error truncado.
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
 * @error 404 - El id no existe en el registro de proyectos.
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request) {
  const guard = await guardApiRequest(request, { route: "POST /api/projects/test", requireCsrf: true });
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = projectTestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const profile = getProject(parsed.data.id);
  if (profile === null) {
    return NextResponse.json({ error: "Proyecto no encontrado" }, { status: 404 });
  }

  const services = createAppwriteServices(projectToAppwriteConfig(profile, loadAppwriteConfig()));

  const startedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Timeout: la prueba de conexión superó los 10 segundos"));
    }, PROJECT_TEST_TIMEOUT_MS);
  });

  try {
    await Promise.race([services.databases.list(), timeout]);
    const latencyMs = Date.now() - startedAt;
    logger.info({ projectId: profile.projectId, latencyMs }, "Project connection test succeeded");
    return NextResponse.json({ ok: true, latencyMs });
  } catch (err) {
    // Mensaje truncado y sin secretos: el logger global redacta API keys,
    // pero aquí además se acota el largo por las dudas.
    const raw = err instanceof Error ? err.message : String(err);
    const error = raw.length > MAX_ERROR_LENGTH ? `${raw.slice(0, MAX_ERROR_LENGTH)}…` : raw;
    logger.info({ projectId: profile.projectId, error }, "Project connection test failed");
    return NextResponse.json({ ok: false, error });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}