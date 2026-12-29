/**
 * Tests de POST /api/export — validan el 400 estático por módulo inválido
 * (web-B3), la auth/CSRF y que el job se crea Y se dispara la ejecución
 * server-side (A4: startJobExecution fire-and-forget).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession } from "@/server/auth/session-store";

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
  createJobId: vi.fn(async () => "export_2026-12-29T00-00-00Z_1_aabbccdd"),
  createJob: vi.fn(async (jobId: string, type: "import" | "export") => ({
    jobId,
    type,
    status: "pending" as const,
    percent: 0,
    phase: "initializing",
    module: "",
    detail: "",
    startedAt: "2026-12-29T00:00:00.000Z",
    finishedAt: "",
  })),
  updateJob: vi.fn(async () => undefined),
}));

vi.mock("@/server/import/progress-store", () => p);

const s = vi.hoisted(() => ({
  startJobExecution: vi.fn(),
}));

vi.mock("@/server/jobs/job-streamer", () => s);

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/export", () => {
  let sessionToken = "";

  beforeEach(async () => {
    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    p.createJobId.mockClear();
    p.createJob.mockClear();
    p.updateJob.mockClear();
    s.startJobExecution.mockClear();
    // Sesión real del store (la route usa el módulo de sesión real).
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;
  });

  it("returns 401 without a valid session", async () => {
    h.sessionToken = null;
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "all" }));
    expect(res.status).toBe(401);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("returns 403 when CSRF validation fails", async () => {
    h.csrfToken = null;
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "all" }));
    expect(res.status).toBe(403);
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("returns a static 400 for an invalid module (web-B3)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "bogus-module" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Invalid module");
    // No refleja el input del cliente en el mensaje.
    expect(JSON.stringify(body)).not.toContain("bogus-module");
    expect(p.createJobId).not.toHaveBeenCalled();
  });

  it("creates the job and fires server-side execution (A4)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "auth" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string; module: string };
    expect(body.jobId).toBe("export_2026-12-29T00-00-00Z_1_aabbccdd");
    expect(body.module).toBe("auth");

    expect(p.createJob).toHaveBeenCalledWith("export_2026-12-29T00-00-00Z_1_aabbccdd", "export");
    expect(p.updateJob).toHaveBeenCalledWith("export_2026-12-29T00-00-00Z_1_aabbccdd", { module: "auth" });
    // A4: la ejecución se dispara server-side, el cliente solo observará.
    expect(s.startJobExecution).toHaveBeenCalledTimes(1);
    const executedJob = s.startJobExecution.mock.calls[0]?.[0] as { jobId: string; module: string; status: string };
    expect(executedJob.module).toBe("auth");
    expect(executedJob.status).toBe("pending");
  });

  it("defaults to module 'all' when omitted", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { module: string };
    expect(body.module).toBe("all");
    expect(s.startJobExecution).toHaveBeenCalledTimes(1);
  });

  it("revoked sessions are rejected (A1)", async () => {
    destroySession(sessionToken);
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ module: "all" }));
    expect(res.status).toBe(401);
  });
});