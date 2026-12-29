/**
 * Tests para el scheduler-engine — verifica el registro y desregistro de schedules,
 * el cálculo de la próxima ejecución, el estado para /api/health (A18) y la
 * validación de expresiones cron inválidas.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("scheduler-engine", () => {
  let tempDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-engine-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  afterEach(async () => {
    const { shutdown } = await import("./scheduler-engine");
    await shutdown(1_000);
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("registers and unregisters a schedule", async () => {
    const { resetSchedulesDirCache, createSchedule, deleteSchedule } = await import("./storage");
    resetSchedulesDirCache();
    const { register, unregister, isRegistered } = await import("./scheduler-engine");

    const created = createSchedule({
      name: "Test",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });

    expect(register(created)).toBe(true);
    expect(isRegistered(created.id)).toBe(true);
    expect(unregister(created.id)).toBe(true);
    expect(isRegistered(created.id)).toBe(false);

    deleteSchedule(created.id);
  });

  it("exposes scheduler status for /api/health (A18)", async () => {
    const { resetSchedulesDirCache, createSchedule } = await import("./storage");
    resetSchedulesDirCache();
    const { register, getSchedulerStatus } = await import("./scheduler-engine");

    const created = createSchedule({
      name: "Health",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    createSchedule({
      name: "Disabled",
      cronExpression: "0 12 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: false,
    });

    expect(register(created)).toBe(true);

    const status = getSchedulerStatus();
    expect(status.registered).toBe(1);
    expect(status.total).toBe(2);
  });

  it("computes next run in the future", async () => {
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();
    const { getNextRun } = await import("./scheduler-engine");

    const next = getNextRun({
      id: "sch_x",
      name: "test",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: [],
    });

    expect(next).toBeDefined();
    expect(new Date(next!).getTime()).toBeGreaterThan(Date.now());
  });

  it("rejects invalid cron expressions gracefully", async () => {
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();
    const { register, isRegistered } = await import("./scheduler-engine");

    const ok = register({
      id: "sch_invalid",
      name: "bad",
      cronExpression: "this is not cron",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      history: [],
    });

    expect(ok).toBe(false);
    expect(isRegistered("sch_invalid")).toBe(false);
  });

  // --- Coordinación multi-instancia (Next 16: route handlers ≠ instrumentation) ---

  it("publishes engine state on reloadAll and prefers a fresh owner state in status", async () => {
    const { resetSchedulesDirCache, createSchedule, getSchedulesDir } = await import("./storage");
    resetSchedulesDirCache();
    const { reloadAll, getSchedulerStatus } = await import("./scheduler-engine");

    createSchedule({
      name: "Owner",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    reloadAll();

    // El owner publicó engine-state.json con su vista.
    const stateFile = path.join(getSchedulesDir(), "engine-state.json");
    expect(existsSync(stateFile)).toBe(true);
    const state = JSON.parse(readFileSync(stateFile, "utf-8")) as { registered: number; ids: string[] };
    expect(state.registered).toBe(1);
    expect(state.ids).toHaveLength(1);

    // Un estado ajeno FRESCO (otra instancia dueña) prevalece sobre el local.
    writeFileSync(
      stateFile,
      JSON.stringify({ registered: 5, ids: ["a", "b", "c", "d", "e"], updatedAt: Date.now() }),
      "utf-8",
    );
    expect(getSchedulerStatus().registered).toBe(5);
  });

  it("ignores a stale engine state (owner dead) and reports the local view", async () => {
    const { resetSchedulesDirCache, getSchedulesDir } = await import("./storage");
    resetSchedulesDirCache();
    const { getSchedulerStatus } = await import("./scheduler-engine");

    mkdirSync(getSchedulesDir(), { recursive: true });
    const stateFile = path.join(getSchedulesDir(), "engine-state.json");
    writeFileSync(stateFile, JSON.stringify({ registered: 7, ids: ["x"], updatedAt: Date.now() }), "utf-8");
    const past = new Date(Date.now() - 2 * 60 * 1000); // > STATE_FRESH_MS (90s)
    utimesSync(stateFile, past, past);

    expect(getSchedulerStatus().registered).toBe(0);
  });

  it("reloads the engine when the schedules dir changes (multi-instance propagation)", async () => {
    const { resetSchedulesDirCache, createSchedule, deleteSchedule } = await import("./storage");
    resetSchedulesDirCache();
    const { _syncEngineWithDisk, isRegistered } = await import("./scheduler-engine");

    const a = createSchedule({
      name: "A",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    expect(_syncEngineWithDisk()).toBe(true); // apareció un archivo
    expect(isRegistered(a.id)).toBe(true);

    const b = createSchedule({
      name: "B",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    expect(_syncEngineWithDisk()).toBe(true); // segundo archivo
    expect(isRegistered(b.id)).toBe(true);

    expect(_syncEngineWithDisk()).toBe(false); // sin cambios → no recarga

    deleteSchedule(a.id);
    expect(_syncEngineWithDisk()).toBe(true); // desapareció un archivo
    expect(isRegistered(a.id)).toBe(false); // el borrado se propaga (sin cron fantasma)
    expect(isRegistered(b.id)).toBe(true);
  });
});