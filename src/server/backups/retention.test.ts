/**
 * Tests para la política de retención (pruneRetainedBackups).
 * Cubre el borrado de las copias más antiguas al superar el límite, el límite 0,
 * la protección del backup actual (`keep`), la exclusión de backups con módulos
 * failed y sin manifest válido, la ordenación por `finishedAt ?? exportedAt` y
 * el barrido de directorios huérfanos caducos (A15).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createBackupId } from "../backup/paths";
import { pruneRetainedBackups } from "./retention";

type ManifestOverrides = {
  moduleStatus?: Record<string, string>;
  finishedAt?: string;
};

/** Crea un backup falso con manifest mínimo para que sea listable por listBackupSummaries. */
function makeFakeBackup(outputDir: string, backupId: string, exportedAt: string, overrides: ManifestOverrides = {}): void {
  const backupDir = path.join(outputDir, backupId);
  mkdirSync(backupDir, { recursive: true });
  const manifest: Record<string, unknown> = {
    formatVersion: "1.0.0",
    exportedAt,
    endpoint: "https://example.test/v1",
    projectId: "test",
    modules: ["project", "auth"],
    counts: {},
    restoreOrder: ["auth"],
    warnings: [],
    checksums: {},
    moduleStatus: overrides.moduleStatus ?? { auth: "complete" },
  };
  if (overrides.finishedAt !== undefined) {
    manifest.finishedAt = overrides.finishedAt;
  }
  writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest));
}

describe("pruneRetainedBackups", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-retention-"));
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /** Crea `count` backups con exportedAt updated; devuelve ids del más reciente al más antiguo. */
  function createBackups(count: number): string[] {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      // minuto = count - i: el primero generado es el más reciente.
      const date = new Date(Date.UTC(2026, 0, 1, 0, count - i, 0));
      const backupId = createBackupId("test", date, "all");
      makeFakeBackup(tempDir, backupId, date.toISOString());
      ids.push(backupId);
    }
    return ids;
  }

  it("conserva las 5 más recientes y elimina las más antiguas", async () => {
    const idsNewestToOldest = createBackups(8);

    const result = await pruneRetainedBackups(tempDir, 5);

    expect(result.removed).toEqual(idsNewestToOldest.slice(5));
    expect(result.kept).toEqual(idsNewestToOldest.slice(0, 5));

    for (const removedId of result.removed) {
      expect(existsSync(path.join(tempDir, removedId))).toBe(false);
    }
    for (const keptId of result.kept) {
      expect(existsSync(path.join(tempDir, keptId))).toBe(true);
    }
  });

  it("no elimina nada cuando hay menos backups que el límite", async () => {
    createBackups(3);

    const result = await pruneRetainedBackups(tempDir, 5);

    expect(result.removed).toEqual([]);
    expect(result.kept).toHaveLength(3);
  });

  it("con maxRetention 0 la retención está desactivada", async () => {
    createBackups(7);

    const result = await pruneRetainedBackups(tempDir, 0);

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([]);
  });

  it("lanza error si maxRetention es negativo", async () => {
    await expect(pruneRetainedBackups(tempDir, -1)).rejects.toThrow("maxRetention must be a non-negative integer");
  });

  it("lanza error si maxRetention no es un entero", async () => {
    await expect(pruneRetainedBackups(tempDir, 2.5)).rejects.toThrow("maxRetention must be a non-negative integer");
  });

  it("nunca borra el backup actual indicado en opts.keep aunque exceda el límite", async () => {
    // El backup actual es el MÁS ANTIGUO (simula un re-export sobre un directorio con histórico).
    const idsNewestToOldest = createBackups(4);
    const oldest = idsNewestToOldest[3]!;

    const result = await pruneRetainedBackups(tempDir, 2, { keep: oldest });

    expect(existsSync(path.join(tempDir, oldest))).toBe(true);
    expect(result.kept).toContain(oldest);
    expect(result.removed).not.toContain(oldest);
    // De los 3 más recientes se conservan 2; el tercero se borra.
    expect(result.removed).toEqual([idsNewestToOldest[2]]);
  });

  it("no cuenta los backups con algún módulo failed para la retención", async () => {
    // 4 backups: 2 completos (recientes), 1 failed (intermedio), 1 completo (antiguo).
    const newest = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 4, 0)), "all");
    const second = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 3, 0)), "all");
    const failed = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 2, 0)), "all");
    const oldest = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 1, 0)), "all");

    makeFakeBackup(tempDir, newest, new Date(Date.UTC(2026, 0, 1, 0, 4, 0)).toISOString());
    makeFakeBackup(tempDir, second, new Date(Date.UTC(2026, 0, 1, 0, 3, 0)).toISOString());
    makeFakeBackup(tempDir, failed, new Date(Date.UTC(2026, 0, 1, 0, 2, 0)).toISOString(), {
      moduleStatus: { auth: "complete", storage: "failed" },
    });
    makeFakeBackup(tempDir, oldest, new Date(Date.UTC(2026, 0, 1, 0, 1, 0)).toISOString());

    // max=2: sólo cuentan newest, second y oldest (el failed no consume plaza).
    // Se conservan los 2 elegibles más recientes; el oldest elegible se poda.
    const result = await pruneRetainedBackups(tempDir, 2);

    expect(result.removed).toEqual([oldest]);
    expect(result.kept).toEqual([newest, second]);
    expect(existsSync(path.join(tempDir, newest))).toBe(true);
    expect(existsSync(path.join(tempDir, second))).toBe(true);
    // El failed no se borra automáticamente (no cuenta, pero tampoco se poda).
    expect(existsSync(path.join(tempDir, failed))).toBe(true);
  });

  it("ordena por finishedAt ?? exportedAt: un export largo y terminador reciente sobrevive", async () => {
    // "viejo" empezó hace mucho pero terminó recientemente; "nuevo" empezó y terminó hace poco.
    const oldStart = new Date(Date.UTC(2026, 0, 1, 0, 0, 0));
    const newStart = new Date(Date.UTC(2026, 0, 1, 0, 5, 0));
    const oldId = createBackupId("test", oldStart, "all");
    const newId = createBackupId("test", newStart, "all");

    makeFakeBackup(tempDir, oldId, oldStart.toISOString(), { finishedAt: new Date(Date.UTC(2026, 0, 1, 0, 59, 0)).toISOString() });
    makeFakeBackup(tempDir, newId, newStart.toISOString(), { finishedAt: new Date(Date.UTC(2026, 0, 1, 1, 0, 0)).toISOString() });

    const result = await pruneRetainedBackups(tempDir, 1);

    // El más reciente por finishedAt es "newId"; "oldId" (aunque terminó a las 00:59) se poda.
    expect(result.kept).toEqual([newId]);
    expect(result.removed).toEqual([oldId]);
  });

  it("barré directorios huérfanos sin manifest con mtime > 24h (A15)", async () => {
    createBackups(1);

    const staleOrphan = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 6, 0)), "all");
    const freshOrphan = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 7, 0)), "all");
    mkdirSync(path.join(tempDir, staleOrphan));
    mkdirSync(path.join(tempDir, freshOrphan));

    // mtime de 48 h y 1 h respectivamente.
    const staleTime = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    const freshTime = (Date.now() - 60 * 60 * 1000) / 1000;
    utimesSync(path.join(tempDir, staleOrphan), staleTime, staleTime);
    utimesSync(path.join(tempDir, freshOrphan), freshTime, freshTime);

    const result = await pruneRetainedBackups(tempDir, 5);

    expect(result.removed).toContain(staleOrphan);
    expect(existsSync(path.join(tempDir, staleOrphan))).toBe(false);
    // El huérfano reciente sobrevive (puede ser un export en curso).
    expect(existsSync(path.join(tempDir, freshOrphan))).toBe(true);
  });

  it("no barré el directorio huérfano indicado en opts.keep", async () => {
    const keepOrphan = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 6, 0)), "all");
    mkdirSync(path.join(tempDir, keepOrphan));
    const staleTime = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(tempDir, keepOrphan), staleTime, staleTime);

    const result = await pruneRetainedBackups(tempDir, 5, { keep: keepOrphan });

    expect(result.removed).not.toContain(keepOrphan);
    expect(existsSync(path.join(tempDir, keepOrphan))).toBe(true);
  });

  it("no barré directorios que tienen manifest presente aunque esté corrupto", async () => {
    // Manifest presente pero corrupto: no es huérfano "sin manifest", se conserva
    // (el catálogo lo omite, pero la retención no borra datos con manifest).
    const corrupt = createBackupId("test", new Date(Date.UTC(2026, 0, 1, 0, 6, 0)), "all");
    mkdirSync(path.join(tempDir, corrupt));
    writeFileSync(path.join(tempDir, corrupt, "manifest.json"), "{no-json");
    const staleTime = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(tempDir, corrupt), staleTime, staleTime);

    const result = await pruneRetainedBackups(tempDir, 5);

    expect(result.removed).not.toContain(corrupt);
    expect(existsSync(path.join(tempDir, corrupt))).toBe(true);
  });

  it("ignora entradas sin ID seguro (archivos sueltos, nombres raros)", async () => {
    writeFileSync(path.join(tempDir, "notas.txt"), "hola");
    mkdirSync(path.join(tempDir, "espacio raro"));
    const staleTime = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(tempDir, "espacio raro"), staleTime, staleTime);

    const result = await pruneRetainedBackups(tempDir, 5);

    expect(result.removed).toEqual([]);
    expect(existsSync(path.join(tempDir, "notas.txt"))).toBe(true);
    expect(existsSync(path.join(tempDir, "espacio raro"))).toBe(true);
  });
});