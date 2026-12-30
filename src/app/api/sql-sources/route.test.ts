/**
 * Tests de GET /api/sql-sources (TRINITY Fase 3): sesión obligatoria (401),
 * listado con summaries sin passwords, y 503 con issues si el registro SQL
 * está roto (SqlConfigError).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession } from "@/server/auth/session-store";
import { _resetSqlSourcesCache } from "@/server/sql/registry";

const h = vi.hoisted(() => ({
  sessionToken: null as string | null,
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
  validateCsrfToken: vi.fn(async () => true),
  getCsrfTokenFromRequest: vi.fn(async () => "good-csrf"),
}));

vi.mock("@/server/auth/rate-limit", () => ({
  isSessionRateLimited: vi.fn(() => false),
  recordSessionRequest: vi.fn(),
}));

const SQL_ENV_KEYS = ["SQL_01_NAME", "SQL_01_TYPE", "SQL_01_HOST", "SQL_01_PORT", "SQL_01_USER", "SQL_01_PASSWORD", "SQL_01_DATABASES", "SQL_01_PATH"];

function setSqlite01(): void {
  process.env.SQL_01_NAME = "mi-sqlite";
  process.env.SQL_01_TYPE = "sqlite";
  process.env.SQL_01_PATH = "/data/dbs/mi.sqlite";
}

function makeRequest(): Request {
  return new Request("http://localhost/api/sql-sources", { method: "GET" });
}

describe("GET /api/sql-sources", () => {
  let savedEnv: Record<string, string | undefined>;
  let sessionToken = "";

  beforeEach(() => {
    savedEnv = {};
    for (const key of SQL_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    _resetSqlSourcesCache();

    h.sessionToken = null;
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
  });

  it("rechaza requests sin sesión (401)", async () => {
    h.sessionToken = null;
    const { GET } = await import("./route");
    const res = await GET(makeRequest());
    expect(res.status).toBe(401);
  });

  it("lista las fuentes con summaries seguros (sin password)", async () => {
    setSqlite01();
    process.env.SQL_01_PATH = "/data/dbs/mi.sqlite";
    _resetSqlSourcesCache();

    const { GET } = await import("./route");
    const res = await GET(makeRequest());

    expect(res.status).toBe(200);
    const body = (await res.json()) as { sources: Array<Record<string, unknown>> };
    expect(body.sources).toHaveLength(1);
    expect(body.sources[0]).toMatchObject({
      id: "01",
      name: "mi-sqlite",
      type: "sqlite",
      path: "/data/dbs/mi.sqlite",
    });
    // Jamás password (ni siquiera length en sqlite).
    expect("password" in (body.sources[0] ?? {})).toBe(false);
    expect("passwordLength" in (body.sources[0] ?? {})).toBe(false);
    expect(JSON.stringify(body)).not.toContain("secret");
  });

  it("incluye passwordLength (y nunca la password) en mysql/postgres", async () => {
    process.env.SQL_01_NAME = "neo-mysql";
    process.env.SQL_01_TYPE = "mysql";
    process.env.SQL_01_HOST = "db.example.com";
    process.env.SQL_01_USER = "backup";
    process.env.SQL_01_PASSWORD = "top-secret-password";
    _resetSqlSourcesCache();

    const { GET } = await import("./route");
    const res = await GET(makeRequest());

    expect(res.status).toBe(200);
    const body = (await res.json()) as { sources: Array<Record<string, unknown>> };
    expect(body.sources[0]).toMatchObject({
      id: "01",
      type: "mysql",
      host: "db.example.com",
      port: 3306,
      passwordLength: "top-secret-password".length,
    });
    expect(JSON.stringify(body)).not.toContain("top-secret-password");
  });

  it("devuelve 503 con issues si el registro SQL está roto", async () => {
    process.env.SQL_01_NAME = "roto";
    process.env.SQL_01_TYPE = "oracle";
    _resetSqlSourcesCache();

    const { GET } = await import("./route");
    const res = await GET(makeRequest());

    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: string; issues?: string[] };
    expect(body.error).toBe("Configuración de fuentes SQL inválida");
    expect(Array.isArray(body.issues)).toBe(true);
    expect(body.issues?.length).toBeGreaterThan(0);
  });

  it("devuelve una lista vacía sin fuentes configuradas", async () => {
    const { GET } = await import("./route");
    const res = await GET(makeRequest());

    expect(res.status).toBe(200);
    const body = (await res.json()) as { sources: unknown[] };
    expect(body.sources).toEqual([]);
  });
});