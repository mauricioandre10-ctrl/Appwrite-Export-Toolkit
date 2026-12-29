import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256String } from "../backup/checksum-service";
import { extractUserIdsFromPermissions, findLikelyFileReferences, validateBackup } from "./backup-validator";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

type ManifestShape = {
  formatVersion: string;
  exportedAt: string;
  endpoint: string;
  projectId: string;
  modules: string[];
  counts: Record<string, number>;
  restoreOrder: string[];
  warnings: string[];
  checksums: Record<string, string>;
  moduleStatus?: Record<string, string>;
};

/**
 * Construye un backup mínimo válido (solo auth) con checksums correctos.
 * Devuelve los archivos escritos y el manifest, para poder mutarlos en los tests.
 */
async function makeValidBackup(root: string): Promise<{ files: Record<string, string>; manifest: ManifestShape }> {
  const files: Record<string, string> = {
    "project.json": JSON.stringify({ exportedAt: "2026-12-29T00:00:00.000Z", endpoint: "https://appwrite.test", projectId: "proj_1" }),
    "auth/users.ndjson": `${JSON.stringify({ $id: "u1", email: "u1@test.com", name: "Uno" })}\n`,
    "auth/teams.ndjson": "",
    "auth/memberships.ndjson": "",
  };

  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }

  const checksums: Record<string, string> = {};
  for (const [relative, content] of Object.entries(files)) {
    checksums[relative] = sha256String(content);
  }

  const manifest: ManifestShape = {
    formatVersion: "1.0.0",
    exportedAt: "2026-12-29T00:00:00.000Z",
    endpoint: "https://appwrite.test",
    projectId: "proj_1",
    modules: ["project", "auth"],
    counts: { users: 1 },
    restoreOrder: ["auth", "databases", "storage"],
    warnings: [],
    checksums,
    moduleStatus: { auth: "complete" },
  };

  await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { files, manifest };
}

async function writeManifest(root: string, manifest: ManifestShape): Promise<void> {
  await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

async function writeNested(root: string, relative: string, content: string): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

describe("validateBackup (C4b)", () => {
  let backupRoot: string;

  beforeEach(async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "validate-backup-"));
    backupRoot = path.join(outputDir, "bkp_1");
    await mkdir(backupRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(path.dirname(backupRoot), { recursive: true, force: true });
  });

  it("accepts a well-formed backup", async () => {
    await makeValidBackup(backupRoot);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(true);
    expect(result.counts.errors).toBe(0);
    expect(result.counts.users).toBe(1);
    expect(result.counts.checksums).toBe(4);
  });

  it("flags a tampered file (checksum mismatch)", async () => {
    await makeValidBackup(backupRoot);
    await writeFile(path.join(backupRoot, "auth", "users.ndjson"), '{"$id":"tampered"}\n', "utf8");

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksum.mismatch")).toBe(true);
  });

  it("flags files on disk that are not covered by manifest.checksums", async () => {
    await makeValidBackup(backupRoot);
    await writeFile(path.join(backupRoot, "auth", "extra.ndjson"), "{}\n", "utf8");

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksum.missing_entry" && issue.path === "auth/extra.ndjson")).toBe(true);
  });

  it("treats empty checksums as an error", async () => {
    const { manifest } = await makeValidBackup(backupRoot);
    manifest.checksums = {};
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksums.empty")).toBe(true);
  });

  it("flags invalid NDJSON lines as an error per file", async () => {
    const { manifest } = await makeValidBackup(backupRoot);
    const badContent = '{"$id":"u1"}\n{invalid\n';
    await writeFile(path.join(backupRoot, "auth", "users.ndjson"), badContent, "utf8");
    manifest.checksums["auth/users.ndjson"] = sha256String(badContent);
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    const issue = result.issues.find((entry) => entry.code === "ndjson.invalid_lines");
    expect(issue).toBeDefined();
    expect(issue?.message).toContain("1 invalid NDJSON line");
  });

  it("flags blobPath escaping the backup root", async () => {
    const { manifest } = await makeValidBackup(backupRoot);

    const bucketsContent = JSON.stringify([{ bucket: { $id: "b1" } }]);
    const filesContent = `${JSON.stringify({ $id: "f1", blobPath: "../../../etc/passwd" })}\n`;
    await writeNested(backupRoot, "storage/buckets.json", bucketsContent);
    await writeNested(backupRoot, "storage/bucket_b1/files.ndjson", filesContent);

    manifest.modules = ["project", "auth", "storage"];
    manifest.checksums["storage/buckets.json"] = sha256String(bucketsContent);
    manifest.checksums["storage/bucket_b1/files.ndjson"] = sha256String(filesContent);
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "storage.blob_escape")).toBe(true);
  });

  it("flags symlinks inside the backup", async () => {
    await makeValidBackup(backupRoot);
    await symlink("/etc/hostname", path.join(backupRoot, "auth", "evil.link"));

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "backup.symlink")).toBe(true);
  });

  it("warns strongly when manifest counts are missing", async () => {
    const { manifest } = await makeValidBackup(backupRoot);
    manifest.counts = {};
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    // Los warnings no tumban la validación, pero se reportan.
    expect(result.ok).toBe(true);
    expect(result.issues.some((issue) => issue.code === "count.missing" && issue.path === "auth/users.ndjson")).toBe(true);
  });

  it("validates storage from disk even when manifest.modules omits it (disk-derived expectations)", async () => {
    const { manifest } = await makeValidBackup(backupRoot);

    const bucketsContent = JSON.stringify([{ bucket: { $id: "b1" } }]);
    const filesContent = `${JSON.stringify({ $id: "f1", blobPath: "storage/bucket_b1/blobs/f1.png" })}\n`;
    await writeNested(backupRoot, "storage/buckets.json", bucketsContent);
    await writeNested(backupRoot, "storage/bucket_b1/files.ndjson", filesContent);

    // El manifest NO declara storage (input del atacante): la validación se
    // ejecuta de todos modos porque el directorio existe en disco.
    manifest.modules = ["project", "auth"];
    manifest.checksums["storage/buckets.json"] = sha256String(bucketsContent);
    manifest.checksums["storage/bucket_b1/files.ndjson"] = sha256String(filesContent);
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    // El blob referenciado no existe → solo se detecta si storage se validó.
    expect(result.issues.some((issue) => issue.code === "storage.blob_missing")).toBe(true);
    expect(result.issues.some((issue) => issue.code === "manifest.module_not_declared")).toBe(true);
  });

  it("rejects a backup without a manifest", async () => {
    await mkdir(path.join(backupRoot, "auth"), { recursive: true });
    await writeFile(path.join(backupRoot, "auth", "users.ndjson"), '{"$id":"u1"}\n', "utf8");

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "manifest.missing")).toBe(true);
  });

  it("flags checksum entries that escape the backup root", async () => {
    const { manifest } = await makeValidBackup(backupRoot);
    manifest.checksums["../../etc/passwd"] = "deadbeef";
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksum.path_escape")).toBe(true);
  });

  it("flags unsafe bucket and file ids used to build paths", async () => {
    const { manifest } = await makeValidBackup(backupRoot);

    const bucketsContent = JSON.stringify([{ bucket: { $id: "../evil" } }]);
    await writeNested(backupRoot, "storage/buckets.json", bucketsContent);
    manifest.modules = ["project", "auth", "storage"];
    manifest.checksums["storage/buckets.json"] = sha256String(bucketsContent);
    await writeManifest(backupRoot, manifest);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "storage.bucket_id_invalid")).toBe(true);
  });
});

describe("extractUserIdsFromPermissions", () => {
  it("extracts unique user IDs from Appwrite permission strings", () => {
    expect(
      extractUserIdsFromPermissions([
        'read("user:abc123")',
        'update("user:def456")',
        'delete("user:abc123")',
        'read("users")',
      ]),
    ).toEqual(["abc123", "def456"]);
  });
});

describe("findLikelyFileReferences", () => {
  it("finds file references in common document fields", () => {
    expect(
      findLikelyFileReferences(
        {
          photo: "file_123456",
          imageUrls: ["img_abcdef", "https://example.com/image.png"],
          nested: { attachment: "att_999999" },
        },
        "doc",
      ),
    ).toEqual([
      { path: "doc.photo", fileId: "file_123456" },
      { path: "doc.imageUrls", fileId: "img_abcdef" },
      { path: "doc.nested.attachment", fileId: "att_999999" },
    ]);
  });
});
