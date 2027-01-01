/**
 * Tests del progress-store — validan el contrato de jobs: validación de jobId
 * (A3, rechaza traversal), escritura atómica (M2b), entropía de createJobId
 * (M3), validación Zod en getJob (M17), limpieza que no borra jobs running
 * (M12/A18), limpieza del mapa de locks (M1) y el error claro en producción
 * sin directorio escribible (M11).
 */
import { mkdtempSync, rmSync, existsSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ProgressStore = typeof import("./progress-store");

describe("progress-store", () => {
  let tempDir: string;
  let originalEnv: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-progress-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    vi.doUnmock("node:fs");
    vi.resetModules();
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /** Importa el módulo fresco (reset de caché de directorio y locks). */
  async function freshStore(): Promise<ProgressStore> {
    vi.resetModules();
    return await import("./progress-store");
  }

  function jobsDir(): string {
    return path.join(tempDir, ".jobs");
  }

  describe("isValidJobId / jobFilePath (A3)", () => {
    it("accepts well-formed export/import jobIds", async () => {
      const store = await freshStore();
      expect(store.isValidJobId("export_2026-12-29T12-00-00Z_1_a1b2c3d4")).toBe(true);
      expect(store.isValidJobId("import_2026-12-29T12-00-00Z_2")).toBe(true);
      // createJobId genera IDs válidos.
      const generated = await store.createJobId("export");
      expect(store.isValidJobId(generated)).toBe(true);
    });

    it("rejects traversal and malformed jobIds", async () => {
      const store = await freshStore();
      expect(store.isValidJobId("../../etc/passwd")).toBe(false);
      expect(store.isValidJobId("export_../../x")).toBe(false);
      expect(store.isValidJobId("export_..%2F..%2Fetc")).toBe(false);
      expect(store.isValidJobId("random_id")).toBe(false);
      expect(store.isValidJobId("IMPORT_x")).toBe(false);
      expect(store.isValidJobId("")).toBe(false);
      expect(store.isValidJobId("export_")).toBe(false);
      expect(store.isValidJobId("export_bad id")).toBe(false);
    });

    it("createJob throws on traversal jobId and never touches disk", async () => {
      const store = await freshStore();
      // Crea el directorio .jobs primero para poder inspeccionarlo.
      await store.createJobId("export");
      await expect(store.createJob("../../evil", "export")).rejects.toThrow(/Invalid jobId/);
      expect(existsSync(path.join(jobsDir(), "..evil.json"))).toBe(false);
      expect(readdirSync(jobsDir())).toHaveLength(0);
    });

    it("getJob returns undefined (no throw, no disk access) on invalid jobId", async () => {
      const store = await freshStore();
      expect(await store.getJob("../../etc/passwd")).toBeUndefined();
      expect(await store.getJob("export_../../x")).toBeUndefined();
    });

    it("updateJob/completeJob are silent no-ops on invalid jobId", async () => {
      const store = await freshStore();
      await store.createJobId("export");
      await expect(store.updateJob("../../evil", { percent: 50 })).resolves.toBeUndefined();
      await expect(store.completeJob("../../evil", undefined, "boom")).resolves.toBeUndefined();
      expect(readdirSync(jobsDir())).toHaveLength(0);
    });
  });

  describe("createJobId (M3)", () => {
    it("produces unique ids with random entropy", async () => {
      const store = await freshStore();
      const a = await store.createJobId("export");
      const b = await store.createJobId("export");
      expect(a).not.toBe(b);
      expect(a).toMatch(/^export_\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z_\d+_[a-f0-9]{8}$/);
      expect(store.isValidJobId(a)).toBe(true);
      expect(store.isValidJobId(b)).toBe(true);
    });
  });

  describe("writeJob atomicity (M2b)", () => {
    it("leaves no .tmp residue after writing a job", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      await store.createJob(jobId, "export");
      await store.updateJob(jobId, { percent: 42 });
      await store.completeJob(jobId, { ok: true });

      const files = readdirSync(jobsDir());
      expect(files).toEqual([`${jobId}.json`]);
      const persisted = JSON.parse(readFileSync(path.join(jobsDir(), `${jobId}.json`), "utf-8")) as {
        status: string;
        percent: number;
      };
      expect(persisted.status).toBe("completed");
      expect(persisted.percent).toBe(100);
    });
  });

  describe("getJob validation (M17)", () => {
    it("returns undefined for corrupt JSON", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      await store.createJob(jobId, "export");
      writeFileSync(path.join(jobsDir(), `${jobId}.json`), "{not json", "utf-8");
      expect(await store.getJob(jobId)).toBeUndefined();
    });

    it("returns undefined when the shape is invalid", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      await store.createJob(jobId, "export");
      writeFileSync(
        path.join(jobsDir(), `${jobId}.json`),
        JSON.stringify({ jobId, type: "export", status: "weird", percent: "x" }),
        "utf-8",
      );
      expect(await store.getJob(jobId)).toBeUndefined();
    });

    it("returns the job when the shape is valid", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("import");
      await store.createJob(jobId, "import");
      const job = await store.getJob(jobId);
      expect(job?.jobId).toBe(jobId);
      expect(job?.status).toBe("pending");
    });

    it("parses LEGACY job files without sourceRef/policy (TRINITY Fase 3 retrocompat)", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      // Job file con la forma HISTÓRICA (sin projectRef/sourceRef/policy).
      writeFileSync(
        path.join(jobsDir(), `${jobId}.json`),
        JSON.stringify({
          jobId,
          type: "export",
          status: "pending",
          percent: 0,
          phase: "initializing",
          module: "all",
          detail: "",
          startedAt: new Date().toISOString(),
          finishedAt: "",
        }),
        "utf-8",
      );
      const job = await store.getJob(jobId);
      expect(job?.jobId).toBe(jobId);
      expect(job?.sourceRef).toBeUndefined();
      expect(job?.policy).toBeUndefined();
    });

    it("round-trips the optional sourceRef/policy fields (TRINITY Fase 3)", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("import");
      await store.createJob(jobId, "import");
      await store.updateJob(jobId, { sourceRef: "01", policy: "replace" });

      const job = await store.getJob(jobId);
      expect(job?.sourceRef).toBe("01");
      expect(job?.policy).toBe("replace");

      // Un policy inválido no pasa la validación Zod (fail-closed).
      writeFileSync(
        path.join(jobsDir(), `${jobId}.json`),
        JSON.stringify({ ...(job as object), policy: "destroy" }),
        "utf-8",
      );
      expect(await store.getJob(jobId)).toBeUndefined();
    });
  });

  describe("cleanupOldJobs (M12/A18)", () => {
    function writeJobFile(jobId: string, job: Record<string, unknown>): void {
      writeFileSync(path.join(jobsDir(), `${jobId}.json`), JSON.stringify(job), "utf-8");
    }

    const baseJob = {
      type: "export",
      percent: 50,
      phase: "exporting",
      module: "all",
      detail: "",
      startedAt: "",
      finishedAt: "",
    };

    beforeEach(async () => {
      const store = await freshStore();
      // Asegura que el directorio exista.
      await store.createJobId("export");
    });

    it("deletes old completed jobs but keeps recent ones", async () => {
      const store = await freshStore();
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      writeJobFile("export_old_done", { ...baseJob, jobId: "export_old_done", status: "completed", finishedAt: twoHoursAgo });
      writeJobFile("export_recent", { ...baseJob, jobId: "export_recent", status: "completed", finishedAt: new Date().toISOString() });

      const cleaned = await store.cleanupOldJobs();
      expect(cleaned).toBe(1);
      expect(existsSync(path.join(jobsDir(), "export_old_done.json"))).toBe(false);
      expect(existsSync(path.join(jobsDir(), "export_recent.json"))).toBe(true);
    });

    it("never deletes a running job without finishedAt (M12)", async () => {
      const store = await freshStore();
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
      writeJobFile("export_zombie_candidate", {
        ...baseJob,
        jobId: "export_zombie_candidate",
        status: "running",
        startedAt: twoHoursAgo,
        finishedAt: "",
      });

      const cleaned = await store.cleanupOldJobs();
      expect(cleaned).toBe(0);
      expect(existsSync(path.join(jobsDir(), "export_zombie_candidate.json"))).toBe(true);
    });

    it("ignores files with invalid job shape", async () => {
      const store = await freshStore();
      writeFileSync(path.join(jobsDir(), "export_broken.json"), "nope", "utf-8");
      const cleaned = await store.cleanupOldJobs();
      expect(cleaned).toBe(0);
      expect(existsSync(path.join(jobsDir(), "export_broken.json"))).toBe(true);
    });
  });

  describe("findActiveJob (guard de concurrencia)", () => {
    function writeJobFile(jobId: string, job: Record<string, unknown>): void {
      writeFileSync(path.join(jobsDir(), `${jobId}.json`), JSON.stringify(job), "utf-8");
    }

    const baseImport = {
      type: "import",
      percent: 30,
      phase: "importing",
      module: "all",
      detail: "",
      startedAt: "",
      finishedAt: "",
    };

    beforeEach(async () => {
      const store = await freshStore();
      // Asegura que el directorio exista.
      await store.createJobId("import");
    });

    it("returns undefined when there are no jobs", async () => {
      const store = await freshStore();
      expect(await store.findActiveJob("import")).toBeUndefined();
      expect(await store.findActiveJob("export")).toBeUndefined();
    });

    it("finds a running import without finishedAt", async () => {
      const store = await freshStore();
      writeJobFile("import_running_x", { ...baseImport, jobId: "import_running_x", status: "running" });
      const found = await store.findActiveJob("import");
      expect(found?.jobId).toBe("import_running_x");
      expect(found?.sourceRef).toBeUndefined();
    });

    it("finds pending jobs too (estado transitorio entre create y execute)", async () => {
      const store = await freshStore();
      writeJobFile("import_pending_x", { ...baseImport, jobId: "import_pending_x", status: "pending" });
      expect((await store.findActiveJob("import"))?.jobId).toBe("import_pending_x");
    });

    it("ignores completed and failed jobs", async () => {
      const store = await freshStore();
      const finishedAt = new Date().toISOString();
      writeJobFile("import_done_x", { ...baseImport, jobId: "import_done_x", status: "completed", finishedAt });
      writeJobFile("import_failed_x", { ...baseImport, jobId: "import_failed_x", status: "failed", finishedAt });
      expect(await store.findActiveJob("import")).toBeUndefined();
    });

    it("ignores jobs of the other type", async () => {
      const store = await freshStore();
      writeJobFile("export_running_x", {
        ...baseImport,
        type: "export",
        jobId: "export_running_x",
        status: "running",
      });
      expect(await store.findActiveJob("import")).toBeUndefined();
      expect((await store.findActiveJob("export"))?.jobId).toBe("export_running_x");
    });

    it("ignores corrupt files and still finds the valid active job", async () => {
      const store = await freshStore();
      writeFileSync(path.join(jobsDir(), "import_broken_x.json"), "nope", "utf-8");
      writeJobFile("import_running_x", { ...baseImport, jobId: "import_running_x", status: "running" });
      expect((await store.findActiveJob("import"))?.jobId).toBe("import_running_x");
    });

    it("exposes sourceRef so the route can exclude SQL imports", async () => {
      const store = await freshStore();
      writeJobFile("import_sql_x", {
        ...baseImport,
        jobId: "import_sql_x",
        status: "running",
        sourceRef: "01",
        policy: "skip",
      });
      const found = await store.findActiveJob("import");
      expect(found?.jobId).toBe("import_sql_x");
      expect(found?.sourceRef).toBe("01");
    });
  });

  describe("failJobsOnStartup (barrido de arranque)", () => {
    function writeJobFile(jobId: string, job: Record<string, unknown>): void {
      writeFileSync(path.join(jobsDir(), `${jobId}.json`), JSON.stringify(job), "utf-8");
    }

    const baseImport = {
      type: "import",
      percent: 30,
      phase: "importing",
      module: "all",
      detail: "",
      startedAt: "",
      finishedAt: "",
    };

    beforeEach(async () => {
      const store = await freshStore();
      await store.createJobId("import");
    });

    it("marks running/pending jobs without finishedAt as failed and returns their ids", async () => {
      const store = await freshStore();
      writeJobFile("import_running_x", { ...baseImport, jobId: "import_running_x", status: "running" });
      writeJobFile("export_pending_x", {
        ...baseImport,
        type: "export",
        jobId: "export_pending_x",
        status: "pending",
      });
      const finishedAt = new Date().toISOString();
      writeJobFile("import_done_x", { ...baseImport, jobId: "import_done_x", status: "completed", finishedAt });

      const swept = await store.failJobsOnStartup("Servidor reiniciado");
      expect(swept.sort()).toEqual(["export_pending_x", "import_running_x"]);

      const running = await store.getJob("import_running_x");
      expect(running?.status).toBe("failed");
      expect(running?.error).toBe("Servidor reiniciado");
      expect(running?.finishedAt).not.toBe("");

      // Los jobs ya finalizados NO se tocan.
      const done = await store.getJob("import_done_x");
      expect(done?.status).toBe("completed");
      expect(done?.error).toBeUndefined();
    });

    it("returns an empty array when there is nothing to sweep", async () => {
      const store = await freshStore();
      const swept = await store.failJobsOnStartup("Servidor reiniciado");
      expect(swept).toEqual([]);
    });

    it("unblocks the concurrency guard after sweeping ghosts", async () => {
      const store = await freshStore();
      writeJobFile("import_ghost_x", { ...baseImport, jobId: "import_ghost_x", status: "running" });
      expect((await store.findActiveJob("import"))?.jobId).toBe("import_ghost_x");

      await store.failJobsOnStartup("Servidor reiniciado");
      expect(await store.findActiveJob("import")).toBeUndefined();
    });
  });

  describe("withJobLock map hygiene (M1)", () => {
    it("cleans the lock map after sequential operations", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      await store.createJob(jobId, "export");
      await store.updateJob(jobId, { percent: 10 });
      await store.completeJob(jobId, { ok: true });
      expect(store._jobLockCount()).toBe(0);
    });

    it("cleans the lock map after concurrent operations", async () => {
      const store = await freshStore();
      const jobId = await store.createJobId("export");
      await store.createJob(jobId, "export");

      await Promise.all([
        store.updateJob(jobId, { percent: 10 }),
        store.updateJob(jobId, { percent: 20 }),
        store.updateJob(jobId, { percent: 30 }),
        store.updateJob(jobId, { phase: "exporting" }),
        store.updateJob(jobId, { percent: 40 }),
      ]);

      expect(store._jobLockCount()).toBe(0);
      const job = await store.getJob(jobId);
      expect(job?.percent).toBe(40);
    });
  });

  describe("resolveJobsDir (M11)", () => {
    it("throws a clear error in production when no directory is writable", async () => {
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
        const store = await import("./progress-store");
        await expect(store.createJobId("export")).rejects.toThrow(/writable jobs directory/i);
      } finally {
        vi.unstubAllEnvs();
        vi.doUnmock("node:fs");
        vi.resetModules();
      }
    });
  });
});