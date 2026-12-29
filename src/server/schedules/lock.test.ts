/**
 * Tests para el módulo de locks de schedules (A16) — adquisición atómica con
 * token único dentro del lock dir, heartbeat de mtime cada 60s, recuperación
 * de locks stale y liberación solo cuando el token coincide (anti-TOCTOU).
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, utimesSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("schedules lock", () => {
  let tempDir: string;
  let originalEnv: string | undefined;
  let currentLock: typeof import("./lock") | null = null;
  const acquired: string[] = [];

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-lock-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    vi.resetModules();
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();
    currentLock = await import("./lock");
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const id of acquired) {
      currentLock?.releaseLock(id);
    }
    acquired.length = 0;
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  function lockDir(id: string): string {
    return path.join(tempDir, ".schedules", `${id}.lock`);
  }

  function tokenFile(id: string): string {
    return path.join(lockDir(id), "token");
  }

  function track(id: string): void {
    acquired.push(id);
  }

  it("acquires atomically, writes a token file, and releases", async () => {
    const { acquireLock, releaseLock } = currentLock!;

    expect(acquireLock("sch_abc")).toBe(true);
    track("sch_abc");
    expect(existsSync(lockDir("sch_abc"))).toBe(true);
    // Token único dentro del lock dir.
    const token = readFileSync(tokenFile("sch_abc"), "utf-8").trim();
    expect(token).toMatch(/^[a-f0-9]{32}$/);

    // Segundo intento fallido mientras el lock está tomado.
    expect(acquireLock("sch_abc")).toBe(false);

    releaseLock("sch_abc");
    expect(existsSync(lockDir("sch_abc"))).toBe(false);

    // Tras liberar, se puede volver a adquirir.
    expect(acquireLock("sch_abc")).toBe(true);
    releaseLock("sch_abc");
  });

  it("supports multiple distinct lock IDs", async () => {
    const { acquireLock, releaseLock } = currentLock!;

    expect(acquireLock("sch_one")).toBe(true);
    track("sch_one");
    expect(acquireLock("sch_two")).toBe(true);
    track("sch_two");

    releaseLock("sch_one");
    expect(existsSync(lockDir("sch_one"))).toBe(false);
    expect(existsSync(lockDir("sch_two"))).toBe(true);

    expect(acquireLock("sch_one")).toBe(true);
    releaseLock("sch_one");
    releaseLock("sch_two");
  });

  it("recovers a stale lock (mtime older than 30 min)", async () => {
    const { acquireLock, releaseLock } = currentLock!;

    // Lock huérfano: dir + token con mtime de hace 31 minutos.
    mkdirSync(lockDir("sch_stale"), { recursive: true });
    writeFileSync(tokenFile("sch_stale"), "deadbeef", "utf-8");
    const old = new Date(Date.now() - 31 * 60 * 1000);
    utimesSync(lockDir("sch_stale"), old, old);

    expect(acquireLock("sch_stale")).toBe(true);
    track("sch_stale");
    // El recuperador escribe su propio token.
    expect(readFileSync(tokenFile("sch_stale"), "utf-8").trim()).not.toBe("deadbeef");

    releaseLock("sch_stale");
  });

  it("does not treat a fresh lock as stale", async () => {
    const { acquireLock } = currentLock!;
    expect(acquireLock("sch_fresh")).toBe(true);
    track("sch_fresh");
    expect(acquireLock("sch_fresh")).toBe(false);
  });

  it("keeps a foreign lock when the token does not match on release", async () => {
    const { acquireLock, releaseLock } = currentLock!;

    expect(acquireLock("sch_taken")).toBe(true);
    track("sch_taken");

    // Otro proceso recupera el lock y toma posesión con un token nuevo.
    writeFileSync(tokenFile("sch_taken"), "f" + "0".repeat(31), "utf-8");

    releaseLock("sch_taken");
    // El lock ajeno NO se elimina.
    expect(existsSync(lockDir("sch_taken"))).toBe(true);
    expect(readFileSync(tokenFile("sch_taken"), "utf-8").trim()).toBe("f" + "0".repeat(31));
  });

  it("heartbeats the lock mtime every 60s while held", async () => {
    vi.useFakeTimers();
    const { acquireLock, releaseLock, LOCK_HEARTBEAT_MS } = currentLock!;

    expect(acquireLock("sch_hb")).toBe(true);
    track("sch_hb");

    // Simular un lock "viejo" y comprobar que el heartbeat lo refresca.
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lockDir("sch_hb"), old, old);

    vi.advanceTimersByTime(LOCK_HEARTBEAT_MS);

    const age = Date.now() - statSync(lockDir("sch_hb")).mtimeMs;
    expect(age).toBeLessThan(5_000);

    releaseLock("sch_hb");
  });

  it("stops heartbeating after release", async () => {
    vi.useFakeTimers();
    const { acquireLock, releaseLock, LOCK_HEARTBEAT_MS } = currentLock!;

    expect(acquireLock("sch_stop")).toBe(true);
    track("sch_stop");
    releaseLock("sch_stop");

    // Recrear el dir manualmente: el heartbeat ya no debe tocar su mtime.
    mkdirSync(lockDir("sch_stop"), { recursive: true });
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(lockDir("sch_stop"), old, old);

    vi.advanceTimersByTime(LOCK_HEARTBEAT_MS * 2);

    const age = Date.now() - statSync(lockDir("sch_stop")).mtimeMs;
    expect(age).toBeGreaterThan(60 * 60 * 1000 - 5_000);
  });
});