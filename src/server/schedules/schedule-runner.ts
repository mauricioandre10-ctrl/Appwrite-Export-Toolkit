import { createAppwriteServices } from "../appwrite/client";
import { loadAppwriteConfig, loadTargetConfig } from "../appwrite/config";
import {
  exportBackup,
  parseExportSelection,
  type BackupExportSummary,
  type ExportSelection,
} from "../exporters/export-orchestrator";
import { cleanupOldJobs, completeJob, createJob, createJobId, updateJob } from "../import/progress-store";
import { logger } from "../utils/logger";
import { clearCurrentJob, setCurrentJob } from "./running-jobs";
import { appendRun, getSchedule } from "./storage";
import type { Schedule, ScheduleRun, ScheduleRunTrigger } from "./types";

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
   */
  preAllocatedJobId?: string;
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
