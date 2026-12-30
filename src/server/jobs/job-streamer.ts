import { exportBackup, parseExportSelection } from "../exporters/export-orchestrator";
import { importBackup, parseImportSelection } from "../import/import-orchestrator";
import { createAppwriteServices } from "../appwrite/client";
import { loadAppwriteConfig, loadTargetConfig, type AppwriteConfig } from "../appwrite/config";
import { cleanupOldJobs, completeJob, getJob, updateJob, type JobProgress } from "../import/progress-store";
import { getProject } from "../projects/registry";
import { projectToAppwriteConfig } from "../projects/config-mapping";
import { executeSqlExport } from "../sql/export-execution";
import { importSqlBackup } from "../sql/import/sql-importer";
import { getSqlSource, SqlConfigError } from "../sql/registry";
import type { SqlSourceProfile } from "../sql/types";
import { logger } from "../utils/logger";

/** Evento emitido durante el streaming de un job, incluyendo progreso, finalización o error. */
export type StreamEvent =
  | {
      event: "progress";
      data: {
        jobId: string;
        percent: number;
        phase: string;
        module: string;
        detail: string;
        /** Estado actual del job (pending/running/…): permite al cliente distinguir
         *  "en cola" (esperando slot) de "corriendo" en batches multi-proyecto. */
        status: string;
      };
    }
  | { event: "complete"; data: { jobId: string; status: "completed"; redirectUrl: string } }
  | { event: "error-event"; data: { jobId: string; error: string } };

/** Función emisora para enviar eventos SSE al cliente. */
export type Emitter = (event: StreamEvent["event"], data: StreamEvent["data"]) => void;

const POLL_INTERVAL_MS = 500;

/**
 * Si un job sigue "pending" más de este tiempo desde que se abrió el stream,
 * se asume que nadie lo va a ejecutar y se emite un error (ver A4: el GET
 * solo observa; la ejecución la dispara el POST).
 */
const PENDING_START_TIMEOUT_MS = 15_000;

/**
 * Timeout de observación por INACTIVIDAD (ver M16): si no hay ningún cambio
 * de progreso (percent/phase/module/status) en este tiempo, se da por
 * muerto al job. Se reinicia con cada cambio relevante.
 */
const INACTIVITY_TIMEOUT_MS = 30 * 60 * 1000;

/** Tope amplio absoluto de la observación, aunque haya actividad (ver M16). */
const OBSERVE_HARD_TIMEOUT_MS = 6 * 60 * 60 * 1000;

/** Opciones internas de observación (principales para tests). */
export type StreamOptions = {
  pollIntervalMs?: number;
  pendingStartTimeoutMs?: number;
  inactivityTimeoutMs?: number;
  hardTimeoutMs?: number;
};

type ResolvedStreamOptions = {
  pollIntervalMs: number;
  pendingStartTimeoutMs: number;
  inactivityTimeoutMs: number;
  hardTimeoutMs: number;
};

function resolveOptions(options: StreamOptions): ResolvedStreamOptions {
  return {
    pollIntervalMs: options.pollIntervalMs ?? POLL_INTERVAL_MS,
    pendingStartTimeoutMs: options.pendingStartTimeoutMs ?? PENDING_START_TIMEOUT_MS,
    inactivityTimeoutMs: options.inactivityTimeoutMs ?? INACTIVITY_TIMEOUT_MS,
    hardTimeoutMs: options.hardTimeoutMs ?? OBSERVE_HARD_TIMEOUT_MS,
  };
}

/**
 * Lee el estado global del export del summary (contrato FIX-A, C1a:
 * `status: "complete" | "partial" | "failed"`).
 *
 * Narrowing defensivo: el campo puede no existir todavía en el tipo
 * `BackupExportSummary` de esta rama, así que se accede desde `unknown`
 * para que el typecheck funcione con o sin el campo (C1-consumidor).
 */
function readExportStatus(summary: unknown): "complete" | "partial" | "failed" | undefined {
  if (typeof summary !== "object" || summary === null) return undefined;
  const status = (summary as { status?: unknown }).status;
  return status === "complete" || status === "partial" || status === "failed" ? status : undefined;
}

/**
 * Stream OBSERVE-ONLY del progreso de un job hacia el cliente SSE.
 *
 * Este GET NUNCA ejecuta el job (ver A4): la ejecución la disparan
 * POST /api/export y POST /api/import (fire-and-forget con
 * {@link startJobExecution}). Aquí solo se lee el archivo del job:
 *
 *  - "pending": se espera a que el ejecutor lo marque "running"; si no
 *    arranca en `pendingStartTimeoutMs`, se emite "job never started".
 *  - "running": se pollea el archivo y se reenvían los eventos de progreso
 *    hasta el estado terminal.
 *  - "completed": emite un "complete" final con la redirectUrl y termina.
 *  - "failed": emite un "error-event" final con el error y termina.
 *
 * @param jobId - Identificador único del job a procesar.
 * @param initialJob - Estado inicial del job al momento de abrir el stream.
 * @param emit - Función emisora para enviar eventos SSE al cliente.
 * @param options - Overrides de timeouts/polling (tests).
 * @returns Promesa que se resuelve cuando el job termina o el stream se cierra.
 */
export async function streamJob(
  jobId: string,
  initialJob: JobProgress,
  emit: Emitter,
  options: StreamOptions = {},
): Promise<void> {
  const opts = resolveOptions(options);

  if (initialJob.status === "completed") {
    emitCompleteFromResult(jobId, initialJob, emit);
    return;
  }

  if (initialJob.status === "failed") {
    emitErrorFromJob(jobId, initialJob, emit);
    return;
  }

  // "pending" y "running" comparten el mismo bucle de observación: el job
  // nunca se ejecuta desde aquí (A4).
  if (initialJob.status === "pending" || initialJob.status === "running") {
    await observeJob(jobId, initialJob, emit, opts);
    return;
  }

  // Unknown / future status. Surface as an error so the client doesn't hang.
  emit("error-event", { jobId, error: `Unknown job status: ${String(initialJob.status)}` });
}

/**
 * Fire-and-forget: dispara la ejecución server-side de un job creado por
 * POST /api/export o POST /api/import (ver A4). El progreso se persiste en
 * el archivo del job (los orquestadores llaman updateJob); el GET SSE solo
 * observa. Los errores se loguean — completeJob ya garantizó el estado
 * terminal (nunca jobs zombie "running").
 *
 * @param job - Job recién creado (status "pending").
 */
export function startJobExecution(job: JobProgress): void {
  void runJobExecution(job).catch((err) => {
    logger.error(
      { jobId: job.jobId, err: err instanceof Error ? err.message : String(err) },
      "Background job execution failed",
    );
  });
}

/**
 * Ejecuta un job (export o import) de principio a fin y escribe su estado
 * terminal en el progress-store.
 *
 * A12: cualquier excepción pasa por completeJob(jobId, undefined, msg)
 * antes de relanzarse — nunca quedan jobs zombie en "running".
 *
 * @param job - Job a ejecutar (debe estar "pending"; si ya cambió de estado,
 *   la ejecución se omite para no duplicar).
 * @throws Relanza el error original tras marcar el job como failed.
 */
export async function runJobExecution(job: JobProgress): Promise<void> {
  // No re-ejecutar un job que ya no está pending (doble llamada, carrera).
  const current = await getJob(job.jobId);
  if (current !== undefined && current.status !== "pending") {
    return;
  }

  try {
    await updateJob(job.jobId, { status: "running" });

    if (job.type === "export") {
      // TRINITY Fase 3: con sourceRef el job es un export SQL (lo crean
      // POST /api/sql-export y el batch SQL); sin él, la ruta Appwrite
      // histórica (projectRef = proyecto del registro, o config por env).
      if (job.sourceRef !== undefined) {
        await runSqlExportExecution(job.jobId, job.sourceRef);
      } else {
        await runExportExecution(job.jobId, job.module || "all", job.projectRef);
      }
    } else {
      // TRINITY Fase 3: con sourceRef el job es un import SQL (result =
      // backupId, sourceRef = fuente destino); sin él, la ruta Appwrite.
      if (job.sourceRef !== undefined) {
        await runSqlImportExecution(job.jobId, job.result as string | undefined, job.sourceRef, job.policy);
      } else {
        await runImportExecution(job.jobId, job.module || "all", job.result as string | undefined);
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await completeJob(job.jobId, undefined, message).catch(() => {});
    throw err;
  } finally {
    // A18: acotar el crecimiento de .jobs/ al final de cada run.
    void cleanupOldJobs().catch(() => {});
  }
}

async function runExportExecution(jobId: string, moduleParam: string, projectRef?: string): Promise<void> {
  // TRINITY Fase 1: con projectRef el export usa el proyecto del registro;
  // sin él, el comportamiento es idéntico al histórico (config por env).
  let config: AppwriteConfig;
  if (projectRef !== undefined) {
    const profile = getProject(projectRef);
    if (profile === null) {
      await completeJob(jobId, undefined, `Proyecto «${projectRef}» no encontrado en la configuración`);
      return;
    }
    config = projectToAppwriteConfig(profile, loadAppwriteConfig());
  } else {
    config = loadAppwriteConfig();
  }
  const services = createAppwriteServices(config);
  const selection = parseExportSelection(moduleParam);

  // El orquestador persiste el progreso vía updateJob(jobId, …); aquí no
  // hace falta un emitter SSE (el GET observa el archivo del job).
  const result = await exportBackup({
    selection,
    config,
    services,
    jobId,
  });

  // C1-consumidor: un export con módulos fallidos NO se completa con éxito.
  if (readExportStatus(result) === "failed") {
    await completeJob(jobId, result, "Export failed: one or more modules failed");
    return;
  }

  await completeJob(jobId, result);
}

async function runImportExecution(jobId: string, moduleParam: string, backupId: string | undefined): Promise<void> {
  if (!backupId) {
    throw new Error("No se encontro backupId en el job");
  }

  const config = loadTargetConfig();
  const services = createAppwriteServices(config);
  const selection = parseImportSelection(moduleParam);

  const result = await importBackup({
    selection,
    config,
    services,
    backupPath: backupId,
    jobId,
  });

  await completeJob(jobId, result);
}

/**
 * TRINITY Fase 3: ejecución de un export SQL (job con `sourceRef`).
 *
 * Una fuente inexistente en el registro SQL completa el job con error
 * (mismo patrón que un `projectRef` inexistente en la ruta Appwrite). Un
 * registro SQL roto (SqlConfigError) también completa el job con los issues
 * en vez de propagar. Los errores duros del export se relanzan: el catch de
 * {@link runJobExecution} los traduce a completeJob(failed) (A12).
 */
async function runSqlExportExecution(jobId: string, sourceId: string): Promise<void> {
  let source: SqlSourceProfile;
  try {
    const found = getSqlSource(sourceId);
    if (found === null) {
      await completeJob(jobId, undefined, `Fuente SQL «${sourceId}» no encontrada en la configuración`);
      return;
    }
    source = found;
  } catch (err) {
    if (err instanceof SqlConfigError) {
      await completeJob(jobId, undefined, `Configuración de fuentes SQL inválida: ${err.issues.join("; ")}`);
      return;
    }
    throw err;
  }

  const result = await executeSqlExport({ source, jobId });

  // C1-consumidor (mismo criterio que el export Appwrite): un export SQL con
  // status "failed" no se completa con éxito.
  if (result.status === "failed") {
    await completeJob(jobId, result, "SQL export failed: one or more databases failed");
    return;
  }

  await completeJob(jobId, result);
}

/**
 * TRINITY Fase 3: ejecución de un import SQL (job con `sourceRef` = fuente
 * destino y `result` = backupId). La validación fail-closed del backup vive
 * dentro de {@link importSqlBackup}: un backup corrupto produce un resultado
 * con status "failed" y `validationErrors` (mismo patrón que el import
 * Appwrite), no un error de infraestructura.
 */
async function runSqlImportExecution(
  jobId: string,
  backupId: string | undefined,
  sourceId: string,
  policy: "skip" | "replace" | undefined,
): Promise<void> {
  if (!backupId) {
    throw new Error("No se encontro backupId en el job");
  }

  const result = await importSqlBackup({
    backupId,
    targetSourceId: sourceId,
    ...(policy !== undefined ? { policy } : {}),
    jobId,
  });

  await completeJob(jobId, result);
}

/**
 * Observa un job leyendo periódicamente su archivo JSON y emitiendo eventos
 * de progreso al cliente SSE. El job SIEMPRE es ejecutado por otro camino
 * (POST fire-and-forget o el schedule-runner); este bucle nunca lo arranca.
 *
 * El bucle termina cuando el status del job deja de ser "running"/"pending":
 * - "completed": emite "complete" con la URL de redirección.
 * - "failed": emite "error-event" con el mensaje de error.
 * - Cualquier otro estado inesperado también se reporta como error.
 *
 * Tiempos de cierre (ver M16):
 * - pending sin arrancar > pendingStartTimeoutMs → "job never started".
 * - running sin ningún cambio de progreso > inactivityTimeoutMs → timeout.
 * - running > hardTimeoutMs desde el inicio → tope amplio absoluto.
 *
 * Lanza un error si el archivo del job desaparece durante la ejecución.
 *
 * @param jobId - Identificador del job a observar.
 * @param startJob - Estado inicial del job al momento de iniciar la observación.
 * @param emit - Función emisora para enviar eventos SSE al cliente.
 * @param opts - Tiempos resueltos de polling/timeout.
 * @returns Promesa que se resuelve cuando el job alcanza un estado terminal.
 */
async function observeJob(
  jobId: string,
  startJob: JobProgress,
  emit: Emitter,
  opts: ResolvedStreamOptions,
): Promise<void> {
  const lastEmitted = {
    percent: startJob.percent,
    phase: startJob.phase,
    module: startJob.module,
    status: startJob.status,
  };
  emitProgressFromJob(jobId, startJob, emit, lastEmitted);

  const startedAt = Date.now();
  let lastChangeAt = Date.now();
  let current: JobProgress = startJob;

  while (current.status === "running" || current.status === "pending") {
    const now = Date.now();

    if (current.status === "pending" && now - startedAt > opts.pendingStartTimeoutMs) {
      // A4: nadie ejecutó el job; el POST debió haberlo disparado.
      emit("error-event", { jobId, error: "job never started" });
      return;
    }

    if (current.status === "running") {
      if (now - lastChangeAt > opts.inactivityTimeoutMs) {
        emit("error-event", { jobId, error: "Job progress polling timed out (no activity)" });
        return;
      }
      if (now - startedAt > opts.hardTimeoutMs) {
        emit("error-event", { jobId, error: "Job observation exceeded maximum duration" });
        return;
      }
    }

    await new Promise((r) => setTimeout(r, opts.pollIntervalMs));
    const fresh = await getJob(jobId);
    if (fresh === undefined) {
      emit("error-event", { jobId, error: "Job file disappeared during execution" });
      return;
    }
    current = fresh;
    if (emitProgressFromJob(jobId, current, emit, lastEmitted)) {
      lastChangeAt = Date.now();
    }
  }

  if (current.status === "completed") {
    emitCompleteFromResult(jobId, current, emit);
  } else if (current.status === "failed") {
    emitErrorFromJob(jobId, current, emit);
  } else {
    emit("error-event", { jobId, error: `Job ended in unexpected status: ${String(current.status)}` });
  }
}

/**
 * Compara el estado actual del job con el último emitido y, solo si hay cambios,
 * envía un evento "progress" al cliente SSE y actualiza `lastEmitted`.
 *
 * La deduplicación es importante en conexiones SSE porque cada evento consume
 * ancho de banda y el cliente puede estar en una red lenta. Si el job no cambia
 * entre polls (por ejemplo, un módulo que tarda varios minutos), se evita enviar
 * el mismo percent/phase/module una y otra vez.
 *
 * @param jobId - Identificador del job.
 * @param job - Estado actual del job leído del archivo.
 * @param emit - Función emisora para enviar eventos SSE.
 * @param lastEmitted - Objeto mutable que rastrea los valores del último evento emitido.
 *                      Se actualiza in-place cuando hay un cambio.
 * @returns true si se emitió un evento (hubo cambio), false si no.
 */
function emitProgressFromJob(
  jobId: string,
  job: JobProgress,
  emit: Emitter,
  lastEmitted: { percent: number; phase: string; module: string; status: string },
): boolean {
  if (
    job.percent === lastEmitted.percent &&
    job.phase === lastEmitted.phase &&
    job.module === lastEmitted.module &&
    job.status === lastEmitted.status
  ) {
    return false;
  }
  lastEmitted.percent = job.percent;
  lastEmitted.phase = job.phase;
  lastEmitted.module = job.module;
  lastEmitted.status = job.status;
  emit("progress", {
    jobId,
    percent: job.percent,
    phase: job.phase,
    module: job.module,
    detail: job.detail,
    status: job.status,
  });
  return true;
}

/**
 * Emite un evento "complete" con la URL de redirección apropiada según el tipo
 * de job. La construcción del redirectUrl difiere entre import y export:
 *
 * - **Import**: redirige a
 *   `/?imported={backupId}&importStatus={status}&jobId={jobId}&tab=import`,
 *   incluyendo el estado de la importación (complete/partial/failed), el job
 *   (para que el dashboard pueda leer `validationErrors` y `warnings` vía
 *   getJob) y la pestaña de importación.
 * - **Export**: redirige a `/?exported={backupId}&exportStatus={status}`,
 *   incluyendo el estado global del export (complete/partial/failed) para que
 *   la alerta del dashboard distinga un export parcial o fallido (los backups
 *   fallidos se conservan como evidencia y deben ser identificables).
 *
 * Si el resultado no contiene backupId, se usa una cadena vacía como fallback.
 * El status de cada resultado se extrae con narrowing defensivo
 * ({@link readExportStatus} para export, campo directo para import) con un
 * valor por defecto de "complete" si no está presente (results legacy).
 *
 * @param jobId - Identificador del job completado.
 * @param job - Objeto JobProgress con el resultado de la operación en `job.result`.
 * @param emit - Función emisora para enviar eventos SSE.
 * @returns void — no retorna valor.
 */
function emitCompleteFromResult(jobId: string, job: JobProgress, emit: Emitter): void {
  const result = job.result as { backupId?: string; status?: string } | undefined;
  const backupId = result?.backupId;
  if (job.type === "import") {
    const importStatus = result?.status ?? "complete";
    const path = backupId ?? "";
    emit("complete", {
      jobId,
      status: "completed",
      redirectUrl: `/?imported=${encodeURIComponent(path)}&importStatus=${importStatus}&jobId=${encodeURIComponent(jobId)}&tab=import`,
    });
    return;
  }
  // Export: el estado global viaja en la URL para que la alerta del dashboard
  // distinga completo/parcial/fallido (los fallidos se conservan como evidencia).
  const exportStatus = readExportStatus(result) ?? "complete";
  const id = backupId ?? "";
  emit("complete", {
    jobId,
    status: "completed",
    redirectUrl: `/?exported=${encodeURIComponent(id)}&exportStatus=${exportStatus}`,
  });
}

function emitErrorFromJob(jobId: string, job: JobProgress, emit: Emitter): void {
  const error = job.error ?? job.detail ?? "Unknown error";
  emit("error-event", { jobId, error });
}