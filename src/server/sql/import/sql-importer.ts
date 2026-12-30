/**
 * Importador (restore) de backups SQL (TRINITY Fase 3).
 *
 * Restaura un backup `kind: "sql"` en una fuente del registro SQL:
 * 1. Validación fail-closed (`validateSqlBackup`) ANTES de tocar el destino:
 *    manifest kind=sql + layout sql/ + checksums en ambas direcciones. Si
 *    falla → `status: "failed"` con `validationErrors` (mismo patrón que
 *    import-orchestrator de Appwrite).
 * 2. Destino: la fuente indicada o la de origen según el manifest
 *    (`projectId`). CROSS-ENGINE NO SOPORTADO: el esquema del endpoint del
 *    manifest (`mysql://…`, `postgres://…`, `sqlite:…`) debe coincidir con el
 *    tipo de la fuente destino; si no, error claro y fail-closed.
 * 3. Crea la BD si falta (mysql: `CREATE DATABASE IF NOT EXISTS`; pg:
 *    `CREATE DATABASE` si no existe; sqlite: el PATH se abre/crea solo) y las
 *    tablas con el DDL del schema.json (`CREATE TABLE IF NOT EXISTS`).
 * 4. Inserta por lotes (1000 filas, reducido si el ancho de la tabla se acerca
 *    a los límites de parámetros del motor) decodificando `$binary`/fechas
 *    según los tipos de columna (ver ../decode).
 *
 * Políticas de conflicto:
 * - `skip` (default): `INSERT IGNORE` (mysql) / `ON CONFLICT DO NOTHING` (pg) /
 *   `INSERT OR IGNORE` (sqlite). No duplica ni pisa datos existentes; re-ejecutar
 *    el restore es idempotente.
 * - `replace`: `REPLACE INTO` (mysql) / `INSERT … ON CONFLICT (pk) DO UPDATE`
 *   (pg) / `INSERT OR REPLACE` (sqlite). EN PG REQUIERE PRIMARY KEY: una tabla
 *   sin PK degrada a `skip` con un warning (limitación documentada).
 *
 * Las VISTAS de un backup sqlite NO se restauran (quedan como información en
 * `views.json`); se avisa con un warning.
 *
 * Limitaciones documentadas (ver informe de la fase):
 * - Fechas naive (DATETIME mysql, timestamp/date pg) codificadas ISO en UTC:
 *   exacto en servidores UTC; desplazadas por el offset en otras timezones.
 * - FOREIGN KEY de pg no se exportan ni restauran (orden de referencias no
 *   garantizado).
 * - `INSERT IGNORE` de mysql degrada también errores de truncado a warnings:
 *   una fila demasiado larga puede insertarse truncada (edge case).
 */

import { mkdirSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";

import { createPool, type PoolConnection, type ResultSetHeader } from "mysql2/promise";
import { Client } from "pg";
import { DatabaseSync } from "node:sqlite";

import { resolveBackupDir } from "../../appwrite/config";
import { resolveManagedBackupPath } from "../../backups/catalog";
import { isManifest } from "../../manifest/manifest-shape";
import { updateJob } from "../../import/progress-store";
import { validateSqlBackup } from "../backup-validator";
import { getSqlSource } from "../registry";
import { logger } from "../../utils/logger";
import { decodeSqlRow, type DecodedRow, type SqlColumnSpec, type SqlImportEngine } from "../decode";
import type { MysqlSourceProfile, PostgresSourceProfile, SqlSourceProfile, SqliteSourceProfile, SqlSourceType } from "../types";
import type { BackupManifest } from "../../types/backup";
import type { SqlSchemaTableEntry } from "../exporters/types";

/** Filas por lote de INSERT (se reduce si la tabla es muy ancha). */
const INSERT_BATCH_SIZE = 1000;

/** Límite de parámetros del protocolo MySQL/PostgreSQL por mensaje. */
const MAX_SQL_PARAMS = 65535;

/** Límite de variables por declaración en SQLite moderno (3.32+). */
const SQLITE_MAX_PARAMS = 32766;

/** Directorio de backups por defecto (mismo default que la config Appwrite). */
const DEFAULT_BACKUP_OUTPUT_DIR = "/data/backups";

/** Parámetros que mysql2 sabe bindear en un INSERT. */
type MysqlParam = string | number | bigint | boolean | null | Buffer | Uint8Array;

/** Parámetros que node:sqlite sabe bindear (SQLInputValue sin streams). */
type SqliteParam = null | number | bigint | string | Uint8Array;

/** Resultado completo de un import SQL. */
export type SqlImportResult = {
  backupId: string;
  targetSourceId: string;
  targetEngine: SqlSourceType;
  policy: "skip" | "replace";
  status: "complete" | "partial" | "failed";
  /** Filas insertadas o sobreescritas con éxito. */
  created: number;
  /** Filas ignoradas por conflicto (política skip). */
  skipped: number;
  errors: string[];
  warnings: string[];
  /** Errores de validación del backup (presente cuando la validación abortó la importación). */
  validationErrors?: string[];
  /** `true` si la validación del backup se omitió explícitamente vía `skipValidation`. */
  validationSkipped?: boolean;
  startedAt: string;
  finishedAt: string;
};

/** Input de {@link importSqlBackup}. */
export type SqlImportInput = {
  /** backupId (nombre de directorio dentro de BACKUP_OUTPUT_DIR). */
  backupId: string;
  /** Fuente destino; por defecto la de origen según el manifest (`projectId`). */
  targetSourceId?: string;
  /** Política de conflicto (default "skip"). */
  policy?: "skip" | "replace";
  /** Job que observa el progreso (opcional). */
  jobId?: string;
  /** Omisión EXPLÍCITA de la validación (solo casos documentados, como en Appwrite). */
  skipValidation?: boolean;
  onProgress?: (percent: number, phase: string, module: string) => void;
};

/** Contexto compartido de un restore por base de datos. */
type RestoreContext = {
  backupRoot: string;
  policy: "skip" | "replace";
  result: SqlImportResult;
  jobId?: string;
  onProgress?: (percent: number, phase: string, module: string) => void;
  databaseIndex: number;
  databaseTotal: number;
};

/**
 * Restaura un backup SQL en la fuente destino. No lanza por fallos de
 * restore: los acumula en `errors`/`warnings` y deriva `status`. Sí lanza
 * ante errores de infraestructura imprevistos (el job runner los traduce a
 * completeJob(failed)).
 */
export async function importSqlBackup(input: SqlImportInput): Promise<SqlImportResult> {
  const policy = input.policy ?? "skip";
  const outputDir = resolveBackupDir(process.env.BACKUP_OUTPUT_DIR || DEFAULT_BACKUP_OUTPUT_DIR);
  const backupRoot = resolveManagedBackupPath(outputDir, input.backupId);

  const result: SqlImportResult = {
    backupId: input.backupId,
    targetSourceId: "",
    targetEngine: "sqlite",
    policy,
    status: "complete",
    created: 0,
    skipped: 0,
    errors: [],
    warnings: [],
    startedAt: new Date().toISOString(),
    finishedAt: "",
  };

  logger.info({ backupId: input.backupId, policy }, "SQL import started");
  await reportProgress(input.jobId, input.onProgress, 0, "validating backup", "");

  // ── 1. Manifest ─────────────────────────────────────────────────────────
  const manifest = await readSqlManifest(backupRoot);
  if (manifest === null) {
    fail(result, "manifest.json ausente, ilegible o con forma inválida");
    return finish(result, input.jobId, input.onProgress);
  }
  if (manifest.kind !== "sql") {
    fail(result, `El backup no es un backup SQL (manifest.kind=${String(manifest.kind)})`);
    return finish(result, input.jobId, input.onProgress);
  }

  // ── 2. Validación fail-closed del backup ────────────────────────────────
  if (input.skipValidation) {
    result.validationSkipped = true;
    logger.warn({ backupId: input.backupId }, "SQL import: validación OMITIDA (skipValidation=true)");
  } else {
    const validation = await validateSqlBackup(backupRoot);
    if (!validation.ok) {
      result.validationErrors = validation.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) => (issue.path !== undefined ? `${issue.code}: ${issue.message} (${issue.path})` : `${issue.code}: ${issue.message}`));
      logger.error({ backupId: input.backupId, errorCount: result.validationErrors.length }, "SQL import abortado: validación fallida");
      await reportProgress(input.jobId, input.onProgress, 0, "validation failed", "");
      return finish(result, input.jobId, input.onProgress);
    }
  }

  // ── 3. Fuente destino + chequeo cross-engine ────────────────────────────
  const requestedTargetId = input.targetSourceId ?? manifest.projectId;
  const target = getSqlSource(requestedTargetId);
  if (target === null) {
    fail(result, `Fuente SQL «${requestedTargetId}» no encontrada en la configuración`);
    return finish(result, input.jobId, input.onProgress);
  }
  result.targetSourceId = target.id;
  result.targetEngine = target.type;

  const backupEngine = engineFromEndpoint(manifest.endpoint);
  if (backupEngine === null) {
    fail(result, `Endpoint del backup no reconocido en el manifest: ${manifest.endpoint}`);
    return finish(result, input.jobId, input.onProgress);
  }
  if (backupEngine !== target.type) {
    fail(
      result,
      `Cross-engine restore no soportado: el backup es de tipo "${backupEngine}" y la fuente destino "${target.id}" es "${target.type}". ` +
        `Restaurá el backup en una fuente del mismo tipo.`,
    );
    return finish(result, input.jobId, input.onProgress);
  }

  // ── 4. Layout sql/<database>/… ──────────────────────────────────────────
  const databases = await listBackupDatabases(backupRoot);
  if (databases === null) {
    fail(result, "El backup no trae el directorio sql/ con las bases de datos");
    return finish(result, input.jobId, input.onProgress);
  }
  if (databases.length === 0) {
    fail(result, "El backup SQL no contiene ninguna base de datos");
    return finish(result, input.jobId, input.onProgress);
  }
  if (target.type === "sqlite" && databases.length !== 1) {
    fail(
      result,
      `Una fuente SQLite apunta a un único archivo, pero el backup trae ${databases.length} bases de datos; ` +
        `restore multi-BD sobre sqlite no soportado.`,
    );
    return finish(result, input.jobId, input.onProgress);
  }

  // ── 5. Restore por base ─────────────────────────────────────────────────
  for (const [index, database] of databases.entries()) {
    const percent = 10 + Math.round((80 * index) / databases.length);
    await reportProgress(input.jobId, input.onProgress, percent, "restoring", database);
    logger.info({ backupId: input.backupId, database, target: target.id }, "SQL import: restaurando base");

    const context: RestoreContext = {
      backupRoot,
      policy,
      result,
      ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
      ...(input.onProgress !== undefined ? { onProgress: input.onProgress } : {}),
      databaseIndex: index,
      databaseTotal: databases.length,
    };

    try {
      await restoreDatabase(database, target, context);
    } catch (error) {
      result.errors.push(`Base "${database}": ${errorMessage(error)}`);
      logger.error({ backupId: input.backupId, database, err: errorMessage(error) }, "SQL import: fallo la base");
    }
  }

  return finish(result, input.jobId, input.onProgress);
}

async function finish(result: SqlImportResult, jobId: string | undefined, onProgress: SqlImportInput["onProgress"]): Promise<SqlImportResult> {
  result.finishedAt = new Date().toISOString();
  result.status =
    result.validationErrors !== undefined || result.errors.length > 0
      ? "failed"
      : result.warnings.length > 0
        ? "partial"
        : "complete";
  await reportProgress(jobId, onProgress, 100, "completed", "");
  logger.info(
    {
      backupId: result.backupId,
      status: result.status,
      created: result.created,
      skipped: result.skipped,
      errors: result.errors.length,
      warnings: result.warnings.length,
    },
    "SQL import finished",
  );
  return result;
}

function fail(result: SqlImportResult, message: string): void {
  result.errors.push(message);
}

async function reportProgress(
  jobId: string | undefined,
  onProgress: SqlImportInput["onProgress"],
  percent: number,
  phase: string,
  module: string,
): Promise<void> {
  if (jobId !== undefined) {
    await updateJob(jobId, { status: "running", phase, module, percent });
  }
  onProgress?.(percent, phase, module);
}

async function readSqlManifest(backupRoot: string): Promise<BackupManifest | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(backupRoot, "manifest.json"), "utf8"));
    if (!isManifest(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Motor declarado en el endpoint del manifest (`mysql://…` | `postgres://…` | `sqlite:…`). */
function engineFromEndpoint(endpoint: string): SqlSourceType | null {
  if (endpoint.startsWith("mysql://")) return "mysql";
  if (endpoint.startsWith("postgres://")) return "postgres";
  if (endpoint.startsWith("sqlite:")) return "sqlite";
  return null;
}

async function listBackupDatabases(backupRoot: string): Promise<string[] | null> {
  try {
    const entries = await readdir(path.join(backupRoot, "sql"), { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return null;
  }
}

async function restoreDatabase(database: string, target: SqlSourceProfile, context: RestoreContext): Promise<void> {
  if (target.type === "mysql") {
    await restoreMysqlDatabase(database, target, context);
    return;
  }
  if (target.type === "postgres") {
    await restorePostgresDatabase(database, target, context);
    return;
  }
  await restoreSqliteDatabase(database, target, context);
}

async function readSchemaJson(backupRoot: string, database: string): Promise<unknown[]> {
  const content = await readFile(path.join(backupRoot, "sql", database, "schema.json"), "utf8");
  const parsed: unknown = JSON.parse(content);
  if (!Array.isArray(parsed)) {
    throw new Error("schema.json no es un arreglo");
  }
  return parsed;
}

// ─── Bucle compartido de tablas ─────────────────────────────────────────────

async function restoreSchemaTables(
  database: string,
  engine: SqlImportEngine,
  context: RestoreContext,
  restoreTable: (entry: SqlSchemaTableEntry, rows: DecodedRow[]) => Promise<void>,
): Promise<void> {
  const { backupRoot, policy, result, jobId, onProgress, databaseIndex, databaseTotal } = context;
  const schema = await readSchemaJson(backupRoot, database);

  const tableBase = 10 + Math.round((80 * databaseIndex) / databaseTotal);
  const tableSpan = Math.max(1, Math.round(80 / databaseTotal));

  for (const [index, rawEntry] of schema.entries()) {
    const tableName = isObject(rawEntry) && typeof rawEntry["table"] === "string" ? rawEntry["table"] : "?";
    await reportProgress(
      jobId,
      onProgress,
      Math.min(95, tableBase + Math.round((tableSpan * index) / Math.max(1, schema.length))),
      "restoring",
      `${database}.${tableName}`,
    );

    if (!isSchemaEntry(rawEntry)) {
      result.errors.push(`Base "${database}": entrada de schema.json inválida (índice ${index}); tabla omitida.`);
      continue;
    }

    // Limitación de "replace" sin PK (mysql/sqlite): REPLACE/OR REPLACE solo
    // pisa filas cuando hay un índice único que conflicto; sin él, re-ejecutar
    // el restore DUPLICA filas. En postgres la degradación a skip se avisa en
    // insertTableRowsPg (ON CONFLICT requiere PK/unique).
    if (policy === "replace" && engine !== "postgres" && (rawEntry.primaryKey === undefined || rawEntry.primaryKey.length === 0)) {
      result.warnings.push(
        `Tabla "${database}"."${rawEntry.table}" sin primary key: la política "replace" solo pisará filas si existe algún índice único; ` +
          `re-ejecutar el restore puede duplicar filas.`,
      );
    }

    try {
      const rows = await readDecodedRows(backupRoot, database, rawEntry, engine, result);
      await restoreTable(rawEntry, rows);
    } catch (error) {
      result.errors.push(`Base "${database}", tabla "${rawEntry.table}": ${errorMessage(error)}`);
      logger.error({ database, table: rawEntry.table, err: errorMessage(error) }, "SQL import: fallo la tabla");
    }
  }
}

/** Valida la forma de una entrada de schema.json ANTES de usarla (defensa en profundidad). */
function isSchemaEntry(value: unknown): value is SqlSchemaTableEntry {
  if (!isObject(value) || typeof value["table"] !== "string" || value["table"].length === 0) return false;
  if (typeof value["ddl"] !== "string") return false;
  if (
    !Array.isArray(value["columns"]) ||
    value["columns"].some((column) => !isObject(column) || typeof column["name"] !== "string" || typeof column["type"] !== "string")
  ) {
    return false;
  }
  if (value["primaryKey"] !== undefined && (!Array.isArray(value["primaryKey"]) || value["primaryKey"].some((key) => typeof key !== "string"))) {
    return false;
  }
  if (value["schema"] !== undefined && typeof value["schema"] !== "string") {
    return false;
  }
  return true;
}

/**
 * Lee + decodifica el NDJSON de una tabla del backup. Fail-closed por tabla:
 * una línea inválida aborta ESA tabla (no se importa media tabla validada a
 * medias). Avisa una vez por tabla si hay columnas no declaradas.
 */
async function readDecodedRows(
  backupRoot: string,
  database: string,
  entry: SqlSchemaTableEntry,
  engine: SqlImportEngine,
  result: SqlImportResult,
): Promise<DecodedRow[]> {
  const content = await readFile(path.join(backupRoot, "sql", database, "tables", `${entry.table}.ndjson`), "utf8");
  const rows: DecodedRow[] = [];
  let unknownKeyRows = 0;

  for (const [index, line] of content.split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`NDJSON inválido en la línea ${index + 1} de tables/${entry.table}.ndjson`);
    }
    if (!isObject(parsed)) {
      throw new Error(`La línea ${index + 1} de tables/${entry.table}.ndjson no es un objeto`);
    }

    const decoded = decodeSqlRow(parsed, entry.columns, engine);
    if (decoded.unknownKeys.length > 0) unknownKeyRows += 1;
    rows.push(decoded);
  }

  if (unknownKeyRows > 0) {
    result.warnings.push(
      `Tabla "${database}"."${entry.table}": ${unknownKeyRows} fila(s) con columnas no declaradas en schema.json (se ignoran al insertar).`,
    );
  }

  return rows;
}

/** Cuenta un lote: replace processa toda la fila; skip distingue insertadas/ignoradas. */
function applyBatchCount(result: SqlImportResult, policy: "skip" | "replace", batchSize: number, written: number): void {
  if (policy === "replace") {
    result.created += batchSize;
    return;
  }
  const inserted = Math.min(batchSize, Math.max(0, written));
  result.created += inserted;
  result.skipped += batchSize - inserted;
}

/** Avisa (una vez por base) que las vistas del backup no se restauran. */
async function noteViews(backupRoot: string, database: string, result: SqlImportResult): Promise<void> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path.join(backupRoot, "sql", database, "views.json"), "utf8"));
    if (Array.isArray(parsed) && parsed.length > 0) {
      result.warnings.push(
        `Base "${database}": ${parsed.length} vista(s) del backup NO se restauran (quedan como información en views.json).`,
      );
    }
  } catch {
    // views.json ausente (mysql/pg no lo generan): no es warning.
  }
}

/** Inserta IF NOT EXISTS en un DDL CREATE TABLE (no-op si ya lo trae). */
function withIfNotExists(ddl: string): string {
  return ddl.replace(/^CREATE TABLE\s+(?!(?:IF\s+NOT\s+EXISTS\b))/i, "CREATE TABLE IF NOT EXISTS ");
}

// ─── MySQL ──────────────────────────────────────────────────────────────────

async function restoreMysqlDatabase(database: string, target: MysqlSourceProfile, context: RestoreContext): Promise<void> {
  const pool = createPool({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    multipleStatements: false,
  });

  try {
    const admin = await pool.getConnection();
    try {
      await admin.query(`CREATE DATABASE IF NOT EXISTS ${quoteMysqlIdentifier(database)}`);
    } finally {
      pool.releaseConnection(admin);
    }

    // Conexión dedicada por base: USE fija el contexto de todas las operaciones
    // posteriores (DDL + inserts) en ESTA conexión (el pool reparte conexiones).
    const connection: PoolConnection = await pool.getConnection();
    try {
      await connection.query(`USE ${quoteMysqlIdentifier(database)}`);
      await restoreSchemaTables(database, "mysql", context, async (entry, rows) => {
        await connection.query(withIfNotExists(entry.ddl));
        await insertTableRowsMysql(connection, entry, rows, context);
      });
    } finally {
      pool.releaseConnection(connection);
    }

    await noteViews(context.backupRoot, database, context.result);
  } finally {
    await pool.end().catch(() => {});
  }
}

async function insertTableRowsMysql(
  connection: PoolConnection,
  entry: SqlSchemaTableEntry,
  rows: DecodedRow[],
  context: RestoreContext,
): Promise<void> {
  const { policy, result } = context;
  if (entry.columns.length === 0) {
    result.warnings.push(`Tabla "${entry.table}": sin columnas en schema.json; se omite.`);
    return;
  }

  const verb = policy === "replace" ? "REPLACE INTO" : "INSERT IGNORE INTO";
  const batchSize = batchSizeFor(entry.columns.length, MAX_SQL_PARAMS);
  const columnList = entry.columns.map((column) => quoteMysqlIdentifier(column.name)).join(", ");
  const rowPlaceholder = `(${entry.columns.map(() => "?").join(", ")})`;

  for (const batch of chunks(rows, batchSize)) {
    const values = batch.flatMap((row) => row.values) as MysqlParam[];
    const sql = `${verb} ${quoteMysqlIdentifier(entry.table)} (${columnList}) VALUES ${batch.map(() => rowPlaceholder).join(", ")}`;
    const [header] = await connection.query<ResultSetHeader>(sql, values);
    applyBatchCount(result, policy, batch.length, header.affectedRows);
  }
}

// ─── PostgreSQL ─────────────────────────────────────────────────────────────

async function restorePostgresDatabase(database: string, target: PostgresSourceProfile, context: RestoreContext): Promise<void> {
  // Crear la BD si falta desde la base de mantenimiento (CREATE DATABASE no
  // puede ir parametrizado ni dentro de una transacción).
  const maintenance = new Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database: "postgres",
  });
  try {
    await maintenance.connect();
    const existing = await maintenance.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if ((existing.rows as unknown[]).length === 0) {
      await maintenance.query(`CREATE DATABASE ${quoteDoubleIdentifier(database)}`);
    }
  } finally {
    await maintenance.end().catch(() => {});
  }

  const client = new Client({
    host: target.host,
    port: target.port,
    user: target.user,
    password: target.password,
    database,
  });

  try {
    await client.connect();
    await restoreSchemaTables(database, "postgres", context, async (entry, rows) => {
      await client.query(withIfNotExists(entry.ddl));
      await insertTableRowsPg(client, entry, rows, context);
    });
    await noteViews(context.backupRoot, database, context.result);
  } finally {
    await client.end().catch(() => {});
  }
}

async function insertTableRowsPg(
  client: Client,
  entry: SqlSchemaTableEntry,
  rows: DecodedRow[],
  context: RestoreContext,
): Promise<void> {
  const { policy, result } = context;
  if (entry.columns.length === 0) {
    result.warnings.push(`Tabla "${entry.table}": sin columnas en schema.json; se omite.`);
    return;
  }

  const schemaName = entry.schema ?? "public";
  const qualified = `${quoteDoubleIdentifier(schemaName)}.${quoteDoubleIdentifier(entry.table)}`;
  const columnList = entry.columns.map((column) => quoteDoubleIdentifier(column.name)).join(", ");
  const batchSize = batchSizeFor(entry.columns.length, MAX_SQL_PARAMS);

  const primaryKey = entry.primaryKey ?? [];
  let conflictClause = "ON CONFLICT DO NOTHING";
  let countingPolicy: "skip" | "replace" = policy;

  if (policy === "replace") {
    if (primaryKey.length === 0) {
      result.warnings.push(
        `Tabla "${entry.table}" sin primary key: la política "replace" degrada a "skip" ` +
          `(PostgreSQL requiere PK/unique para ON CONFLICT DO UPDATE).`,
      );
      countingPolicy = "skip";
    } else {
      conflictClause = buildPgUpdateClause(entry.columns, primaryKey);
    }
  }

  for (const batch of chunks(rows, batchSize)) {
    const values: unknown[] = [];
    const rowPlaceholders: string[] = [];
    for (const [rowIndex, row] of batch.entries()) {
      const start = rowIndex * entry.columns.length;
      rowPlaceholders.push(`(${entry.columns.map((_, columnIndex) => `$${start + columnIndex + 1}`).join(", ")})`);
      values.push(...row.values);
    }

    const sql = `INSERT INTO ${qualified} (${columnList}) VALUES ${rowPlaceholders.join(", ")} ${conflictClause}`;
    const queryResult = await client.query(sql, values);
    const written = typeof queryResult.rowCount === "number" ? queryResult.rowCount : batch.length;
    applyBatchCount(result, countingPolicy, batch.length, written);
  }
}

/** Cláusula ON CONFLICT (pk) DO UPDATE SET no-pk = excluded.no-pk. */
function buildPgUpdateClause(columns: readonly SqlColumnSpec[], primaryKey: readonly string[]): string {
  const pkSet = new Set(primaryKey);
  const updates = columns
    .filter((column) => !pkSet.has(column.name))
    .map((column) => `${quoteDoubleIdentifier(column.name)} = excluded.${quoteDoubleIdentifier(column.name)}`);

  if (updates.length === 0) {
    // Tabla cuyo 100% son PK: no hay nada que actualizar; el conflicto se ignora.
    return "ON CONFLICT DO NOTHING";
  }

  return `ON CONFLICT (${primaryKey.map(quoteDoubleIdentifier).join(", ")}) DO UPDATE SET ${updates.join(", ")}`;
}

// ─── SQLite ─────────────────────────────────────────────────────────────────

async function restoreSqliteDatabase(database: string, target: SqliteSourceProfile, context: RestoreContext): Promise<void> {
  mkdirSync(path.dirname(target.path), { recursive: true });
  const db = new DatabaseSync(target.path);

  try {
    await restoreSchemaTables(database, "sqlite", context, async (entry, rows) => {
      db.exec(withIfNotExists(entry.ddl));
      await insertTableRowsSqlite(db, entry, rows, context);
    });
    await noteViews(context.backupRoot, database, context.result);
  } finally {
    db.close();
  }
}

async function insertTableRowsSqlite(
  db: DatabaseSync,
  entry: SqlSchemaTableEntry,
  rows: DecodedRow[],
  context: RestoreContext,
): Promise<void> {
  const { policy, result } = context;
  if (entry.columns.length === 0) {
    result.warnings.push(`Tabla "${entry.table}": sin columnas en schema.json; se omite.`);
    return;
  }

  const verb = policy === "replace" ? "INSERT OR REPLACE INTO" : "INSERT OR IGNORE INTO";
  const batchSize = batchSizeFor(entry.columns.length, SQLITE_MAX_PARAMS);
  const columnList = entry.columns.map((column) => quoteDoubleIdentifier(column.name)).join(", ");
  const rowPlaceholder = `(${entry.columns.map(() => "?").join(", ")})`;

  for (const batch of chunks(rows, batchSize)) {
    const values = batch.flatMap((row) => row.values).map(toSqliteParam) as SqliteParam[];
    const sql = `${verb} ${quoteDoubleIdentifier(entry.table)} (${columnList}) VALUES ${batch.map(() => rowPlaceholder).join(", ")}`;
    const info = db.prepare(sql).run(...values);
    applyBatchCount(result, policy, batch.length, Number(info.changes));
  }
}

/**
 * Adapta un valor decodificado a los tipos que node:sqlite sabe bindear
 * (null/number/bigint/string/binario). Defensivo: boolean → 0/1 y Date → ISO
 * (no deberían llegar desde un backup sqlite, pero un schema manipulado no
 * debe reventar el import con un TypeError críptico).
 */
function toSqliteParam(value: unknown): SqliteParam {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  return value as SqliteParam;
}

// ─── Helpers compartidos ────────────────────────────────────────────────────

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function batchSizeFor(columnCount: number, maxParams: number): number {
  const rows = Math.floor(maxParams / Math.max(1, columnCount));
  return Math.max(1, Math.min(INSERT_BATCH_SIZE, rows));
}

function quoteMysqlIdentifier(identifier: string): string {
  return `\`${identifier.replaceAll("`", "``")}\``;
}

/** Comillado de identificadores PostgreSQL y SQLite (escapa `"` duplicándola). */
function quoteDoubleIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}