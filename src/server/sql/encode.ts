/**
 * Codificación de valores SQL → NDJSON (TRINITY Fase 3).
 *
 * Contrato de fidelidad de tipos del backup SQL:
 * - `Buffer`/`Uint8Array` (BLOB/BYTEA) → `{"$binary":"<base64>"}`
 *   (node:sqlite devuelve los BLOB como `Uint8Array`; `Buffer` es subclase,
 *   así que `instanceof Uint8Array` cubre los tres drivers).
 * - `Date` (DATETIME/TIMESTAMP de mysql2, timestamp/date de pg) → string ISO 8601.
 * - `bigint` (BIGINT de mysql2 con supportBigNumbers, int8 de pg, enteros
 *   grandes de node:sqlite) → string decimal.
 * - El resto tal cual (números, strings, boolean, null).
 *
 * El decodificador de import ({@link ../sql/decode}) reconstruye los valores
 * según los tipos de columna declarados en `schema.json`.
 */

/** Marca de un valor binario codificado en NDJSON. */
export type BinaryMarker = { $binary: string };

/** True si el valor es un marcador binario `{"$binary": "<base64>"}`. */
export function isBinaryMarker(value: unknown): value is BinaryMarker {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { $binary?: unknown }).$binary === "string"
  );
}

/**
 * Codifica un valor de celda para el NDJSON del backup SQL.
 * Ver el contrato de tipos en la cabecera del módulo.
 */
export function encodeSqlValue(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Uint8Array) {
    // Buffer (mysql2/pg) y Uint8Array (node:sqlite) son lo mismo para el backup.
    return { $binary: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64") };
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  return value;
}

/**
 * Codifica una fila completa (objeto columna → valor) para el NDJSON.
 * Las claves se conservan tal cual; los valores pasan por {@link encodeSqlValue}.
 */
export function encodeSqlRow(row: Record<string, unknown>): Record<string, unknown> {
  const encoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    encoded[key] = encodeSqlValue(value);
  }
  return encoded;
}