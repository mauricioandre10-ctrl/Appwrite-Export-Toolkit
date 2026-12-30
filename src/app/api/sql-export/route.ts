import { NextResponse } from "next/server";
import { z } from "zod";

import { guardApiRequest } from "@/server/api/guard";
import { createJob, createJobId, updateJob, type JobProgress } from "@/server/import/progress-store";
import { runBatchExport } from "@/server/projects/batch";
import { validateKnownIds } from "@/server/api/validate-ids";
import { getSqlSources } from "@/server/sql/registry";
import { logApiRejection } from "@/server/utils/api-rejection";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tope alineado con el máximo de grupos numerados del registry SQL (SQL_01..24). */
const MAX_BATCH_SOURCES = 24;

/** web-B3: el body se valida con Zod en el borde (400 estático si es inválido). */
const sqlExportSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1).max(MAX_BATCH_SOURCES),
});

/**
 * Lanza un export batch multi-fuente SQL (TRINITY Fase 3).
 *
 * Crea un job padre (`module: "sql-batch"`) + un job hijo por fuente (cada
 * hijo lleva `sourceRef`, que redirige el dispatch de runJobExecution a la
 * ruta SQL) y dispara la orquestación fire-and-forget reutilizando
 * `runBatchExport` de projects/batch.ts SIN modificarlo (semáforo de
 * concurrencia `EXPORT_CONCURRENCY`, progreso del padre en disco). La
 * ejecución de cada hijo pasa por `runSqlExportExecution` (job-streamer).
 *
 * @param request - Body JSON `{ sourceIds: string[] }` (1..24, se deduplican).
 * @returns JSON `{ batchJobId, jobs: [{ jobId, sourceId, name }] }`.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - Body inválido o algún `sourceId` desconocido en el registry SQL.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 429 - La sesión excedió el rate limit de requests.
 * @error 503 - La configuración de fuentes SQL (envs SQL_NN_*) es inválida.
 */
export async function POST(request: Request) {
  const guard = await guardApiRequest(request, { route: "POST /api/sql-export", requireCsrf: true });
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = sqlExportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Validación contra el registro SQL vía el validador genérico compartido
  // (dedupe + 400 por id desconocido + 503 si la config está rota).
  const validation = validateKnownIds({
    raw: parsed.data.sourceIds,
    listKnown: () => getSqlSources().map((source) => source.id),
    configErrorMessage: "Configuración de fuentes SQL inválida",
    unknownErrorMessage: (id) => `Proyecto desconocido: ${id}`,
  });
  if (!validation.ok) {
    logApiRejection("POST /api/sql-export", validation.status);
    return NextResponse.json(validation.body, { status: validation.status });
  }
  // zod (min 1) garantiza que el arreglo viene: ids nunca es undefined acá.
  const sourceIds = validation.ids ?? [];

  // Una sola lectura del registro para resolver los nombres de las cards.
  // (validateSqlSourceIds ya garantizó que la config es válida.)
  const sources = getSqlSources();

  const total = sourceIds.length;
  const batchJobId = await createJobId("export");
  await createJob(batchJobId, "export");
  await updateJob(batchJobId, {
    module: "sql-batch",
    phase: "batch",
    detail: `0 de ${total} proyectos completados`,
  });

  const children: JobProgress[] = [];
  const jobs: { jobId: string; sourceId: string; name: string }[] = [];

  for (const id of sourceIds) {
    const jobId = await createJobId("export");
    const created = await createJob(jobId, "export");
    // module "sql" + sourceRef: el dispatch de runJobExecution va a la ruta
    // SQL. Si sourceRef se perdiera, el fallback Appwrite fallaría con
    // "módulo inválido" (fail-closed) en vez de exportar el proyecto equivocado.
    await updateJob(jobId, { module: "sql", sourceRef: id });
    const profile = sources.find((source) => source.id === id);
    children.push({ ...created, module: "sql", sourceRef: id });
    jobs.push({ jobId, sourceId: id, name: profile?.name ?? id });
  }

  // A4 (igual que POST /api/export/batch): crear y ejecutar son pasos
  // separados. Se dispara la orquestación server-side (fire-and-forget); el
  // cliente solo observa el progreso de cada job vía /api/jobs/{jobId}.
  void runBatchExport({ batchJobId, children }).catch((err) => {
    logger.error(
      { batchJobId, err: err instanceof Error ? err.message : String(err) },
      "Batch SQL export orchestration failed",
    );
  });

  return NextResponse.json({ batchJobId, jobs });
}