/**
 * Tests de POST /api/schedules (TRINITY Fase 2): validación de projectIds
 * contra el registro de proyectos (400 por id desconocido, 503 si la config
 * de proyectos está rota), dedupe de ids y límites de staggerSeconds.
 *
 * Usa storage REAL (BACKUP_OUTPUT_DIR a mkdtemp) y el registro REAL de
 * proyectos (envs PROJECT_01_* + _resetProjectsCache entre casos).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession } from "@/server/auth/session-store";
import { _resetProjectsCache } from "@/server/projects/registry";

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

vi.mock("@/server/auth/rate-limit", () => ({
  isSessionRateLimited: vi.fn(() => false),
  recordSessionRequest: vi.fn(),
}));

vi.mock("@/server/schedules/scheduler-engine", () => ({
  register: vi.fn(() => true),
  getNextRun: vi.fn(() => undefined),
}));

const projectEnvKeys = ["PROJECT_01_NAME", "PROJECT_01_ENDPOINT", "PROJECT_01_ID", "PROJECT_01_API_KEY"];

function setProject01Env(): void {
  process.env.PROJECT_01_NAME = "neofit";
  process.env.PROJECT_01_ENDPOINT = "https://neo.example.com";
  process.env.PROJECT_01_ID = "neo-proj";
  process.env.PROJECT_01_API_KEY = "secret-test";
}

function clearProject01Env(): void {
  for (const key of projectEnvKeys) {
    delete process.env[key];
  }
}

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/schedules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const baseInput = {
  name: "Multi",
  cronExpression: "0 3 * * *",
  timezone: "UTC",
  module: "all",
  target: "source",
  enabled: true,
};

describe("POST /api/schedules (projectIds)", () => {
  let tempDir: string;
  let originalEnv: string | undefined;
  let originalProjectEnv: string | undefined;
  let sessionToken = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-schedules-api-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;

    // El registro real puede estar hereditado de otros tests del worker:
    // se fija un estado conocido (proyecto "01" completo) por caso.
    originalProjectEnv = process.env.APPWRITE_PROJECT_NAME;
    clearProject01Env();
    setProject01Env();
    _resetProjectsCache();

    const { resetSchedulesDirCache } = await import("@/server/schedules/storage");
    resetSchedulesDirCache();

    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;
  });

  afterEach(() => {
    destroySession(sessionToken);
    if (originalEnv === undefined) {
      delete process.env.BACKUP_OUTPUT_DIR;
    } else {
      process.env.BACKUP_OUTPUT_DIR = originalEnv;
    }
    if (originalProjectEnv === undefined) {
      delete process.env.APPWRITE_PROJECT_NAME;
    } else {
      process.env.APPWRITE_PROJECT_NAME = originalProjectEnv;
    }
    clearProject01Env();
    _resetProjectsCache();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("crea el schedule con projectIds deduplicados", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ ...baseInput, projectIds: ["01", "01"], staggerSeconds: 60 }));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { schedule: { projectIds?: string[]; staggerSeconds?: number } };
    expect(body.schedule.projectIds).toEqual(["01"]);
    expect(body.schedule.staggerSeconds).toBe(60);
  });

  it("crea el schedule legacy cuando projectIds está ausente", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest(baseInput));
    expect(res.status).toBe(201);
    const body = (await res.json()) as { schedule: { projectIds?: string[] } };
    expect(body.schedule.projectIds).toBeUndefined();
  });

  it("devuelve 400 'Proyecto desconocido: <id>' si un id no existe en el registro", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ ...baseInput, projectIds: ["nope"] }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Proyecto desconocido: nope");
  });

  it("devuelve 503 con issues si el registro de proyectos está roto (ProjectConfigError)", async () => {
    // Grupo numerado incompleto: falta ENDPOINT/ID/API_KEY → fail-closed.
    clearProject01Env();
    process.env.PROJECT_01_NAME = "roto";
    _resetProjectsCache();

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ ...baseInput, projectIds: ["01"] }));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; issues?: string[] };
    expect(body.error).toBe("Configuración de proyectos inválida");
    expect(Array.isArray(body.issues)).toBe(true);
    expect(body.issues?.length).toBeGreaterThan(0);
  });

  it("rechaza projectIds con más de 24 entradas (zod)", async () => {
    const { POST } = await import("./route");
    const projectIds = Array.from({ length: 25 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    const res = await POST(makeRequest({ ...baseInput, projectIds }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Validation failed");
  });

  it("rechaza staggerSeconds fuera de rango (zod)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ ...baseInput, staggerSeconds: 301 }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Validation failed");
  });

  it("sigue exigiendo sesión y CSRF", async () => {
    h.sessionToken = null;
    const { POST } = await import("./route");
    const noSession = await POST(makeRequest(baseInput));
    expect(noSession.status).toBe(401);

    h.sessionToken = sessionToken;
    h.csrfToken = null;
    const noCsrf = await POST(makeRequest(baseInput));
    expect(noCsrf.status).toBe(403);
  });
});
