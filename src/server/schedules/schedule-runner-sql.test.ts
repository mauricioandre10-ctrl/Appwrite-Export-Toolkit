/**
 * Tests del modo SQL del schedule-runner (TRINITY Fase 4): un schedule con
 * kind "sql" dispara UN job por tick con sourceRef + module "sql" (vía
 * runJobExecution, el mismo dispatch que job-streamer usa para POST
 * /api/sql-export), con placeholder + run final en el historial y
 * setCurrentJob apuntando a la card antes de ejecutar.
 *
 * Estilo schedule-runner-multi.test.ts: progress-store REAL (BACKUP_OUTPUT_DIR
 * a mkdtemp) y storage REAL; se mockea SOLO runJobExecution de job-streamer —
 * el mock escribe el estado terminal de cada job vía el store real, igual que
 * el ejecutor de verdad. También se mockean export-orchestrator y la config de
 * appwrite para verificar que la ruta SQL NUNCA toca el export Appwrite y que
 * kind ausente/"appwrite" conserva intactas las rutas legacy/multi.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobProgress } from "../import/progress-store";

const runtime = vi.hoisted(() => ({
  failSourceRefs: new Set<string>(),
  executed: [] as {
    jobId: string;
    sourceRef: string | undefined;
    projectRef: string | undefined;
    module: string;
  }[],
}));

vi.mock("../jobs/job-streamer", async () => {
  const store = await import("../import/progress-store");
  return {
    runJobExecution: vi.fn(async (job: JobProgress) => {
      runtime.executed.push({
        jobId: job.jobId,
        sourceRef: job.sourceRef,
        projectRef: job.projectRef,
        module: job.module,
      });
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (job.sourceRef !== undefined && runtime.failSourceRefs.has(job.sourceRef)) {
        await store.completeJob(job.jobId, undefined, "fallo simulado");
        throw new Error("fallo simulado");
      }
      await store.completeJob(job.jobId, {
        backupId: `sql_backup_${job.sourceRef ?? job.jobId}`,
        status: "complete",
      });
    }),
  };
});

vi.mock("../exporters/export-orchestrator", () => ({
  exportBackup: vi.fn(async () => ({ backupId: "bkp_legacy", modules: {} })),
  parseExportSelection: vi.fn(() => ({ modules: ["auth"] })),
}));

vi.mock("../appwrite/client", () => ({
  createAppwriteServices: vi.fn(() => ({})),
}));

vi.mock("../appwrite/config", () => ({
  loadAppwriteConfig: vi.fn(() => ({ endpoint: "https://src", projectId: "src" })),
  loadTargetConfig: vi.fn(() => ({ endpoint: "https://tgt", projectId: "tgt" })),
}));

// Spy sobre setCurrentJob/clearCurrentJob sin romper el comportamiento real:
// el test verifica que la card es apuntada al job del tick SQL.
vi.mock("./running-jobs", async () => {
  const actual = await vi.importActual<typeof import("./running-jobs")>("./running-jobs");
  return {
    ...actual,
    setCurrentJob: vi.fn(actual.setCurrentJob),
    clearCurrentJob: vi.fn(actual.clearCurrentJob),
  };
});

describe("schedule-runner (modo sql)", () => {
  // UN solo tempDir por archivo (como batch.test.ts / schedule-runner-multi):
  // el progress-store cachea el directorio .jobs a nivel de módulo.
  let tempDir: string;
  let originalEnv: string | undefined;

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-runner-sql-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  afterAll(() => {
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    runtime.failSourceRefs.clear();
    runtime.executed = [];
  });

  async function createScheduleFixture(input: {
    kind?: "appwrite" | "sql";
    sourceId?: string;
    projectIds?: string[];
    name?: string;
  }) {
    const { resetSchedulesDirCache, createSchedule } = await import("./storage");
    resetSchedulesDirCache();
    return createSchedule({
      name: input.name ?? "SQL nightly",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      ...(input.projectIds !== undefined ? { projectIds: input.projectIds } : {}),
    });
  }

  it('kind sql crea UN job por tick con sourceRef + module "sql", placeholder + final y setCurrentJob', async () => {
    const schedule = await createScheduleFixture({ kind: "sql", sourceId: "01" });
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");
    const { getCurrentJob } = await import("./running-jobs");
    const runningJobs = await import("./running-jobs");
    const orchestrator = await import("../exporters/export-orchestrator");

    const result = await runScheduledExport(schedule, "scheduled");

    // Un solo job, despachado a la ruta SQL (sourceRef + module "sql").
    expect(runtime.executed).toHaveLength(1);
    expect(runtime.executed[0]).toMatchObject({ sourceRef: "01", module: "sql" });
    // La ruta SQL nunca toca el export Appwrite.
    expect(orchestrator.exportBackup).not.toHaveBeenCalled();

    expect(result.success).toBe(true);
    expect(result.jobId).toBe(runtime.executed[0]?.jobId);

    // setCurrentJob apuntó la card al job ANTES de ejecutar; al final queda libre.
    const setCurrentJobSpy = runningJobs.setCurrentJob as unknown as { mock: { calls: unknown[][] } };
    expect(setCurrentJobSpy.mock.calls).toEqual([[schedule.id, runtime.executed[0]?.jobId]]);
    expect(getCurrentJob(schedule.id)).toBeUndefined();

    // El archivo del job conserva module/sourceRef (los escribió updateJob).
    const { getJob } = await import("../import/progress-store");
    const jobFile = await getJob(result.jobId);
    expect(jobFile?.module).toBe("sql");
    expect(jobFile?.sourceRef).toBe("01");

    // Historial: placeholder (running) + final (success) = 2 entradas.
    const fetched = getSchedule(schedule.id);
    expect(fetched?.history).toHaveLength(2);
    const placeholder = fetched?.history[1];
    expect(placeholder?.status).toBe("running");
    expect(placeholder?.jobId).toBe(result.jobId);
    const final = fetched?.history[0];
    expect(final?.status).toBe("success");
    expect(final?.jobId).toBe(result.jobId);
    expect(final?.errorMessage).toBeUndefined();
    expect(final?.projects).toBeUndefined();
    expect(final?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('un job sql fallido produce run "failed" con errorMessage', async () => {
    const schedule = await createScheduleFixture({ kind: "sql", sourceId: "02" });
    runtime.failSourceRefs.add("02");
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(runtime.executed).toHaveLength(1);
    expect(result.success).toBe(false);
    expect(result.errorMessage).toBe("fallo simulado");

    const fetched = getSchedule(schedule.id);
    expect(fetched?.history).toHaveLength(2);
    const final = fetched?.history[0];
    expect(final?.status).toBe("failed");
    expect(final?.errorMessage).toBe("fallo simulado");
    expect(final?.jobId).toBe(result.jobId);
    // El placeholder igualmente queda registrado.
    expect(fetched?.history[1]?.status).toBe("running");
  });

  it('trigger "manual" se propaga al placeholder y al resultado', async () => {
    const schedule = await createScheduleFixture({ kind: "sql", sourceId: "01" });
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");

    const result = await runScheduledExport(schedule, "manual");

    expect(result.trigger).toBe("manual");
    const fetched = getSchedule(schedule.id);
    expect(fetched?.history[1]?.trigger).toBe("manual");
    expect(fetched?.history[0]?.trigger).toBe("manual");
  });

  it('defensa: schedule sql sin sourceId marca el run failed sin crear job', async () => {
    // El API lo impide (400), pero un archivo editado a mano podría llegar
    // incompleto: el runner debe fallar cerrado (nunca despachar a Appwrite).
    const schedule = await createScheduleFixture({ kind: "sql" });
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(result.success).toBe(false);
    expect(result.jobId).toBe("");
    expect(runtime.executed).toHaveLength(0);

    const fetched = getSchedule(schedule.id);
    expect(fetched?.history).toHaveLength(1);
    expect(fetched?.history[0]?.status).toBe("failed");
    expect(fetched?.history[0]?.errorMessage).toContain("sourceId");
  });

  it('kind "appwrite" explícito sin projectIds corre la ruta legacy intacta', async () => {
    const schedule = await createScheduleFixture({ kind: "appwrite" });
    const { runScheduledExport } = await import("./schedule-runner");
    const orchestrator = await import("../exporters/export-orchestrator");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(result.success).toBe(true);
    expect(orchestrator.exportBackup).toHaveBeenCalledTimes(1);
    expect(runtime.executed).toHaveLength(0);
  });

  it('kind "appwrite" explícito con projectIds corre la ruta multi intacta', async () => {
    const schedule = await createScheduleFixture({ kind: "appwrite", projectIds: ["01"] });
    const { runScheduledExport } = await import("./schedule-runner");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(result.success).toBe(true);
    expect(runtime.executed).toHaveLength(1);
    expect(runtime.executed[0]?.projectRef).toBe("01");
    expect(runtime.executed[0]?.sourceRef).toBeUndefined();
  });

  it("kind sql ignora projectIds: va directo a la ruta SQL (nunca multi)", async () => {
    // Los campos projectIds/staggerSeconds de un schedule sql se aceptan pero
    // se ignoran: el dispatch por kind gana ANTES que el modo multi.
    const schedule = await createScheduleFixture({ kind: "sql", sourceId: "01", projectIds: ["01", "02"] });
    const { runScheduledExport } = await import("./schedule-runner");
    const orchestrator = await import("../exporters/export-orchestrator");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(result.success).toBe(true);
    expect(runtime.executed).toHaveLength(1);
    expect(runtime.executed[0]).toMatchObject({ sourceRef: "01", module: "sql" });
    expect(orchestrator.exportBackup).not.toHaveBeenCalled();
  });
});