import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IdRemapper, remapPermissionStrings } from "./id-remapper";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

const TARGET = { endpoint: "https://appwrite.test", projectId: "proj_dest" };

function mappingsKey(target: { endpoint: string; projectId: string }): string {
  return createHash("sha256").update(`${target.endpoint}\n${target.projectId}`, "utf8").digest("hex");
}

describe("IdRemapper persistence (A6)", () => {
  let outputDir: string;

  beforeEach(async () => {
    outputDir = await mkdtemp(path.join(tmpdir(), "id-mappings-"));
    process.env["BACKUP_OUTPUT_DIR"] = outputDir;
  });

  afterEach(async () => {
    delete process.env["BACKUP_OUTPUT_DIR"];
    await rm(outputDir, { recursive: true, force: true });
  });

  it("saves and loads mappings outside the backup, keyed by sha256(endpoint+projectId)", async () => {
    const remapper = new IdRemapper();
    remapper.addMapping("user", "u_src", "u_dest");
    remapper.addMapping("file", "f_src", "f_dest");
    remapper.addMapping("bucket", "b_src", "b_dest");

    const backupRoot = path.join(outputDir, "bkp_1");
    await mkdir(backupRoot, { recursive: true });
    await remapper.save(TARGET);

    const expectedPath = path.join(outputDir, "id-mappings", `${mappingsKey(TARGET)}.json`);
    const raw = await readFile(expectedPath, "utf8");
    const store = JSON.parse(raw) as { mappings: Array<{ source: string; destination: string; type: string }> };
    expect(store.mappings).toHaveLength(3);
    expect(store.mappings).toContainEqual({ source: "u_src", destination: "u_dest", type: "user" });
    // El archivo NO vive dentro del backup.
    expect(expectedPath.startsWith(backupRoot)).toBe(false);

    const loaded = await IdRemapper.load({ backupRoot, ...TARGET });
    expect(loaded.getDestination("user", "u_src")).toBe("u_dest");
    expect(loaded.getDestination("file", "f_src")).toBe("f_dest");
    expect(loaded.getDestination("bucket", "b_src")).toBe("b_dest");
  });

  it("keeps mappings of different targets in separate files", async () => {
    const remapper = new IdRemapper();
    remapper.addMapping("user", "u_src", "u_dest");
    await remapper.save(TARGET);

    const otherTarget = { endpoint: "https://other.test", projectId: "proj_other" };
    const loaded = await IdRemapper.load({ backupRoot: path.join(outputDir, "bkp_1"), ...otherTarget });
    expect(loaded.getDestination("user", "u_src")).toBeUndefined();
  });

  it("loads an empty remapper when no mappings file exists yet", async () => {
    const loaded = await IdRemapper.load({ backupRoot: path.join(outputDir, "bkp_1"), ...TARGET });
    expect(loaded.getDestination("user", "anything")).toBeUndefined();
  });

  it("ignores a corrupted mappings file (invalid JSON or failed Zod validation)", async () => {
    const mappingsDir = path.join(outputDir, "id-mappings");
    await mkdir(mappingsDir, { recursive: true });
    const filePath = path.join(mappingsDir, `${mappingsKey(TARGET)}.json`);

    await writeFile(filePath, "{not json", "utf8");
    const afterGarbage = await IdRemapper.load({ backupRoot: path.join(outputDir, "bkp_1"), ...TARGET });
    expect(afterGarbage.getDestination("user", "u_src")).toBeUndefined();

    await writeFile(filePath, JSON.stringify({ mappings: "nope", createdAt: "2026-12-29T00:00:00.000Z" }), "utf8");
    const afterInvalidShape = await IdRemapper.load({ backupRoot: path.join(outputDir, "bkp_1"), ...TARGET });
    expect(afterInvalidShape.getDestination("user", "u_src")).toBeUndefined();

    await writeFile(
      filePath,
      JSON.stringify({
        mappings: [{ source: "u_src", destination: "u_dest", type: "not-a-real-type" }],
        createdAt: "2026-12-29T00:00:00.000Z",
      }),
      "utf8",
    );
    const afterInvalidType = await IdRemapper.load({ backupRoot: path.join(outputDir, "bkp_1"), ...TARGET });
    expect(afterInvalidType.getDestination("user", "u_src")).toBeUndefined();
  });

  it("ignores the legacy import-id-mappings.json inside the backup (compat)", async () => {
    const backupRoot = path.join(outputDir, "bkp_legacy");
    await mkdir(backupRoot, { recursive: true });
    await writeFile(
      path.join(backupRoot, "import-id-mappings.json"),
      JSON.stringify({
        mappings: [{ source: "u_src", destination: "u_evil", type: "user" }],
        createdAt: "2026-12-29T00:00:00.000Z",
      }),
      "utf8",
    );

    const loaded = await IdRemapper.load({ backupRoot, ...TARGET });
    // El mapping presembrado dentro del backup NO se carga.
    expect(loaded.getDestination("user", "u_src")).toBeUndefined();
  });
});

describe("remapPermissionStrings", () => {
  it("remaps user and team ids, leaving unknown ids and roles untouched", () => {
    const remapper = new IdRemapper();
    remapper.addMapping("user", "u_src", "u_dest");
    remapper.addMapping("team", "t_src", "t_dest");

    expect(
      remapPermissionStrings(
        ['read("user:u_src")', 'write("team:t_src")', "role:all", 'read("user:unknown")'],
        remapper,
      ),
    ).toEqual(['read("user:u_dest")', 'write("team:t_dest")', "role:all", 'read("user:unknown")']);
  });

  it("does not remap ids that merely share a prefix", () => {
    const remapper = new IdRemapper();
    remapper.addMapping("user", "u_src", "u_dest");
    remapper.addMapping("user", "u_srcX", "u_srcX_dest");

    expect(remapPermissionStrings(['read("user:u_src")'], remapper)).toEqual(['read("user:u_dest")']);
    expect(remapPermissionStrings(['read("user:u_srcX")'], remapper)).toEqual(['read("user:u_srcX_dest")']);
  });
});