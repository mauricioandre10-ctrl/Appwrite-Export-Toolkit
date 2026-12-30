/**
 * Ejecución de un export SQL completo (TRINITY Fase 3).
 *
 * Orquesta el pipeline reutilizando las piezas del backup Appwrite:
 * `createBackupId` + `resolveBackupRoot` (el id de la fuente se pasa como
 * "projectId" y el módulo como "all"; el manifest `kind: "sql"` lo diferencia),
 * `BackupWriter`, el `SqlExporter` del motor, `collectFileChecksums` y
 * `createInitialManifest`/`finalizeManifest`.
 *
 * Layout del backup SQL:
 * ```
 * manifest.json                          (kind: "sql", sin checksum propio)
 * sql/<database>/schema.json             [{ table, ddl, columns, primaryKey?, schema? }]
 * sql/<database>/views.json              (solo sqlite; info, no datos)
 * sql/<database>/meta.json               { exportedAt, counts: { tables, rows } }
 * sql/<database>/tables/<table>.ndjson   una fila JSON por línea
 * logs/export.log                        (mismo logger que el export Appwrite)
 * ```
 *
 * Decisión: la retención (`pruneRetainedBackups`) NO se aplica a los exports
 * SQL en esta fase: los ids de registro SQL (01..24) colisionan con los de
 * proyectos Appwrite y la agrupación por projectId mezclaría ambos backups en
 * el mismo grupo de retención. Los backups SQL se podan manualmente por ahora
 * (documentado en el informe de la fase).
 */

import path from "node:path";

import { resolveBackupDir } from "../appwrite/config";
import { ExportJobLogger } from "../backup/export-job-logger";
import { BackupWriter } from "../backup/backup-writer";
import { collectFileChecksums } from "../backup/checksum-service";
import { createBackupId, resolveBackupRoot } from "../backup/paths";
import { updateJob } from "../import/progress-store";
import { createInitialManifest, finalizeManifest } from "../manifest/manifest-service";
import { logger } from "../utils/logger";
import type { BackupManifest } from "../types/backup";
import { getSqlExporter } from "./exporters";
import type { SqlExportSummary } from "./exporters/types";
import type { SqlSourceProfile } from "./types";

/** Resultado persistido en el job al terminar un export SQL. */
export type SqlBackupExportResult = {
  backupId: string;
  backupRoot: string;
  status: "complete" | "partial" | "failed";
  kind: "sql";
  counts: { databases: number; tables: number; rows: number };
  warnings: string[];
  manifestPath: string;
};

/** Directorio de backups por defecto (mismo default que la config Appwrite). */
const DEFAULT_BACKUP_OUTPUT_DIR = "/data/backups";

/** Versión de formato por defecto (mismo default que BACKUP_FORMAT_VERSION). */
const DEFAULT_FORMAT_VERSION = "1.0.0";

/**
 * Ejecuta el export SQL de una fuente completa: snapshot/export vía el
 * exporter del motor, manifest `kind: "sql"` y checksums SHA-256 de TODO
 * archivo salvo `manifest.json`.
 *
 * Los errores duros (fuente inalcanzable, fallo de escritura) se LANZAN: el
 * job-streamer los traduce a `completeJob(failed)`. Los errores parciales
 * (una tabla/BD que falla) llegan como `warnings` + `status: "partial"`.
 *
 * @param input.source - Perfil de la fuente del registro SQL (con credenciales).
 * @param input.jobId - Job que observa el progreso (opcional).
 */
export async function executeSqlExport(input: { source: SqlSourceProfile; jobId?: string }): Promise<SqlBackupExportResult> {
  const { source } = input;
  const outputDir = resolveBackupDir(process.env.BACKUP_OUTPUT_DIR || DEFAULT_BACKUP_OUTPUT_DIR);
  const backupId = createBackupId(source.id, new Date(), "all");
  const backupRoot = resolveBackupRoot(outputDir, backupId);
  const writer = new BackupWriter(backupRoot);
  const jobLogger = new ExportJobLogger(backupRoot);

  await writer.ensureDir();
  await writer.ensureDir("sql");
  await jobLogger.info("SQL export started", { backupId, sourceId: source.id, type: source.type });
  // NUNCA se loguea la password: solo host/puerto (o path) y la longitud.
  logger.info(
    {
      backupId,
      jobId: input.jobId,
      sourceId: source.id,
      type: source.type,
      ...(source.type === "sqlite" ? { path: source.path } : { host: source.host, port: source.port, passwordLength: source.password.length }),
    },
    "SQL export started",
  );

  if (input.jobId !== undefined) {
    await updateJob(input.jobId, { status: "running", phase: "initializing", module: "", percent: 0 });
  }

  const exporter = getSqlExporter(source.type);
  const summary: SqlExportSummary = await exporter.export({
    profile: source,
    writer,
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
    onProgress: (percent, phase, module) => {
      if (input.jobId === undefined) return;
      void updateJob(input.jobId, { status: "running", phase, module, percent }).catch((err: unknown) => {
        logger.warn({ jobId: input.jobId, err: err instanceof Error ? err.message : String(err) }, "SQL export: fallo al actualizar progreso");
      });
    },
  });

  if (input.jobId !== undefined) {
    await updateJob(input.jobId, { status: "running", phase: "checksums", module: "", percent: 95 });
  }

  const manifest = createInitialManifest({
    formatVersion: process.env.BACKUP_FORMAT_VERSION || DEFAULT_FORMAT_VERSION,
    endpoint: sqlEndpoint(source),
    projectId: source.id,
    projectName: source.name,
    kind: "sql",
  });
  manifest.modules = ["sql"];
  manifest.restoreOrder = ["sql"];
  manifest.counts = { databases: summary.databases, tables: summary.tables, rows: summary.rows };
  manifest.warnings = summary.warnings;
  manifest.moduleStatus = { sql: summary.status };

  // El log del job se escribe ANTES de los checksums: logs/export.log es un
  // archivo del backup y debe quedar cubierto por manifest.checksums (cualquier
  // escritura posterior invalidaría la validación del backup entero).
  await jobLogger.info("SQL export finishing", {
    backupId,
    status: summary.status,
    counts: manifest.counts,
    warnings: summary.warnings.length,
  });

  manifest.checksums = await collectFileChecksums(backupRoot);
  finalizeManifest(manifest);
  const manifestPath = await writer.writeJson("manifest.json", manifest);

  logger.info(
    { backupId, sourceId: source.id, status: summary.status, counts: manifest.counts, warnings: summary.warnings.length },
    "SQL export finished",
  );

  return {
    backupId,
    backupRoot,
    status: summary.status,
    kind: "sql",
    counts: { databases: summary.databases, tables: summary.tables, rows: summary.rows },
    warnings: summary.warnings,
    manifestPath: path.relative(process.cwd(), manifestPath),
  };
}

/**
 * Endpoint del manifest SQL (contrato fijo):
 * `mysql://host:port` | `postgres://host:port` | `sqlite:<path>`.
 */
export function sqlEndpoint(source: SqlSourceProfile): string {
  if (source.type === "sqlite") {
    return `sqlite:${source.path}`;
  }
  return `${source.type}://${source.host}:${source.port}`;
}

/** Type guard reutilizable por el import para validar manifests SQL. */
export function isSqlManifest(manifest: BackupManifest): manifest is BackupManifest & { kind: "sql" } {
  return manifest.kind === "sql";
}