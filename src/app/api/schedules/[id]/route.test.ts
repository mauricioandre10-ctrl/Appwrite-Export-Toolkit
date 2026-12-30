/**
 * Tests de PATCH /api/schedules/[id] (TRINITY Fase 2): patcheo de projectIds
 * con validación contra el registro (400 id desconocido, 503 config rota),
 * limpieza con `[]` (vuelve a modo legacy) y límites de staggerSeconds.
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
  refreshAfterPatch: vi.fn(),
  unregister: vi.fn(() => true),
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

function makePatchRequest(body: unknown): Request {
  return new Request("http://localhost/api/schedules/sch_x", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeContext(id: string) {
  return { params: Promise.resolve({ id }) };
}

describe("PATCH /api/schedules/[id] (projectIds)", () => {
  let tempDir: string;
  let originalEnv: string | undefined;
  let sessionToken = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-schedules-patch-"));
    originalEnv = process.env.BACKUP_OUTPUT_DIR;
    process.env.BACKUP_OUTPUT_DIR = tempDir;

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
    clearProject01Env();
    _resetProjectsCache();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  async function createScheduleFixture(): Promise<string> {
    const { createSchedule } = await import("@/server/schedules/storage");
    const created = createSchedule({
      name: "Multi",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      module: "all",
      target: "source",
      enabled: true,
    });
    return created.id;
  }

  it("devuelve 404 si el schedule no existe", async () => {
    const { PATCH } = await import("./route");
    const res = await PATCH(makePatchRequest({ projectIds: ["01"] }), makeContext("sch_missing"));
    expect(res.status).toBe(404);
  });

  it("actualiza projectIds válidos (dedupe) y staggerSeconds", async () => {
    const id = await createScheduleFixture();
    const { PATCH } = await import("./route");
    const res = await PATCH(
      makePatchRequest({ projectIds: ["01", "01"], staggerSeconds: 120 }),
      makeContext(id),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedule: { projectIds?: string[]; staggerSeconds?: number } };
    expect(body.schedule.projectIds).toEqual(["01"]);
    expect(body.schedule.staggerSeconds).toBe(120);
  });

  it("projectIds: [] limpia los proyectos (vuelve al modo legacy)", async () => {
    const id = await createScheduleFixture();
    const { PATCH } = await import("./route");
    await PATCH(makePatchRequest({ projectIds: ["01"] }), makeContext(id));
    const res = await PATCH(makePatchRequest({ projectIds: [] }), makeContext(id));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { schedule: { projectIds?: string[] } };
    expect(body.schedule.projectIds).toEqual([]);
  });

  it("devuelve 400 'Proyecto desconocido: <id>' si un id no existe", async () => {
    const id = await createScheduleFixture();
    const { PATCH } = await import("./route");
    const res = await PATCH(makePatchRequest({ projectIds: ["fantasma"] }), makeContext(id));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Proyecto desconocido: fantasma");
  });

  it("devuelve 503 con issues si el registro de proyectos está roto", async () => {
    const id = await createScheduleFixture();
    clearProject01Env();
    process.env.PROJECT_01_NAME = "roto";
    _resetProjectsCache();

    const { PATCH } = await import("./route");
    const res = await PATCH(makePatchRequest({ projectIds: ["01"] }), makeContext(id));
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; issues?: string[] };
    expect(body.error).toBe("Configuración de proyectos inválida");
    expect(body.issues?.length).toBeGreaterThan(0);
  });

  it("rechaza staggerSeconds fuera de rango (zod)", async () => {
    const id = await createScheduleFixture();
    const { PATCH } = await import("./route");
    const res = await PATCH(makePatchRequest({ staggerSeconds: -1 }), makeContext(id));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Validation failed");
  });
});
