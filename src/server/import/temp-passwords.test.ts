import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { TempPasswordStore, generateTempPassword } from "./temp-passwords";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

describe("generateTempPassword", () => {
  it("produces 32-char passwords with upper, lower and digit", () => {
    for (let i = 0; i < 50; i++) {
      const password = generateTempPassword();
      expect(password).toHaveLength(32);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
    }
  });

  it("is non-deterministic (never repeats in 200 draws)", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      seen.add(generateTempPassword());
    }
    expect(seen.size).toBe(200);
  });

  it("is not derived from any seed input", () => {
    // The same "seed" concept (user id) must not produce the same password twice.
    const a = generateTempPassword();
    const b = generateTempPassword();
    expect(a).not.toBe(b);
    expect(a).not.toContain("user");
  });
});

describe("TempPasswordStore", () => {
  let outputDir: string;

  beforeAll(async () => {
    outputDir = await mkdtemp(path.join(tmpdir(), "temp-passwords-"));
  });

  afterAll(async () => {
    await rm(outputDir, { recursive: true, force: true });
  });

  it("writes the passwords file outside the backup with 0600 permissions", async () => {
    const backupRoot = path.join(outputDir, "bkp_job1");
    await mkdir(backupRoot, { recursive: true });

    const store = new TempPasswordStore(backupRoot, "import_job_1");

    expect(store.filePath).toBe(path.join(outputDir, ".temp-passwords", "import_job_1.json"));
    expect(store.filePath.startsWith(backupRoot)).toBe(false);

    await store.record("u1", "u1@test.com", "pw-one");
    await store.record("u2", undefined, "pw-two");

    const fileStats = await stat(store.filePath);
    expect(fileStats.mode & 0o777).toBe(0o600);

    const dirStats = await stat(path.dirname(store.filePath));
    expect(dirStats.mode & 0o777).toBe(0o700);

    const parsed = JSON.parse(await readFile(store.filePath, "utf8")) as {
      jobId: string;
      entries: Array<{ userId: string; email?: string; password: string }>;
    };
    expect(parsed.jobId).toBe("import_job_1");
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({ userId: "u1", email: "u1@test.com", password: "pw-one" });
    expect(parsed.entries[1]?.userId).toBe("u2");
    expect(parsed.entries[1]?.email).toBeUndefined();
    expect(store.entryCount).toBe(2);
  });

  it("persists incrementally so a crash does not lose earlier passwords", async () => {
    const backupRoot = path.join(outputDir, "bkp_job2");
    await mkdir(backupRoot, { recursive: true });

    const store = new TempPasswordStore(backupRoot, "import_job_2");
    await store.record("u1", "u1@test.com", "pw-1");

    const midWay = JSON.parse(await readFile(store.filePath, "utf8")) as { entries: unknown[] };
    expect(midWay.entries).toHaveLength(1);

    await store.record("u2", "u2@test.com", "pw-2");
    const final = JSON.parse(await readFile(store.filePath, "utf8")) as { entries: unknown[] };
    expect(final.entries).toHaveLength(2);
  });

  it("falls back to an adhoc file name for unsafe or missing job ids", () => {
    const unsafe = new TempPasswordStore(path.join(outputDir, "bkp_x"), "../evil");
    expect(path.basename(unsafe.filePath)).toMatch(/^adhoc_[0-9a-z_.-]+\.json$/i);
    expect(path.dirname(unsafe.filePath)).not.toContain("evil");

    const missing = new TempPasswordStore(path.join(outputDir, "bkp_x"));
    expect(path.basename(missing.filePath)).toMatch(/^adhoc_.+\.json$/);
  });
});