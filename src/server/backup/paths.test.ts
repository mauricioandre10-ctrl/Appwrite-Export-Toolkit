/**
 * Tests para paths.ts — valida la generación de IDs de backup con entropía,
 * la validación de IDs seguros y la resolución de rutas con contención
 * estricta (separador de ruta, sin falso positivo de prefijos).
 */
import path from "node:path";
import { describe, expect, it } from "vitest";

import { createBackupId, isSafeBackupId, isSafeResourceId, resolveBackupRoot } from "./paths";

describe("createBackupId", () => {
  it("crea IDs seguros para filesystem con timestamp, módulo y project ID", () => {
    const backupId = createBackupId("project123", new Date("2026-06-01T13:00:00.000Z"), "all");

    expect(backupId.startsWith("2026-06-01T13-00-00Z_all_project123_")).toBe(true);
    expect(isSafeBackupId(backupId)).toBe(true);
  });

  it("usa 'all' como módulo por defecto", () => {
    const backupId = createBackupId("project123", new Date("2026-06-01T13:00:00.000Z"));

    expect(backupId.startsWith("2026-06-01T13-00-00Z_all_project123_")).toBe(true);
  });

  it("incluye el tipo de módulo en el backup ID", () => {
    const date = new Date("2026-06-01T13:00:00.000Z");

    expect(createBackupId("p1", date, "auth")).toContain("_auth_p1_");
    expect(createBackupId("p1", date, "databases")).toContain("_databases_p1_");
    expect(createBackupId("p1", date, "storage")).toContain("_storage_p1_");
  });

  it("genera IDs distintos para exports concurrentes en el mismo instante (entropía)", () => {
    const date = new Date("2026-06-01T13:00:00.000Z");
    const ids = new Set<string>();

    for (let i = 0; i < 50; i++) {
      ids.add(createBackupId("p1", date, "all"));
    }

    expect(ids.size).toBe(50);
  });
});

describe("isSafeBackupId", () => {
  it("acepta IDs con letras, números, punto, guion bajo y guion", () => {
    expect(isSafeBackupId("2026-06-01T13-00-00Z_all_p1_0ab1")).toBe(true);
    expect(isSafeBackupId("backup_01")).toBe(true);
  });

  it("rechaza strings vacíos, con separadores o caracteres no seguros", () => {
    expect(isSafeBackupId("")).toBe(false);
    expect(isSafeBackupId("../etc")).toBe(false);
    expect(isSafeBackupId("a/b")).toBe(false);
    expect(isSafeBackupId("a b")).toBe(false);
    expect(isSafeBackupId("a\\b")).toBe(false);
  });

  it("rechaza explícitamente '.' y '..'", () => {
    expect(isSafeBackupId(".")).toBe(false);
    expect(isSafeBackupId("..")).toBe(false);
  });
});

describe("isSafeResourceId", () => {
  it("valida IDs de Appwrite con las mismas restricciones que los de backup", () => {
    expect(isSafeResourceId("5f3a1b2c0d")).toBe(true);
    expect(isSafeResourceId("bucket-1")).toBe(true);
    expect(isSafeResourceId("../escape")).toBe(false);
    expect(isSafeResourceId("..")).toBe(false);
  });
});

describe("resolveBackupRoot", () => {
  it("resuelve el directorio del backup dentro del outputDir", () => {
    const root = resolveBackupRoot("/data/backups", "2026-06-01T13-00-00Z_all_p1_0ab1");

    expect(root).toBe(path.resolve("/data/backups", "2026-06-01T13-00-00Z_all_p1_0ab1"));
  });

  it("lanza error con backupId inseguro", () => {
    expect(() => resolveBackupRoot("/data/backups", "../evil")).toThrow("Invalid backup ID");
  });

  it("rechaza '.' y '..' como backupId", () => {
    expect(() => resolveBackupRoot("/data/backups", ".")).toThrow("Invalid backup ID");
    expect(() => resolveBackupRoot("/data/backups", "..")).toThrow("Invalid backup ID");
  });

  it("resuelve siempre dentro del root con separador de ruta", () => {
    const resolved = resolveBackupRoot("/data/backups", "safe_id");

    expect(resolved.startsWith(`${path.resolve("/data/backups")}${path.sep}`)).toBe(true);
  });
});