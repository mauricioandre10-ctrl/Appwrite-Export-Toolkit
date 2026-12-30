/**
 * Tests para catalog.ts — valida que un manifest mal formado o ilegible se omite
 * con warning en vez de reventar el listado (A13), y que la ordenación usa
 * `finishedAt ?? exportedAt` (A14).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { listBackupSummaries, resolveManagedBackupPath } from "./catalog";

vi.mock("../utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// El registro de proyectos se mockea para que la resolución de projectName
// (manifest ?? registro) sea determinista sin depender de las envs del proceso.
const { resolveProjectNameMock } = vi.hoisted(() => ({
  resolveProjectNameMock: vi.fn((): string | null => null),
}));

vi.mock("../projects/registry", () => ({
  resolveProjectName: resolveProjectNameMock,
}));

function makeBackup(outputDir: string, backupId: string, manifest: unknown): void {
  const dir = path.join(outputDir, backupId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest));
}

function validManifest(exportedAt: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    formatVersion: "1.0.0",
    exportedAt,
    endpoint: "https://example.test/v1",
    projectId: "test",
    modules: ["project", "auth"],
    counts: {},
    restoreOrder: ["auth"],
    warnings: [],
    checksums: {},
    moduleStatus: { auth: "complete" },
    ...extra,
  };
}

describe("listBackupSummaries", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-catalog-"));
    resolveProjectNameMock.mockReset();
    resolveProjectNameMock.mockReturnValue(null);
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("lista backups con manifest válido", async () => {
    makeBackup(tempDir, "bkp_a", validManifest("2026-01-01T00:00:00.000Z"));

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.backupId).toBe("bkp_a");
  });

  it("omite un manifest con forma inválida sin reventar el listado (A13)", async () => {
    makeBackup(tempDir, "bkp_bueno", validManifest("2026-01-01T00:00:00.000Z"));
    // Manifest incompleto: faltan campos obligatorios.
    makeBackup(tempDir, "bkp_malo", { formatVersion: "1.0.0" });

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries.map((s) => s.backupId)).toEqual(["bkp_bueno"]);
  });

  it("omite un manifest JSON ilegible sin reventar el listado", async () => {
    makeBackup(tempDir, "bkp_roto", "{no-es-json");
    makeBackup(tempDir, "bkp_bueno", validManifest("2026-01-01T00:00:00.000Z"));

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries.map((s) => s.backupId)).toEqual(["bkp_bueno"]);
  });

  it("ordena por finishedAt ?? exportedAt (A14)", async () => {
    // "lento" empezó antes pero terminó después; "rapido" empezó y terminó pronto.
    makeBackup(
      tempDir,
      "bkp_lento",
      validManifest("2026-01-01T00:00:00.000Z", { finishedAt: "2026-01-01T02:00:00.000Z" }),
    );
    makeBackup(
      tempDir,
      "bkp_rapido",
      validManifest("2026-01-01T01:00:00.000Z", { finishedAt: "2026-01-01T01:30:00.000Z" }),
    );
    // Sin finishedAt: se ordena por exportedAt.
    makeBackup(tempDir, "bkp_sin_finish", validManifest("2026-01-01T03:00:00.000Z"));

    const summaries = await listBackupSummaries(tempDir);

    // Orden esperado por finishedAt??exportedAt desc: bkp_sin_finish (03:00), bkp_lento (02:00), bkp_rapido (01:30).
    expect(summaries.map((s) => s.backupId)).toEqual(["bkp_sin_finish", "bkp_lento", "bkp_rapido"]);
  });

  it("expone finishedAt en el resumen cuando existe", async () => {
    makeBackup(
      tempDir,
      "bkp_f",
      validManifest("2026-01-01T00:00:00.000Z", { finishedAt: "2026-01-01T00:10:00.000Z" }),
    );

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries[0]!.finishedAt).toBe("2026-01-01T00:10:00.000Z");
  });

  it("usa el projectName del manifest cuando existe (sin tocar el registro)", async () => {
    makeBackup(tempDir, "bkp_nuevo", validManifest("2026-01-01T00:00:00.000Z", { projectName: "neofit" }));

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries[0]!.projectName).toBe("neofit");
    expect(resolveProjectNameMock).not.toHaveBeenCalled();
  });

  it("resuelve projectName vía registro para backups viejos sin el campo", async () => {
    resolveProjectNameMock.mockReturnValue("Migrapp");
    makeBackup(tempDir, "bkp_viejo", validManifest("2026-01-01T00:00:00.000Z"));

    const summaries = await listBackupSummaries(tempDir);

    expect(resolveProjectNameMock).toHaveBeenCalledWith("https://example.test/v1", "test");
    expect(summaries[0]!.projectName).toBe("Migrapp");
  });

  it("deja projectName undefined cuando ni el manifest ni el registro resuelven", async () => {
    makeBackup(tempDir, "bkp_sin_nombre", validManifest("2026-01-01T00:00:00.000Z"));

    const summaries = await listBackupSummaries(tempDir);

    expect(summaries[0]!.projectName).toBeUndefined();
  });
});

describe("resolveManagedBackupPath", () => {
  it("rechaza IDs con traversal y '.'/'..'", () => {
    expect(() => resolveManagedBackupPath("/data/backups", "../evil")).toThrow();
    expect(() => resolveManagedBackupPath("/data/backups", ".")).toThrow();
    expect(() => resolveManagedBackupPath("/data/backups", "..")).toThrow();
  });

  it("resuelve IDs seguros dentro del root", () => {
    const resolved = resolveManagedBackupPath("/data/backups", "bkp_2026");

    expect(resolved).toBe(path.resolve("/data/backups", "bkp_2026"));
  });
});