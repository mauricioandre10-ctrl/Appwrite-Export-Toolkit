/**
 * Tests de POST /api/sql-import (TRINITY Fase 3): sesión+CSRF, 400 (body
 * inválido, backupId inseguro, manifest no SQL, fuente destino desconocida),
 * 404 (backup inexistente), y creación del job import con
 * result=backupId + sourceRef + policy (startJobExecution mockeado).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const { startJobExecutionMock } = vi.hoisted(() => ({ startJobExecutionMock: vi.fn() }));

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

vi.mock("@/server/jobs/job-streamer", () => ({
  startJobExecution: startJobExecutionMock,
}));

const SQL_ENV_KEYS = ["SQL_01_NAME", "SQL_01_TYPE", "SQL_01_HOST", "SQL_01_PORT", "SQL_01_USER", "SQL_01_PASSWORD", "SQL_01_DATABASES", "SQL_01_PATH"];

const VALID_BACKUP_ID = "2026-12-30T00-00-00Z_all_01_aa";

function setSqlite01(): void {
  process.env.SQL_01_NAME = "mi-sqlite";
  process.env.SQL_01_TYPE = "sqlite";
  process.env.SQL_01_PATH = "/data/dbs/mi.sqlite";
}

function makeRequest(body: unknown): Request {
  return new Request("http://localhost/api/sql-import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** Escribe un backup SQL mínimo (manifest kind=sql) en el directorio de backups. */
function writeSqlBackup(backupId: string, manifestOverrides: Record<string, unknown> = {}): string {
  const backupRoot = path.join(process.env.BACKUP_OUTPUT_DIR ?? "", backupId);
  mkdirSync(path.join(backupRoot, "sql", "mydb"), { recursive: true });
  const manifest = {
    formatVersion: "1.0.0",
    exportedAt: "2026-12-30T00:00:00.000Z",
    kind: "sql",
    endpoint: "sqlite:/data/dbs/mi.sqlite",
    projectId: "01",
    projectName: "mi-sqlite",
    modules: ["sql"],
    counts: { databases: 1, tables: 0, rows: 0 },
    restoreOrder: ["sql"],
    warnings: [],
    checksums: { "sql/mydb/schema.json": "abc" },
    ...manifestOverrides,
  };
  writeFileSync(path.join(backupRoot, "manifest.json"), JSON.stringify(manifest), "utf8");
  return backupRoot;
}

describe("POST /api/sql-import", () => {
  let tempDir: string;
  let savedEnv: Record<string, string | undefined>;
  let sessionToken = "";

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-sql-import-route-"));
    savedEnv = {};
    for (const key of [...SQL_ENV_KEYS, "BACKUP_OUTPUT_DIR"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    setSqlite01();
    _resetSqlSourcesCache();
    _resetJobsDirCache();

    h.sessionToken = null;
    h.csrfToken = "good-csrf";
    sessionToken = createSession("admin");
    h.sessionToken = sessionToken;

    startJobExecutionMock.mockReset();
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
    expect((await POST(makeRequest({ backupId: VALID_BACKUP_ID }))).status).toBe(401);

    h.sessionToken = sessionToken;
    h.csrfToken = null;
    expect((await POST(makeRequest({ backupId: VALID_BACKUP_ID }))).status).toBe(403);
  });

  it("rechaza body inválido (400)", async () => {
    const { POST } = await import("./route");
    expect((await POST(makeRequest({}))).status).toBe(400);
    expect((await POST(makeRequest({ backupId: VALID_BACKUP_ID, policy: "maybe" }))).status).toBe(400);
  });

  it("rechaza un backupId inseguro (400)", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "../evil" }));
    expect(res.status).toBe(400);
  });

  it("devuelve 404 si el backup no existe", async () => {
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: "2026-12-30T00-00-00Z_all_01_bb" }));
    expect(res.status).toBe(404);
  });

  it("rechaza un backup que no es SQL (400)", async () => {
    writeSqlBackup(VALID_BACKUP_ID, { kind: undefined });
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: VALID_BACKUP_ID }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("El backup no es un backup SQL");
  });

  it("rechaza una fuente destino desconocida (400)", async () => {
    writeSqlBackup(VALID_BACKUP_ID);
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: VALID_BACKUP_ID, targetSourceId: "99" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Fuente SQL desconocida: 99");
  });

  it("crea el job import con result+sourceRef+policy y dispara la ejecución", async () => {
    writeSqlBackup(VALID_BACKUP_ID);
    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: VALID_BACKUP_ID, policy: "replace" }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string };
    expect(typeof body.jobId).toBe("string");

    // Job persistido con los campos del contrato SQL.
    const job = await getJob(body.jobId);
    expect(job?.type).toBe("import");
    expect(job?.module).toBe("sql");
    expect(job?.result).toBe(VALID_BACKUP_ID);
    // sourceRef default = la fuente de origen del manifest (projectId "01").
    expect(job?.sourceRef).toBe("01");
    expect(job?.policy).toBe("replace");

    // Fire-and-forget disparado con el mismo job.
    expect(startJobExecutionMock).toHaveBeenCalledTimes(1);
    const executed = startJobExecutionMock.mock.calls[0]?.[0] as { sourceRef?: string; result?: unknown };
    expect(executed.sourceRef).toBe("01");
    expect(executed.result).toBe(VALID_BACKUP_ID);
  });

  it("usa el targetSourceId explícito cuando se provee", async () => {
    writeSqlBackup(VALID_BACKUP_ID);
    // Segunda fuente registrada (mysql fake): el borde solo valida existencia.
    process.env.SQL_02_NAME = "neo-mysql";
    process.env.SQL_02_TYPE = "mysql";
    process.env.SQL_02_HOST = "db.example.com";
    process.env.SQL_02_USER = "backup";
    process.env.SQL_02_PASSWORD = "secret";
    _resetSqlSourcesCache();

    const { POST } = await import("./route");
    const res = await POST(makeRequest({ backupId: VALID_BACKUP_ID, targetSourceId: "02", policy: "skip" }));

    expect(res.status).toBe(200);
    const body = (await res.json()) as { jobId: string };
    const job = await getJob(body.jobId);
    expect(job?.sourceRef).toBe("02");
    expect(job?.policy).toBe("skip");
  });
});