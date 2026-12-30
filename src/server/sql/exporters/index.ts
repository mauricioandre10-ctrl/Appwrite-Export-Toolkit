/**
 * Dispatch de exporters SQL por tipo de motor (TRINITY Fase 3).
 *
 * La interfaz común {@link SqlExporter} tiene una implementación por motor;
 * el job-streamer (y los tests) resuelven el exporter con
 * {@link getSqlExporter} a partir del `type` del perfil del registro SQL.
 */

import type { SqlSourceType } from "../types";
import { createMysqlExporter } from "./mysql-exporter";
import { createPostgresExporter } from "./pg-exporter";
import { createSqliteExporter } from "./sqlite-exporter";
import type { SqlExporter } from "./types";

export type { SqlExporter, SqlExportInput, SqlExportSummary, SqlSchemaTableEntry, SqlSchemaViewEntry } from "./types";

/** Cache de exporters por tipo (son stateless: un singleton por motor basta). */
const exporters = new Map<SqlSourceType, SqlExporter>([
  ["mysql", createMysqlExporter()],
  ["postgres", createPostgresExporter()],
  ["sqlite", createSqliteExporter()],
]);

/**
 * Devuelve el exporter del motor indicado.
 *
 * @param type - Tipo de fuente del registro SQL.
 * @throws Error si el tipo no tiene exporter (no debería ocurrir: el registro
 *   SQL solo valida mysql | postgres | sqlite).
 */
export function getSqlExporter(type: SqlSourceType): SqlExporter {
  const exporter = exporters.get(type);
  if (exporter === undefined) {
    throw new Error(`No hay exporter SQL para el motor "${type}"`);
  }
  return exporter;
}