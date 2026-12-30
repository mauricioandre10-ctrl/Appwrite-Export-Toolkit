/**
 * Tests de POST /api/sql-export (TRINITY Fase 3): validación de sourceIds
 * contra el registro SQL (400 por id desconocido —mensaje del contrato fijo—,
 * 503 si la config está rota), dedupe, creación del job padre ("sql-batch") +
 * hijos con sourceRef/module "sql", y dispatch fire-and-forget de
 * runBatchExport (mockeado para no ejecutar exports reales).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession } from "@/server/auth/session-store";
import { getJob, _resetJobsDirCache } from "@/server/import/progress-store";
import { _resetSqlSourcesCache } from "@/server/sql/registry";

const h = vi.hoisted(() => ({
  sessionToken: null as string | null,
  csrfToken: "good-csrf" as string | null,
}));

const { runBatchExportMock } = vi.hoisted(() => ({
  runBatchExportMock: vi.fn(async (input: { batchJobId: string; children: Array<{ sourceRef?: string }> }) => {
    void input;
    return undefined;
  }),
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

vi.mock("@/server/projects/batch", () => ({
  runBatchExport: runBatchExportMock,
}));

const SQL_ENV_KEYS = ["SQL_01_NAME", "SQL_01_TYPE", "SQL_01_HOST", "SQL_01_PORT", "SQL_01_USER", "SQL_01_PASSWORD", "SQL_01_DATABASES", "SQL_01_PATH"];

function setSqlite01(): void {
  process.env.SQL_01_NAME = "mi-sqlite";
  process.env.SQL_01_TYPE = "sqlite";
  process.env.SQL_01_PATH = "/data/dbs/mi.sqlite";
}

function clearSqlEnv(): void {
  for (const key of SQL_ENV_KEYS) {
    delete process.env[key];
  }
}

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/sql-export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/sql-export", () => {
  let tempDir: string;
  let savedEnv: Record<string, string | undefined>;
  let sessionToken = "";

  beforeEach(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-sql-export-route-"));
    savedEnv = {};
    for (const key of [...SQL_ENV_KEYS, "BACKUP_OUTPUT_DIR"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    clearSqlEnv();
    setSqlite01();
    _resetSqlSourcesCache();
    _resetJobsDirCache();

    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;

    runBatchExportMock.mockClear();
    runBatchExportMock.mockImplementation(async () => undefined);
  });

  afterEach(() => {
    destroySession(sessionToken);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    _resetSqlSourcesCache();
    _resetJobsDirCache();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("rechaza requests sin sesión (401) y sin CSRF (403)", async () => {
    const { POST } = await import("./route");

    h.sessionToken = null;
    expect((await POST(makeRequest({ sourceIds: ["01"] }))).status).toBe(401);

    h.sessionToken = sessionToken;
    h.csrfToken = null;
    expect((await POST(makeRequest({ sourceIds: ["01"] }))).status).toBe(403);
  });

  it("rechaza body inválido (400): sin sourceIds, vacío o con más de 24", async () => {
    const { POST } = await import("./route");

    expect((await POST(makeRequest({}))).status).toBe(400);
    expect((await POST(makeRequest({ sourceIds: [] }))).status).toBe(400);
    const tooMany = Array.from({ length: 25 }, (_, i) => `0${i}`.slice(-2));
    expect((await POST(makeRequest({ sourceIds: tooMany }))).status).toBe(400);
  });

  it("devuelve 400 'Proyecto desconocido: <id>' si un id no existe en el registro SQL", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ sourceIds: ["nope"] }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Proyecto desconocido: nope");
  });

  it("devuelve 503 con issues si el registro SQL está roto", async () => {
    clearSqlEnv();
    process.env.SQL_01_NAME = "roto";
    process.env.SQL_01_TYPE = "sqlite";
    // Falta PATH → fail-closed.
    _resetSqlSourcesCache();

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ sourceIds: ["01"] }));

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; issues?: string[] };
    expect(body.error).toBe("Configuración de fuentes SQL inválida");
    expect(body.issues?.length).toBeGreaterThan(0);
  });

  it("crea el job padre sql-batch + hijos con sourceRef y dispara runBatchExport", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ sourceIds: ["01", "01"] }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      batchJobId: string;
      jobs: Array<{ jobId: string; sourceId: string; name: string }>;
    };
    // Dedupe: "01" dos veces → un solo hijo.
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).toMatchObject({ sourceId: "01", name: "mi-sqlite" });
    expect(typeof body.batchJobId).toBe("string");

    // Job padre persistido con module sql-batch.
    const parent = await getJob(body.batchJobId);
    expect(parent?.module).toBe("sql-batch");
    expect(parent?.status).toBe("pending");

    // Hijo persistido con sourceRef + module sql (dispatch SQL).
    const child = await getJob(body.jobs[0]?.jobId ?? "");
    expect(child?.sourceRef).toBe("01");
    expect(child?.module).toBe("sql");

    // runBatchExport disparado con el padre + los hijos.
    expect(runBatchExportMock).toHaveBeenCalledTimes(1);
    const call = runBatchExportMock.mock.calls[0]?.[0] as { batchJobId: string; children: Array<{ sourceRef?: string }> };
    expect(call.batchJobId).toBe(body.batchJobId);
    expect(call.children).toHaveLength(1);
    expect(call.children[0]?.sourceRef).toBe("01");
  });
});