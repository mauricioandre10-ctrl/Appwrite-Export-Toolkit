/**
 * Tests del exporter PostgreSQL (TRINITY Fase 3) con `pg` MOCKEADO: esquema
 * generado del catálogo + DDL razonable, cursor server-side con FETCH por
 * lotes de 1000, codificación de tipos ($binary/Date/string int8), filtrado
 * de templates, DATABASES de la env tal cual, colisiones entre esquemas,
 * ROLLBACK ante cursor roto y rollback del archivo parcial.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackupWriter } from "../../backup/backup-writer";
import type { PostgresSourceProfile } from "../types";
import { createPostgresExporter } from "./pg-exporter";

/**
 * Mock constructible de `pg.Client`: una clase hoisted que delega en una
 * fábrica configurable (`pgState.factory`). `vi.fn()` no es construible con
 * `new`, por eso se usa una clase real.
 */
const { ClientMock, pgState } = vi.hoisted(() => {
  const pgState: {
    factory: ((config: { database?: string }) => Record<string, unknown>) | null;
    created: Array<Record<string, unknown>>;
  } = { factory: null, created: [] };

  class ClientMock {
    [key: string]: unknown;

    constructor(config: { database?: string }) {
      const delegate = pgState.factory !== null ? pgState.factory(config) : {};
      pgState.created.push(delegate);
      for (const [key, value] of Object.entries(delegate)) {
        this[key] = value;
      }
      this["config"] = config;
    }
  }

  return { ClientMock, pgState };
});

vi.mock("pg", () => ({ Client: ClientMock }));

type FakeRow = Record<string, unknown>;
type QueryCall = { sql: string; values: unknown[] | undefined };

type PgScenario = {
  /** Filas que devuelve la consulta de pg_database (base de mantenimiento). */
  databases?: FakeRow[];
  /** Tablas por base: [{ table_schema, table_name }]. */
  tables?: Record<string, FakeRow[]>;
  /** Columnas por "schema.table" (forma del query de DDL). */
  columns?: Record<string, FakeRow[]>;
  /** PK por "schema.table". */
  primaryKeys?: Record<string, string[]>;
  /** Constraint defs por "schema.table". */
  constraints?: Record<string, string[]>;
  /** Filas por "schema.table". */
  rows?: Record<string, FakeRow[]>;
  /** Bases cuyo connect() rechaza (simula BD inalcanzable). */
  connectFailFor?: string[];
};

type FakeClient = {
  config: { database?: string };
  connect: () => Promise<void>;
  query: (sql: string, values?: unknown[]) => Promise<{ rows: FakeRow[]; rowCount: number | null }>;
  end: () => Promise<void>;
  queries: QueryCall[];
};

function makeFakeClient(config: { database?: string }, scenario: PgScenario): FakeClient {
  const queries: QueryCall[] = [];
  /** cursor name → { key, offset } para el batching de FETCH. */
  const cursors = new Map<string, { key: string; offset: number }>();

  const client: FakeClient = {
    config,
    queries,
    connect: async () => {
      if (config.database !== undefined && scenario.connectFailFor?.includes(config.database)) {
        throw new Error(`connect: ECONNREFUSED ${config.database}`);
      }
    },
    end: async () => {},
    query: async (sql, values) => {
      queries.push({ sql, values: values as unknown[] | undefined });

      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK" || sql.startsWith("CLOSE ")) {
        return { rows: [], rowCount: null };
      }

      const declareMatch = /^DECLARE "([^"]+)" CURSOR FOR SELECT \* FROM "([^"]+)"\."([^"]+)"$/.exec(sql);
      if (declareMatch !== null) {
        cursors.set(declareMatch[1] ?? "", { key: `${declareMatch[2]}.${declareMatch[3]}`, offset: 0 });
        return { rows: [], rowCount: null };
      }

      const fetchMatch = /^FETCH (\d+) FROM "([^"]+)"$/.exec(sql);
      if (fetchMatch !== null) {
        const cursor = cursors.get(fetchMatch[2] ?? "");
        const allRows = cursor !== undefined ? (scenario.rows?.[cursor.key] ?? []) : [];
        const size = Number(fetchMatch[1]);
        const batch = cursor !== null && cursor !== undefined ? allRows.slice(cursor.offset, cursor.offset + size) : [];
        if (cursor !== undefined) cursor.offset += batch.length;
        return { rows: batch, rowCount: batch.length };
      }

      if (sql.includes("pg_database")) {
        return { rows: scenario.databases ?? [], rowCount: (scenario.databases ?? []).length };
      }

      if (sql.includes("information_schema.tables")) {
        const database = config.database ?? "";
        const rows = scenario.tables?.[database] ?? [];
        return { rows, rowCount: rows.length };
      }

      const [schema, table] = (values ?? []).map((value) => (typeof value === "string" ? value : ""));
      const key = `${schema}.${table}`;

      if (sql.includes("pg_attrdef")) {
        const rows = scenario.columns?.[key] ?? [];
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("format_type")) {
        const rows = (scenario.columns?.[key] ?? []).map((row) => ({ name: row["name"], type: row["type"] }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("pg_index")) {
        const names = scenario.primaryKeys?.[key] ?? [];
        return { rows: names.map((name) => ({ name })), rowCount: names.length };
      }

      if (sql.includes("pg_get_constraintdef")) {
        const defs = scenario.constraints?.[key] ?? [];
        return { rows: defs.map((def) => ({ def })), rowCount: defs.length };
      }

      return { rows: [], rowCount: 0 };
    },
  };

  return client;
}

const profile: PostgresSourceProfile = {
  id: "02",
  name: "neo-postgres",
  type: "postgres",
  host: "pg02.example.com",
  port: 5432,
  user: "backup",
  password: "super-secret-pg-password",
  databases: [],
};

describe("pg-exporter", () => {
  let backupDir: string;
  let writer: BackupWriter;
  let createdClients: FakeClient[];
  let currentScenario: PgScenario;

  beforeEach(async () => {
    currentScenario = {};
    backupDir = await mkdtemp(path.join(tmpdir(), "aet-pg-export-"));
    writer = new BackupWriter(backupDir);
    await writer.ensureDir();
    await writer.ensureDir("sql");
    createdClients = [];
    pgState.created = createdClients;
    pgState.factory = (config: { database?: string }) => {
      const client = makeFakeClient(config, currentScenario);
      return client as unknown as Record<string, unknown>;
    };
  });

  afterEach(async () => {
    await rm(backupDir, { recursive: true, force: true });
  });

  it("exports schema + rows with cursor batching and type encoding", async () => {
    currentScenario = {
      databases: [{ datname: "appdb" }, { datname: "template0" }],
      tables: {
        appdb: [{ table_schema: "public", table_name: "users" }],
      },
      columns: {
        "public.users": [
          { name: "id", type: "bigint", not_null: true, default_expr: null },
          { name: "payload", type: "bytea", not_null: false, default_expr: null },
          { name: "created", type: "timestamp without time zone", not_null: false, default_expr: "now()" },
        ],
      },
      primaryKeys: { "public.users": ["id"] },
      constraints: { "public.users": ['CHECK ((id > 0))'] },
      rows: {
        "public.users": Array.from({ length: 2500 }, (_, index) => ({
          id: String(index + 1),
          payload: index === 0 ? Buffer.from("xy") : null,
          created: index === 0 ? new Date("2026-12-30T10:00:00.000Z") : null,
        })),
      },
    };

    const summary = await createPostgresExporter().export({ profile, writer });

    expect(summary).toMatchObject({ status: "complete", databases: 1, tables: 1, rows: 2500 });
    // template0 filtrada (además del WHERE del query).
    expect(createdClients.map((client) => client.config.database)).toContain("appdb");

    // Cursor server-side: 2500 filas → FETCH de 1000 + 1000 + 500 (3 veces).
    const appdbClient = createdClients.find((client) => client.config.database === "appdb");
    const fetchCount = appdbClient?.queries.filter((call) => call.sql.startsWith("FETCH ")).length ?? 0;
    expect(fetchCount).toBe(3);
    expect(appdbClient?.queries.some((call) => call.sql === "BEGIN")).toBe(true);
    expect(appdbClient?.queries.some((call) => call.sql === "COMMIT")).toBe(true);
    expect(appdbClient?.queries.some((call) => call.sql.startsWith("DECLARE "))).toBe(true);

    // schema.json: DDL generado + columna schema + PK.
    const schema = JSON.parse(await readFile(path.join(backupDir, "sql", "appdb", "schema.json"), "utf8")) as Array<{
      table: string;
      schema?: string;
      ddl: string;
      columns: Array<{ name: string; type: string }>;
      primaryKey?: string[];
    }>;
    expect(schema).toHaveLength(1);
    expect(schema[0]?.table).toBe("users");
    expect(schema[0]?.schema).toBe("public");
    expect(schema[0]?.ddl).toContain('CREATE TABLE IF NOT EXISTS "public"."users"');
    expect(schema[0]?.ddl).toContain('"id" bigint NOT NULL');
    expect(schema[0]?.ddl).toContain('DEFAULT now()');
    expect(schema[0]?.ddl).toContain('PRIMARY KEY ("id")');
    expect(schema[0]?.ddl).toContain('CHECK ((id > 0))');
    expect(schema[0]?.columns).toEqual([
      { name: "id", type: "bigint" },
      { name: "payload", type: "bytea" },
      { name: "created", type: "timestamp without time zone" },
    ]);
    expect(schema[0]?.primaryKey).toEqual(["id"]);

    // NDJSON: int8 string tal cual, Buffer→$binary, Date→ISO.
    const ndjson = (await readFile(path.join(backupDir, "sql", "appdb", "tables", "users.ndjson"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(ndjson).toHaveLength(2500);
    expect(ndjson[0]).toEqual({
      id: "1",
      payload: { $binary: Buffer.from("xy").toString("base64") },
      created: "2026-12-30T10:00:00.000Z",
    });
    expect(ndjson[1]).toEqual({ id: "2", payload: null, created: null });
  });

  it("uses the configured DATABASES list as-is (no maintenance client)", async () => {
    currentScenario = {
      tables: { "only-db": [{ table_schema: "public", table_name: "t1" }] },
      columns: { "public.t1": [{ name: "a", type: "integer", not_null: false, default_expr: null }] },
      rows: { "public.t1": [{ a: 1 }] },
    };

    const summary = await createPostgresExporter().export({ profile: { ...profile, databases: ["only-db"] }, writer });

    expect(summary).toMatchObject({ status: "complete", databases: 1, tables: 1, rows: 1 });
    // Sin lista de BDs no se crea el client de mantenimiento ("postgres").
    expect(createdClients.some((client) => client.config.database === "postgres")).toBe(false);
    expect(createdClients.map((client) => client.config.database)).toEqual(["only-db"]);
  });

  it("skips a table that collides with an already exported table name", async () => {
    currentScenario = {
      databases: [{ datname: "appdb" }],
      tables: {
        appdb: [
          { table_schema: "public", table_name: "users" },
          { table_schema: "audit", table_name: "users" },
        ],
      },
      columns: {
        "public.users": [{ name: "id", type: "integer", not_null: true, default_expr: null }],
        "audit.users": [{ name: "id", type: "integer", not_null: true, default_expr: null }],
      },
      rows: { "public.users": [{ id: 1 }], "audit.users": [{ id: 9 }] },
    };

    const summary = await createPostgresExporter().export({ profile, writer });

    expect(summary.status).toBe("partial");
    expect(summary.tables).toBe(1);
    expect(summary.rows).toBe(1);
    expect(summary.warnings.some((warning) => warning.includes("Colisión"))).toBe(true);

    const schema = JSON.parse(await readFile(path.join(backupDir, "sql", "appdb", "schema.json"), "utf8")) as Array<{ schema?: string }>;
    expect(schema.map((entry) => entry.schema)).toEqual(["public"]);
  });

  it("reports a per-database connection failure as a warning (partial)", async () => {
    currentScenario = {
      databases: [{ datname: "appdb" }],
      connectFailFor: ["appdb"],
    };

    const summary = await createPostgresExporter().export({ profile, writer });

    expect(summary.status).toBe("partial");
    expect(summary.databases).toBe(0);
    expect(summary.warnings.some((warning) => warning.includes("ECONNREFUSED"))).toBe(true);
    expect(summary.warnings.some((warning) => warning.includes("no exportó ninguna base"))).toBe(true);
  });

  it("rolls back the transaction and the partial file when the cursor breaks", async () => {
    currentScenario = {
      databases: [{ datname: "appdb" }],
      tables: { appdb: [{ table_schema: "public", table_name: "users" }] },
      columns: { "public.users": [{ name: "id", type: "integer", not_null: false, default_expr: null }] },
      rows: { "public.users": [{ id: 1 }] },
    };

    // El client de appdb falla en el primer FETCH (cursor roto).
    pgState.factory = (config: { database?: string }) => {
      const client = makeFakeClient(config, currentScenario);
      if (config.database === "appdb") {
        const originalQuery = client.query;
        let fetchCount = 0;
        client.query = async (sql, values) => {
          if (sql.startsWith("FETCH ")) {
            fetchCount += 1;
            if (fetchCount === 1) throw new Error("cursor lost");
          }
          return originalQuery(sql, values);
        };
      }
      return client as unknown as Record<string, unknown>;
    };

    const summary = await createPostgresExporter().export({ profile, writer });

    expect(summary.status).toBe("partial");
    expect(summary.tables).toBe(0);
    expect(summary.warnings.some((warning) => warning.includes("cursor lost"))).toBe(true);
    expect(existsSync(path.join(backupDir, "sql", "appdb", "tables", "users.ndjson"))).toBe(false);

    const appdbClient = createdClients.find((client) => client.config.database === "appdb");
    expect(appdbClient?.queries.some((call) => call.sql === "ROLLBACK")).toBe(true);
  });

  it("rejects a profile of another engine type", async () => {
    await expect(
      createPostgresExporter().export({
        profile: { id: "01", name: "my", type: "mysql", host: "h", port: 3306, user: "u", password: "p", databases: [] },
        writer,
      }),
    ).rejects.toThrow(/perfil de tipo "mysql"/);
  });
});