/**
 * Tests para export-orchestrator — valida la derivación del `status` global del
 * summary (C1a), el sellado de `finishedAt` en el manifest (A14), el
 * `restoreOrder` refleja los módulos exportados (B10) y que la retención recibe
 * el backup actual como `keep`.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteServices } from "../appwrite/client";
import type { AppwriteConfig } from "../appwrite/config";
import { deriveExportStatus, exportBackup } from "./export-orchestrator";
import type { ModuleExportResult } from "./types";

const { downloadStorageFileMock } = vi.hoisted(() => ({
  downloadStorageFileMock: vi.fn(),
}));

vi.mock("../appwrite/http-download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../appwrite/http-download")>();
  return { ...actual, downloadStorageFile: downloadStorageFileMock };
});

function makeConfig(outputDir: string): AppwriteConfig {
  return {
    APPWRITE_ENDPOINT: "https://appwrite.example.test/v1",
    APPWRITE_PROJECT_ID: "proj_test",
    APPWRITE_API_KEY: "key_test",
    BACKUP_OUTPUT_DIR: outputDir,
    BACKUP_FORMAT_VERSION: "1.0.0",
    BACKUP_MAX_RETENTION: 5,
  };
}

/** Servicios fake con listas vacías: todos los módulos exportan "complete" sin red. */
function makeEmptyServices(): AppwriteServices {
  const emptyList = async () => ({ total: 0 });
  return {
    client: {} as AppwriteServices["client"],
    databases: {
      list: emptyList,
      listCollections: emptyList,
      listAttributes: emptyList,
      listIndexes: emptyList,
      listDocuments: emptyList,
    } as unknown as AppwriteServices["databases"],
    functions: {} as AppwriteServices["functions"],
    messaging: {} as AppwriteServices["messaging"],
    storage: {
      listBuckets: emptyList,
      listFiles: emptyList,
    } as unknown as AppwriteServices["storage"],
    teams: {
      list: emptyList,
      listMemberships: emptyList,
    } as unknown as AppwriteServices["teams"],
    users: {
      list: emptyList,
    } as unknown as AppwriteServices["users"],
  };
}

describe("deriveExportStatus", () => {
  const result = (status: ModuleExportResult["status"]): ModuleExportResult => ({
    module: "auth",
    status,
    counts: {},
    warnings: [],
    files: [],
  });

  it("complete si todos los módulos están complete", () => {
    expect(deriveExportStatus([result("complete"), result("complete")])).toBe("complete");
  });

  it("partial si algún módulo está partial y ninguno failed", () => {
    expect(deriveExportStatus([result("complete"), result("partial")])).toBe("partial");
  });

  it("failed si algún módulo está failed (aunque haya partials)", () => {
    expect(deriveExportStatus([result("partial"), result("failed")])).toBe("failed");
    expect(deriveExportStatus([result("complete"), result("failed")])).toBe("failed");
  });

  it("complete con lista vacía (sin módulos exportados)", () => {
    expect(deriveExportStatus([])).toBe("complete");
  });
});

describe("exportBackup", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-orch-"));
    downloadStorageFileMock.mockReset();
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("export completo: status complete, manifest con finishedAt y restoreOrder real", async () => {
    const summary = await exportBackup({
      selection: "all",
      config: makeConfig(tempDir),
      services: makeEmptyServices(),
    });

    expect(summary.status).toBe("complete");
    expect(existsSync(summary.backupRoot)).toBe(true);

    const manifest = JSON.parse(readFileSync(path.join(summary.backupRoot, "manifest.json"), "utf8")) as {
      finishedAt?: string;
      exportedAt: string;
      restoreOrder: string[];
      moduleStatus: Record<string, string>;
    };
    expect(typeof manifest.finishedAt).toBe("string");
    expect(manifest.exportedAt).toMatch(/^\d{4}-/);
    expect(manifest.restoreOrder).toEqual(["auth", "databases", "storage"]);
    expect(manifest.moduleStatus).toEqual({ auth: "complete", databases: "complete", storage: "complete" });
  });

  it("restoreOrder refleja solo los módulos seleccionados (B10)", async () => {
    const summary = await exportBackup({
      selection: "auth",
      config: makeConfig(tempDir),
      services: makeEmptyServices(),
    });

    const manifest = JSON.parse(readFileSync(path.join(summary.backupRoot, "manifest.json"), "utf8")) as {
      restoreOrder: string[];
      modules: string[];
    };
    expect(manifest.modules).toEqual(["project", "auth"]);
    expect(manifest.restoreOrder).toEqual(["auth"]);
  });

  it("módulo que lanza: status failed en el summary y moduleStatus.failed en el manifest", async () => {
    const services = makeEmptyServices();
    services.teams.list = (async () => {
      throw new Error("boom auth");
    }) as unknown as AppwriteServices["teams"]["list"];

    const summary = await exportBackup({
      selection: "all",
      config: makeConfig(tempDir),
      services,
    });

    expect(summary.status).toBe("failed");

    const manifest = JSON.parse(readFileSync(path.join(summary.backupRoot, "manifest.json"), "utf8")) as {
      moduleStatus: Record<string, string>;
      warnings: string[];
    };
    expect(manifest.moduleStatus.auth).toBe("failed");
    expect(manifest.warnings.join(" ")).toContain("boom auth");
  });

  it("download de storage fallido: status partial", async () => {
    downloadStorageFileMock.mockRejectedValue(new Error("HTTP 500"));

    const services = makeEmptyServices();
    services.storage.listBuckets = (async () => ({
      total: 1,
      buckets: [{ $id: "bucket1", name: "b1" }],
    })) as unknown as AppwriteServices["storage"]["listBuckets"];
    services.storage.listFiles = (async () => ({
      total: 1,
      files: [{ $id: "file1", name: "f.txt", mimeType: "text/plain", sizeOriginal: 10 }],
    })) as unknown as AppwriteServices["storage"]["listFiles"];

    const summary = await exportBackup({
      selection: "storage",
      config: makeConfig(tempDir),
      services,
    });

    expect(summary.status).toBe("partial");
    expect(downloadStorageFileMock).toHaveBeenCalledTimes(1);
  });

  it("la retención protege el backup actual: sobrevive y se podan los old", async () => {
    // BACKUP_MAX_RETENTION=1 con 2 backups previos: el actual (keep) sobrevive
    // y los old se podan según la política.
    for (const minutesAgo of [10, 5]) {
      const dir = path.join(tempDir, `old_${minutesAgo}`);
      mkdirSync(dir, { recursive: true });
      const when = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      const manifest = {
        formatVersion: "1.0.0",
        exportedAt: when,
        endpoint: "https://appwrite.example.test/v1",
        projectId: "proj_test",
        modules: ["project", "auth"],
        counts: {},
        restoreOrder: ["auth"],
        warnings: [],
        checksums: {},
        moduleStatus: { auth: "complete" },
      };
      writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    }

    const summary = await exportBackup({
      selection: "auth",
      config: { ...makeConfig(tempDir), BACKUP_MAX_RETENTION: 1 },
      services: makeEmptyServices(),
    });

    expect(existsSync(summary.backupRoot)).toBe(true);
    // max=1: la única plaza la ocupa el más reciente por finishedAt??exportedAt.
    // El actual está protegido por keep; los two old quedan fuera y se podan.
    expect(existsSync(path.join(tempDir, "old_10"))).toBe(false);
    expect(existsSync(path.join(tempDir, "old_5"))).toBe(false);
  });
});