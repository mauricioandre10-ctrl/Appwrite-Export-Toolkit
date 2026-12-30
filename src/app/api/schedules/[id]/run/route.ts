import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { isValidSessionToken, sessionCookieName } from "@/server/auth/session";
import { validateCsrfToken, getCsrfTokenFromRequest } from "@/server/auth/csrf";
import { isSessionRateLimited, recordSessionRequest } from "@/server/auth/rate-limit";
import { createJob, createJobId, updateJob } from "@/server/import/progress-store";
import { acquireLock, releaseLock } from "@/server/schedules/lock";
import { isMultiProjectSchedule, isSqlSchedule, runScheduledExport } from "@/server/schedules/schedule-runner";
import { appendRun } from "@/server/schedules/storage";
import { setCurrentJob } from "@/server/schedules/running-jobs";
import { logApiRejection } from "@/server/utils/api-rejection";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Ejecuta manualmente un schedule de exportación y devuelve el jobId asignado.
 *
 * @param request - Request HTTP (no se usa body).
 * @param context - Contexto de la ruta con el parámetro `id` del schedule.
 * @returns JSON con el `jobId` asignado y estado 202, o un error si el schedule no existe o ya está corriendo.
 */
export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("POST /api/schedules/[id]/run", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // web-B2: rate limiting por sesión también en el run manual.
  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("POST /api/schedules/[id]/run", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("POST /api/schedules/[id]/run", 403);
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  const { id } = await context.params;
  const { getSchedule } = await import("@/server/schedules/storage");
  const schedule = getSchedule(id);
  if (schedule === null) {
    logApiRejection("POST /api/schedules/[id]/run", 404, { id });
    return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
  }

  if (!acquireLock(id)) {
    logApiRejection("POST /api/schedules/[id]/run", 409, { id });
    return NextResponse.json(
      { error: "Schedule is already running" },
      { status: 409 },
    );
  }

  // TRINITY Fase 2/4: en modo multi-proyecto NO hay un único job del run (cada
  // proyecto tiene el suyo) y en el modo SQL el runner crea su propio job por
  // tick (con sourceRef + module "sql"); en ambos casos no se pre-asigna jobId
  // ni se escribe el placeholder: el runner los gestiona. La respuesta 202 no
  // lleva jobId.
  if (isMultiProjectSchedule(schedule) || isSqlSchedule(schedule)) {
    const isSql = isSqlSchedule(schedule);
    void (async () => {
      try {
        const result = await runScheduledExport(schedule, "manual");
        logger.info(
          { id, success: result.success, errorMessage: result.errorMessage },
          isSql ? "Manual SQL schedule run finished" : "Manual multi-project schedule run finished",
        );
      } catch (err) {
        logger.error(
          { id, err: err instanceof Error ? err.message : String(err) },
          isSql ? "Manual SQL schedule run crashed" : "Manual multi-project schedule run crashed",
        );
      } finally {
        releaseLock(id);
      }
    })();

    return NextResponse.json(
      {
        status: "triggered",
        scheduleId: id,
        message: isSql ? "Ejecución SQL iniciada" : "Ejecución multi-proyecto iniciada",
      },
      { status: 202 },
    );
  }

  // A17: todo el preámbulo va en try/catch; si algo falla se libera el lock
  // para no dejarlo colgado (el heartbeat lo mantendría vivo 30 min más).
  let jobId: string;
  try {
    jobId = await createJobId("export");
    const startedAt = new Date();

    await createJob(jobId, "export");
    // Mark the job as "running" BEFORE the fire-and-forget so any client that
    // subscribes to the SSE stream sees status="running" and observes the runner
    // (via job-file polling) instead of starting its own duplicate export.
    // Without this, two simultaneous EventSource subscribers (card + feedback
    // banner) would each call exportBackup and create extra phantom backups.
    await updateJob(jobId, {
      status: "running",
      module: schedule.module,
      detail: `Manual run de "${schedule.name}"`,
    });
    appendRun(id, {
      ranAt: startedAt.toISOString(),
      status: "running",
      trigger: "manual",
      jobId,
    });
    setCurrentJob(id, jobId);
  } catch (err) {
    releaseLock(id);
    logger.error(
      { id, err: err instanceof Error ? err.message : String(err) },
      "Manual run preamble failed; lock released",
    );
    return NextResponse.json({ error: "Failed to start run" }, { status: 500 });
  }

  // Fire-and-forget the export; the client watches the jobId in the SSE stream.
  void (async () => {
    try {
      const result = await runScheduledExport(schedule, "manual", { preAllocatedJobId: jobId });
      logger.info(
        { id, success: result.success, jobId: result.jobId, errorMessage: result.errorMessage },
        "Manual schedule run finished",
      );
    } catch (err) {
      logger.error(
        { id, jobId, err: err instanceof Error ? err.message : String(err) },
        "Manual schedule run crashed",
      );
    } finally {
      releaseLock(id);
    }
  })();

  return NextResponse.json(
    {
      status: "triggered",
      scheduleId: id,
      jobId,
      message: "Ejecución iniciada",
    },
    { status: 202 },
  );
}
