import { NextResponse } from "next/server";

import { guardApiRequest } from "@/server/api/guard";
import { listSqlSourceSummaries, SqlConfigError } from "@/server/sql/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lista el registro de fuentes SQL (TRINITY Fase 3) en modo solo lectura:
 * name, type y los campos de conexión públicos — JAMÁS las passwords (solo
 * sus longitudes en mysql/postgres). Mismo patrón que GET /api/projects.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 *
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 429 - La sesión excedió el rate limit de requests.
 * @error 503 - La configuración de fuentes SQL (envs SQL_NN_*) es inválida:
 *   se devuelven los issues concretos en español.
 */
export async function GET(request: Request) {
  const guard = await guardApiRequest(request, { route: "GET /api/sql-sources", requireCsrf: false });
  if (!guard.ok) return guard.response;

  try {
    return NextResponse.json({ sources: listSqlSourceSummaries() });
  } catch (err) {
    if (err instanceof SqlConfigError) {
      return NextResponse.json({ error: "Configuración de fuentes SQL inválida", issues: err.issues }, { status: 503 });
    }
    throw err;
  }
}