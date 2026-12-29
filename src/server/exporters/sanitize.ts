import type { JsonObject } from "./types";

/**
 * Claves sensibles reconocidas, ya normalizadas (minúsculas, sin `_`/`-`).
 * La normalización permite match case-insensitive y variante de notación:
 * `apiKey`, `API_KEY` y `api-key` normalizan todas a `apikey`.
 */
const SENSITIVE_KEYS = new Set([
  "password",
  "hash",
  "hashoptions",
  "credentials",
  "serviceaccountjson",
  "authkey",
  "privatekey",
  "certificate",
  "token",
  "accesstoken",
  "refreshtoken",
  "secret",
  "secretkey",
  "apikey",
]);

/**
 * Recorre un objeto de forma recursiva y reemplaza los campos sensibles por `"[redacted]"`.
 *
 * La detección de claves sensibles es case-insensitive e ignora separadores: se normaliza
 * cada clave (minúsculas, sin `_` ni `-`) antes de comparar contra el set ampliado, que
 * incluye además de las clásicas (`password`, `hash`, `privateKey`, …) campos como
 * `token`, `accessToken`, `refreshToken`, `secret` y `apiKey`/`api_key`.
 * Si el valor de un campo sensible es exactamente `false` o `null`, se preserva el valor
 * original (no se redacta), porque suelen ser banderas booleanas, no secretos.
 *
 * Maneja arrays aplicando la redacción a cada elemento. Los valores primitivos y `undefined`
 * se devuelven tal cual. Los objetos se recorren recursivamente creando nuevas copias (no muta
 * el objeto original).
 *
 * @param value - Valor a sanitizar. Puede ser un objeto, array, primitivo o `undefined`.
 * @returns Una copia sanitizada del valor con los campos sensibles reemplazados. Si el input
 *   es un array, retorna un nuevo array sanitizado. Si es un primitivo, retorna el mismo valor.
 *
 * @example
 * ```ts
 * const clean = omitSensitiveFields({
 *   name: "test",
 *   password: "secret123",
 *   config: { privateKey: "key-value", host: "localhost" },
 * });
 * // { name: "test", password: "[redacted]", config: { privateKey: "[redacted]", host: "localhost" } }
 * ```
 */
export function omitSensitiveFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => omitSensitiveFields(item));
  }

  if (!isObject(value)) {
    return value;
  }

  const output: JsonObject = {};

  for (const [key, nestedValue] of Object.entries(value)) {
    if (isSensitiveKey(key) && nestedValue !== false && nestedValue !== null) {
      output[key] = "[redacted]";
      continue;
    }

    output[key] = omitSensitiveFields(nestedValue);
  }

  return output;
}

/** Normaliza una clave (minúsculas, sin `_` ni `-`) y comprueba si es sensible. */
function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[_-]/g, "");
  return SENSITIVE_KEYS.has(normalized);
}

/**
 * Type guard que verifica si un valor es un objeto JSON (no null ni array).
 *
 * Aunque TypeScript infiere `typeof null === "object"`, esta función excluye
 * `null` explícitamente. Los arrays también se excluyen porque en el contexto
 * de sanitización se procesan por separado.
 *
 * @param value - Valor a verificar.
 * @returns `true` si el valor es un objeto plano (no null, no array).
 *
 * @edge-cases
 * - `typeof null === "object"` pero retorna `false`.
 * - `typeof [] === "object"` pero retorna `false`.
 * - `typeof new Date() === "object"` retorna `true` (no valida el tipo exacto).
 */
export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}