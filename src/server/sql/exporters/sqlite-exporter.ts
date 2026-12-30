/**
 * Exporter SQLite (TRINITY Fase 3) — driver NATIVO `node:sqlite` (Node 22).
 *
 * Regla de oro: NUNCA se lee el archivo vivo (locks/WAL corruptos). El flujo
 * es:
 * 1. Abrir el origen en `readOnly` y volcar un snapshot consistente con
 *    `VACUUM INTO '<tmp>'` (verificado: funciona desde una conexión readOnly).
 * 2. Abrir la COPIA y leer `sqlite_master` (tablas + vistas).
 * 3. Por tabla: `PRAGMA table_info` (columnas + PK) y filas con
 *    `StatementSync.iterate()` → `sql/<database>/tables/<tabla>.ndjson`.
 * 4. Las VISTAS se guardan como información en `sql/<database>/views.json`
 *    (NO se exportan como datos; el import no las recreate — documentado).
 * 5. El snapshot temporal se borra SIEMPRE (finally), aunque el export falle.
 *
 * El nombre de la "base" del backup es el basename del archivo SQLite sin
 * extensión; si no es un segmento de ruta seguro, el export falla con un
 * mensaje accionable (fail-closed: mejor renombrar el archivo que corromper
 * el layout del backup).
 */

import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";

import { isSafeResourceId } from "../../backup/paths";
import { logger } from "../../utils/logger";
import { encodeSqlRow } from "../encode";
import { SqlWarningCollector } from "../warning-collector";
import { removeBackupFileQuietly } from "./cleanup";
import type { SqlExporter, SqlExportInput, SqlExportSummary, SqlSchemaTableEntry, SqlSchemaViewEntry } from "./types";

type SqliteRow = Record<string, unknown>;

/** Crea el exporter del motor sqlite (dispatch en ./index). */
export function createSqliteExporter(): SqlExporter {
  return { type: "sqlite", export: exportSqlite };
}

async function exportSqlite(input: SqlExportInput): Promise<SqlExportSummary> {
  const { profile, writer } = input;
  if (profile.type !== "sqlite") {
    throw new Error(`El exporter sqlite recibió un perfil de tipo "${profile.type}"`);
  }

  const warnings = new SqlWarningCollector();
  const databaseName = resolveDatabaseName(profile.path);

  input.onProgress?.(2, "schema", "");
  const snapshotPath = createSnapshotPath();

  try {
    createSnapshot(profile.path, snapshotPath);
    const db = new DatabaseSync(snapshotPath);

    try {
      const tables = listTables(db);
      const views = listViews(db);

      logger.info({ sourceId: profile.id, database: databaseName, tables: tables.length, views: views.length }, "SQL export: snapshot SQLite tomado");

      let rowsExported = 0;
      const schemaEntries: SqlSchemaTableEntry[] = [];

      for (const [index, entry] of tables.entries()) {
        if (!isSafeResourceId(entry.name)) {
          warnings.add(`Nombre de tabla inseguro para rutas; se omite la tabla "${entry.name}" de SQLite.`);
          logger.warn({ sourceId: profile.id, table: entry.name }, "Tabla SQLite omitida por nombre inseguro");
          continue;
        }

        input.onProgress?.(
          Math.round(12 + (78 * index) / Math.max(1, tables.length)),
          "tables",
          `${databaseName}.${entry.name}`,
        );

        let tableRows = 0;
        try {
          const columns = readTableInfo(db, entry.name);
          const primaryKey = readPrimaryKey(db, entry.name);

          await writer.writeNdjsonStream(`sql/${databaseName}/tables/${entry.name}.ndjson`, async (append) => {
            const statement = db.prepare(`SELECT * FROM ${quoteSqliteIdentifier(entry.name)}`);
            for (const row of statement.iterate()) {
              await append(encodeSqlRow(row as SqliteRow));
              tableRows += 1;
            }
          });

          schemaEntries.push({
            table: entry.name,
            ddl: entry.sql,
            columns,
            ...(primaryKey.length > 0 ? { primaryKey } : {}),
          });
          rowsExported += tableRows;
        } catch (error) {
          // Rollback del archivo parcial: la tabla queda FUERA del backup (con
          // su warning) en vez de con datos a medio exportar.
          await removeBackupFileQuietly(writer, `sql/${databaseName}/tables/${entry.name}.ndjson`);
          warnings.add(`Error exportando la tabla SQLite "${entry.name}": ${errorMessage(error)}`);
          logger.warn({ sourceId: profile.id, table: entry.name, err: errorMessage(error) }, "SQL export: fallo tabla SQLite");
        }
      }

      await writer.writeJson(`sql/${databaseName}/schema.json`, schemaEntries);
      await writer.writeJson(`sql/${databaseName}/views.json`, views);
      await writer.writeJson(`sql/${databaseName}/meta.json`, {
        exportedAt: new Date().toISOString(),
        counts: { tables: schemaEntries.length, rows: rowsExported },
      });

      warnings.finalize();

      return {
        status: warnings.warnings.length > 0 ? "partial" : "complete",
        databases: 1,
        tables: schemaEntries.length,
        rows: rowsExported,
        warnings: warnings.warnings,
      };
    } finally {
      db.close();
    }
  } finally {
    removeSnapshot(snapshotPath);
  }
}

/** Basename del archivo SQLite sin extensión; falla si no es un segmento de ruta seguro. */
function resolveDatabaseName(filePath: string): string {
  const basename = path.basename(filePath, path.extname(filePath));
  if (!isSafeResourceId(basename) || basename.length === 0) {
    throw new Error(
      `El nombre del archivo SQLite «${basename}» no es seguro para el layout del backup ` +
        `(solo letras, números, puntos, guiones y guion bajo). Renombrá el archivo y actualizá SQL_NN_PATH.`,
    );
  }
  return basename;
}

/** Ruta del snapshot temporal (tmpdir del sistema + entropía; nunca el archivo vivo). */
function createSnapshotPath(): string {
  return path.join(os.tmpdir(), `aet-sql-sqlite-${Date.now()}-${randomBytes(6).toString("hex")}.sqlite`);
}

/** Snapshot consistente del origen vía VACUUM INTO (nunca se lee el archivo vivo). */
function createSnapshot(sourcePath: string, snapshotPath: string): void {
  // Abrir en readOnly valida existencia/legibilidad y bloquea escrituras
  // accidentales; VACUUM INTO funciona desde una conexión readOnly (verificado).
  let source: DatabaseSync;
  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
  } catch (error) {
    throw new Error(`No se pudo abrir la base SQLite «${sourcePath}» en solo lectura: ${errorMessage(error)}`);
  }

  try {
    source.exec(`VACUUM INTO '${snapshotPath.replaceAll("'", "''")}'`);
  } finally {
    source.close();
  }
}

function removeSnapshot(snapshotPath: string): void {
  try {
    rmSync(snapshotPath, { force: true });
  } catch {
    // El snapshot es temporal: si no se puede borrar, no debe tumbar el export.
  }
}

type MasterEntry = { name: string; sql: string };

function listTables(db: DatabaseSync): MasterEntry[] {
  return queryMaster(db, "table");
}

function listViews(db: DatabaseSync): SqlSchemaViewEntry[] {
  return queryMaster(db, "view").map((entry) => ({ name: entry.name, sql: entry.sql }));
}

function queryMaster(db: DatabaseSync, type: "table" | "view"): MasterEntry[] {
  const rows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    )
    .all(type) as SqliteRow[];

  return rows
    .map((row) => ({ name: typeof row["name"] === "string" ? row["name"] : "", sql: typeof row["sql"] === "string" ? row["sql"] : "" }))
    .filter((entry) => entry.name.length > 0);
}

type TableInfoColumn = { name: string; type: string };

function readTableInfo(db: DatabaseSync, table: string): TableInfoColumn[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(table)})`).all() as SqliteRow[];

  return rows
    .map((row) => ({ name: typeof row["name"] === "string" ? row["name"] : "", type: typeof row["type"] === "string" ? row["type"] : "" }))
    .filter((column): column is TableInfoColumn => column.name.length > 0);
}

/** Columnas de la PK ordenadas por posición (el campo `pk` de table_info). */
function readPrimaryKey(db: DatabaseSync, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${quoteSqliteIdentifier(table)})`).all() as SqliteRow[];

  return rows
    .filter((row) => typeof row["pk"] === "number" && (row["pk"] as number) > 0)
    .sort((a, b) => (a["pk"] as number) - (b["pk"] as number))
    .map((row) => (typeof row["name"] === "string" ? row["name"] : ""))
    .filter((name) => name.length > 0);
}

/** Comilla un identificador SQLite (escapa `"` duplicándola). */
function quoteSqliteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}