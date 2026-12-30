import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

describe("schedules storage", () => {
  let tempDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-schedules-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("persists schedules as JSON in BACKUP_OUTPUT_DIR/.schedules", async () => {
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();

    const { createSchedule, listSchedules, getSchedulesDir: getDir } = await import("./storage");
    const dir = getDir();
    expect(dir).toBe(path.join(tempDir, ".schedules"));

    const created = createSchedule({
      name: "Backup nocturno",
      cronExpression: "0 0 * * *",
      timezone: "Europe/Madrid",
      module: "all",
      target: "source",
      enabled: true,
    });

    expect(created.id).toMatch(/^sch_[a-f0-9]+$/);
    expect(created.name).toBe("Backup nocturno");
    expect(created.history).toEqual([]);

    expect(existsSync(path.join(dir, `${created.id}.json`))).toBe(true);

    const all = listSchedules();
    expect(all).toHaveLength(1);
    expect(all[0]?.id).toBe(created.id);

    const raw = JSON.parse(readFileSync(path.join(dir, `${created.id}.json`), "utf-8"));
    expect(raw.name).toBe("Backup nocturno");
    expect(raw.cronExpression).toBe("0 0 * * *");
  });

  it("updates a schedule with patch and persists changes", async () => {
    const { resetSchedulesDirCache, createSchedule, updateSchedule, getSchedule } = await import("./storage");
    resetSchedulesDirCache();

    const created = createSchedule({
      name: "Original",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "auth",
      target: "source",
      enabled: true,
    });

    await new Promise((resolve) => setTimeout(resolve, 5));

    const updated = updateSchedule(created.id, { name: "Renombrado", enabled: false });
    expect(updated).not.toBeNull();
    expect(updated?.name).toBe("Renombrado");
    expect(updated?.enabled).toBe(false);
    expect(new Date(updated!.updatedAt).getTime()).toBeGreaterThanOrEqual(new Date(created.updatedAt).getTime());

    const fetched = getSchedule(created.id);
    expect(fetched?.name).toBe("Renombrado");
    expect(fetched?.enabled).toBe(false);
  });

  it("deletes a schedule and removes the JSON file", async () => {
    const { resetSchedulesDirCache, createSchedule, deleteSchedule, getSchedule } = await import("./storage");
    resetSchedulesDirCache();

    const created = createSchedule({
      name: "ToDelete",
      cronExpression: "*/5 * * * *",
      timezone: "UTC",
      module: "databases",
      target: "source",
      enabled: true,
    });

    const filePath = path.join(resolveDir(), `${created.id}.json`);
    expect(existsSync(filePath)).toBe(true);

    expect(deleteSchedule(created.id)).toBe(true);
    expect(existsSync(filePath)).toBe(false);
    expect(getSchedule(created.id)).toBeNull();
  });

  it("appends runs to history and trims to HISTORY_LIMIT", async () => {
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();
    const { createSchedule, appendRun, getSchedule } = await import("./storage");
    const { HISTORY_LIMIT } = await import("./types");

    const created = createSchedule({
      name: "History test",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });

    for (let i = 0; i < HISTORY_LIMIT + 5; i += 1) {
      appendRun(created.id, {
        ranAt: new Date(2026, 0, 1, 0, 0, i).toISOString(),
        status: i % 2 === 0 ? "success" : "failed",
        trigger: "scheduled",
      });
    }

    const fetched = getSchedule(created.id);
    expect(fetched?.history).toHaveLength(HISTORY_LIMIT);
    expect(fetched?.lastRunAt).toBeDefined();
  });

  it("falls back to project .data when BACKUP_OUTPUT_DIR is not writable", async () => {
    const { resetSchedulesDirCache, getSchedulesDir } = await import("./storage");
    resetSchedulesDirCache();

    process.env.BACKUP_OUTPUT_DIR = "/this/does/not/exist/and/cannot/be/created";
    const dir = getSchedulesDir();
    expect(dir).toContain(".data");
    expect(dir).not.toContain(tmpdir());

    expect(readdirSync(dir).length).toBeGreaterThanOrEqual(0);

    resetSchedulesDirCache();
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  it("does not persist nextRunAt (the UI recomputes it live)", async () => {
    const { resetSchedulesDirCache, createSchedule } = await import("./storage");
    resetSchedulesDirCache();

    const created = createSchedule({
      name: "No nextRunAt",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });

    const raw = JSON.parse(readFileSync(path.join(resolveDir(), `${created.id}.json`), "utf-8")) as Record<string, unknown>;
    expect(raw.nextRunAt).toBeUndefined();
  });

  it("throws a clear error in production when no directory is writable (M11)", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      return {
        ...actual,
        mkdirSync: () => {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        },
      };
    });
    vi.stubEnv("NODE_ENV", "production");

    try {
      const { getSchedulesDir } = await import("./storage");
      expect(() => getSchedulesDir()).toThrow(/writable schedules directory/i);
    } finally {
      vi.unstubAllEnvs();
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("ignores engine-state.json when listing schedules (no invalid-file warnings)", async () => {
    const { resetSchedulesDirCache } = await import("./storage");
    resetSchedulesDirCache();
    const { createSchedule, deleteSchedule, listSchedules, getSchedulesDir, ENGINE_STATE_FILENAME } =
      await import("./storage");

    const created = createSchedule({
      name: "Solo schedules",
      cronExpression: "0 0 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });

    // El engine publica su estado en el mismo dir: no debe contarse como
    // schedule ni loguear "Skipping invalid schedule file".
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      path.join(getSchedulesDir(), ENGINE_STATE_FILENAME),
      JSON.stringify({ registered: 1, ids: [created.id], updatedAt: Date.now() }),
      "utf-8",
    );

    const { logger } = await import("../utils/logger");
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const schedules = listSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]?.id).toBe(created.id);
    const logged = warn.mock.calls.flat().join(" ");
    expect(logged).not.toMatch(/Skipping invalid schedule file/i);
    warn.mockRestore();

    deleteSchedule(created.id);
  });

  // ── TRINITY Fase 4: kind/sourceId ─────────────────────────────────────────

  it("persists kind/sourceId for sql schedules; legacy files stay identical (Fase 4)", async () => {
    const { resetSchedulesDirCache, createSchedule, getSchedule, listScheduleSummaries } = await import("./storage");
    resetSchedulesDirCache();

    // Legacy: sin kind/sourceId en el archivo (idéntico a siempre).
    const legacy = createSchedule({
      name: "neofit diario",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    const legacyRaw = JSON.parse(readFileSync(path.join(resolveDir(), `${legacy.id}.json`), "utf-8")) as Record<string, unknown>;
    expect(legacyRaw.kind).toBeUndefined();
    expect(legacyRaw.sourceId).toBeUndefined();

    // SQL: kind/sourceId viajan en el archivo JSON.
    const sql = createSchedule({
      name: "neo-mysql nightly",
      cronExpression: "0 4 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
      kind: "sql",
      sourceId: "01",
    });
    const sqlRaw = JSON.parse(readFileSync(path.join(resolveDir(), `${sql.id}.json`), "utf-8")) as Record<string, unknown>;
    expect(sqlRaw.kind).toBe("sql");
    expect(sqlRaw.sourceId).toBe("01");

    const fetchedSql = getSchedule(sql.id);
    expect(fetchedSql?.kind).toBe("sql");
    expect(fetchedSql?.sourceId).toBe("01");

    // Summaries: el legacy no lleva kind/sourceId (y sourceName lo enriquece
    // la API, no el storage); el sql sí lleva kind/sourceId.
    const summaries = listScheduleSummaries();
    const legacySummary = summaries.find((summary) => summary.id === legacy.id);
    expect(legacySummary?.kind).toBeUndefined();
    expect(legacySummary?.sourceId).toBeUndefined();
    expect(legacySummary?.sourceName).toBeUndefined();
    const sqlSummary = summaries.find((summary) => summary.id === sql.id);
    expect(sqlSummary?.kind).toBe("sql");
    expect(sqlSummary?.sourceId).toBe("01");
    expect(sqlSummary?.sourceName).toBeUndefined();
  });

  it("updateSchedule persists kind/sourceId and old schedules keep parsing (Fase 4)", async () => {
    const { resetSchedulesDirCache, createSchedule, updateSchedule, getSchedule } = await import("./storage");
    resetSchedulesDirCache();

    const created = createSchedule({
      name: "Multi",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });

    const updated = updateSchedule(created.id, { kind: "sql", sourceId: "02" });
    expect(updated?.kind).toBe("sql");
    expect(updated?.sourceId).toBe("02");

    const fetched = getSchedule(created.id);
    expect(fetched?.kind).toBe("sql");
    expect(fetched?.sourceId).toBe("02");

    // Un patch posterior sin kind/sourceId los conserva.
    const renamed = updateSchedule(created.id, { name: "Renombrado" });
    expect(renamed?.kind).toBe("sql");
    expect(renamed?.sourceId).toBe("02");
  });

  function resolveDir(): string {
    return path.join(tempDir, ".schedules");
  }
});
