/**
 * Decodificación de valores del NDJSON de un backup SQL → parámetros de
 * INSERT (TRINITY Fase 3).
 *
 * El backup es entrada NO confiable: cada valor se decodifica según el tipo
 * de columna declarado en `schema.json` (mismo criterio que el validador de
 * backups Appwrite).
 *
 * Reglas:
 * - Marcador `{"$binary": "<base64>"}` → `Buffer` (siempre, independentemente
 *   del tipo de columna: la marca es explícita y la produce el export).
 * - String con forma ISO 8601 (`YYYY-MM-DDTHH:mm...`) en una columna de tipo
 *   fecha/hora → formato de fecha/hora del motor destino (ver
 *   {@link formatDateTimeForEngine}).
 * - El resto tal cual: los strings bigint/numeric viajan como string y cada
 *   motor los coerciona al insertar (INTEGER affinity de SQLite, cast de
 *   MySQL/PostgreSQL).
 *
 * Limitación documentada (contrato ISO): un `Date` naive (DATETIME de MySQL,
 * `timestamp`/`date` de PostgreSQL) se codifica como ISO en UTC. En servidores
 * en UTC (el objetivo de despliegue: contenedores) el round-trip es exacto;
 * en servidores con otra timezone, los valores naive pueden desplazarse por
 * el offset. `timestamptz` de PostgreSQL SÍ es exacto (lleva la Z).
 */

import { isBinaryMarker } from "./encode";

/** Motor destino al que se adaptan los valores decodificados. */
export type SqlImportEngine = "mysql" | "postgres" | "sqlite";

/** Columna tal cual se guarda en `schema.json` (nombre + tipo declarado). */
export type SqlColumnSpec = { name: string; type: string };

/** Fila decodificada: valores en el orden de `columns` + claves extra detectadas. */
export type DecodedRow = {
  values: unknown[];
  /** Claves presentes en la fila pero ausentes del schema (se ignoran al insertar). */
  unknownKeys: string[];
};

/** Patrones de tipo de columna que representan fecha/hora por motor (lowercase). */
const MYSQL_DATE_TYPES = new Set(["date", "datetime", "timestamp"]);
const POSTGRES_DATE_TYPES = new Set(["date", "timestamp without time zone", "timestamp with time zone"]);

/** ISO 8601 con separador T (lo que produce `Date.toISOString()` en el export). */
const ISO_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

function isDateLikeType(columnType: string, engine: SqlImportEngine): boolean {
  const normalized = columnType.trim().toLowerCase();
  if (engine === "mysql") return MYSQL_DATE_TYPES.has(normalized);
  if (engine === "postgres") return POSTGRES_DATE_TYPES.has(normalized);
  // SQLite no tiene tipo de fecha nativo: los Date viajan como TEXT y se
  // re-insertan tal cual (afinidad TEXT), así que no hay nada que decodificar.
  return false;
}

/**
 * Convierte un string ISO 8601 al formato de fecha/hora del motor destino.
 * Los strings que NO parecen ISO 8601 se devuelven tal cual (no se corrompen
 * valores legítimos que casualmente son strings en una columna fecha).
 */
export function formatDateTimeForEngine(value: string, columnType: string, engine: SqlImportEngine): string {
  if (!ISO_TIMESTAMP_REGEX.test(value)) return value;

  if (engine === "postgres") {
    const normalized = columnType.trim().toLowerCase();
    if (normalized === "timestamp with time zone") {
      // El ISO con Z es la entrada exacta para timestamptz: se pasa tal cual.
      return value;
    }
    if (normalized === "date") {
      return value.slice(0, 10);
    }
    // timestamp without time zone: pared UTC sin sufijo (limitación ISO documentada).
    return stripIsoSuffix(value.replace("T", " "));
  }

  // mysql
  const normalized = columnType.trim().toLowerCase();
  if (normalized === "date") {
    return value.slice(0, 10);
  }
  return stripIsoSuffix(value.replace("T", " "));
}

/** Quita la Z final y cualquier offset [+-]HH:MM de un timestamp ya normalizado. */
function stripIsoSuffix(value: string): string {
  return value.replace(/Z$/, "").replace(/[+-]\d{2}:\d{2}$/, "");
}

/** Decodifica un valor individual según el tipo de columna y el motor. */
export function decodeSqlValue(value: unknown, columnType: string, engine: SqlImportEngine): unknown {
  if (isBinaryMarker(value)) {
    return Buffer.from(value.$binary, "base64");
  }
  if (typeof value === "string" && isDateLikeType(columnType, engine)) {
    return formatDateTimeForEngine(value, columnType, engine);
  }
  return value;
}

/**
 * Decodifica una fila del NDJSON alineándola con las columnas del schema.
 * - Las claves de la fila que no están en el schema se reportan (el importador
 *   las ignora al insertar y suma un warning por tabla).
 * - Las columnas del schema ausentes en la fila se insertan como `null`
 *   (señal de manipulación: la validación de checksums ya cubre el backup).
 */
export function decodeSqlRow(row: Record<string, unknown>, columns: readonly SqlColumnSpec[], engine: SqlImportEngine): DecodedRow {
  const values: unknown[] = [];
  const known = new Set<string>();

  for (const column of columns) {
    known.add(column.name);
    values.push(decodeSqlValue(row[column.name], column.type, engine));
  }

  const unknownKeys = Object.keys(row).filter((key) => !known.has(key));
  return { values, unknownKeys };
}