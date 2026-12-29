/**
 * Tests para BackupWriter — valida la contención de rutas con separador
 * (sin falso positivo de prefijos), la escritura atómica de JSON y que
 * writeNdjsonStream propaga errores de stream en vez de colgarse.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BackupWriter, NdjsonSink } from "./backup-writer";

describe("BackupWriter.resolvePath", () => {
  let tempDir: string;
  let writer: BackupWriter;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-writer-"));
    writer = new BackupWriter(tempDir);
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("resuelve rutas relativas dentro del root", () => {
    const resolved = writer.resolvePath("auth/users.ndjson");

    expect(resolved).toBe(path.join(tempDir, "auth/users.ndjson"));
  });

  it("bloquea path traversal con ../", () => {
    expect(() => writer.resolvePath("../../etc/passwd")).toThrow("Path traversal attempt blocked");
    expect(() => writer.resolvePath("auth/../../etc/passwd")).toThrow("Path traversal attempt blocked");
  });

  it("bloquea rutas absolutas fuera del root", () => {
    expect(() => writer.resolvePath("/etc/passwd")).toThrow("Path traversal attempt blocked");
  });

  it("bloquea un directorio hermano con el mismo prefijo que el root (contención con separador)", () => {
    // El root es `<tempDir>`; creamos un directorio hermano `<tempDir>x` cuyo
    // nombre empieza por el del root. Una ruta que resuelva ahí NO debe pasar
    // el chequeo de prefijo simple (empieza por `<tempDir>` pero no está dentro).
    const sibling = `${tempDir}x`;
    mkdirSync(sibling, { recursive: true });

    // `..` escapa del root hacia el padre, y desde ahí el hermano es accesible.
    expect(() => writer.resolvePath(`../${path.basename(sibling)}/file`)).toThrow("Path traversal attempt blocked");

    rmSync(sibling, { recursive: true, force: true });
  });

  it("acepta el propio root (ruta vacía o '.')", () => {
    expect(writer.resolvePath(".")).toBe(path.resolve(tempDir));
  });
});

describe("BackupWriter.writeJson", () => {
  let tempDir: string;
  let writer: BackupWriter;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-writer-json-"));
    writer = new BackupWriter(tempDir);
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("escribe el JSON y no deja el archivo .tmp atrás (escritura atómica)", async () => {
    const filePath = await writer.writeJson("manifest.json", { hello: "world" });

    expect(existsSync(filePath)).toBe(true);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ hello: "world" });
    // El rename atómico no debe dejar residuos *.tmp en el directorio.
    const leftovers = readdirSync(path.dirname(filePath)).filter((name) => name.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("sobrescribe un archivo existente de forma atómica", async () => {
    await writer.writeJson("data.json", { version: 1 });
    await writer.writeJson("data.json", { version: 2 });

    expect(JSON.parse(readFileSync(path.join(tempDir, "data.json"), "utf8"))).toEqual({ version: 2 });
  });
});

describe("NdjsonSink / writeNdjsonStream", () => {
  let tempDir: string;
  let writer: BackupWriter;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-writer-stream-"));
    writer = new BackupWriter(tempDir);
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("writeNdjsonStream escribe todas las filas como NDJSON", async () => {
    const filePath = await writer.writeNdjsonStream("rows.ndjson", async (append) => {
      for (let i = 0; i < 100; i++) {
        await append({ i });
      }
    });

    const content = readFileSync(filePath, "utf8");
    const lines = content.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(100);
    expect(JSON.parse(lines[0]!)).toEqual({ i: 0 });
    expect(JSON.parse(lines[99]!)).toEqual({ i: 99 });
  });

  it("propaga el error del callback y no deja la promesa colgada", async () => {
    await expect(
      writer.writeNdjsonStream("boom.ndjson", async () => {
        throw new Error("fallo en mitad del stream");
      }),
    ).rejects.toThrow("fallo en mitad del stream");
  });

  it("NdjsonSink.close propaga un error de I/O real (destino es un directorio)", async () => {
    // Forzamos un error de I/O real: el "archivo" destino es un directorio existente,
    // así el open del stream falla. La promesa debe rechazar, no colgarse.
    const dirPath = path.join(tempDir, "bloqueado.ndjson");
    mkdirSync(dirPath);

    const sink = new NdjsonSink(dirPath);

    await expect(sink.close()).rejects.toThrow();
    sink.destroy();
  });

  it("writeNdjsonStream rechaza si el destino es un directorio (no se cuelga)", async () => {
    const dirPath = path.join(tempDir, "bloqueado2.ndjson");
    mkdirSync(dirPath);

    await expect(
      writer.writeNdjsonStream("bloqueado2.ndjson", async (append) => {
        await append({ x: 1 });
      }),
    ).rejects.toThrow();
  });

  it("NdjsonSink.append rechaza filas undefined en vez de escribir 'undefined'", async () => {
    const sink = await writer.openNdjsonSink("rows.ndjson");

    await expect(sink.append(undefined)).rejects.toThrow("Cannot serialize undefined as an NDJSON line");
    await sink.close();
  });

  it("writeNdjson propaga el error de stringifyNdjson con undefined", async () => {
    await expect(writer.writeNdjson("rows.ndjson", [{ ok: true }, undefined])).rejects.toThrow(
      "Cannot serialize undefined as an NDJSON line",
    );
  });
});

describe("writeJson con valor serializable especial", () => {
  it("convierte bigint a string sin romper la escritura atómica", async () => {
    const tempDir = mkdtempSync(path.join(tmpdir(), "aet-writer-bigint-"));
    try {
      const writer = new BackupWriter(tempDir);
      const filePath = await writer.writeJson("big.json", { size: BigInt(42) });

      expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual({ size: "42" });
      expect(readdirSync(tempDir)).toEqual(["big.json"]);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

