import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";

import { isValidSessionToken, sessionCookieName } from "@/server/auth/session";
import { validateCsrfToken, getCsrfTokenFromRequest } from "@/server/auth/csrf";
import { createJobId, createJob, updateJob } from "@/server/import/progress-store";
import { startJobExecution } from "@/server/jobs/job-streamer";
import { isSessionRateLimited, recordSessionRequest } from "@/server/auth/rate-limit";
import { logApiRejection } from "@/server/utils/api-rejection";

export const dynamic = "force-dynamic";

/** web-B3: el módulo se valida con Zod en el borde (400 estático si es inválido). */
const exportRequestSchema = z.object({
  module: z.enum(["all", "auth", "databases", "storage"]).optional(),
});

/**
 * Lanza una tarea de exportación de datos de Appwrite y devuelve el ID del trabajo creado.
 *
 * Crea el job en el progress-store Y dispara su ejecución server-side
 * (fire-and-forget, pre-marcando el job como "running"; ver A4). El cliente
 * solo observa el progreso mediante /api/jobs/{jobId} o el stream SSE en
 * /api/jobs/{jobId}/stream (que nunca ejecuta nada).
 *
 * @param request - Request con un body JSON opcional: `{ module?: string }`.
 *   Si no se provee `module`, se exportan todos los módulos.
 * @returns JSON con `{ jobId: string, module: string }` y status 200.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - El campo `module` no es uno de los módulos válidos.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request) {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("POST /api/export", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("POST /api/export", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("POST /api/export", 403);
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = exportRequestSchema.safeParse(body);
  if (!parsed.success) {
    const hasModuleIssue = parsed.error.issues.some((issue) => issue.path[0] === "module");
    return NextResponse.json(
      { error: hasModuleIssue ? "Invalid module" : "Invalid request body" },
      { status: 400 },
    );
  }

  const moduleName = parsed.data.module ?? "all";
  const jobId = await createJobId("export");
  const created = await createJob(jobId, "export");
  await updateJob(jobId, { module: moduleName });

  // A4: crear y ejecutar son pasos separados. Aquí se dispara la ejecución
  // server-side (fire-and-forget); el SSE del cliente solo observa.
  startJobExecution({ ...created, module: moduleName });

  return NextResponse.json({ jobId, module: moduleName });
}