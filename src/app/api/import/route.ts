import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { z } from "zod";

import { isValidSessionToken, sessionCookieName } from "@/server/auth/session";
import { validateCsrfToken, getCsrfTokenFromRequest } from "@/server/auth/csrf";
import { createJobId, createJob, updateJob, findActiveJob } from "@/server/import/progress-store";
import { startJobExecution } from "@/server/jobs/job-streamer";
import { isSafeBackupId } from "@/server/backup/paths";
import { isSessionRateLimited, recordSessionRequest } from "@/server/auth/rate-limit";
import { logApiRejection } from "@/server/utils/api-rejection";

export const dynamic = "force-dynamic";

/** web-B3: el módulo se valida con Zod en el borde (400 estático si es inválido). */
const importRequestSchema = z.object({
  backupId: z.string().optional(),
  module: z.enum(["all", "auth", "databases", "storage"]).optional(),
});

/**
 * Lanza una tarea de importación desde un backup existente y devuelve el ID del trabajo.
 *
 * Crea el job en el progress-store Y dispara su ejecución server-side
 * (fire-and-forget, pre-marcando el job como "running"; ver A4). El cliente
 * solo observa el progreso mediante /api/jobs/{jobId} o el stream SSE en
 * /api/jobs/{jobId}/stream (que nunca ejecuta nada).
 *
 * @param request - Request con un body JSON: `{ backupId: string, module?: string }`.
 *   `backupId` es obligatorio. Si no se provee `module`, se importan todos los módulos.
 * @returns JSON con `{ jobId: string, backupId: string, module: string }` y status 200.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - El campo `backupId` es obligatorio o `module`/`backupId` son inválidos.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 409 - Ya hay una importación de Appwrite en curso (se devuelve su `jobId`
 *   para que el cliente pueda reconectarse al stream en vez de creer que se canceló).
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request) {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("POST /api/import", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("POST /api/import", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("POST /api/import", 403);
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

  const parsed = importRequestSchema.safeParse(body);
  if (!parsed.success) {
    const hasModuleIssue = parsed.error.issues.some((issue) => issue.path[0] === "module");
    return NextResponse.json(
      { error: hasModuleIssue ? "Invalid module" : "Invalid request body" },
      { status: 400 },
    );
  }

  const backupId = parsed.data.backupId ?? "";
  const moduleName = parsed.data.module ?? "all";

  if (!backupId) {
    return NextResponse.json({ error: "backupId is required" }, { status: 400 });
  }

  if (!isSafeBackupId(backupId)) {
    return NextResponse.json({ error: "invalid backupId format" }, { status: 400 });
  }

  // Guard de concurrencia: un refresh de la página dejaba al usuario sin
  // visualización del restore en curso y podía lanzar un segundo job
  // simultáneo. El 409 incluye el jobId activo para que el cliente se
  // reconecte al stream. Los imports SQL (sourceRef) son otro subsistema
  // (pestaña SQL) y no bloquean ni son bloqueados por este guard.
  const activeJob = await findActiveJob("import");
  if (activeJob !== undefined && activeJob.sourceRef === undefined) {
    logApiRejection("POST /api/import", 409);
    return NextResponse.json(
      { error: "Ya hay una importación en curso", jobId: activeJob.jobId },
      { status: 409 },
    );
  }

  const jobId = await createJobId("import");
  const created = await createJob(jobId, "import");
  await updateJob(jobId, { module: moduleName, result: backupId });

  // A4: crear y ejecutar son pasos separados. Aquí se dispara la ejecución
  // server-side (fire-and-forget); el SSE del cliente solo observa.
  startJobExecution({ ...created, module: moduleName, result: backupId });

  return NextResponse.json({ jobId, backupId, module: moduleName });
}