import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteServices } from "../appwrite/client";
import type { AppwriteConfig } from "../appwrite/config";
import { sha256String } from "../backup/checksum-service";
import { importBackup, parseImportSelection } from "./import-orchestrator";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

const ENDPOINT = "https://appwrite.test";
const PROJECT_ID = "proj_dest";

function createMockServices() {
  return {
    users: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "u_created" }),
      list: vi.fn().mockResolvedValue({ users: [], total: 0 }),
      updateLabels: vi.fn().mockResolvedValue({}),
      updatePrefs: vi.fn().mockResolvedValue({}),
    },
    teams: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "t_created" }),
      createMembership: vi.fn().mockResolvedValue({ $id: "m_created" }),
    },
    storage: {
      getBucket: vi.fn().mockRejectedValue(new Error("not found")),
      createBucket: vi.fn().mockResolvedValue({ $id: "b_created" }),
      createFile: vi.fn().mockResolvedValue({ $id: "f_created" }),
    },
    databases: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "db_dest" }),
      getCollection: vi.fn().mockRejectedValue(new Error("not found")),
      createCollection: vi.fn().mockResolvedValue({ $id: "coll_dest" }),
      getDocument: vi.fn().mockRejectedValue(new Error("not found")),
      createDocument: vi.fn().mockResolvedValue({ $id: "doc_dest" }),
      getAttribute: vi.fn().mockResolvedValue({ status: "available" }),
      createStringAttribute: vi.fn().mockResolvedValue({}),
      createIndex: vi.fn().mockResolvedValue({}),
    },
  } as unknown as AppwriteServices;
}

async function writeBackupFile(root: string, relative: string, content: string): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

/**
 * Construye un backup mínimo válido (solo auth) con checksums correctos,
 * como produciría el export.
 */
async function makeValidBackup(outputDir: string, backupName = "bkp_test"): Promise<string> {
  const backupRoot = path.join(outputDir, backupName);

  const files: Record<string, string> = {
    "project.json": JSON.stringify({ exportedAt: "2026-12-29T00:00:00.000Z", endpoint: ENDPOINT, projectId: "proj_src" }),
    "auth/users.ndjson": `${JSON.stringify({ $id: "u1", email: "u1@test.com", name: "Uno" })}\n`,
    "auth/teams.ndjson": "",
    "auth/memberships.ndjson": "",
  };

  for (const [relative, content] of Object.entries(files)) {
    await writeBackupFile(backupRoot, relative, content);
  }

  const checksums: Record<string, string> = {};
  for (const [relative, content] of Object.entries(files)) {
    checksums[relative] = sha256String(content);
  }

  const manifest = {
    formatVersion: "1.0.0",
    exportedAt: "2026-12-29T00:00:00.000Z",
    endpoint: "https://appwrite-src.test",
    projectId: "proj_src",
    modules: ["project", "auth"],
    counts: { users: 1 },
    restoreOrder: ["auth", "databases", "storage"],
    warnings: [],
    checksums,
    moduleStatus: { auth: "complete" },
  };

  await writeFile(path.join(backupRoot, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return backupRoot;
}

describe("parseImportSelection (A8, fail-closed)", () => {
  it('returns all modules for "all" and undefined', () => {
    expect(parseImportSelection("all")).toEqual({ modules: ["auth", "databases", "storage"] });
    expect(parseImportSelection(undefined)).toEqual({ modules: ["auth", "databases", "storage"] });
  });

  it("normalizes, deduplicates and preserves order", () => {
    expect(parseImportSelection("databases, auth ,DATABASES")).toEqual({ modules: ["databases", "auth"] });
  });

  it("throws on unknown modules instead of falling back to everything", () => {
    expect(() => parseImportSelection("auth,bogus")).toThrow(/desconocidos/i);
    expect(() => parseImportSelection("bogus")).toThrow(/desconocidos/i);
  });

  it("throws on an empty selection", () => {
    expect(() => parseImportSelection("")).toThrow(/vacía/i);
    expect(() => parseImportSelection("  ")).toThrow(/vacía/i);
  });
});

describe("importBackup (C4: validateBackup integrado)", () => {
  let outputDir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    outputDir = await mkdtemp(path.join(tmpdir(), "import-orch-"));
    process.env["BACKUP_OUTPUT_DIR"] = outputDir;
  });

  afterEach(async () => {
    delete process.env["BACKUP_OUTPUT_DIR"];
    await rm(outputDir, { recursive: true, force: true });
  });

  function makeConfig(): AppwriteConfig {
    return {
      APPWRITE_ENDPOINT: ENDPOINT,
      APPWRITE_PROJECT_ID: PROJECT_ID,
      APPWRITE_API_KEY: "key",
      BACKUP_OUTPUT_DIR: outputDir,
      BACKUP_FORMAT_VERSION: "1.0.0",
      BACKUP_MAX_RETENTION: 5,
    };
  }

  it("imports a valid backup", async () => {
    const backupRoot = await makeValidBackup(outputDir);
    const services = createMockServices();

    const result = await importBackup({
      selection: { modules: ["auth"] },
      config: makeConfig(),
      services,
      backupPath: path.basename(backupRoot),
    });

    expect(result.status).toBe("complete");
    expect(result.modules).toHaveLength(1);
    expect(result.modules[0]?.module).toBe("auth");
    expect(result.modules[0]?.created).toBe(1);
    expect(result.validationErrors).toBeUndefined();

    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };
    expect(mocks.users.create).toHaveBeenCalledTimes(1);
  });

  it("aborts with a corrupted backup and lists the validation errors (C4)", async () => {
    const backupRoot = await makeValidBackup(outputDir);
    // Tamper: el contenido ya no coincide con el checksum del manifest.
    await writeFile(path.join(backupRoot, "auth", "users.ndjson"), '{"$id":"tampered"}\n', "utf8");

    const services = createMockServices();
    const result = await importBackup({
      selection: { modules: ["auth"] },
      config: makeConfig(),
      services,
      backupPath: path.basename(backupRoot),
    });

    expect(result.status).toBe("failed");
    expect(result.validationErrors?.length).toBeGreaterThan(0);
    expect(result.validationErrors?.some((error) => error.includes("checksum.mismatch"))).toBe(true);
    expect(result.modules).toHaveLength(0);

    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };
    expect(mocks.users.create).not.toHaveBeenCalled();
  });

  it("aborts when the backup has no manifest", async () => {
    const backupRoot = path.join(outputDir, "bkp_no_manifest");
    await writeBackupFile(backupRoot, "auth/users.ndjson", '{"$id":"u1"}\n');

    const services = createMockServices();
    const result = await importBackup({
      selection: { modules: ["auth"] },
      config: makeConfig(),
      services,
      backupPath: path.basename(backupRoot),
    });

    expect(result.status).toBe("failed");
    expect(result.validationErrors?.some((error) => error.includes("manifest.missing"))).toBe(true);
  });

  it("proceeds with a corrupted backup only when skipValidation is explicit (C4)", async () => {
    const backupRoot = await makeValidBackup(outputDir);
    await writeFile(path.join(backupRoot, "auth", "users.ndjson"), '{"$id":"tampered","email":"t@t.com","name":"T"}\n', "utf8");

    const services = createMockServices();
    const result = await importBackup({
      selection: { modules: ["auth"] },
      config: makeConfig(),
      services,
      backupPath: path.basename(backupRoot),
      skipValidation: true,
    });

    expect(result.validationSkipped).toBe(true);
    expect(result.status).toBe("complete");

    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };
    expect(mocks.users.create).toHaveBeenCalledTimes(1);
  });

  it("persists id mappings outside the backup (A6)", async () => {
    const backupRoot = await makeValidBackup(outputDir);

    const result = await importBackup({
      selection: { modules: ["auth"] },
      config: makeConfig(),
      services: createMockServices(),
      backupPath: path.basename(backupRoot),
    });

    expect(result.status).toBe("complete");

    const { readdir } = await import("node:fs/promises");
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update(`${ENDPOINT}\n${PROJECT_ID}`, "utf8").digest("hex");
    const mappingsDir = path.join(outputDir, "id-mappings");
    expect(await readdir(mappingsDir)).toContain(`${key}.json`);
  });
});