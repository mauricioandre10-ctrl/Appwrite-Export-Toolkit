/**
 * Tests del orquestador de export batch (TRINITY Fase 1): el semáforo de
 * concurrencia (EXPORT_CONCURRENCY) nunca se excede, el job padre progresa
 * percent/detail en disco, un hijo que falla NO detiene a los demás y el
 * estado final del padre es complete/partial/failed según corresponda.
 *
 * Usa el progress-store REAL (BACKUP_OUTPUT_DIR a un mkdtemp único por
 * archivo, como el resto de los tests de jobs del repo) y mockea SOLO
 * runJobExecution de job-streamer: el mock simula el estado terminal de cada
 * hijo vía el store real, igual que hace el ejecutor de verdad.
 *
 * NO se hace vi.resetModules() entre casos: la factoría de vi.mock captura
 * la instancia de progress-store del momento de su evaluación, así que todo
 * el archivo comparte UNA instancia (los jobIds son únicos por caso, los
 * archivos de jobs no colisionan).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { JobProgress } from "../import/progress-store";
import * as store from "../import/progress-store";
import { runBatchExport } from "./batch";

/** Estado mutable del mock, creado ANTES del hoisting de vi.mock. */
const runtime = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  failIds: new Set<string>(),
  partialIds: new Set<string>(),
  gatedIds: new Set<string>(),
  gatePromise: null as Promise<void> | null,
}));

vi.mock("../jobs/job-streamer", async () => {
  const store = await import("../import/progress-store");
  return {
    runJobExecution: vi.fn(async (job: JobProgress) => {
      runtime.active += 1;
      runtime.maxActive = Math.max(runtime.maxActive, runtime.active);
      try {
        if (runtime.gatePromise !== null && job.projectRef !== undefined && runtime.gatedIds.has(job.projectRef)) {
          await runtime.gatePromise;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (runtime.failIds.has(job.jobId)) {
          await store.completeJob(job.jobId, undefined, "fallo simulado");
          throw new Error("fallo simulado");
        }
        await store.completeJob(job.jobId, {
          backupId: `backup_${job.projectRef ?? job.jobId}`,
          status: runtime.partialIds.has(job.projectRef ?? "") ? "partial" : "complete",
        });
      } finally {
        runtime.active -= 1;
      }
    }),
  };
});

describe("projects/batch", () => {
  let tempDir: string;
  let originalOutputDir: string | undefined;
  let originalConcurrency: string | undefined;

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-batch-"));
    originalOutputDir = process.env.BACKUP_OUTPUT_DIR;
    originalConcurrency = process.env.EXPORT_CONCURRENCY;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
  });

  afterAll(() => {
    if (originalOutputDir === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalOutputDir;
    }
    if (originalConcurrency === undefined) {
      delete process.env.EXPORT_CONCURRENCY;
    } else {
      process.env.EXPORT_CONCURRENCY = originalConcurrency;
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.env.EXPORT_CONCURRENCY = "2";
    runtime.active = 0;
    runtime.maxActive = 0;
    runtime.failIds.clear();
    runtime.partialIds.clear();
    runtime.gatedIds.clear();
    runtime.gatePromise = null;
  });

  async function makeParent(detail: string): Promise<string> {
    const batchJobId = await store.createJobId("export");
    await store.createJob(batchJobId, "export");
    await store.updateJob(batchJobId, { module: "batch", phase: "batch", detail });
    return batchJobId;
  }

  async function makeChildren(count: number): Promise<JobProgress[]> {
    const children: JobProgress[] = [];
    for (let i = 1; i <= count; i += 1) {
      const projectRef = `p${String(i).padStart(2, "0")}`;
      const jobId = await store.createJobId("export");
      const created = await store.createJob(jobId, "export");
      await store.updateJob(jobId, { module: "all", projectRef });
      children.push({ ...created, module: "all", projectRef });
    }
    return children;
  }

  it("never exceeds EXPORT_CONCURRENCY children in flight", async () => {
    const batchJobId = await makeParent("0 de 4 proyectos completados");
    const children = await makeChildren(4);

    await runBatchExport({ batchJobId, children });

    expect(runtime.maxActive).toBe(2);
    const parent = await store.getJob(batchJobId);
    expect(parent?.status).toBe("completed");
    expect(parent?.percent).toBe(100);
    expect(parent?.detail).toBe("4 de 4 proyectos completados");
  });

  it("progresses the parent percent/detail as children finish (gated mid-run)", async () => {
    const batchJobId = await makeParent("0 de 4 proyectos completados");
    const children = await makeChildren(4);
    // p03 y p04 quedan bloqueados hasta que el test libere la puerta: con
    // concurrencia 2, los dos primeros completan y el padre debe quedar en 50%.
    runtime.gatedIds.add("p03");
    runtime.gatedIds.add("p04");
    let releaseGate: (() => void) | undefined;
    runtime.gatePromise = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const done = runBatchExport({ batchJobId, children });

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const mid = await store.getJob(batchJobId);
      if (mid !== undefined && mid.percent >= 50) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const mid = await store.getJob(batchJobId);
    expect(mid?.percent).toBe(50);
    expect(mid?.detail).toBe("2 de 4 proyectos completados");
    // El padre aún no terminó: completeJob sólo corre al final del batch.
    expect(mid?.status).not.toBe("completed");

    releaseGate?.();
    await done;

    const final = await store.getJob(batchJobId);
    expect(final?.percent).toBe(100);
    expect(final?.detail).toBe("4 de 4 proyectos completados");
    const result = final?.result as { status: string; results: { projectId: string; backupId?: string }[] } | undefined;
    expect(result?.status).toBe("complete");
    expect(result?.results).toHaveLength(4);
    expect(result?.results.every((entry) => typeof entry.backupId === "string")).toBe(true);
  });

  it("a failing child does not stop the others; parent ends partial", async () => {
    const batchJobId = await makeParent("0 de 3 proyectos completados");
    const children = await makeChildren(3);
    const [firstChild, failingChild, thirdChild] = children;
    if (firstChild === undefined || failingChild === undefined || thirdChild === undefined) {
      throw new Error("setup inválido: se esperaban 3 hijos");
    }
    runtime.failIds.add(failingChild.jobId);

    await runBatchExport({ batchJobId, children });

    // Los hijos que no fallaron completaron igualmente.
    const first = await store.getJob(firstChild.jobId);
    const third = await store.getJob(thirdChild.jobId);
    expect(first?.status).toBe("completed");
    expect(third?.status).toBe("completed");
    expect((await store.getJob(failingChild.jobId))?.status).toBe("failed");

    const parent = await store.getJob(batchJobId);
    expect(parent?.status).toBe("completed");
    const result = parent?.result as { status: string; results: { projectId: string; jobId: string; backupId?: string; status?: string; error?: string }[] } | undefined;
    expect(result?.status).toBe("partial");
    expect(result?.results).toHaveLength(3);
    const failedEntry = result?.results.find((entry) => entry.jobId === failingChild.jobId);
    expect(failedEntry?.status).toBe("failed");
    expect(failedEntry?.error).toBe("fallo simulado");
    expect(failedEntry?.backupId).toBeUndefined();
    const okEntry = result?.results.find((entry) => entry.jobId === firstChild.jobId);
    expect(okEntry?.status).toBe("complete");
    expect(typeof okEntry?.backupId).toBe("string");
  });

  it("ends failed when every child fails", async () => {
    const batchJobId = await makeParent("0 de 2 proyectos completados");
    const children = await makeChildren(2);
    for (const child of children) {
      runtime.failIds.add(child.jobId);
    }

    await runBatchExport({ batchJobId, children });

    const parent = await store.getJob(batchJobId);
    const result = parent?.result as { status: string } | undefined;
    expect(result?.status).toBe("failed");
  });

  it("respects EXPORT_CONCURRENCY=1 (strictly sequential)", async () => {
    process.env.EXPORT_CONCURRENCY = "1";
    const batchJobId = await makeParent("0 de 3 proyectos completados");
    const children = await makeChildren(3);

    await runBatchExport({ batchJobId, children });

    expect(runtime.maxActive).toBe(1);
  });

  // Regresión: un hijo cuyo export terminó "partial" (módulos fallidos) NO
  // puede hacer que el padre reporte "complete".
  it("counts a partial child as not-ok: parent ends partial", async () => {
    const batchJobId = await makeParent("0 de 3 proyectos completados");
    const children = await makeChildren(3);
    const partialChild = children[1];
    if (partialChild === undefined) {
      throw new Error("setup inválido: se esperaban 3 hijos");
    }
    runtime.partialIds.add(partialChild.projectRef ?? "");

    await runBatchExport({ batchJobId, children });

    const parent = await store.getJob(batchJobId);
    expect(parent?.status).toBe("completed");
    const result = parent?.result as
      | { status: string; results: { jobId: string; status?: string; backupId?: string }[] }
      | undefined;
    expect(result?.status).toBe("partial");
    const partialEntry = result?.results.find((entry) => entry.jobId === partialChild.jobId);
    expect(partialEntry?.status).toBe("partial");
    expect(typeof partialEntry?.backupId).toBe("string");
  });
});