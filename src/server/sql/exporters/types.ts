/**
 * Interfaz común de los exporters SQL (TRINITY Fase 3).
 *
 * Cada motor (mysql/postgres/sqlite) implementa {@link SqlExporter}; el
 * dispatch por tipo vive en `./index`. Todos escriben con el BackupWriter
 * existente (NDJSON + checksums + manifest los orquesta el job-streamer).
 */

import type { BackupWriter } from "../../backup/backup-writer";
import type { SqlSourceProfile } from "../types";

/** Resumen global de un export SQL (contrato del plan TRINITY, Fase 3). */
export type SqlExportSummary = {
  /** `failed` si algún error fue duro; `partial` si hubo avisos/omisiones; `complete` si todo salió bien. */
  status: "complete" | "partial" | "failed";
  databases: number;
  tables: number;
  rows: number;
  warnings: string[];
};

/**
 * Entrada de una tabla del schema exportado (lo que vive en
 * `sql/<database>/schema.json`). `primaryKey` es un campo aditivo que usa el
 * import (política replace en PostgreSQL requiere conocer el conflicto).
 */
export type SqlSchemaTableEntry = {
  table: string;
  /** DDL completo (SHOW CREATE TABLE en mysql, generado en pg, sqlite_master en sqlite). */
  ddl: string;
  columns: Array<{ name: string; type: string }>;
  primaryKey?: string[];
  /**
   * Esquema de la tabla (solo postgres; las tablas de `public` pueden omitirlo).
   * El import lo usa para crear la tabla en el esquema correcto.
   */
  schema?: string;
};

/** Entrada de vista exportada (`sql/<database>/views.json`; solo sqlite por ahora). */
export type SqlSchemaViewEntry = {
  name: string;
  sql: string;
};

/** Input estándar de un export SQL. */
export type SqlExportInput = {
  /** Perfil de la fuente a exportar (incluye credenciales; uso interno). */
  profile: SqlSourceProfile;
  /** Escritor del backup (raíz ya creada por el orquestador). */
  writer: BackupWriter;
  /** Job que observa el progreso (opcional; los exporters reportan por onProgress). */
  jobId?: string;
  /** Callback de progreso (percent 0-100, fase y etiqueta del módulo en curso). */
  onProgress?: (percent: number, phase: string, module: string) => void;
};

/** Contrato común de los exporters por motor. */
export interface SqlExporter {
  readonly type: SqlSourceProfile["type"];
  export(input: SqlExportInput): Promise<SqlExportSummary>;
}