import { NextResponse } from "next/server";
import { z } from "zod";

import { guardApiRequest } from "@/server/api/guard";
import { createJob, createJobId, updateJob, type JobProgress } from "@/server/import/progress-store";
import { runBatchExport } from "@/server/projects/batch";
import { validateKnownIds } from "@/server/api/validate-ids";
import { getProjects } from "@/server/projects/registry";
import { logApiRejection } from "@/server/utils/api-rejection";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Tope alineado con el máximo de grupos numerados del registry (PROJECT_01..24). */
const MAX_BATCH_PROJECTS = 24;

/** web-B3: el body se valida con Zod en el borde (400 estático si es inválido). */
const batchExportSchema = z.object({
  projectIds: z.array(z.string().min(1)).min(1).max(MAX_BATCH_PROJECTS),
  module: z.enum(["all", "auth", "databases", "storage"]).optional(),
});

/**
 * Lanza un export batch multi-proyecto (TRINITY Fase 1).
 *
 * Crea un job padre (`module: "batch"`) + un job hijo por proyecto y dispara
 * la orquestación fire-and-forget (mismo patrón A4 que POST /api/export):
 * la ejecución server-side corre en background con semáforo de concurrencia
 * (`EXPORT_CONCURRENCY`, default 2) y el cliente observa el progreso de cada
 * job vía /api/jobs/{jobId}.
 *
 * @param request - Body JSON `{ projectIds: string[], module?: string }`.
 * @returns JSON `{ batchJobId, jobs: [{ jobId, projectId, name }] }`.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - Body inválido o algún `projectId` desconocido en el registry.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request) {
  const guard = await guardApiRequest(request, { route: "POST /api/export/batch", requireCsrf: true });
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = batchExportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  // Validación contra el registro vía el validador genérico compartido
  // (dedupe + 400 por id desconocido; 503 con issues si la config está rota —
  // mismo criterio que GET /api/projects).
  const validation = validateKnownIds({
    raw: parsed.data.projectIds,
    listKnown: () => getProjects().map((project) => project.id),
    configErrorMessage: "Configuración de proyectos inválida",
    unknownErrorMessage: (id) => `Proyecto desconocido: ${id}`,
  });
  if (!validation.ok) {
    logApiRejection("POST /api/export/batch", validation.status);
    return NextResponse.json(validation.body, { status: validation.status });
  }
  // zod (min 1) garantiza que el arreglo viene: ids nunca es undefined acá.
  const projectIds = validation.ids ?? [];

  // El registro ya quedó validado: esta lectura no lanza. Se usa para los nombres.
  const projects = getProjects();

  const total = projectIds.length;
  const batchJobId = await createJobId("export");
  await createJob(batchJobId, "export");
  await updateJob(batchJobId, {
    module: "batch",
    phase: "batch",
    detail: `0 de ${total} proyectos completados`,
  });

  const moduleName = parsed.data.module ?? "all";
  const children: JobProgress[] = [];
  const jobs: { jobId: string; projectId: string; name: string }[] = [];

  for (const id of projectIds) {
    const jobId = await createJobId("export");
    const created = await createJob(jobId, "export");
    await updateJob(jobId, { module: moduleName, projectRef: id });
    const profile = projects.find((project) => project.id === id);
    children.push({ ...created, module: moduleName, projectRef: id });
    jobs.push({ jobId, projectId: id, name: profile?.name ?? id });
  }

  // A4 (igual que POST /api/export): crear y ejecutar son pasos separados.
  // Aquí se dispara la orquestación server-side (fire-and-forget); el
  // cliente solo observa el progreso de cada job.
  void runBatchExport({ batchJobId, children }).catch((err) => {
    logger.error(
      { batchJobId, err: err instanceof Error ? err.message : String(err) },
      "Batch export orchestration failed",
    );
  });

  return NextResponse.json({ batchJobId, jobs });
}