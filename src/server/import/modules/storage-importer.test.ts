import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppwriteException } from "node-appwrite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteServices } from "../../appwrite/client";
import { IdRemapper } from "../id-remapper";
import { importStorage } from "./storage-importer";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

async function writeBackupFile(root: string, relative: string, content: string): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

function createMockServices() {
  return {
    storage: {
      getBucket: vi.fn().mockRejectedValue(new Error("not found")),
      createBucket: vi.fn().mockResolvedValue({ $id: "b_created" }),
      createFile: vi.fn().mockResolvedValue({ $id: "f_created" }),
    },
  } as unknown as AppwriteServices;
}

describe("importStorage", () => {
  let outputDir: string;
  let backupRoot: string;
  let services: AppwriteServices;
  let remapper: IdRemapper;

  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env["IMPORT_MAX_BLOB_BYTES"];
    outputDir = await mkdtemp(path.join(tmpdir(), "storage-import-"));
    backupRoot = path.join(outputDir, "bkp_1");
    await mkdir(backupRoot, { recursive: true });
    services = createMockServices();
    remapper = new IdRemapper();
  });

  afterEach(async () => {
    delete process.env["IMPORT_MAX_BLOB_BYTES"];
    await rm(outputDir, { recursive: true, force: true });
  });

  async function seedBucket(fileLine: Record<string, unknown>, blobContent = "BLOB"): Promise<void> {
    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1", name: "Bucket 1" } }]));
    await writeBackupFile(backupRoot, "storage/bucket_b1/files.ndjson", `${JSON.stringify(fileLine)}\n`);
    if (typeof fileLine.blobPath === "string") {
      await writeBackupFile(backupRoot, fileLine.blobPath, blobContent);
    }
  }

  it("imports bucket and files, remapping permissions and mapping files as type 'file' (A6 bug)", async () => {
    remapper.addMapping("user", "u_src", "u_dest");
    await seedBucket({
      $id: "f1",
      name: "a.png",
      mimeType: "image/png",
      blobPath: "storage/bucket_b1/blobs/f1.png",
      $permissions: ['read("user:u_src")'],
    });

    const addMappingSpy = vi.spyOn(remapper, "addMapping");
    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.created).toBe(2); // bucket + file

    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).toHaveBeenCalledWith(
      expect.objectContaining({
        bucketId: "b1",
        fileId: "f1",
        permissions: ['read("user:u_dest")'],
      }),
    );
    // Los archivos se mapean como "file", no como "bucket".
    expect(addMappingSpy).toHaveBeenCalledWith("file", "f1", "f_created");
    expect(addMappingSpy).toHaveBeenCalledWith("bucket", "b1", "b_created");
  });

  it("blocks blobPath traversal outside the backup root (C3)", async () => {
    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      backupRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "f1", blobPath: "../outside.png" })}\n`,
    );
    await writeFile(path.join(outputDir, "outside.png"), "SECRET", "utf8");

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("traversal"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("blocks the sibling-prefix attack (root + 'SIBLE' passed the old prefix check) (C3)", async () => {
    // El root es <outputDir>/bkp_x; un hermano <outputDir>/bkp_xSIBLE pasa
    // startsWith(root) SIN separador pero no con separador.
    const siblingRoot = `${outputDir}${path.sep}bkp_xSIBLE`;
    await mkdir(siblingRoot, { recursive: true });
    await writeFile(path.join(siblingRoot, "evil.txt"), "SECRET", "utf8");

    const attackRoot = path.join(outputDir, "bkp_x");
    await writeBackupFile(attackRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      attackRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "f1", blobPath: "../bkp_xSIBLE/evil.txt" })}\n`,
    );

    const result = await importStorage(services, attackRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("traversal"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("rejects symlinked blobs (C3)", async () => {
    await mkdir(path.join(backupRoot, "storage", "bucket_b1", "blobs"), { recursive: true });
    await writeFile(path.join(outputDir, "secret.txt"), "SECRET", "utf8");
    await symlink(path.join(outputDir, "secret.txt"), path.join(backupRoot, "storage", "bucket_b1", "blobs", "evil.png"));

    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      backupRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "f1", blobPath: "storage/bucket_b1/blobs/evil.png" })}\n`,
    );

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("symlink"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("rejects blobs reached through a symlinked parent directory escaping the root (C3)", async () => {
    const outsideDir = path.join(outputDir, "outside_dir");
    await mkdir(outsideDir, { recursive: true });
    await writeFile(path.join(outsideDir, "f1.png"), "SECRET", "utf8");
    await mkdir(path.join(backupRoot, "storage", "bucket_b1"), { recursive: true });
    await symlink(outsideDir, path.join(backupRoot, "storage", "bucket_b1", "blobs"));

    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      backupRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "f1", blobPath: "storage/bucket_b1/blobs/f1.png" })}\n`,
    );

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("escapes the backup root"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("rejects unsafe bucket.$id before path interpolation (C3)", async () => {
    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "../../evil" } }]));

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("safe path segment"))).toBe(true);
    const mocks = services as unknown as { storage: { createBucket: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createBucket).not.toHaveBeenCalled();
  });

  it("rejects unsafe file.$id before path interpolation (C3)", async () => {
    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      backupRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "../evil", blobPath: "storage/bucket_b1/blobs/x" })}\n`,
    );

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("safe path segment"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("enforces the blob size limit (C3/M6)", async () => {
    process.env["IMPORT_MAX_BLOB_BYTES"] = "4";
    await seedBucket({ $id: "f1", blobPath: "storage/bucket_b1/blobs/f1.png" }, "12345678");

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("exceeds size limit"))).toBe(true);
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    expect(mocks.storage.createFile).not.toHaveBeenCalled();
  });

  it("allows blobs under the default limit", async () => {
    await seedBucket({ $id: "f1", blobPath: "storage/bucket_b1/blobs/f1.png" }, "tiny");

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.created).toBe(2);
  });

  it("detects duplicate files via error.code === 409 (M4)", async () => {
    const mocks = services as unknown as { storage: { createFile: ReturnType<typeof vi.fn> } };
    mocks.storage.createFile.mockRejectedValue(new AppwriteException("Conflict", 409));
    await seedBucket({ $id: "f1", blobPath: "storage/bucket_b1/blobs/f1.png" });

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.errors).toHaveLength(0);
    expect(result.skipped).toBe(1);
    expect(result.created).toBe(1); // solo el bucket
  });

  it("reports invalid NDJSON lines and corrupt buckets.json instead of skipping silently", async () => {
    await writeBackupFile(backupRoot, "storage/buckets.json", JSON.stringify([{ bucket: { $id: "b1" } }]));
    await writeBackupFile(
      backupRoot,
      "storage/bucket_b1/files.ndjson",
      `${JSON.stringify({ $id: "f1", blobPath: "" })}\n{invalid\n`,
    );

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("1 línea(s) NDJSON inválida(s)"))).toBe(true);
  });

  it("fails loudly on corrupt buckets.json", async () => {
    await writeBackupFile(backupRoot, "storage/buckets.json", "{invalid json");

    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("failed");
    expect(result.errors.some((error) => error.includes("not valid JSON"))).toBe(true);
  });

  it("returns complete with no errors when the backup has no storage module", async () => {
    const result = await importStorage(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.created).toBe(0);
    expect(result.errors).toHaveLength(0);
  });
});