import { createAppwriteServices } from "../appwrite/client";
import { loadAppwriteConfig, loadTargetConfig } from "../appwrite/config";
import {
  exportBackup,
  parseExportSelection,
  type BackupExportSummary,
  type ExportSelection,
} from "../exporters/export-orchestrator";
import { runJobExecution } from "../jobs/job-streamer";
import { cleanupOldJobs, completeJob, createJob, createJobId, getJob, updateJob, type JobProgress } from "../import/progress-store";
import { getProject } from "../projects/registry";
import { logger } from "../utils/logger";
import { clearCurrentJob, setCurrentJob } from "./running-jobs";
import { appendRun, getSchedule } from "./storage";
import { DEFAULT_STAGGER_SECONDS, type Schedule, type ScheduleRun, type ScheduleRunProject, type ScheduleRunTrigger } from "./types";

/**
 * Tipo que representa el resultado de ejecutar un export programado.
 * Contiene información sobre el éxito de la operación, el job creado y un resumen opcional.
 */
export type ScheduleRunResult = {
  /** Indica si la ejecución fue exitosa */
  success: boolean;
  /** ID del job creado para esta ejecución */
  jobId: string;
  /** Tipo de trigger que inició la ejecución (programado o manual) */
  trigger: ScheduleRunTrigger;
  /** Mensaje de error si la ejecución falló */
  errorMessage?: string;
  /** Resumen de la exportación si fue exitosa */
  summary?: BackupExportSummary;
};

/**
 * Tipo que define las opciones adicionales para ejecutar un export programado.
 */
export type RunOptions = {
  /**
   * Si se proporciona, el runner no asignará un nuevo jobId; usará este y saltará
   * la escritura inicial del placeholder en el historial (el caller ya lo escribió).
   * Útil cuando el caller quiere mostrar el jobId al cliente inmediatamente antes de que inicie la ejecución.
   * NO se usa en el modo multi-proyecto (cada proyecto tiene su propio job) ni
   * en el modo SQL (TRINITY Fase 4: el runner crea su propio job por tick).
   */
  preAllocatedJobId?: string;
  /**
   * TRINITY Fase 2 (solo modo multi-proyecto): duración del espaciado entre
   * proyectos, en milisegundos. Inyectable para tests; el valor por defecto
   * usa `setTimeout`. Se ignora en la ruta legacy.
   */
  sleep?: (ms: number) => Promise<void>;
};

function resolveConfig(target: Schedule["target"]): ReturnType<typeof loadAppwriteConfig> {
  return target === "target" ? loadTargetConfig() : loadAppwriteConfig();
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
 * Construye un registro de ejecución placeholder con estado "running".
 *
 * Crea un objeto `ScheduleRun` preliminar que representa una ejecución en progreso.
 * Se usa antes de que la exportación inicie, para registrar en el historial que
 * hay un trabajo activo. El `jobId` es opcional porque el caller puede haberlo
 * pre-asignado o puede omitirse temporalmente.
 *
 * @param startedAt - Fecha/hora de inicio de la ejecución.
 * @param trigger - Tipo de trigger que inició la ejecución ("scheduled" o "manual").
 * @param jobId - ID del job opcional. Si se proporciona, se incluye en el registro.
 * @returns Objeto `ScheduleRun` con estado "running" listo para ser escrito en historial.
 */
function buildPlaceholderRun(startedAt: Date, trigger: ScheduleRunTrigger, jobId?: string): ScheduleRun {
  const run: ScheduleRun = {
    ranAt: startedAt.toISOString(),
    status: "running",
    trigger,
  };
  if (jobId !== undefined) {
    run.jobId = jobId;
  }
  return run;
}

/**
 * Construye un registro de ejecución final con duración calculada.
 *
 * Crea un objeto `ScheduleRun` completo que representa una ejecución terminada
 * (éxito o fallo). Calcula automáticamente la duración en milisegundos restando
 * `finishedAt - startedAt`. Si se proporciona `errorMessage`, se incluye en el
 * registro.
 *
 * @param startedAt - Fecha/hora de inicio de la ejecución.
 * @param finishedAt - Fecha/hora de finalización de la ejecución.
 * @param trigger - Tipo de trigger que inició la ejecución ("scheduled" o "manual").
 * @param status - Estado final de la ejecución ("success" o "failed").
 * @param jobId - ID del job asociado a esta ejecución.
 * @param errorMessage - Mensaje de error opcional, incluido solo si el estado es "failed".
 * @returns Objeto `ScheduleRun` con la información completa de la ejecución.
 */
function buildFinalRun(
  startedAt: Date,
  finishedAt: Date,
  trigger: ScheduleRunTrigger,
  status: ScheduleRun["status"],
  jobId: string,
  errorMessage?: string,
): ScheduleRun {
  const run: ScheduleRun = {
    ranAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    status,
    trigger,
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    jobId,
  };
  if (errorMessage !== undefined) {
    run.errorMessage = errorMessage;
  }
  return run;
}

/** Sleep por defecto entre proyectos del modo multi (testeable vía `RunOptions.sleep`). */
function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Indica si un schedule usa el modo multi-proyecto (TRINITY Fase 2): solo
 * aplica a schedules con destino "source" y `projectIds` no vacío.
 * Ausente o vacío = comportamiento legacy exacto.
 */
export function isMultiProjectSchedule(schedule: Pick<Schedule, "target" | "projectIds">): boolean {
  return schedule.target === "source" && (schedule.projectIds?.length ?? 0) > 0;
}

/**
 * TRINITY Fase 4: indica si un schedule está dirigido a una fuente SQL
 * (`kind: "sql"`). Ausente o "appwrite" = comportamiento histórico exacto
 * (legacy o multi según projectIds). El dispatch de {@link runScheduledExport}
 * chequea esto ANTES que el modo multi: un schedule sql podría traer
 * projectIds del form (se aceptan pero se ignoran) y jamás debe caer en la
 * ruta multi-proyecto.
 */
export function isSqlSchedule(schedule: Pick<Schedule, "kind">): boolean {
  return schedule.kind === "sql";
}

/** Extrae `backupId` de un resultado de export desde `unknown` (narrowing defensivo). */
function readBackupId(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const backupId = (result as { backupId?: unknown }).backupId;
  return typeof backupId === "string" && backupId.length > 0 ? backupId : undefined;
}

/**
 * Resuelve el nombre legible de un proyecto para el historial. Si el registro
 * de proyectos está roto (ProjectConfigError) o el proyecto no existe, se omite
 * el nombre: el historial no debe fallar por cosmética.
 */
function readProjectName(projectId: string): string | undefined {
  try {
    return getProject(projectId)?.name;
  } catch {
    return undefined;
  }
}

/**
 * Ejecuta un schedule multi-proyecto (TRINITY Fase 2): un export SECUENCIAL
 * por cada `projectId` (nunca en paralelo, para no saturar Appwrite), con
 * espaciado (`staggerSeconds`, default 30s) ENTRE proyectos — nunca después
 * del último. Un proyecto que falla NO detiene a los demás.
 *
 * Contrato del run final (ver types.ts):
 * - `projects[]`: una entrada por proyecto (status success/failed, jobId,
 *   backupId, durationMs y errorMessage por proyecto).
 * - Status top-level "success" solo si TODOS los proyectos tuvieron éxito.
 * - `errorMessage` top-level: resumen en español ("N de M proyectos falló(n); ver detalle").
 * - `jobId` top-level: el del ÚLTIMO job ejecutado.
 * - `durationMs`: total del tick.
 *
 * El placeholder inicial NO lleva jobId top-level: en este modo no existe un
 * único job del run (cada proyecto tiene el suyo); eso queda documentado aquí
 * porque {@link buildPlaceholderRun} lo admite.
 *
 * `options.preAllocatedJobId` se IGNORA en este modo (no hay un único job).
 */
async function runMultiProjectExport(
  effective: Schedule,
  trigger: ScheduleRunTrigger,
  options: RunOptions,
): Promise<ScheduleRunResult> {
  const projectIds = effective.projectIds ?? [];
  const staggerMs = (effective.staggerSeconds ?? DEFAULT_STAGGER_SECONDS) * 1000;
  const sleep = options.sleep ?? defaultSleep;

  const startedAt = new Date();
  appendRun(effective.id, buildPlaceholderRun(startedAt, trigger));

  logger.info(
    { id: effective.id, name: effective.name, module: effective.module, projectIds, staggerSeconds: effective.staggerSeconds ?? DEFAULT_STAGGER_SECONDS, trigger },
    "Running multi-project scheduled export",
  );

  try {
    const projects: NonNullable<ScheduleRun["projects"]> = [];
    let failedCount = 0;
    let lastJobId: string | undefined;

    for (let index = 0; index < projectIds.length; index += 1) {
      const projectId = projectIds[index];
      if (projectId === undefined) continue; // noUncheckedIndexedAccess

      // Espaciado ENTRE proyectos (nunca después del último).
      if (index > 0) {
        await sleep(staggerMs);
      }

      const projectStartedAt = Date.now();
      let jobId: string | undefined;
      let infraError: string | undefined;

      try {
        jobId = await createJobId("export");
        lastJobId = jobId;
        // La card observa el progreso del proyecto actual: setCurrentJob
        // apunta ANTES de cada proyecto al job que va a correr.
        setCurrentJob(effective.id, jobId);
        const created = await createJob(jobId, "export");
        // Estado "pending" a propósito: runJobExecution solo ejecuta jobs
        // pending y él mismo los pasa a "running" (evita doble ejecución).
        await updateJob(jobId, {
          module: effective.module,
          projectRef: projectId,
          detail: `${trigger === "manual" ? "Manual run" : "Scheduled run"} de "${effective.name}" — proyecto ${projectId}`,
        });

        logger.info({ id: effective.id, projectId, jobId }, "Schedule project started");

        const job: JobProgress = { ...created, module: effective.module, projectRef: projectId };
        try {
          await runJobExecution(job);
        } catch {
          // runJobExecution ya escribió el estado terminal en el archivo del
          // job (completeJob); el error se lee de ahí al armar la entrada.
        }
      } catch (err) {
        infraError = err instanceof Error ? err.message : String(err);
      }

      const finished = jobId !== undefined ? await getJob(jobId) : undefined;
      const ok = finished?.status === "completed" && readExportStatus(finished?.result) !== "failed";
      const durationMs = Date.now() - projectStartedAt;
      const errorMessage = infraError ?? finished?.error;

      const entry: ScheduleRunProject = {
        projectId,
        status: ok ? "success" : "failed",
        durationMs,
      };
      const name = readProjectName(projectId);
      if (name !== undefined) entry.name = name;
      if (jobId !== undefined) entry.jobId = jobId;
      const backupId = readBackupId(finished?.result);
      if (backupId !== undefined) entry.backupId = backupId;
      if (errorMessage !== undefined) entry.errorMessage = errorMessage;
      projects.push(entry);

      if (ok) {
        logger.info({ id: effective.id, projectId, jobId, durationMs }, "Schedule project finished");
      } else {
        failedCount += 1;
        logger.error(
          { id: effective.id, projectId, jobId, err: errorMessage, durationMs },
          "Schedule project failed",
        );
      }
    }

    const finishedAt = new Date();
    const allOk = failedCount === 0;
    const errorMessage = allOk
      ? undefined
      : `${String(failedCount)} de ${String(projectIds.length)} proyectos ${failedCount === 1 ? "falló" : "fallaron"}; ver detalle`;

    const finalRun: ScheduleRun = {
      ranAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      status: allOk ? "success" : "failed",
      trigger,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      projects,
    };
    if (lastJobId !== undefined) {
      finalRun.jobId = lastJobId;
    }
    if (errorMessage !== undefined) {
      finalRun.errorMessage = errorMessage;
    }
    appendRun(effective.id, finalRun);

    if (allOk) {
      logger.info(
        { id: effective.id, name: effective.name, status: "success", projects: projects.length, durationMs: finalRun.durationMs, jobId: lastJobId, trigger },
        "Multi-project schedule run finished",
      );
    } else {
      logger.error(
        { id: effective.id, name: effective.name, status: "failed", failed: failedCount, projects: projects.length, durationMs: finalRun.durationMs, jobId: lastJobId, trigger },
        "Multi-project schedule run finished with failures",
      );
    }

    const result: ScheduleRunResult = {
      success: allOk,
      jobId: lastJobId ?? "",
      trigger,
    };
    if (errorMessage !== undefined) {
      result.errorMessage = errorMessage;
    }
    return result;
  } finally {
    clearCurrentJob(effective.id);
    // A18: acotar el crecimiento de .jobs/ al final de cada run.
    void cleanupOldJobs().catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cleanupOldJobs failed");
    });
  }
}

/**
 * TRINITY Fase 4: ejecuta un schedule de tipo SQL (`kind: "sql"`).
 *
 * UN job por tick con `sourceRef: sourceId` + `module: "sql"` — el mismo
 * contrato de job que crean POST /api/sql-export y el batch SQL, así que el
 * dispatch de `runJobExecution` (job-streamer) lo redirige a la ruta SQL
 * (`runSqlExportExecution`) sin cambios en el job-streamer.
 *
 * Patrón (igual que la ruta legacy, con la ejecución vía runJobExecution del
 * modo multi): placeholder run → job → runJobExecution → appendRun final, con
 * `setCurrentJob` ANTES de ejecutar (la card observa el progreso del tick).
 * Un job fallido produce un run "failed" con su `errorMessage` (leído del
 * archivo del job, donde completeJob ya escribió el estado terminal).
 *
 * Con kind "sql" los campos module/target/projectIds/staggerSeconds del
 * schedule se IGNORAN: la fuente viene solo de `sourceId` (documentado también
 * en types.ts y en las rutas de schedules). `options.preAllocatedJobId` y
 * `options.sleep` también se ignoran: el job del tick lo crea este runner
 * (POST /api/schedules/[id]/run no pre-asigna jobId para schedules sql, igual
 * que en el modo multi-proyecto).
 */
async function runSqlScheduledExport(
  effective: Schedule,
  trigger: ScheduleRunTrigger,
): Promise<ScheduleRunResult> {
  const sourceId = effective.sourceId;
  const startedAt = new Date();

  // Defensa fail-closed: el API garantiza sourceId para kind "sql" (400 si
  // falta), pero un archivo editado a mano podría llegar incompleto. En ese
  // caso el run se marca failed SIN crear job: un job sin sourceRef caería en
  // la ruta Appwrite (exportar el proyecto equivocado) y eso nunca puede pasar.
  if (sourceId === undefined) {
    const errorMessage = "Schedule SQL sin fuente: falta sourceId";
    appendRun(effective.id, buildFinalRun(startedAt, new Date(), trigger, "failed", "", errorMessage));
    logger.error(
      { id: effective.id, name: effective.name, trigger, err: errorMessage },
      "SQL schedule run failed",
    );
    return { success: false, jobId: "", trigger, errorMessage };
  }

  const jobId = await createJobId("export");
  const placeholder = buildPlaceholderRun(startedAt, trigger, jobId);

  // La card observa el progreso del tick: setCurrentJob apunta al job ANTES
  // de ejecutar (mismo patrón que la ruta legacy y el modo multi).
  setCurrentJob(effective.id, jobId);
  const created = await createJob(jobId, "export");
  // module "sql" + sourceRef: redirigen el dispatch de runJobExecution a la
  // ruta SQL (mismo contrato que POST /api/sql-export). El job nace "pending"
  // a propósito: runJobExecution solo ejecuta jobs pending y él mismo los pasa
  // a "running" (evita doble ejecución).
  await updateJob(jobId, {
    module: "sql",
    sourceRef: sourceId,
    detail: `${trigger === "manual" ? "Manual run" : "Scheduled run"} de "${effective.name}" — fuente SQL ${sourceId}`,
  });
  appendRun(effective.id, placeholder);

  logger.info(
    { id: effective.id, name: effective.name, sourceId, trigger },
    "Running scheduled SQL export",
  );

  try {
    const job: JobProgress = { ...created, module: "sql", sourceRef: sourceId };
    try {
      await runJobExecution(job);
    } catch {
      // runJobExecution ya escribió el estado terminal en el archivo del job
      // (completeJob); el error se lee de ahí al armar la entrada final.
    }

    const finished = await getJob(jobId);
    const exportFailed = readExportStatus(finished?.result) === "failed";
    const ok = finished?.status === "completed" && !exportFailed;
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    const errorMessage = ok ? undefined : finished?.error ?? "SQL export failed";

    const finalRun = buildFinalRun(
      startedAt,
      finishedAt,
      trigger,
      ok ? "success" : "failed",
      jobId,
      errorMessage,
    );
    appendRun(effective.id, finalRun);

    if (ok) {
      logger.info(
        { id: effective.id, name: effective.name, sourceId, status: "success", durationMs, jobId, trigger },
        "SQL schedule run finished",
      );
    } else {
      logger.error(
        { id: effective.id, name: effective.name, sourceId, status: "failed", durationMs, jobId, trigger, err: errorMessage },
        "SQL schedule run failed",
      );
    }

    const result: ScheduleRunResult = { success: ok, jobId, trigger };
    if (errorMessage !== undefined) {
      result.errorMessage = errorMessage;
    }
    return result;
  } finally {
    clearCurrentJob(effective.id);
    // A18: acotar el crecimiento de .jobs/ al final de cada run.
    void cleanupOldJobs().catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cleanupOldJobs failed");
    });
  }
}

/**
 * Ejecuta un export programado o manual de Appwrite.
 * Maneja todo el ciclo de vida: creación del job, exportación, registro en historial y limpieza.
 *
 * @param schedule - Configuración del schedule a ejecutar con sus parámetros
 * @param trigger - Tipo de trigger que inicia la ejecución (por defecto "scheduled")
 * @param options - Opciones adicionales como jobId pre-asignado
 * @returns Resultado de la ejecución con información del job y resumen de la exportación
 */
export async function runScheduledExport(
  schedule: Schedule,
  trigger: ScheduleRunTrigger = "scheduled",
  options: RunOptions = {},
): Promise<ScheduleRunResult> {
  // Re-read the schedule in case it was edited between trigger and execution.
  const current = getSchedule(schedule.id);
  const effective: Schedule = current ?? schedule;

  // TRINITY Fase 4: dispatch por kind. kind "sql" va a la ruta SQL (un job
  // por tick con sourceRef + module "sql"); se chequea ANTES del modo multi
  // porque un schedule sql podría traer projectIds (se ignoran).
  if (isSqlSchedule(effective)) {
    return runSqlScheduledExport(effective, trigger);
  }

  // TRINITY Fase 2: modo multi-proyecto SOLO para destino "source" con
  // projectIds no vacío; cualquier otro caso sigue la ruta legacy intacta.
  if (isMultiProjectSchedule(effective)) {
    return runMultiProjectExport(effective, trigger, options);
  }

  const startedAt = new Date();
  const jobId = options.preAllocatedJobId ?? (await createJobId("export"));
  const placeholder = buildPlaceholderRun(startedAt, trigger, jobId);

  // Register the running job so the panel can subscribe to live progress.
  setCurrentJob(effective.id, jobId);

  // If the caller didn't pre-allocate, write the placeholder + create the job file ourselves.
  if (options.preAllocatedJobId === undefined) {
    await createJob(jobId, "export");
    // Mark the job as "running" from the start so any concurrent SSE subscriber
    // (e.g., the schedule card observing live progress) doesn't see "pending"
    // and start its own duplicate export.
    await updateJob(jobId, {
      status: "running",
      module: effective.module,
      detail: `${trigger === "manual" ? "Manual run" : "Scheduled run"} de "${effective.name}"`,
    });
    appendRun(effective.id, placeholder);
  }

  logger.info(
    {
      id: effective.id,
      name: effective.name,
      module: effective.module,
      jobId,
      target: effective.target,
      trigger,
    },
    "Running scheduled export",
  );

  try {
    const config = resolveConfig(effective.target);
    const services = createAppwriteServices(config);
    const selection: ExportSelection = parseExportSelection(effective.module);

    const summary = await exportBackup({
      selection,
      config,
      services,
      jobId,
    });

    const finishedAt = new Date();

    // C1-consumidor: si algún módulo falló, el export NO es un éxito
    // (contrato FIX-A: summary.status === "failed"). El job y el run se
    // marcan failed; el summary se conserva para diagnóstico.
    if (readExportStatus(summary) === "failed") {
      const errorMessage = "Export failed: one or more modules failed";
      await completeJob(jobId, summary, errorMessage);

      const failedRun = buildFinalRun(startedAt, finishedAt, trigger, "failed", jobId, errorMessage);
      appendRun(effective.id, failedRun);

      logger.error(
        {
          id: effective.id,
          name: effective.name,
          jobId,
          trigger,
          warnings: summary.warnings.length,
          durationMs: failedRun.durationMs,
        },
        "Schedule run finished with failed modules",
      );

      return {
        success: false,
        jobId,
        trigger,
        errorMessage,
        summary,
      };
    }

    await completeJob(jobId, summary);

    const finalRun = buildFinalRun(startedAt, finishedAt, trigger, "success", jobId);
    appendRun(effective.id, finalRun);

    logger.info(
      { id: effective.id, name: effective.name, status: "success", durationMs: finalRun.durationMs, jobId, trigger },
      "Schedule run finished",
    );

    return {
      success: true,
      jobId,
      trigger,
      summary,
    };
  } catch (err) {
    const finishedAt = new Date();
    const errorMessage = err instanceof Error ? err.message : String(err);

    await completeJob(jobId, undefined, errorMessage).catch(() => {});

    const failedRun = buildFinalRun(startedAt, finishedAt, trigger, "failed", jobId, errorMessage);
    appendRun(effective.id, failedRun);

    logger.error(
      { id: effective.id, name: effective.name, jobId, trigger, err: errorMessage, durationMs: failedRun.durationMs },
      "Schedule run failed",
    );

    return {
      success: false,
      jobId,
      trigger,
      errorMessage,
    };
  } finally {
    clearCurrentJob(effective.id);
    // A18: acotar el crecimiento de .jobs/ al final de cada run.
    void cleanupOldJobs().catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cleanupOldJobs failed");
    });
  }
}
