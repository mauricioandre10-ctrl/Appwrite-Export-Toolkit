/**
 * Tests del dispatch SQL de runJobExecution (TRINITY Fase 3): un job con
 * `sourceRef` se ejecuta por la ruta SQL (export → executeSqlExport;
 * import → importSqlBackup), la fuente inexistente completa el job con error
 * legible, y las rutas Appwrite (projectRef / legacy) quedan INTACTAS.
 *
 * Mismo patrón de mocks que job-streamer.test.ts (progress-store, configs y
 * orquestadores mockeados; el registry SQL conserva el SqlConfigError real
 * vía importActual).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  exportBackupMock,
  importBackupMock,
  getJobMock,
  updateJobMock,
  completeJobMock,
  cleanupOldJobsMock,
  executeSqlExportMock,
  importSqlBackupMock,
  getSqlSourceMock,
} = vi.hoisted(() => ({
  exportBackupMock: vi.fn(),
  importBackupMock: vi.fn(),
  getJobMock: vi.fn(),
  updateJobMock: vi.fn(async () => undefined),
  completeJobMock: vi.fn(async () => undefined),
  cleanupOldJobsMock: vi.fn(async () => 0),
  executeSqlExportMock: vi.fn(),
  importSqlBackupMock: vi.fn(),
  getSqlSourceMock: vi.fn(),
}));

vi.mock("../exporters/export-orchestrator", () => ({
  exportBackup: exportBackupMock,
  parseExportSelection: vi.fn((v: string | undefined) => v ?? "all"),
}));

vi.mock("../import/import-orchestrator", () => ({
  importBackup: importBackupMock,
  parseImportSelection: vi.fn((v: string | undefined) => v ?? "all"),
}));

vi.mock("../appwrite/client", () => ({
  createAppwriteServices: vi.fn(() => ({})),
}));

vi.mock("../appwrite/config", () => ({
  loadAppwriteConfig: vi.fn(() => ({ endpoint: "https://src", projectId: "src" })),
  loadTargetConfig: vi.fn(() => ({ endpoint: "https://tgt", projectId: "tgt" })),
  resolveBackupDir: vi.fn((dir: string) => dir),
}));

vi.mock("../import/progress-store", () => ({
  getJob: getJobMock,
  updateJob: updateJobMock,
  completeJob: completeJobMock,
  cleanupOldJobs: cleanupOldJobsMock,
}));

vi.mock("../sql/export-execution", () => ({
  executeSqlExport: executeSqlExportMock,
}));

vi.mock("../sql/import/sql-importer", () => ({
  importSqlBackup: importSqlBackupMock,
}));

vi.mock("../sql/registry", async () => {
  const actual = await vi.importActual<typeof import("../sql/registry")>("../sql/registry");
  return { ...actual, getSqlSource: getSqlSourceMock };
});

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
  projectRef?: string;
  sourceRef?: string;
  policy?: "skip" | "replace";
};

const sqliteProfile = {
  id: "01",
  name: "mi-sqlite",
  type: "sqlite" as const,
  path: "/data/dbs/mi.sqlite",
};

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

describe("runJobExecution — dispatch SQL (sourceRef)", () => {
  beforeEach(() => {
    exportBackupMock.mockReset();
    importBackupMock.mockReset();
    getJobMock.mockReset();
    updateJobMock.mockReset();
    completeJobMock.mockReset();
    cleanupOldJobsMock.mockReset();
    executeSqlExportMock.mockReset();
    importSqlBackupMock.mockReset();
    getSqlSourceMock.mockReset();
    updateJobMock.mockImplementation(async () => undefined);
    completeJobMock.mockImplementation(async () => undefined);
    cleanupOldJobsMock.mockImplementation(async () => 0);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("exports SQL", () => {
    it("dispatches to executeSqlExport and completes the job with the result", async () => {
      const job = makeJob({ sourceRef: "01", module: "sql" });
      getJobMock.mockResolvedValue(job);
      getSqlSourceMock.mockReturnValue(sqliteProfile);
      const summary = { backupId: "bkp_sql_1", status: "complete", kind: "sql" };
      executeSqlExportMock.mockResolvedValue(summary);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(exportBackupMock).not.toHaveBeenCalled();
      expect(executeSqlExportMock).toHaveBeenCalledTimes(1);
      expect(executeSqlExportMock).toHaveBeenCalledWith({ source: sqliteProfile, jobId: job.jobId });
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, summary);
    });

    it("completes the job with a clear error when the source does not exist", async () => {
      const job = makeJob({ sourceRef: "99", module: "sql" });
      getJobMock.mockResolvedValue(job);
      getSqlSourceMock.mockReturnValue(null);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(executeSqlExportMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, "Fuente SQL «99» no encontrada en la configuración");
    });

    it("completes the job with the registry issues when the SQL config is broken", async () => {
      const { SqlConfigError } = await import("../sql/registry");
      const job = makeJob({ sourceRef: "01", module: "sql" });
      getJobMock.mockResolvedValue(job);
      getSqlSourceMock.mockImplementation(() => {
        throw new SqlConfigError(["SQL_01: falta el campo obligatorio PASSWORD (tipo mysql)"]);
      });

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(executeSqlExportMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(
        job.jobId,
        undefined,
        expect.stringContaining("Configuración de fuentes SQL inválida"),
      );
    });

    it("marks the job failed when executeSqlExport throws (A12: no zombie)", async () => {
      const job = makeJob({ sourceRef: "01", module: "sql" });
      getJobMock.mockResolvedValue(job);
      getSqlSourceMock.mockReturnValue(sqliteProfile);
      executeSqlExportMock.mockRejectedValue(new Error("connect ECONNREFUSED"));

      const { runJobExecution } = await import("./job-streamer");
      await expect(runJobExecution(job)).rejects.toThrow("ECONNREFUSED");

      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, "connect ECONNREFUSED");
    });

    it("completes the job with error when the SQL export summary status is 'failed'", async () => {
      const job = makeJob({ sourceRef: "01", module: "sql" });
      getJobMock.mockResolvedValue(job);
      getSqlSourceMock.mockReturnValue(sqliteProfile);
      const summary = { backupId: "bkp_sql_2", status: "failed", kind: "sql" };
      executeSqlExportMock.mockResolvedValue(summary);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, summary, expect.stringContaining("SQL export failed"));
    });
  });

  describe("imports SQL", () => {
    it("dispatches to importSqlBackup with backupId + targetSourceId + policy", async () => {
      const job = makeJob({
        jobId: "import_sql_1",
        type: "import",
        status: "pending",
        module: "sql",
        result: "bkp_sql_1",
        sourceRef: "02",
        policy: "replace",
      });
      getJobMock.mockResolvedValue(job);
      const importResult = { backupId: "bkp_sql_1", status: "complete", created: 3 };
      importSqlBackupMock.mockResolvedValue(importResult);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(importBackupMock).not.toHaveBeenCalled();
      expect(importSqlBackupMock).toHaveBeenCalledTimes(1);
      expect(importSqlBackupMock).toHaveBeenCalledWith({
        backupId: "bkp_sql_1",
        targetSourceId: "02",
        policy: "replace",
        jobId: "import_sql_1",
      });
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, importResult);
    });

    it("omits policy when the job does not carry one (importer defaults to skip)", async () => {
      const job = makeJob({
        jobId: "import_sql_2",
        type: "import",
        status: "pending",
        module: "sql",
        result: "bkp_sql_1",
        sourceRef: "02",
      });
      getJobMock.mockResolvedValue(job);
      importSqlBackupMock.mockResolvedValue({ status: "complete" });

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(importSqlBackupMock).toHaveBeenCalledWith({
        backupId: "bkp_sql_1",
        targetSourceId: "02",
        jobId: "import_sql_2",
      });
    });

    it("fails the job when the SQL import job has no backupId", async () => {
      const job = makeJob({
        jobId: "import_sql_3",
        type: "import",
        status: "pending",
        module: "sql",
        result: undefined,
        sourceRef: "02",
      });
      getJobMock.mockResolvedValue(job);

      const { runJobExecution } = await import("./job-streamer");
      await expect(runJobExecution(job)).rejects.toThrow(/backupId/);

      expect(importSqlBackupMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, undefined, expect.stringContaining("backupId"));
    });

    it("completes (not fails) the job when the import result carries validation errors", async () => {
      // El backup corrupto produce result.status="failed" + validationErrors:
      // el job se completa con el resultado (mismo patrón Appwrite) y el SSE
      // informa importStatus=failed al frontend.
      const job = makeJob({
        jobId: "import_sql_4",
        type: "import",
        status: "pending",
        module: "sql",
        result: "bkp_corrupt",
        sourceRef: "02",
      });
      getJobMock.mockResolvedValue(job);
      const failedResult = { backupId: "bkp_corrupt", status: "failed", validationErrors: ["checksum.mismatch: ..."] };
      importSqlBackupMock.mockResolvedValue(failedResult);

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, failedResult);
    });
  });

  describe("rutas Appwrite intactas (sin sourceRef)", () => {
    it("legacy export (sin projectRef ni sourceRef) sigue usando exportBackup", async () => {
      const job = makeJob({ module: "all" });
      getJobMock.mockResolvedValue(job);
      exportBackupMock.mockResolvedValue({ backupId: "bkp_legacy", status: "complete" });

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(exportBackupMock).toHaveBeenCalledTimes(1);
      expect(executeSqlExportMock).not.toHaveBeenCalled();
      expect(completeJobMock).toHaveBeenCalledWith(job.jobId, { backupId: "bkp_legacy", status: "complete" });
    });

    it("legacy import (sin sourceRef) sigue usando importBackup", async () => {
      const job = makeJob({
        jobId: "import_legacy_1",
        type: "import",
        status: "pending",
        module: "all",
        result: "bkp_to_import",
      });
      getJobMock.mockResolvedValue(job);
      importBackupMock.mockResolvedValue({ status: "complete", backupId: "bkp_to_import" });

      const { runJobExecution } = await import("./job-streamer");
      await runJobExecution(job);

      expect(importBackupMock).toHaveBeenCalledTimes(1);
      expect(importBackupMock.mock.calls[0]?.[0]?.backupPath).toBe("bkp_to_import");
      expect(importSqlBackupMock).not.toHaveBeenCalled();
    });
  });
});