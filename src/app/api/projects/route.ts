import { NextResponse } from "next/server";

import { guardApiRequest } from "@/server/api/guard";
import { listProjectSummaries, ProjectConfigError } from "@/server/projects/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * Lista el registro de proyectos (TRINITY Fase 1) en modo solo lectura:
 * name, endpoint y projectId — JAMÁS las API keys (solo sus longitudes).
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 *
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 429 - La sesión excedió el rate limit de requests.
 * @error 503 - La configuración de proyectos (envs PROJECT_NN_* / legacy)
 *   es inválida: se devuelven los issues concretos en español.
 */
export async function GET(request: Request) {
  const guard = await guardApiRequest(request, { route: "GET /api/projects", requireCsrf: false });
  if (!guard.ok) return guard.response;

  try {
    return NextResponse.json({ projects: listProjectSummaries() });
  } catch (err) {
    if (err instanceof ProjectConfigError) {
      return NextResponse.json({ error: "Configuración de proyectos inválida", issues: err.issues }, { status: 503 });
    }
    throw err;
  }
}