/**
 * Tests del modo multi-proyecto del schedule-runner (TRINITY Fase 2):
 * exports SECUENCIALES por proyecto (nunca en paralelo), stagger dormido
 * ENTRE proyectos (nunca después del último), una entrada projects[] por
 * proyecto, un proyecto que falla NO detiene a los demás y el status
 * top-level agregado ("success" solo si todos tuvieron éxito).
 *
 * Estilo batch.test.ts: progress-store REAL (BACKUP_OUTPUT_DIR a mkdtemp) y
 * storage REAL; se mockea SOLO runJobExecution de job-streamer — el mock
 * escribe el estado terminal de cada job vía el store real, igual que el
 * ejecutor de verdad. También se mockean export-orchestrator y la config de
 * appwrite para poder verificar que la ruta LEGACY (schedule sin projectIds)
 * queda intacta.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";

import type { JobProgress } from "../import/progress-store";
import { _resetProjectsCache } from "../projects/registry";

const runtime = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  failProjectRefs: new Set<string>(),
  executed: [] as { jobId: string; projectRef: string | undefined }[],
}));

vi.mock("../jobs/job-streamer", async () => {
  const store = await import("../import/progress-store");
  return {
    runJobExecution: vi.fn(async (job: JobProgress) => {
      runtime.active += 1;
      runtime.maxActive = Math.max(runtime.maxActive, runtime.active);
      try {
        runtime.executed.push({ jobId: job.jobId, projectRef: job.projectRef });
        await new Promise((resolve) => setTimeout(resolve, 2));
        if (job.projectRef !== undefined && runtime.failProjectRefs.has(job.projectRef)) {
          await store.completeJob(job.jobId, undefined, "fallo simulado");
          throw new Error("fallo simulado");
        }
        await store.completeJob(job.jobId, {
          backupId: `backup_${job.projectRef ?? job.jobId}`,
          status: "complete",
        });
      } finally {
        runtime.active -= 1;
      }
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
// el test verifica que la card es apuntada al job de CADA proyecto.
vi.mock("./running-jobs", async () => {
  const actual = await vi.importActual<typeof import("./running-jobs")>("./running-jobs");
  return {
    ...actual,
    setCurrentJob: vi.fn(actual.setCurrentJob),
    clearCurrentJob: vi.fn(actual.clearCurrentJob),
  };
});

describe("schedule-runner (modo multi-proyecto)", () => {
  // UN solo tempDir por archivo (como batch.test.ts): el progress-store
  // cachea el directorio .jobs a nivel de módulo y escribiría a un
  // directorio borrado entre casos si tempDir cambiara por test.
  let tempDir: string;
  let originalEnv: string | undefined;
  const projectEnvKeys = ["PROJECT_01_NAME", "PROJECT_01_ENDPOINT", "PROJECT_01_ID", "PROJECT_01_API_KEY"];

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-runner-multi-"));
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
    // Limpia el historial de llamadas de TODOS los mocks del archivo
    // (exportBackup, loadTargetConfig, runJobExecution…): sin esto los
    // toHaveBeenCalledTimes(1) acumulan llamadas entre casos y fallan los
    // que corren después de un test que también ejercita el mock.
    vi.clearAllMocks();

    // Proyecto "01" real en el registro (para verificar name en projects[]).
    process.env.PROJECT_01_NAME = "neofit";
    process.env.PROJECT_01_ENDPOINT = "https://neo.example.com";
    process.env.PROJECT_01_ID = "neo-proj";
    process.env.PROJECT_01_API_KEY = "secret-test";
    _resetProjectsCache();

    runtime.active = 0;
    runtime.maxActive = 0;
    runtime.failProjectRefs.clear();
    runtime.executed = [];
  });

  afterEach(() => {
    for (const key of projectEnvKeys) {
      delete process.env[key];
    }
    _resetProjectsCache();
  });

  async function createMultiSchedule(
    projectIds: string[],
    overrides: { staggerSeconds?: number; target?: "source" | "target" } = {},
  ) {
    const { resetSchedulesDirCache, createSchedule } = await import("./storage");
    resetSchedulesDirCache();
    const { clearCurrentJob } = await import("./running-jobs");
    clearCurrentJob("sch_multi");
    return createSchedule({
      name: "Multi",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: overrides.target ?? "source",
      enabled: true,
      projectIds,
      ...(overrides.staggerSeconds !== undefined ? { staggerSeconds: overrides.staggerSeconds } : {}),
    });
  }

  it("ejecuta 2 proyectos en secuencia con projects[] correcto, stagger ENTRE proyectos y setCurrentJob por proyecto", async () => {
    const schedule = await createMultiSchedule(["01", "02"], { staggerSeconds: 30 });
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");
    const { getCurrentJob } = await import("./running-jobs");
    const runningJobs = await import("./running-jobs");

    const sleeps: number[] = [];
    const result = await runScheduledExport(schedule, "scheduled", {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    // Secuencial: nunca 2 runJobExecution en paralelo.
    expect(runtime.maxActive).toBe(1);
    expect(runtime.executed).toHaveLength(2);
    expect(runtime.executed.map((entry) => entry.projectRef)).toEqual(["01", "02"]);

    // Stagger dormido ENTRE proyectos (nunca después del último): 1 llamada.
    expect(sleeps).toEqual([30_000]);

    // setCurrentJob apuntó a la card al job de cada proyecto.
    const setCurrentJobSpy = runningJobs.setCurrentJob as unknown as { mock: { calls: unknown[][] } };
    expect(setCurrentJobSpy.mock.calls).toEqual([
      [schedule.id, runtime.executed[0]?.jobId],
      [schedule.id, runtime.executed[1]?.jobId],
    ]);
    expect(getCurrentJob(schedule.id)).toBeUndefined();

    expect(result.success).toBe(true);
    expect(result.jobId).toBe(runtime.executed[1]?.jobId);

    const fetched = getSchedule(schedule.id);
    expect(fetched?.history).toHaveLength(2);
    const final = fetched?.history[0];
    expect(final?.status).toBe("success");
    expect(final?.errorMessage).toBeUndefined();
    expect(final?.jobId).toBe(result.jobId);
    expect(final?.projects).toHaveLength(2);
    expect(final?.projects?.[0]).toMatchObject({
      projectId: "01",
      name: "neofit",
      status: "success",
      jobId: runtime.executed[0]?.jobId,
      backupId: "backup_01",
    });
    expect(final?.projects?.[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(final?.projects?.[1]).toMatchObject({
      projectId: "02",
      status: "success",
      jobId: runtime.executed[1]?.jobId,
      backupId: "backup_02",
    });
    // Proyecto "02" no existe en el registro: sin name, pero el run sigue.
    expect(final?.projects?.[1]?.name).toBeUndefined();

    // Placeholder inicial: running, sin jobId top-level (decisión documentada
    // en runMultiProjectExport: no hay un único job del run).
    const placeholder = fetched?.history[1];
    expect(placeholder?.status).toBe("running");
    expect(placeholder?.jobId).toBeUndefined();
    expect(placeholder?.projects).toBeUndefined();
  });

  it("usa stagger por defecto (30s) cuando staggerSeconds está ausente", async () => {
    const schedule = await createMultiSchedule(["01", "02"]);
    const { runScheduledExport } = await import("./schedule-runner");

    const sleeps: number[] = [];
    const result = await runScheduledExport(schedule, "scheduled", {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result.success).toBe(true);
    expect(sleeps).toEqual([30_000]);
  });

  it("un proyecto que falla no detiene a los demás: status top-level failed + resumen en español", async () => {
    const schedule = await createMultiSchedule(["01", "02"], { staggerSeconds: 0 });
    runtime.failProjectRefs.add("02");
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");

    const result = await runScheduledExport(schedule, "scheduled", {
      sleep: async () => {},
    });

    expect(result.success).toBe(false);
    expect(result.errorMessage).toBe("1 de 2 proyectos falló; ver detalle");

    // Ambos proyectos se ejecutaron igualmente (el fallo no detuvo el tick).
    expect(runtime.executed).toHaveLength(2);

    const fetched = getSchedule(schedule.id);
    const final = fetched?.history[0];
    expect(final?.status).toBe("failed");
    expect(final?.errorMessage).toBe("1 de 2 proyectos falló; ver detalle");
    expect(final?.projects).toHaveLength(2);
    expect(final?.projects?.[0]?.status).toBe("success");
    expect(final?.projects?.[1]?.status).toBe("failed");
    expect(final?.projects?.[1]?.errorMessage).toBe("fallo simulado");
    // jobId top-level = el del ÚLTIMO job ejecutado.
    expect(final?.jobId).toBe(runtime.executed[1]?.jobId);
  });

  it("staggerSeconds: 0 no duerme entre proyectos", async () => {
    const schedule = await createMultiSchedule(["01", "02", "03"], { staggerSeconds: 0 });
    const { runScheduledExport } = await import("./schedule-runner");

    const sleeps: number[] = [];
    const result = await runScheduledExport(schedule, "scheduled", {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    expect(result.success).toBe(true);
    expect(sleeps).toEqual([0, 0]);
  });

  it("retrocompatibilidad: schedule SIN projectIds corre la ruta legacy intacta", async () => {
    const { resetSchedulesDirCache, createSchedule } = await import("./storage");
    resetSchedulesDirCache();
    const schedule = createSchedule({
      name: "neofit diario",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    const { runScheduledExport } = await import("./schedule-runner");
    const { getSchedule } = await import("./storage");
    const orchestrator = await import("../exporters/export-orchestrator");

    const result = await runScheduledExport(schedule, "scheduled");

    // Ruta legacy: exportBackup directo, NUNCA runJobExecution.
    expect(orchestrator.exportBackup).toHaveBeenCalledTimes(1);
    expect(runtime.executed).toHaveLength(0);
    expect(result.success).toBe(true);

    const fetched = getSchedule(schedule.id);
    expect(fetched?.projectIds).toBeUndefined();
    expect(fetched?.history).toHaveLength(2);
    expect(fetched?.history[0]?.status).toBe("success");
    expect(fetched?.history[0]?.projects).toBeUndefined();
  });

  it("target 'target' con projectIds sigue la ruta legacy (multi solo aplica a source)", async () => {
    const schedule = await createMultiSchedule(["01"], { target: "target" });
    const { runScheduledExport } = await import("./schedule-runner");
    const orchestrator = await import("../exporters/export-orchestrator");
    const config = await import("../appwrite/config");

    const result = await runScheduledExport(schedule, "scheduled");

    expect(result.success).toBe(true);
    expect(orchestrator.exportBackup).toHaveBeenCalledTimes(1);
    expect(runtime.executed).toHaveLength(0);
    expect(config.loadTargetConfig).toHaveBeenCalledTimes(1);
    expect(config.loadAppwriteConfig).not.toHaveBeenCalled();
  });
});
