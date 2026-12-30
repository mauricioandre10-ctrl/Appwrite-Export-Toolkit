/**
 * Tests de POST /api/sql-sources/test (TRINITY Fase 3): sesión+CSRF, 400 body
 * inválido, 404 id inexistente, y la consulta liviana REAL sobre sqlite
 * (archivo temporal): ok:true con latencia; ok:false con error truncado si el
 * archivo no existe. Nunca se expone la password.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession } from "@/server/auth/session-store";
import { _resetSqlSourcesCache } from "@/server/sql/registry";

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

const SQL_ENV_KEYS = ["SQL_01_NAME", "SQL_01_TYPE", "SQL_01_HOST", "SQL_01_PORT", "SQL_01_USER", "SQL_01_PASSWORD", "SQL_01_DATABASES", "SQL_01_PATH"];

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/sql-sources/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/sql-sources/test", () => {
  let savedEnv: Record<string, string | undefined>;
  let sessionToken = "";
  let tempDir: string;

  beforeEach(() => {
    savedEnv = {};
    for (const key of SQL_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    _resetSqlSourcesCache();

    tempDir = mkdtempSync(path.join(tmpdir(), "aet-sql-test-route-"));
    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;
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
    rmSync(tempDir, { recursive: true, force: true });
  });

  function setSqlite01(filePath: string): void {
    process.env.SQL_01_NAME = "mi-sqlite";
    process.env.SQL_01_TYPE = "sqlite";
    process.env.SQL_01_PATH = filePath;
    _resetSqlSourcesCache();
  }

  it("rechaza requests sin sesión (401) y sin CSRF (403)", async () => {
    const { POST } = await import("./route");

    h.sessionToken = null;
    expect((await POST(makeRequest({ id: "01" }))).status).toBe(401);

    h.sessionToken = sessionToken;
    h.csrfToken = null;
    expect((await POST(makeRequest({ id: "01" }))).status).toBe(403);
  });

  it("rechaza un body sin id válido (400)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({}));
    expect(res.status).toBe(400);
  });

  it("devuelve 404 para un id inexistente", async () => {
    setSqlite01(path.join(tempDir, "existe.sqlite"));
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ id: "99" }));
    expect(res.status).toBe(404);
  });

  it("prueba una fuente sqlite REAL: ok:true con latencia", async () => {
    const dbPath = path.join(tempDir, "real.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE t (a INTEGER)");
    db.close();

    setSqlite01(dbPath);
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ id: "01" }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; latencyMs?: number };
    expect(body.ok).toBe(true);
    expect(typeof body.latencyMs).toBe("number");
  });

  it("devuelve ok:false con error truncado si el archivo no existe", async () => {
    setSqlite01(path.join(tempDir, "no-existe.sqlite"));
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ id: "01" }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; error?: string };
    expect(body.ok).toBe(false);
    expect(typeof body.error).toBe("string");
    expect((body.error ?? "").length).toBeLessThanOrEqual(201);
    // Sin secretos: el error no puede contener la password (sqlite no tiene,
    // pero el chequeo de forma aplica).
    expect(JSON.stringify(body)).not.toContain("password");
  });

  it("devuelve 503 con issues si el registro SQL está roto", async () => {
    process.env.SQL_01_NAME = "roto";
    process.env.SQL_01_TYPE = "mysql";
    // Falta HOST/USER/PASSWORD → SqlConfigError.
    _resetSqlSourcesCache();

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ id: "01" }));

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; issues?: string[] };
    expect(body.error).toBe("Configuración de fuentes SQL inválida");
    expect(body.issues?.length).toBeGreaterThan(0);
  });
});