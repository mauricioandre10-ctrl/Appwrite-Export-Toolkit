/**
 * Exporter MySQL/MariaDB (TRINITY Fase 3) — driver `mysql2` (API callback
 * core, que expone `Query.stream()`; la API promise de mysql2 no expone
 * streaming).
 *
 * Flujo:
 * 1. Pool sin base concreta; `SHOW DATABASES` (o la lista `DATABASES` de la
 *    env, tal cual la configuró el operador).
 * 2. Por BD: `information_schema` para listar tablas BASE TABLE,
 *    `SHOW CREATE TABLE` (DDL exacto), columnas (DATA_TYPE) y PK.
 * 3. Filas en STREAMING (`Query.stream()` con backpressure pause/resume) →
 *    `sql/<database>/tables/<tabla>.ndjson` vía BackupWriter/NdjsonSink.
 * 4. `sql/<database>/schema.json` + `sql/<database>/meta.json`.
 *
 * Seguridad: los nombres de BD/tabla se validan contra SAFE_RESOURCE_ID antes
 * de interpolarlos en SQL (backticks/comillas simples) o en rutas de archivo;
 * un nombre inseguro produce un warning y se OMITE (fail-closed, mismo
 * criterio que el storage exporter con IDs inseguros).
 *
 * Fidelidad de tipos: ver ../encode.ts (Buffer→$binary, Date→ISO, bigint→string).
 * El pool usa `supportBigNumbers: true` para que los BIGINT grandes lleguen
 * como `bigint` (y no como number con pérdida de precisión).
 */

import { createPool } from "mysql2";

import { isSafeResourceId } from "../../backup/paths";
import { logger } from "../../utils/logger";
import { encodeSqlRow } from "../encode";
import { MYSQL_SYSTEM_DATABASES, type MysqlSourceProfile } from "../types";
import { SqlWarningCollector } from "../warning-collector";
import { removeBackupFileQuietly } from "./cleanup";
import type { SqlExporter, SqlExportInput, SqlExportSummary, SqlSchemaTableEntry } from "./types";

/** Timeout de conexión (un BD inalcanzable no debe colgar el job para siempre). */
const CONNECT_TIMEOUT_MS = 15_000;

type MysqlPool = ReturnType<typeof createPool>;

type QueryResultRow = Record<string, unknown>;

/** Crea el exporter del motor mysql (dispatch en ./index). */
export function createMysqlExporter(): SqlExporter {
  return { type: "mysql", export: exportMysql };
}

async function exportMysql(input: SqlExportInput): Promise<SqlExportSummary> {
  const { profile, writer } = input;
  if (profile.type !== "mysql") {
    throw new Error(`El exporter mysql recibió un perfil de tipo "${profile.type}"`);
  }

  const warnings = new SqlWarningCollector();
  const pool = createPool({
    host: profile.host,
    port: profile.port,
    user: profile.user,
    password: profile.password,
    supportBigNumbers: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
  });

  try {
    input.onProgress?.(2, "schema", "");
    const databases = await resolveDatabases(pool, profile);
    logger.info({ sourceId: profile.id, databases: databases.length }, "SQL export: bases detectadas");

    let databasesExported = 0;
    let tablesExported = 0;
    let rowsExported = 0;

    for (const [index, database] of databases.entries()) {
      if (!isSafeResourceId(database)) {
        warnings.add(`Nombre de base de datos inseguro para rutas/SQL; se omite "${database}".`);
        logger.warn({ sourceId: profile.id, database }, "Base de datos omitida por nombre inseguro");
        continue;
      }

      const result = await exportDatabase(pool, writer, input, profile, database, index, databases.length, warnings);
      databasesExported += result.exported ? 1 : 0;
      tablesExported += result.tables;
      rowsExported += result.rows;
    }

    warnings.finalize();

    if (databasesExported === 0) {
      warnings.add("La fuente no exportó ninguna base de datos.");
      warnings.finalize();
    }

    return {
      status: warnings.warnings.length > 0 ? "partial" : "complete",
      databases: databasesExported,
      tables: tablesExported,
      rows: rowsExported,
      warnings: warnings.warnings,
    };
  } finally {
    // end() con callback es la forma garantizada por los tipos de mysql2;
    // un fallo de cierre no debe tumbar el resultado del export.
    await new Promise<void>((resolve) => {
      try {
        pool.end(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

/** Resuelve las BD a exportar: la lista DATABASES de la env, o todas salvo las del sistema. */
async function resolveDatabases(pool: MysqlPool, profile: MysqlSourceProfile): Promise<string[]> {
  if (profile.databases.length > 0) {
    return profile.databases;
  }

  const rows = await queryRows(pool, "SHOW DATABASES");
  const systemDatabases = new Set(MYSQL_SYSTEM_DATABASES.map((name) => name.toLowerCase()));

  return rows
    .map((row) => toRowValue(row, "Database"))
    .filter((name): name is string => typeof name === "string")
    .filter((name) => !systemDatabases.has(name.toLowerCase()));
}

type DatabaseExportResult = { exported: boolean; tables: number; rows: number };

async function exportDatabase(
  pool: MysqlPool,
  writer: SqlExportInput["writer"],
  input: SqlExportInput,
  profile: MysqlSourceProfile,
  database: string,
  databaseIndex: number,
  databaseTotal: number,
  warnings: SqlWarningCollector,
): Promise<DatabaseExportResult> {
  const dbBase = 12 + (78 * databaseIndex) / databaseTotal;
  const dbSpan = 78 / databaseTotal;

  let tableRows: QueryResultRow[];
  try {
    tableRows = await queryRows(
      pool,
      `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = '${database}' AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`,
    );
  } catch (error) {
    warnings.add(`No se pudo listar las tablas de la base "${database}": ${errorMessage(error)}`);
    logger.warn({ sourceId: profile.id, database, err: errorMessage(error) }, "SQL export: fallo al listar tablas");
    return { exported: false, tables: 0, rows: 0 };
  }

  const tableNames = tableRows
    .map((row) => toRowValue(row, "TABLE_NAME"))
    .filter((name): name is string => typeof name === "string");

  const schemaEntries: SqlSchemaTableEntry[] = [];
  let databaseRows = 0;
  let exportedTables = 0;

  for (const [tableIndex, table] of tableNames.entries()) {
    if (!isSafeResourceId(table)) {
      warnings.add(`Nombre de tabla inseguro para rutas/SQL; se omite la tabla "${table}" de la base "${database}".`);
      logger.warn({ sourceId: profile.id, database, table }, "Tabla omitida por nombre inseguro");
      continue;
    }

    input.onProgress?.(
      Math.round(dbBase + (dbSpan * tableIndex) / Math.max(1, tableNames.length)),
      "tables",
      `${database}.${table}`,
    );

    let tableRows = 0;
    try {
      const captured = await captureTableSchema(pool, database, table);
      await writer.writeNdjsonStream(`sql/${database}/tables/${table}.ndjson`, async (append) => {
        await streamTableRows(pool, `\`${database}\`.\`${table}\``, async (row) => {
          await append(encodeSqlRow(row));
          tableRows += 1;
        });
      });
      schemaEntries.push(captured);
      exportedTables += 1;
      databaseRows += tableRows;
    } catch (error) {
      // Rollback del archivo parcial: la tabla queda FUERA del backup (con su
      // warning) en vez de con datos a medio exportar.
      await removeBackupFileQuietly(writer, `sql/${database}/tables/${table}.ndjson`);
      warnings.add(`Error exportando la tabla "${table}" de la base "${database}": ${errorMessage(error)}`);
      logger.warn({ sourceId: profile.id, database, table, err: errorMessage(error) }, "SQL export: fallo tabla");
    }
  }

  await writer.writeJson(`sql/${database}/schema.json`, schemaEntries);
  await writer.writeJson(`sql/${database}/meta.json`, {
    exportedAt: new Date().toISOString(),
    counts: { tables: schemaEntries.length, rows: databaseRows },
  });

  return { exported: true, tables: exportedTables, rows: databaseRows };
}

type CapturedTable = SqlSchemaTableEntry;

/** Captura DDL + columnas + PK de una tabla (consultas rápidas, sin datos). */
async function captureTableSchema(pool: MysqlPool, database: string, table: string): Promise<CapturedTable> {
  const createRows = await queryRows(pool, `SHOW CREATE TABLE \`${database}\`.\`${table}\``);
  const ddl = toRowValue(createRows[0] ?? {}, "Create Table");
  if (typeof ddl !== "string") {
    throw new Error("SHOW CREATE TABLE no devolvió DDL");
  }

  const columnRows = await queryRows(
    pool,
    `SELECT COLUMN_NAME, DATA_TYPE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = '${database}' AND TABLE_NAME = '${table}' ORDER BY ORDINAL_POSITION`,
  );
  const columns = columnRows
    .map((row) => ({ name: toRowValue(row, "COLUMN_NAME"), type: toRowValue(row, "DATA_TYPE") }))
    .filter((column): column is { name: string; type: string } => typeof column.name === "string" && typeof column.type === "string");

  const primaryRows = await queryRows(
    pool,
    `SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = '${database}' AND TABLE_NAME = '${table}' AND CONSTRAINT_NAME = 'PRIMARY' AND REFERENCED_TABLE_NAME IS NULL ORDER BY ORDINAL_POSITION`,
  );
  const primaryKey = primaryRows
    .map((row) => toRowValue(row, "COLUMN_NAME"))
    .filter((name): name is string => typeof name === "string");

  return {
    table,
    ddl,
    columns,
    ...(primaryKey.length > 0 ? { primaryKey } : {}),
  };
}

/**
 * Stream de filas de una tabla con backpressure: cada fila se procesa (y se
 * escribe al NDJSON) antes de reanudar el stream, así una tabla gigante nunca
 * vive completa en memoria.
 */
async function streamTableRows(
  pool: MysqlPool,
  quotedTable: string,
  onRow: (row: QueryResultRow) => Promise<void>,
): Promise<void> {
  const query = pool.query(`SELECT * FROM ${quotedTable}`);
  const stream = query.stream();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolve();
    };

    query.on("error", finish);
    stream.on("error", finish);
    stream.on("end", () => finish());
    stream.on("data", (row: unknown) => {
      stream.pause();
      void onRow(row as QueryResultRow).then(
        () => {
          stream.resume();
        },
        (error: unknown) => {
          stream.destroy();
          finish(error);
        },
      );
    });
  });
}

/** Ejecuta una consulta one-shot y devuelve las filas como objetos. */
async function queryRows(pool: MysqlPool, sql: string): Promise<QueryResultRow[]> {
  const results = await new Promise<unknown[]>((resolve, reject) => {
    pool.query(sql, (error, rows) => {
      if (error !== null && error !== undefined) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      resolve(Array.isArray(rows) ? rows : []);
    });
  });

  return results.map((row) => (typeof row === "object" && row !== null ? (row as QueryResultRow) : {}));
}

/** Lee un campo de fila con narrowing defensivo (los drivers tipan sus filas como `any`). */
function toRowValue(row: QueryResultRow, field: string): unknown {
  return row[field];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}