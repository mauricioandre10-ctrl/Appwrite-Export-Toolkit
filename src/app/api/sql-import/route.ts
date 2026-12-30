import { readFile } from "node:fs/promises";
import path from "node:path";

import { NextResponse } from "next/server";
import { z } from "zod";

import { guardApiRequest } from "@/server/api/guard";
import { resolveBackupDir } from "@/server/appwrite/config";
import { isSafeBackupId } from "@/server/backup/paths";
import { resolveManagedBackupPath } from "@/server/backups/catalog";
import { createJob, createJobId, updateJob } from "@/server/import/progress-store";
import { startJobExecution } from "@/server/jobs/job-streamer";
import { isManifest } from "@/server/manifest/manifest-shape";
import { getSqlSource, SqlConfigError } from "@/server/sql/registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Directorio de backups por defecto (mismo default que la config Appwrite). */
const DEFAULT_BACKUP_OUTPUT_DIR = "/data/backups";

/** web-B3: el body se valida con Zod en el borde (400 estático si es inválido). */
const sqlImportSchema = z.object({
  backupId: z.string().min(1),
  targetSourceId: z.string().min(1).optional(),
  policy: z.enum(["skip", "replace"]).optional(),
});

/**
 * Lanza la restauración de un backup SQL (TRINITY Fase 3).
 *
 * Crea un job type "import" con `result: backupId` y `sourceRef:
 * targetSourceId` (la fuente destino; por defecto la de origen según el
 * manifest) y dispara su ejecución fire-and-forget (mismo patrón A4 que POST
 * /api/import). El job pasa por `runSqlImportExecution` (job-streamer), que
 * valida el backup de forma fail-closed ANTES de restaurar y aplica la
 * política de conflicto (`skip` default | `replace`).
 *
 * @param request - Body JSON `{ backupId: string, targetSourceId?: string, policy?: "skip" | "replace" }`.
 * @returns JSON `{ jobId: string }` y status 200.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 400 - Body inválido, backupId inseguro, manifest inválido/no SQL o fuente destino desconocida.
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 404 - El backup no existe en el directorio de salida.
 * @error 429 - La sesión excedió el rate limit de requests.
 * @error 503 - La configuración de fuentes SQL (envs SQL_NN_*) es inválida.
 *
 * @remarks El chequeo cross-engine (tipo del backup vs tipo de la fuente) lo
 *   aplica el importador: un destino de otro tipo falla el job con un error
 *   claro en vez de rechazar en el borde (el backup ya validado por checksums
 *   es la entrada confiable del flujo).
 */
export async function POST(request: Request) {
  const guard = await guardApiRequest(request, { route: "POST /api/sql-import", requireCsrf: true });
  if (!guard.ok) return guard.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const parsed = sqlImportSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const { backupId, policy } = parsed.data;

  if (!isSafeBackupId(backupId)) {
    return NextResponse.json({ error: "invalid backupId format" }, { status: 400 });
  }

  // ── Manifest del backup: existencia + forma + kind ─────────────────────
  const outputDir = resolveBackupDir(process.env.BACKUP_OUTPUT_DIR || DEFAULT_BACKUP_OUTPUT_DIR);
  const backupRoot = resolveManagedBackupPath(outputDir, backupId);

  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(path.join(backupRoot, "manifest.json"), "utf8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return NextResponse.json({ error: "Backup no encontrado" }, { status: 404 });
    }
    return NextResponse.json({ error: "manifest.json inválido" }, { status: 400 });
  }

  if (!isManifest(manifest)) {
    return NextResponse.json({ error: "manifest.json inválido" }, { status: 400 });
  }

  if (manifest.kind !== "sql") {
    return NextResponse.json({ error: "El backup no es un backup SQL" }, { status: 400 });
  }

  // ── Fuente destino (explícita o la de origen según el manifest) ────────
  const requestedTargetId = parsed.data.targetSourceId ?? manifest.projectId;
  const targetCheck = resolveTargetSource(requestedTargetId);
  if (!targetCheck.ok) {
    return NextResponse.json(
      { error: targetCheck.body.error, ...(targetCheck.body.issues !== undefined ? { issues: targetCheck.body.issues } : {}) },
      { status: targetCheck.status },
    );
  }
  const targetSourceId = requestedTargetId;

  const jobId = await createJobId("import");
  const created = await createJob(jobId, "import");
  await updateJob(jobId, {
    module: "sql",
    result: backupId,
    sourceRef: targetSourceId,
    ...(policy !== undefined ? { policy } : {}),
  });

  // A4: crear y ejecutar son pasos separados. Se dispara la ejecución
  // server-side (fire-and-forget); el SSE del cliente solo observa.
  startJobExecution({
    ...created,
    module: "sql",
    result: backupId,
    sourceRef: targetSourceId,
    ...(policy !== undefined ? { policy } : {}),
  });

  return NextResponse.json({ jobId });
}

type TargetCheck = { ok: true } | { ok: false; status: 400 | 503; body: { error: string; issues?: string[] } };

/** Valida que la fuente destino exista en el registro SQL (503 si la config está rota). */
function resolveTargetSource(sourceId: string): TargetCheck {
  try {
    const source = getSqlSource(sourceId);
    if (source === null) {
      return { ok: false, status: 400, body: { error: `Fuente SQL desconocida: ${sourceId}` } };
    }
    return { ok: true };
  } catch (err) {
    if (err instanceof SqlConfigError) {
      return { ok: false, status: 503, body: { error: "Configuración de fuentes SQL inválida", issues: err.issues } };
    }
    throw err;
  }
}