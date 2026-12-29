/**
 * Orquestador del export batch multi-proyecto (Fase 1 TRINITY).
 *
 * Ejecuta los jobs hijos (uno por proyecto) con un semáforo de concurrencia
 * (`EXPORT_CONCURRENCY`, default 2, clamp 1..4) para no reventar los rate
 * limits de Appwrite. Un hijo que falla NO detiene al resto: su fila queda
 * registrada con el error y el batch termina en "partial".
 *
 * Estado compartido = DISCO: el progreso del job padre se persiste vía
 * progress-store (updateJob/completeJob), igual que cualquier otro job, por
 * lo que cualquier instancia del proceso puede observarlo.
 */

import { z } from "zod";

import { completeJob, getJob, updateJob, type JobProgress } from "../import/progress-store";
import { runJobExecution } from "../jobs/job-streamer";
import { logger } from "../utils/logger";

/** Estado global del batch: todos OK, algunos fallaron o todos fallaron. */
export type BatchStatus = "complete" | "partial" | "failed";

/** Resultado de un hijo dentro del resumen del padre. */
export type BatchChildResult = {
  projectId: string;
  jobId: string;
  backupId?: string | undefined;
  status?: BatchStatus | undefined;
  error?: string | undefined;
};

/** Resultado persistido en el job padre al terminar el batch. */
export type BatchResult = {
  status: BatchStatus;
  results: BatchChildResult[];
};

/**
 * Concurrencia de export: env `EXPORT_CONCURRENCY`, coerce number, default 2,
 * clamp 1..4. Un valor no numérico cae al default (2) con un warn, nunca
 * rompe el batch.
 */
const concurrencySchema = z.preprocess(
  (value) => (value === undefined || value === "" ? undefined : value),
  z.coerce.number().default(2).transform((value) => Math.min(4, Math.max(1, Math.trunc(value)))),
);

function resolveExportConcurrency(): number {
  const parsed = concurrencySchema.safeParse(process.env.EXPORT_CONCURRENCY);
  if (!parsed.success) {
    logger.warn("EXPORT_CONCURRENCY inválido; usando el default 2");
    return 2;
  }
  return parsed.data;
}

/**
 * Narrowing defensivo del result de un hijo desde `unknown` (mismo estilo
 * que readExportStatus en job-streamer): el result lo escribe el
 * orquestador de export y puede tener forma vieja o inesperada.
 */
function readChildResult(result: unknown): { backupId?: string | undefined; status?: BatchStatus | undefined } {
  if (typeof result !== "object" || result === null) return {};
  const obj = result as { backupId?: unknown; status?: unknown };
  const backupId = typeof obj.backupId === "string" ? obj.backupId : undefined;
  const status = obj.status === "complete" || obj.status === "partial" || obj.status === "failed" ? obj.status : undefined;
  return { backupId, status };
}

function buildChildResult(projectId: string, jobId: string, finished: JobProgress | undefined): BatchChildResult {
  const entry: BatchChildResult = { projectId, jobId };

  if (finished?.status === "failed") {
    entry.status = "failed";
    if (typeof finished.error === "string" && finished.error.length > 0) {
      entry.error = finished.error;
    }
    return entry;
  }

  const { backupId, status } = readChildResult(finished?.result);
  if (backupId !== undefined) {
    entry.backupId = backupId;
  }
  entry.status = status ?? "complete";
  return entry;
}

/**
 * Ejecuta el batch: corre cada hijo (con semáforo de concurrencia), actualiza
 * el progreso del job padre tras CADA hijo y completa el padre con el
 * resumen global.
 *
 * Fire-and-forget desde la ruta: quien llama debe capturar el reject
 * (runBatchExport en sí no lanza salvo error de infraestructura del store).
 *
 * @param input - Job padre y jobs hijos (cada uno con `projectRef`).
 */
export async function runBatchExport(input: { batchJobId: string; children: JobProgress[] }): Promise<void> {
  const { batchJobId, children } = input;
  const total = children.length;

  if (total === 0) {
    await completeJob(batchJobId, undefined, "El batch no tiene proyectos para exportar");
    return;
  }

  const concurrency = resolveExportConcurrency();
  const results: BatchChildResult[] = [];
  let done = 0;
  let nextIndex = 0;

  const runChild = async (child: JobProgress): Promise<void> => {
    const projectId = child.projectRef ?? child.jobId;
    logger.info({ projectId, jobId: child.jobId }, "Batch child started");

    try {
      await runJobExecution(child);
      logger.info({ projectId, jobId: child.jobId }, "Batch child finished");
    } catch (err) {
      // Un hijo que falla NO detiene el batch: se registra y se sigue.
      logger.error(
        { projectId, jobId: child.jobId, err: err instanceof Error ? err.message : String(err) },
        "Batch child failed",
      );
    }

    // El hijo ya escribió su estado terminal (completeJob dentro de
    // runJobExecution); se lee de disco para armar el resumen del padre.
    const finished = await getJob(child.jobId);
    results.push(buildChildResult(projectId, child.jobId, finished));

    done += 1;
    try {
      await updateJob(batchJobId, {
        percent: Math.round((done / total) * 100),
        detail: `${done} de ${total} proyectos completados`,
      });
    } catch (err) {
      logger.warn(
        { batchJobId, err: err instanceof Error ? err.message : String(err) },
        "Batch parent progress update failed",
      );
    }
  };

  // Semáforo: un pool de `concurrency` workers que van tomando hijos de la
  // cola. Nunca hay más de `concurrency` runJobExecution en vuelo.
  const workerCount = Math.min(concurrency, total);
  const workers: Promise<void>[] = [];
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(
      (async () => {
        while (nextIndex < children.length) {
          const child = children[nextIndex];
          nextIndex += 1;
          if (child === undefined) continue;
          await runChild(child);
        }
      })(),
    );
  }
  await Promise.all(workers);

  // Un hijo "partial" (módulos fallidos dentro de su export) tampoco cuenta
  // como éxito global: el batch refleja el PEOR estado entre sus hijos.
  const notOkCount = results.filter((result) => result.status !== "complete" || result.error !== undefined).length;
  let status: BatchStatus;
  if (notOkCount === 0) {
    status = "complete";
  } else if (notOkCount === total) {
    status = "failed";
  } else {
    status = "partial";
  }

  await completeJob(batchJobId, { status, results } satisfies BatchResult);
  logger.info({ batchJobId, status, total, notOkCount }, "Batch export finished");
}