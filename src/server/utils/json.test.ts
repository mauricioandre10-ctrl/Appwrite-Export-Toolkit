/**
 * Tests de serialización JSON para las utilidades de formato.
 * Verifica el manejo seguro de tipos especiales como BigInt
 * tanto en JSON estándar como en formato NDJSON.
 */
import { describe, expect, it } from "vitest";

import { stringifyJson, stringifyNdjson } from "./json";

describe("json serialization", () => {
  it("serializes bigint values safely", () => {
    expect(stringifyJson({ value: BigInt(10) })).toContain('"value": "10"');
    expect(stringifyNdjson({ value: BigInt(10) })).toBe('{"value":"10"}\n');
  });

  it("stringifyNdjson lanza con undefined en vez de escribir la línea 'undefined'", () => {
    expect(() => stringifyNdjson(undefined)).toThrow("Cannot serialize undefined as an NDJSON line");
  });

  it("stringifyJson conserva el comportamiento estándar con undefined (omite la clave)", () => {
    expect(stringifyJson({ value: undefined })).toBe("{}\n");
  });
});
