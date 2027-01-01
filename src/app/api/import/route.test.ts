/**
 * Tests de POST /api/import — validan auth/CSRF/400 estáticos, el guard de
 * concurrencia 409 (job activo de Appwrite → se devuelve su jobId para
 * reconectarse; los imports SQL con sourceRef NO bloquean) y que el job se
 * crea Y se dispara la ejecución server-side (A4).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSession } from "@/server/auth/session-store";

const h = vi.hoisted(() => ({
  sessionToken: null as string | null,
  csrfToken: "good-csrf" as string | null,
}));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) =>
      name === "appwrite_export_toolkit_session" && h.sessionToken !== null
        ? { value: h.sessionToken }
        : undefined,
  })),
}));

vi.mock("@/server/auth/csrf", () => ({
  validateCsrfToken: vi.fn(async (token: string | null) => token !== null && token === h.csrfToken),
  getCsrfTokenFromRequest: vi.fn(async () => h.csrfToken),
}));

const p = vi.hoisted(() => ({
  createJobId: vi.fn(async () => "import_2027-01-01T00-00-00Z_1_aabbccdd"),
  createJob: vi.fn(async (jobId: string, type: "import" | "export") => ({
    jobId,
    type,
    status: "pending" as const,
    percent: 0,
    phase: "initializing",
    module: "",
    detail: "",
    startedAt: "2027-01-01T00:00:00.000Z",
    finishedAt: "",
  })),
  updateJob: vi.fn(async () => undefined),
  // Record<string, unknown> para poder resolver jobs parciales en los tests
  // sin atar la forma completa de JobProgress.
  findActiveJob: vi.fn(async (): Promise<Record<string, unknown> | undefined> => undefined),
}));

vi.mock("@/server/import/progress-store", () => p);

const s = vi.hoisted(() => ({
  startJobExecution: vi.fn(),
}));

vi.mock("@/server/jobs/job-streamer", () => s);

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/import", () => {
  let sessionToken = "";

  beforeEach(async () => {
    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    p.createJobId.mockClear();
    p.createJob.mockClear();
    p.updateJob.mockClear();
    p.findActiveJob.mockClear();
    p.findActiveJob.mockResolvedValue(undefined);
    s.startJobExecution.mockClear();
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;
  });

  it("returns 401 without a valid session", async () => {
    h.sessionToken = null;
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "backup_1" }));
    expect(res.status).toBe(401);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("returns 403 when CSRF validation fails", async () => {
    h.csrfToken = null;
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "backup_1" }));
    expect(res.status).toBe(403);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("returns 400 when backupId is missing", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "all" }));
    expect(res.status).toBe(400);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("returns 400 for an unsafe backupId (traversal)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "../../etc/passwd" }));
    expect(res.status).toBe(400);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("creates the job and fires server-side execution (A4)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "backup_1", module: "databases" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string; backupId: string; module: string };
    expect(body.jobId).toBe("import_2027-01-01T00-00-00Z_1_aabbccdd");
    expect(body.backupId).toBe("backup_1");
    expect(body.module).toBe("databases");

    expect(p.createJob).toHaveBeenCalledWith("import_2027-01-01T00-00-00Z_1_aabbccdd", "import");
    expect(p.updateJob).toHaveBeenCalledWith("import_2027-01-01T00-00-00Z_1_aabbccdd", {
      module: "databases",
      result: "backup_1",
    });
    expect(s.startJobExecution).toHaveBeenCalledTimes(1);
  });

  it("returns 409 with the active jobId when an Appwrite import is running", async () => {
    p.findActiveJob.mockResolvedValue({
      jobId: "import_2027-01-01T00-00-00Z_1_aaaa1111",
      type: "import",
      status: "running",
      percent: 40,
      phase: "importing",
      module: "all",
      detail: "",
      startedAt: "2027-01-01T00:00:00.000Z",
      finishedAt: "",
    });

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "backup_2" }));
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; jobId: string };
    expect(body.jobId).toBe("import_2027-01-01T00-00-00Z_1_aaaa1111");
    // El guard evita crear un segundo job simultáneo.
    expect(p.createJobId).not.toHaveBeenCalled();
    expect(s.startJobExecution).not.toHaveBeenCalled();
  });

  it("does NOT block on SQL imports (sourceRef) — otro subsistema", async () => {
    p.findActiveJob.mockResolvedValue({
      jobId: "import_2027-01-01T00-00-00Z_2_bbbb2222",
      type: "import",
      status: "running",
      percent: 40,
      phase: "importing",
      module: "",
      detail: "",
      startedAt: "2027-01-01T00:00:00.000Z",
      finishedAt: "",
      sourceRef: "01",
      policy: "skip",
    });

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "backup_3" }));
    expect(res.status).toBe(200);
    expect(p.createJobId).toHaveBeenCalledTimes(1);
  });
});