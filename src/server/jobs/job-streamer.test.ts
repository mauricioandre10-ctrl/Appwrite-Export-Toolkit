/**
 * Tests para el job-streamer — verifica que el stream SSE es OBSERVE-ONLY
 * (A4: un job pending nunca se ejecuta desde el GET), que la ejecución
 * server-side (runJobExecution/startJobExecution) marca el job como failed
 * ante cualquier excepción (A12: sin zombies "running") y que un export con
 * status "failed" en el summary se completa con error (C1-consumidor).
 */
import { mkdtempSync, rmSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  exportBackupMock,
  importBackupMock,
  getJobMock,
  updateJobMock,
  completeJobMock,
  cleanupOldJobsMock,
  loadAppwriteConfigMock,
  loadTargetConfigMock,
} = vi.hoisted(() => ({
  exportBackupMock: vi.fn(),
  importBackupMock: vi.fn(),
  getJobMock: vi.fn(),
  updateJobMock: vi.fn(async () => undefined),
  completeJobMock: vi.fn(async () => undefined),
  cleanupOldJobsMock: vi.fn(async () => 0),
  loadAppwriteConfigMock: vi.fn(() => ({ endpoint: "https://src", projectId: "src" })),
  loadTargetConfigMock: vi.fn(() => ({ endpoint: "https://tgt", projectId: "tgt" })),
}));

vi.mock("@/server/exporters/export-orchestrator", () => ({
  exportBackup: exportBackupMock,
  parseExportSelection: vi.fn((v: string | undefined) => v ?? "all"),
}));

vi.mock("@/server/import/import-orchestrator", () => ({
  importBackup: importBackupMock,
  parseImportSelection: vi.fn((v: string | undefined) => v ?? "all"),
}));

vi.mock("@/server/appwrite/client", () => ({
  createAppwriteServices: vi.fn(() => ({})),
}));

vi.mock("@/server/appwrite/config", () => ({
  loadAppwriteConfig: loadAppwriteConfigMock,
  loadTargetConfig: loadTargetConfigMock,
  // TRINITY Fase 3: job-streamer importa el pipeline SQL (que resuelve el
  // directorio de backups con este helper). Las rutas SQL no se ejecutan en
  // estos tests, pero el export nombrado debe existir en el mock.
  resolveBackupDir: vi.fn((dir: string) => dir),
}));

vi.mock("@/server/import/progress-store", () => ({
  getJob: getJobMock,
  updateJob: updateJobMock,
  completeJob: completeJobMock,
  cleanupOldJobs: cleanupOldJobsMock,
}));

type JobProgress = {
  jobId: string;
  type: "import" | "export";
  status: "pending" | "running" | "completed" | "failed";
  percent: number;
  phase: string;
  module: string;
  detail: string;
  startedAt: string;
  finishedAt: string;
  result?: unknown;
  error?: string;
};

type StreamEvent =
  | { event: "progress"; data: { jobId: string; percent: number; phase: string; module: string; detail: string } }
  | { event: "complete"; data: { jobId: string; status: "completed"; redirectUrl: string } }
  | { event: "error-event"; data: { jobId: string; error: string } };

function makeJob(overrides: Partial<JobProgress> = {}): JobProgress {
  return {
    jobId: "export_test_1",
    type: "export",
    status: "pending",
    percent: 0,
    phase: "preparando",
    module: "all",
    detail: "",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "",
    ...overrides,
  };
}

describe("job-streamer", () => {
  let tempDir: string;
  let originalEnv: string | undefined;
  let events: Array<StreamEvent["event"]>;
  let payloads: Array<StreamEvent["data"]>;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-streamer-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    mkdirSync(path.join(tempDir, ".jobs"), { recursive: true });

    events = [];
    payloads = [];
    exportBackupMock.mockReset();
    importBackupMock.mockReset();
    getJobMock.mockReset();
    updateJobMock.mockReset();
    completeJobMock.mockReset();
    cleanupOldJobsMock.mockReset();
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

  function captureEmit() {
    return (event: StreamEvent["event"], data: StreamEvent["data"]) => {
      events.push(event);
      payloads.push(data);
    };
  }

  function lastPayloadOf(event: StreamEvent["event"]): StreamEvent["data"] | undefined {
    const idx = events.lastIndexOf(event);
    return idx >= 0 ? payloads[idx] : undefined;
  }

  describe("streamJob es observe-only (A4)", () => {
    it("never executes a pending job: emits 'job never started' if it stays pending", async () => {
      const job = makeJob({ status: "pending" });
      getJobMock.mockResolvedValue(job);

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit(), {
        pollIntervalMs: 5,
        pendingStartTimeoutMs: 30,
      });

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(importBackupMock).not.toHaveBeenCalled();
      const err = lastPayloadOf("error-event") as { error: string } | undefined;
      expect(err?.error).toBe("job never started");
    });

    it("observes a pending job to completion when an external executor starts it", async () => {
      const job = makeJob({ status: "pending", module: "all" });
      const running = makeJob({ status: "running", percent: 50, phase: "exporting" });
      const completed = makeJob({ status: "completed", percent: 100, result: { backupId: "bkp_ext" } });

      const states = [job, running, completed];
      let poll = 0;
      getJobMock.mockImplementation(async () => states[Math.min(poll++, states.length - 1)]);

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit(), {
        pollIntervalMs: 5,
        pendingStartTimeoutMs: 5_000,
      });

      // El stream NUNCA ejecuta: solo observa al ejecutor externo.
      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(importBackupMock).not.toHaveBeenCalled();
      expect(events).toContain("progress");

      // TRINITY F1: el evento progress lleva el status del job para que el
      // cliente distinga "en cola" (pending, esperando slot del semáforo) de
      // "corriendo" (running) en los batches multi-proyecto. La emisión
      // inicial se deduplica contra startJob: el primer evento llega en el
      // primer CAMBIO (pending→running), no al abrir el stream.
      const progressPayloads = payloads.filter((_, i) => events[i] === "progress") as Array<{ status?: string }>;
      expect(progressPayloads.length).toBeGreaterThan(0);
      expect(progressPayloads.every((p) => typeof p.status === "string")).toBe(true);
      expect(progressPayloads.some((p) => p.status === "running")).toBe(true);

      const complete = lastPayloadOf("complete") as { redirectUrl: string } | undefined;
      expect(complete?.redirectUrl).toContain("exported=bkp_ext");
    });

    it("never executes a pending import job", async () => {
      const job = makeJob({
        jobId: "import_test_1",
        type: "import",
        status: "pending",
        result: "bkp_to_import",
      });
      getJobMock.mockResolvedValue(job);

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit(), {
        pollIntervalMs: 5,
        pendingStartTimeoutMs: 30,
      });

      expect(importBackupMock).not.toHaveBeenCalled();
      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(lastPayloadOf("error-event")).toBeDefined();
    });

    it("does NOT execute the export when status is already running (observability only)", async () => {
      const job = makeJob({ status: "running", percent: 30, phase: "exporting", module: "auth" });
      let jobState: JobProgress = job;

      const pollCount = { n: 0 };
      getJobMock.mockImplementation(async () => {
        pollCount.n += 1;
        if (pollCount.n === 2) {
          jobState = { ...jobState, status: "completed", percent: 100, phase: "completed", module: "all" };
          return jobState;
        }
        return jobState;
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(importBackupMock).not.toHaveBeenCalled();
      expect(events).toContain("progress");
      expect(events).toContain("complete");
    });

    it("emits complete immediately for a job that is already completed", async () => {
      const job = makeJob({
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_done" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(importBackupMock).not.toHaveBeenCalled();
      expect(events).toEqual(["complete"]);
      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("exported=bkp_done");
    });

    it("emits error-event immediately for a job that is already failed", async () => {
      const job = makeJob({
        status: "failed",
        error: "boom",
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(importBackupMock).not.toHaveBeenCalled();
      expect(events).toEqual(["error-event"]);
      const err = payloads[0] as { error: string };
      expect(err.error).toBe("boom");
    });

    it("observes a running export job and emits progress + complete without executing", async () => {
      // Critical: this proves the duplicate-execution bug is fixed.
      // A schedule manual run creates 2 EventSource subscribers (card + feedback
      // banner). With the gate, both would call exportBackup. With observe-only
      // streams, neither executes; the runner does.
      const job = makeJob({
        status: "running",
        percent: 10,
        phase: "exporting",
        module: "auth",
      });

      let pollCount = 0;
      getJobMock.mockImplementation(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return { ...job, percent: 30, module: "auth" };
        }
        if (pollCount === 2) {
          return { ...job, percent: 60, module: "databases" };
        }
        // Terminal
        return {
          ...job,
          status: "completed",
          percent: 100,
          module: "all",
          result: { backupId: "bkp_runner_only" },
        };
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      // The streamer did NOT start a new export — it only observed.
      expect(exportBackupMock).not.toHaveBeenCalled();

      // It did emit progress events as the job file changed.
      const progressPayloads = payloads.filter(
        (_, i) => events[i] === "progress",
      ) as Array<{ jobId: string; percent: number; phase: string; module: string; detail: string }>;
      expect(progressPayloads.length).toBeGreaterThanOrEqual(2);
      const percents = progressPayloads.map((p) => p.percent);
      expect(percents).toContain(30);
      expect(percents).toContain(60);

      // It emitted a final complete event with the runner's backupId.
      expect(events).toContain("complete");
      const completePayload = payloads.find(
        (_, i) => events[i] === "complete",
      ) as { redirectUrl: string };
      expect(completePayload.redirectUrl).toContain("exported=bkp_runner_only");
    });

    it("emits error-event when observing a running job that later fails", async () => {
      const job = makeJob({ status: "running", percent: 10, phase: "exporting" });

      let pollCount = 0;
      getJobMock.mockImplementation(async () => {
        pollCount += 1;
        if (pollCount <= 1) {
          return job;
        }
        return { ...job, status: "failed", error: "runner crashed" };
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(events).toContain("error-event");
      const errPayload = payloads.find((_, i) => events[i] === "error-event") as { error: string };
      expect(errPayload.error).toBe("runner crashed");
    });

    it("does not call exportBackup when job file vanishes mid-observation", async () => {
      const job = makeJob({ status: "running" });
      let pollCount = 0;
      getJobMock.mockImplementation(async () => {
        pollCount += 1;
        if (pollCount === 1) return job;
        return undefined;
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(events).toContain("error-event");
    });
  });

  describe("runJobExecution (A12 + C1-consumidor)", () => {
    it("marks the job failed via completeJob when exportBackup throws (no zombie)", async () => {
      const job = makeJob({ status: "pending" });
      getJobMock.mockResolvedValue(job);
      exportBackupMock.mockRejectedValue(new Error("boom"));

      const { runJobExecution } = await import("./job-streamer");
      await expect(runJobExecution(job)).rejects.toThrow("boom");

      // A12: completeJob con error ANTES de relanzar.
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, "boom");
      expect(updateJobMock).toHaveBeenCalledWith(job.jobId, { status: "running" });
    });

    it("marks the job failed when the job has no backupId (import)", async () => {
      const job = makeJob({ jobId: "import_test_2", type: "import", status: "pending", result: undefined });
      getJobMock.mockResolvedValue(job);

      const { runJobExecution } = await import("./job-streamer");
      await expect(runJobExecution(job)).rejects.toThrow(/backupId/);

      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, expect.stringContaining("backupId"));
      expect(importBackupMock).not.toHaveBeenCalled();
    });

    it("skips execution when the job is no longer pending", async () => {
      const pending = makeJob({ status: "pending" });
      const running = makeJob({ status: "running", percent: 10 });
      getJobMock.mockResolvedValue(running);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(pending);

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(updateJobMock).not.toHaveBeenCalled();
      expect(completeJobMock).not.toHaveBeenCalled();
    });

    it("completes the job with error when the export summary status is 'failed' (C1)", async () => {
      const job = makeJob({ status: "pending" });
      const summary = { backupId: "bkp_partial", status: "failed", warnings: ["Module auth failed: boom"] };
      getJobMock.mockResolvedValue(job);
      exportBackupMock.mockResolvedValue(summary);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(exportBackupMock).toHaveBeenCalledTimes(1);
      expect(completeJobMock).toHaveBeenCalledWith(
        job.jobId,
        summary,
        expect.stringContaining("failed"),
      );
    });

    it("completes the job successfully when the export summary status is not 'failed'", async () => {
      const job = makeJob({ status: "pending" });
      const summary = { backupId: "bkp_ok", status: "complete" };
      getJobMock.mockResolvedValue(job);
      exportBackupMock.mockResolvedValue(summary);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, summary);
    });

    it("completes a successful import with its result", async () => {
      const job = makeJob({
        jobId: "import_test_3",
        type: "import",
        status: "pending",
        module: "auth",
        result: "bkp_to_import",
      });
      getJobMock.mockResolvedValue(job);
      importBackupMock.mockResolvedValue({ status: "complete", backupId: "bkp_to_import" });

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(importBackupMock).toHaveBeenCalledTimes(1);
      expect(importBackupMock.mock.calls[0]?.[0]?.backupPath).toBe("bkp_to_import");
      expect(completeJobMock).toHaveBeenCalledWith(
        job.jobId,
        { status: "complete", backupId: "bkp_to_import" },
      );
    });
  });

  describe("redirectUrl del evento complete (estado en la URL)", () => {
    it("export: incluye exportStatus=complete cuando el summary lo declara", async () => {
      const job = makeJob({
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_ok", status: "complete" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("exported=bkp_ok");
      expect(complete.redirectUrl).toContain("exportStatus=complete");
    });

    it("export: incluye exportStatus=partial para un export parcial", async () => {
      const job = makeJob({
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_partial", status: "partial" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("exported=bkp_partial");
      expect(complete.redirectUrl).toContain("exportStatus=partial");
    });

    it("export: incluye exportStatus=failed cuando el job completed trae un summary fallido", async () => {
      const job = makeJob({
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_failed", status: "failed" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("exported=bkp_failed");
      expect(complete.redirectUrl).toContain("exportStatus=failed");
    });

    it("export: exporta exportStatus=complete por defecto si el summary no trae status (legacy)", async () => {
      const job = makeJob({
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_legacy" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("exported=bkp_legacy");
      expect(complete.redirectUrl).toContain("exportStatus=complete");
    });

    it("import: incluye jobId e importStatus en la redirectUrl", async () => {
      const job = makeJob({
        jobId: "import_1",
        type: "import",
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_x", status: "complete" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("imported=bkp_x");
      expect(complete.redirectUrl).toContain("importStatus=complete");
      expect(complete.redirectUrl).toContain("jobId=import_1");
      expect(complete.redirectUrl).toContain("tab=import");
    });

    it("import: propaga importStatus=failed cuando la validación abortó la restauración", async () => {
      const job = makeJob({
        jobId: "import_2",
        type: "import",
        status: "completed",
        percent: 100,
        result: { backupId: "bkp_bad", status: "failed" },
      });

      const { streamJob } = await import("./job-streamer");
      await streamJob(job.jobId, job, captureEmit());

      const complete = payloads[0] as { redirectUrl: string };
      expect(complete.redirectUrl).toContain("importStatus=failed");
      expect(complete.redirectUrl).toContain("jobId=import_2");
    });
  });

  describe("startJobExecution (fire-and-forget)", () => {
    it("swallows execution errors after completing the job (no unhandled rejection)", async () => {
      const job = makeJob({ status: "pending" });
      getJobMock.mockResolvedValue(job);
      exportBackupMock.mockRejectedValue(new Error("boom"));

      const { startJobExecution } = await import("./job-streamer");
      startJobExecution(job);

      await vi.waitFor(() => {
        expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, "boom");
      });
    });
  });
});