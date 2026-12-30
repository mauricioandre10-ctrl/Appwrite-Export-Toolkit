/**
 * Exporter PostgreSQL (TRINITY Fase 3) — driver `pg`.
 *
 * Flujo:
 * 1. Client contra la base de mantenimiento `postgres`; `pg_database` lista
 *    las BD (o la lista `DATABASES` de la env, tal cual la configuró el
 *    operador). Se excluyen las templates (datistemplate).
 * 2. Por BD: tablas BASE TABLE de TODOS los esquemas no del sistema
 *    (pg_catalog/information_schema) vía information_schema. El esquema viaja
 *    en schema.json (campo `schema`); colisiones de nombre entre esquemas se
 *    reportan y la segunda se omite (el layout de archivos no lleva esquema).
 * 3. DDL "razonable" generado del catálogo: columnas (format_type, NOT NULL,
 *    DEFAULT) + PRIMARY KEY + CHECK/UNIQUE. Las FOREIGN KEY se EXCLUYEN a
 *    propósito (el restore de datos no puede garantizar el orden de
 *    referencias; documentado en el informe de la fase).
 * 4. Filas con CURSOR server-side: `BEGIN; DECLARE … CURSOR; FETCH 1000 …`
 *    hasta agotar (memoria acotada) → `sql/<database>/tables/<tabla>.ndjson`.
 *
 * Fidelidad de tipos: pg devuelve int8/numeric como string, bytea como Buffer
 * y timestamp/date como Date; todo pasa por ../encode.ts.
 */

import { Client } from "pg";

import { isSafeResourceId } from "../../backup/paths";
import { logger } from "../../utils/logger";
import { encodeSqlRow } from "../encode";
import { POSTGRES_SYSTEM_DATABASES } from "../types";
import { SqlWarningCollector } from "../warning-collector";
import { removeBackupFileQuietly } from "./cleanup";
import type { SqlExporter, SqlExportInput, SqlExportSummary, SqlSchemaTableEntry } from "./types";

/** Timeout de conexión (una BD inalcanzable no debe colgar el job para siempre). */
const CONNECT_TIMEOUT_MS = 15_000;

/** Filas por FETCH del cursor server-side. */
const CURSOR_FETCH_SIZE = 1000;

/** Esquemas del sistema que nunca se exportan. */
const SYSTEM_SCHEMAS = new Set(["pg_catalog", "information_schema"]);

/** Base de mantenimiento usada para listar las bases de datos. */
const MAINTENANCE_DATABASE = "postgres";

type QueryResultRow = Record<string, unknown>;

/** Crea el exporter del motor postgres (dispatch en ./index). */
export function createPostgresExporter(): SqlExporter {
  return { type: "postgres", export: exportPostgres };
}

async function exportPostgres(input: SqlExportInput): Promise<SqlExportSummary> {
  const { profile, writer } = input;
  if (profile.type !== "postgres") {
    throw new Error(`El exporter postgres recibió un perfil de tipo "${profile.type}"`);
  }

  const warnings = new SqlWarningCollector();
  const databases = await resolveDatabases(profile);
  logger.info({ sourceId: profile.id, databases: databases.length }, "SQL export: bases detectadas");

  let databasesExported = 0;
  let tablesExported = 0;
  let rowsExported = 0;
  /** Nombres de tabla ya exportados (colisión entre esquemas → se omite la segunda). */
  const seenTables = new Set<string>();

  for (const [index, database] of databases.entries()) {
    if (!isSafeResourceId(database)) {
      warnings.add(`Nombre de base de datos inseguro para rutas/SQL; se omite "${database}".`);
      logger.warn({ sourceId: profile.id, database }, "Base de datos omitida por nombre inseguro");
      continue;
    }

    const client = new Client({
      host: profile.host,
      port: profile.port,
      user: profile.user,
      password: profile.password,
      database,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    });

    try {
      await client.connect();
      const result = await exportDatabase(client, writer, input, profile, database, index, databases.length, warnings, seenTables);
      databasesExported += 1;
      tablesExported += result.tables;
      rowsExported += result.rows;
    } catch (error) {
      warnings.add(`Error exportando la base "${database}": ${errorMessage(error)}`);
      logger.warn({ sourceId: profile.id, database, err: errorMessage(error) }, "SQL export: fallo la base");
    } finally {
      await client.end().catch(() => {});
    }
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
}

/** Resuelve las BD a exportar: la lista DATABASES de la env, o todas salvo templates/sistema. */
async function resolveDatabases(profile: Extract<SqlExportInput["profile"], { type: "postgres" }>): Promise<string[]> {
  if (profile.databases.length > 0) {
    return profile.databases;
  }

  const client = new Client({
    host: profile.host,
    port: profile.port,
    user: profile.user,
    password: profile.password,
    database: MAINTENANCE_DATABASE,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });

  try {
    await client.connect();
    const result = await client.query("SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname");
    const systemDatabases = new Set(POSTGRES_SYSTEM_DATABASES.map((name) => name.toLowerCase()));

    return (result.rows as unknown[])
      .map((row) => (typeof row === "object" && row !== null ? (row as QueryResultRow)["datname"] : undefined))
      .filter((name): name is string => typeof name === "string")
      .filter((name) => !systemDatabases.has(name.toLowerCase()));
  } finally {
    await client.end().catch(() => {});
  }
}

type DatabaseExportResult = { tables: number; rows: number };

async function exportDatabase(
  client: Client,
  writer: SqlExportInput["writer"],
  input: SqlExportInput,
  profile: Extract<SqlExportInput["profile"], { type: "postgres" }>,
  database: string,
  databaseIndex: number,
  databaseTotal: number,
  warnings: SqlWarningCollector,
  seenTables: Set<string>,
): Promise<DatabaseExportResult> {
  const dbBase = 12 + (78 * databaseIndex) / databaseTotal;
  const dbSpan = 78 / databaseTotal;

  const tableResult = await client.query(
    `SELECT table_schema, table_name
       FROM information_schema.tables
      WHERE table_type = 'BASE TABLE'
        AND table_schema <> ALL($1)
      ORDER BY table_schema, table_name`,
    [Array.from(SYSTEM_SCHEMAS)],
  );

  const candidates = (tableResult.rows as unknown[]).map((row) => {
    const obj = typeof row === "object" && row !== null ? (row as QueryResultRow) : {};
    return {
      schema: typeof obj["table_schema"] === "string" ? (obj["table_schema"] as string) : "public",
      table: typeof obj["table_name"] === "string" ? (obj["table_name"] as string) : "",
    };
  });

  const schemaEntries: SqlSchemaTableEntry[] = [];
  let databaseRows = 0;
  let exportedTables = 0;
  let cursorCounter = 0;

  for (const [tableIndex, candidate] of candidates.entries()) {
    const { schema, table } = candidate;

    if (table.length === 0 || !isSafeResourceId(table) || !isSafeResourceId(schema)) {
      warnings.add(`Nombre de tabla/esquema inseguro para rutas/SQL; se omite "${schema}.${table}".`);
      logger.warn({ sourceId: profile.id, database, schema, table }, "Tabla omitida por nombre inseguro");
      continue;
    }

    if (seenTables.has(table)) {
      warnings.add(`Colisión de nombre de tabla entre esquemas; se omite "${schema}.${table}" (ya exportada desde otro esquema).`);
      logger.warn({ sourceId: profile.id, database, schema, table }, "Tabla omitida por colisión de nombre");
      continue;
    }

    input.onProgress?.(
      Math.round(dbBase + (dbSpan * tableIndex) / Math.max(1, candidates.length)),
      "tables",
      `${database}.${schema}.${table}`,
    );

    try {
      const ddl = await buildTableDdl(client, schema, table);
      const entry: SqlSchemaTableEntry = {
        table,
        ddl,
        columns: await captureColumns(client, schema, table),
        ...(await capturePrimaryKey(client, schema, table)),
        schema,
      };

      seenTables.add(table);
      cursorCounter += 1;
      const rowsWritten = await exportTableRows(client, writer, schema, table, `sql/${database}/tables/${table}.ndjson`, `cursor_export_${cursorCounter}`);
      schemaEntries.push(entry);
      exportedTables += 1;
      databaseRows += rowsWritten;
    } catch (error) {
      // Rollback del archivo parcial: la tabla queda FUERA del backup (con su
      // warning) en vez de con datos a medio exportar.
      await removeBackupFileQuietly(writer, `sql/${database}/tables/${table}.ndjson`);
      seenTables.delete(table);
      warnings.add(`Error exportando la tabla "${schema}.${table}" de la base "${database}": ${errorMessage(error)}`);
      logger.warn({ sourceId: profile.id, database, schema, table, err: errorMessage(error) }, "SQL export: fallo tabla");
    }
  }

  await writer.writeJson(`sql/${database}/schema.json`, schemaEntries);
  await writer.writeJson(`sql/${database}/meta.json`, {
    exportedAt: new Date().toISOString(),
    counts: { tables: schemaEntries.length, rows: databaseRows },
  });

  return { tables: exportedTables, rows: databaseRows };
}

/** Columnas de una tabla: nombre + tipo (format_type) + NOT NULL + DEFAULT. */
async function captureColumns(client: Client, schema: string, table: string): Promise<Array<{ name: string; type: string }>> {
  const result = await client.query(
    `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [schema, table],
  );

  return (result.rows as unknown[])
    .map((row) => {
      const obj = typeof row === "object" && row !== null ? (row as QueryResultRow) : {};
      return { name: obj["name"], type: obj["type"] };
    })
    .filter((column): column is { name: string; type: string } => typeof column.name === "string" && typeof column.type === "string");
}

/** Primary key de una tabla (vacío si no tiene). */
async function capturePrimaryKey(client: Client, schema: string, table: string): Promise<{ primaryKey?: string[] }> {
  const result = await client.query(
    `SELECT a.attname AS name
       FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = format('%I.%I', $1, $2)::regclass AND i.indisprimary
      ORDER BY a.attnum`,
    [schema, table],
  );

  const columns = (result.rows as unknown[])
    .map((row) => (typeof row === "object" && row !== null ? (row as QueryResultRow)["name"] : undefined))
    .filter((name): name is string => typeof name === "string");

  return columns.length > 0 ? { primaryKey: columns } : {};
}

/**
 * Genera el DDL de una tabla ("razonable", ver cabecera): columnas con tipo /
 * NOT NULL / DEFAULT + PRIMARY KEY + CHECK/UNIQUE. Las FOREIGN KEY se
 * excluyen a propósito (limitación documentada).
 */
async function buildTableDdl(client: Client, schema: string, table: string): Promise<string> {
  const columnResult = await client.query(
    `SELECT a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            a.attnotnull AS not_null,
            pg_get_expr(d.adbin, d.adrelid) AS default_expr
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum`,
    [schema, table],
  );

  const columns: string[] = [];
  for (const row of columnResult.rows as unknown[]) {
    const obj = typeof row === "object" && row !== null ? (row as QueryResultRow) : {};
    const name = typeof obj["name"] === "string" ? (obj["name"] as string) : null;
    const type = typeof obj["type"] === "string" ? (obj["type"] as string) : null;
    if (name === null || type === null) continue;

    let definition = `  ${quoteIdentifier(name)} ${type}`;
    if (obj["not_null"] === true) {
      definition += " NOT NULL";
    }
    if (typeof obj["default_expr"] === "string") {
      definition += ` DEFAULT ${obj["default_expr"]}`;
    }
    columns.push(definition);
  }

  const primaryKey = await capturePrimaryKey(client, schema, table);
  if (primaryKey.primaryKey !== undefined) {
    columns.push(`  PRIMARY KEY (${primaryKey.primaryKey.map(quoteIdentifier).join(", ")})`);
  }

  const constraintResult = await client.query(
    `SELECT pg_get_constraintdef(oid) AS def
       FROM pg_constraint
      WHERE conrelid = format('%I.%I', $1, $2)::regclass AND contype IN ('c', 'u', 'x')
      ORDER BY conname`,
    [schema, table],
  );

  for (const row of constraintResult.rows as unknown[]) {
    const obj = typeof row === "object" && row !== null ? (row as QueryResultRow) : {};
    if (typeof obj["def"] === "string") {
      columns.push(`  ${obj["def"]}`);
    }
  }

  return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(schema)}.${quoteIdentifier(table)} (\n${columns.join(",\n")}\n)`;
}

/**
 * Vuelca las filas de una tabla con cursor server-side (BEGIN/DECLARE/FETCH/
 * COMMIT) vía NdjsonSink. Cada FETCH trae hasta {@link CURSOR_FETCH_SIZE}
 * filas: la memoria queda acotada al lote.
 *
 * @returns Cantidad de filas escritas (el llamador las cuenta SOLO si el
 *   volcado completo tuvo éxito).
 */
async function exportTableRows(
  client: Client,
  writer: SqlExportInput["writer"],
  schema: string,
  table: string,
  relativePath: string,
  cursorName: string,
): Promise<number> {
  const sink = await writer.openNdjsonSink(relativePath);
  let rowsWritten = 0;
  try {
    await client.query("BEGIN");
    try {
      await client.query(`DECLARE ${quoteIdentifier(cursorName)} CURSOR FOR SELECT * FROM ${quoteIdentifier(schema)}.${quoteIdentifier(table)}`);

      for (;;) {
        const result = await client.query(`FETCH ${CURSOR_FETCH_SIZE} FROM ${quoteIdentifier(cursorName)}`);
        const rows = result.rows as unknown[];
        if (rows.length === 0) break;
        for (const row of rows) {
          const obj = typeof row === "object" && row !== null ? (row as QueryResultRow) : {};
          await sink.append(encodeSqlRow(obj));
          rowsWritten += 1;
        }
        if (rows.length < CURSOR_FETCH_SIZE) break;
      }

      await client.query(`CLOSE ${quoteIdentifier(cursorName)}`);
      await client.query("COMMIT");
    } catch (error) {
      // El cursor muere con la transacción: ROLLBACK determinista y fuera.
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    await sink.close();
    return rowsWritten;
  } catch (error) {
    // destroyAndWait: el fd queda libre antes de relanzar (el llamador borra
    // el archivo parcial sin carreras open-vs-unlink).
    await sink.destroyAndWait();
    throw error;
  }
}

/** Comilla un identificador PostgreSQL (escapa `"` duplicándola). */
function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}