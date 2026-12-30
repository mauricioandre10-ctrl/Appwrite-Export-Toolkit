/**
 * Tests para la política de retención POR PROYECTO (pruneRetainedBackups).
 * Cubre el borrado de las copias más antiguas por proyecto al superar el límite,
 * el límite 0, la protección del backup actual (`keep`), la exclusión de backups
 * con módulos failed por grupo, la ordenación por `finishedAt ?? exportedAt`,
 * los grupos sin projectId y el barrido de directorios huérfanos caducos (A15).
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
  projectId?: string;
  projectName?: string;
  kind?: "appwrite" | "sql";
};

/** Crea un backup falso con manifest mínimo para que sea listable por listBackupSummaries. */
function makeFakeBackup(outputDir: string, backupId: string, exportedAt: string, overrides: ManifestOverrides = {}): void {
  const backupDir = path.join(outputDir, backupId);
  mkdirSync(backupDir, { recursive: true });
  const manifest: Record<string, unknown> = {
    formatVersion: "1.0.0",
    exportedAt,
    endpoint: "https://example.test/v1",
    projectId: overrides.projectId ?? "test",
    modules: ["project", "auth"],
    counts: {},
    restoreOrder: ["auth"],
    warnings: [],
    checksums: {},
    moduleStatus: overrides.moduleStatus ?? { auth: "complete" },
  };
  if (overrides.projectName !== undefined) {
    manifest.projectName = overrides.projectName;
  }
  if (overrides.kind !== undefined) {
    manifest.kind = overrides.kind;
  }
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

  /** Crea backups del proyecto `projectId` con los minutos dados; devuelve ids del más reciente al más antiguo. */
  function createBackupsFor(projectId: string, minutesNewestToOldest: number[], overrides: ManifestOverrides = {}): string[] {
    return minutesNewestToOldest.map((minute) => {
      const date = new Date(Date.UTC(2026, 0, 1, 0, minute, 0));
      const backupId = createBackupId(projectId, date, "all");
      makeFakeBackup(tempDir, backupId, date.toISOString(), { projectId, ...overrides });
      return backupId;
    });
  }

  it("conserva las 5 más recientes y elimina las más antiguas (proyecto único)", async () => {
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

  it("retención por proyecto: 2 proyectos × 3 backups con límite 2 conserva 2+2 y borra 1+1", async () => {
    // alpha (minutos 6,5,4) es entero más reciente que beta (minutos 3,2,1).
    const alpha = createBackupsFor("alpha", [6, 5, 4]);
    const beta = createBackupsFor("beta", [3, 2, 1]);

    const result = await pruneRetainedBackups(tempDir, 2);

    // Cada grupo conserva sus 2 más recientes; se poda el más antiguo de CADA uno.
    expect(result.kept).toEqual([alpha[0], alpha[1], beta[0], beta[1]]);
    expect(result.removed).toEqual([alpha[2], beta[2]]);

    for (const removedId of result.removed) {
      expect(existsSync(path.join(tempDir, removedId))).toBe(false);
    }
    for (const keptId of result.kept) {
      expect(existsSync(path.join(tempDir, keptId))).toBe(true);
    }
  });

  it("retención por proyecto: un export de un proyecto nunca borra backups de otro", async () => {
    const alpha = createBackupsFor("alpha", [4, 3, 2]);
    const beta = createBackupsFor("beta", [1]);

    // Límite 1: alpha se poda a su más reciente; beta (1 copia) queda intacta.
    const result = await pruneRetainedBackups(tempDir, 1);

    expect(result.kept).toContain(beta[0]);
    expect(existsSync(path.join(tempDir, beta[0]!))).toBe(true);
    expect(result.removed).toEqual([alpha[1], alpha[2]]);
  });

  it("retención por proyecto: los backups failed no cuentan por grupo", async () => {
    // alpha: newest (min 6), failed (min 5), oldest (min 4). beta: 2 completos.
    const alphaNew = createBackupsFor("alpha", [6]);
    const alphaOld = createBackupsFor("alpha", [4]);
    const alphaFailedDate = new Date(Date.UTC(2026, 0, 1, 0, 5, 0));
    const alphaFailed = createBackupId("alpha", alphaFailedDate, "all");
    makeFakeBackup(tempDir, alphaFailed, alphaFailedDate.toISOString(), {
      projectId: "alpha",
      moduleStatus: { auth: "failed" },
    });

    const beta = createBackupsFor("beta", [3, 2]);

    // max=1 por grupo: alpha conserva sólo alphaNew (failed no cuenta, oldest se poda);
    // beta conserva su más reciente y poda el segundo.
    const result = await pruneRetainedBackups(tempDir, 1);

    expect(result.removed).toEqual([alphaOld[0], beta[1]]);
    expect(result.kept).toEqual([alphaNew[0], beta[0]]);
    // El failed no se borra (no cuenta, pero tampoco se poda).
    expect(existsSync(path.join(tempDir, alphaFailed))).toBe(true);
  });

  it("retención por proyecto: keep protege aunque caiga fuera del límite de su grupo", async () => {
    // beta tiene 3 copias y límite 1; el keep es la MÁS ANTIGUA (fuera del límite).
    const beta = createBackupsFor("beta", [3, 2, 1]);
    const oldest = beta[2]!;

    const result = await pruneRetainedBackups(tempDir, 1, { keep: oldest });

    expect(existsSync(path.join(tempDir, oldest))).toBe(true);
    expect(result.kept).toContain(oldest);
    expect(result.removed).toEqual([beta[1]]);
  });

  it("retención por proyecto: un grupo sin projectId se trata como su propio grupo", async () => {
    // Dos backups sin projectId identificable: NUNCA se mezclan entre sí ni con
    // otros grupos; cada uno es su propio grupo y con límite 1 ambos sobreviven.
    const noProjectA = createBackupsFor("", [2]);
    const noProjectB = createBackupsFor("", [1]);
    const conProjecto = createBackupsFor("alpha", [9, 8]);

    const result = await pruneRetainedBackups(tempDir, 1);

    expect(result.kept).toEqual([conProjecto[0], noProjectA[0], noProjectB[0]]);
    expect(result.removed).toEqual([conProjecto[1]]);
    expect(existsSync(path.join(tempDir, noProjectA[0]!))).toBe(true);
    expect(existsSync(path.join(tempDir, noProjectB[0]!))).toBe(true);
  });

  it("retención por proyecto: el barrido de huérfanos >24h se aplica igual", async () => {
    const alpha = createBackupsFor("alpha", [6, 5]);
    const beta = createBackupsFor("beta", [4]);

    const staleOrphan = createBackupId("beta", new Date(Date.UTC(2026, 0, 1, 0, 3, 0)), "all");
    mkdirSync(path.join(tempDir, staleOrphan));
    const staleTime = (Date.now() - 48 * 60 * 60 * 1000) / 1000;
    utimesSync(path.join(tempDir, staleOrphan), staleTime, staleTime);

    const result = await pruneRetainedBackups(tempDir, 1);

    // Huérfano caduco barrido además de la poda por proyecto (alpha podó la suya).
    expect(result.removed).toContain(staleOrphan);
    expect(existsSync(path.join(tempDir, staleOrphan))).toBe(false);
    expect(result.kept).toEqual([alpha[0], beta[0]]);
    expect(result.removed).toContain(alpha[1]);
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

  // TRINITY F3: los ids numerados de fuentes SQL (SQL_01..24) colisionan con
  // los de proyectos Appwrite (PROJECT_01..24): la retención agrupa por
  // kind+projectId y un tipo NUNCA poda backups del otro.
  it("retención sensible a kind: Appwrite y SQL con el mismo projectId no se podan entre sí", async () => {
    const appwriteIds = createBackupsFor("01", [10, 9, 8]);
    const sqlIds = createBackupsFor("01", [7, 6, 5, 4], { kind: "sql" });

    const result = await pruneRetainedBackups(tempDir, 2);

    // Límite 2 POR grupo: 3 appwrite → poda 1; 4 sql → poda 2. Total 3.
    expect(result.removed).toHaveLength(3);
    for (const id of [appwriteIds[0], appwriteIds[1], sqlIds[0], sqlIds[1]]) {
      if (id !== undefined) expect(result.kept).toContain(id);
    }
    for (const id of [appwriteIds[2], sqlIds[2], sqlIds[3]]) {
      if (id !== undefined) expect(result.removed).toContain(id);
    }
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