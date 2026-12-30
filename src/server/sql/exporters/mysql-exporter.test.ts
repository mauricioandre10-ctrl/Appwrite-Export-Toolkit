/**
 * Tests del exporter MySQL (TRINITY Fase 3) con mysql2 MOCKEADO: esquema +
 * filas → NDJSON correcto, codificación de tipos ($binary/Date/BigInt),
 * filtrado de BDs del sistema, DATABASES de la env tal cual, rollback del
 * archivo parcial cuando una tabla falla a mitad de stream, omisión de
 * nombres inseguros y truncado de warnings (tope 50 + contador).
 */
import { EventEmitter } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BackupWriter } from "../../backup/backup-writer";
import type { MysqlSourceProfile } from "../types";
import { createMysqlExporter } from "./mysql-exporter";

const { createPoolMock } = vi.hoisted(() => ({ createPoolMock: vi.fn() }));

vi.mock("mysql2", () => ({ createPool: createPoolMock }));

type FakeRow = Record<string, unknown>;

type MysqlScenario = {
  databases?: string[];
  tablesByDatabase?: Record<string, string[]>;
  createTableByTable?: Record<string, string>;
  columnsByTable?: Record<string, FakeRow[]>;
  primaryKeyByTable?: Record<string, FakeRow[]>;
  rowsByTable?: Record<string, FakeRow[]>;
  /** Tablas cuyo stream de filas falla (simula conexión cortada a mitad). */
  errorTables?: Record<string, string>;
};

function oneShotRows(sql: string, scenario: MysqlScenario): FakeRow[] {
  if (sql === "SHOW DATABASES") {
    return (scenario.databases ?? []).map((name) => ({ Database: name }));
  }

  const schemaMatch = /TABLE_SCHEMA = '([^']+)'/.exec(sql);
  const schema = schemaMatch?.[1] ?? "";

  if (sql.includes("information_schema.TABLES")) {
    const tables = scenario.tablesByDatabase?.[schema] ?? [];
    return tables.map((name) => ({ TABLE_NAME: name }));
  }

  if (sql.startsWith("SHOW CREATE TABLE")) {
    const match = /SHOW CREATE TABLE `([^`]+)`\.`([^`]+)`/.exec(sql);
    const key = match !== null ? `${match[1]}.${match[2]}` : "";
    const ddl = scenario.createTableByTable?.[key];
    if (ddl === undefined) return [];
    return [{ Table: match?.[2] ?? "", "Create Table": ddl }];
  }

  if (sql.includes("information_schema.COLUMNS")) {
    const tableMatch = /TABLE_NAME = '([^']+)'/.exec(sql);
    return scenario.columnsByTable?.[`${schema}.${tableMatch?.[1] ?? ""}`] ?? [];
  }

  if (sql.includes("information_schema.KEY_COLUMN_USAGE")) {
    const tableMatch = /TABLE_NAME = '([^']+)'/.exec(sql);
    return scenario.primaryKeyByTable?.[`${schema}.${tableMatch?.[1] ?? ""}`] ?? [];
  }

  return [];
}

function selectStarKey(sql: string): string | null {
  const match = /SELECT \* FROM `([^`]+)`\.`([^`]+)`/.exec(sql);
  return match !== null ? `${match[1]}.${match[2]}` : null;
}

function makeFakePool(scenario: MysqlScenario): { pool: unknown; queries: string[] } {
  const queries: string[] = [];
  const pool = {
    query: vi.fn((sql: string, callback?: (error: unknown, rows: unknown) => void) => {
      queries.push(sql);
      if (callback !== undefined) {
        const rows = oneShotRows(sql, scenario);
        queueMicrotask(() => {
          callback(null, rows);
        });
        return {};
      }

      const key = selectStarKey(sql);
      const errorMessage = key !== null ? scenario.errorTables?.[key] : undefined;

      const query = new EventEmitter() as EventEmitter & { stream: () => Readable };
      if (errorMessage !== undefined) {
        query.stream = () => {
          const stream = new Readable({ objectMode: true, read() {} });
          queueMicrotask(() => {
            stream.destroy(new Error(errorMessage));
          });
          return stream;
        };
      } else {
        const rows = key !== null ? (scenario.rowsByTable?.[key] ?? []) : [];
        query.stream = () => Readable.from(rows);
      }
      return query;
    }),
    end: vi.fn((callback?: () => void) => {
      callback?.();
    }),
  };
  return { pool, queries };
}

const profile: MysqlSourceProfile = {
  id: "01",
  name: "neo-mysql",
  type: "mysql",
  host: "db01.example.com",
  port: 3306,
  user: "backup",
  password: "super-secret-password",
  databases: [],
};

describe("mysql-exporter", () => {
  let backupDir: string;
  let writer: BackupWriter;

  beforeEach(async () => {
    backupDir = await mkdtemp(path.join(tmpdir(), "aet-mysql-export-"));
    writer = new BackupWriter(backupDir);
    await writer.ensureDir();
    await writer.ensureDir("sql");
    createPoolMock.mockReset();
  });

  afterEach(async () => {
    await rm(backupDir, { recursive: true, force: true });
  });

  it("exports schema + rows with type encoding and filters system databases", async () => {
    const scenario: MysqlScenario = {
      databases: ["neofit", "mysql", "information_schema", "performance_schema", "sys"],
      tablesByDatabase: { neofit: ["users"] },
      createTableByTable: {
        "neofit.users": "CREATE TABLE `users` (\n  `id` int NOT NULL,\n  PRIMARY KEY (`id`)\n) ENGINE=InnoDB",
      },
      columnsByTable: {
        "neofit.users": [
          { COLUMN_NAME: "id", DATA_TYPE: "int" },
          { COLUMN_NAME: "payload", DATA_TYPE: "blob" },
          { COLUMN_NAME: "created", DATA_TYPE: "datetime" },
          { COLUMN_NAME: "bignum", DATA_TYPE: "bigint" },
        ],
      },
      primaryKeyByTable: { "neofit.users": [{ COLUMN_NAME: "id" }] },
      rowsByTable: {
        "neofit.users": [
          { id: 1, payload: Buffer.from("abc"), created: new Date("2026-12-30T10:00:00.000Z"), bignum: BigInt(123) },
          { id: 2, payload: null, created: null, bignum: BigInt(0) },
        ],
      },
    };
    const { pool, queries } = makeFakePool(scenario);
    createPoolMock.mockReturnValue(pool);

    const summary = await createMysqlExporter().export({ profile, writer });

    expect(summary).toMatchObject({ status: "complete", databases: 1, tables: 1, rows: 2 });
    expect(summary.warnings).toEqual([]);

    // Las BDs del sistema no se exportan.
    const sqlDir = await readdir(path.join(backupDir, "sql"));
    expect(sqlDir).toEqual(["neofit"]);

    // schema.json: DDL + columnas + PK.
    const schema = JSON.parse(await readFile(path.join(backupDir, "sql", "neofit", "schema.json"), "utf8")) as Array<{
      table: string;
      ddl: string;
      columns: Array<{ name: string; type: string }>;
      primaryKey?: string[];
    }>;
    expect(schema).toHaveLength(1);
    expect(schema[0]?.table).toBe("users");
    expect(schema[0]?.ddl).toContain("CREATE TABLE `users`");
    expect(schema[0]?.columns).toEqual([
      { name: "id", type: "int" },
      { name: "payload", type: "blob" },
      { name: "created", type: "datetime" },
      { name: "bignum", type: "bigint" },
    ]);
    expect(schema[0]?.primaryKey).toEqual(["id"]);

    // NDJSON: Buffer→$binary(base64), Date→ISO, BigInt→string, null tal cual.
    const ndjson = (await readFile(path.join(backupDir, "sql", "neofit", "tables", "users.ndjson"), "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(ndjson).toHaveLength(2);
    expect(ndjson[0]).toEqual({
      id: 1,
      payload: { $binary: Buffer.from("abc").toString("base64") },
      created: "2026-12-30T10:00:00.000Z",
      bignum: "123",
    });
    expect(ndjson[1]).toEqual({ id: 2, payload: null, created: null, bignum: "0" });

    // meta.json con counts.
    const meta = JSON.parse(await readFile(path.join(backupDir, "sql", "neofit", "meta.json"), "utf8")) as {
      counts: { tables: number; rows: number };
    };
    expect(meta.counts).toEqual({ tables: 1, rows: 2 });

    // SHOW DATABASES se llamó (DATABASES vacío) y el pool se cerró.
    expect(queries).toContain("SHOW DATABASES");
    expect((pool as { end: ReturnType<typeof vi.fn> }).end).toHaveBeenCalled();
  });

  it("uses the configured DATABASES list as-is (no SHOW DATABASES)", async () => {
    const scenario: MysqlScenario = {
      databases: ["otra-db-no-mencionada"],
      tablesByDatabase: { "only-db": ["t1"] },
      createTableByTable: { "only-db.t1": "CREATE TABLE `t1` (`a` int)" },
      columnsByTable: { "only-db.t1": [{ COLUMN_NAME: "a", DATA_TYPE: "int" }] },
      rowsByTable: { "only-db.t1": [{ a: 1 }] },
    };
    const { pool, queries } = makeFakePool(scenario);
    createPoolMock.mockReturnValue(pool);

    const summary = await createMysqlExporter().export({ profile: { ...profile, databases: ["only-db"] }, writer });

    expect(summary).toMatchObject({ status: "complete", databases: 1, tables: 1, rows: 1 });
    expect(queries).not.toContain("SHOW DATABASES");
  });

  it("rolls back the partial file and keeps the warning when a table stream fails", async () => {
    const scenario: MysqlScenario = {
      databases: ["neofit"],
      tablesByDatabase: { neofit: ["users", "logs"] },
      createTableByTable: {
        "neofit.users": "CREATE TABLE `users` (`id` int)",
        "neofit.logs": "CREATE TABLE `logs` (`id` int)",
      },
      columnsByTable: {
        "neofit.users": [{ COLUMN_NAME: "id", DATA_TYPE: "int" }],
        "neofit.logs": [{ COLUMN_NAME: "id", DATA_TYPE: "int" }],
      },
      rowsByTable: {
        "neofit.users": [{ id: 1 }, { id: 2 }],
        "neofit.logs": [{ id: 1 }],
      },
      errorTables: { "neofit.logs": "connection lost" },
    };
    const { pool } = makeFakePool(scenario);
    createPoolMock.mockReturnValue(pool);

    const summary = await createMysqlExporter().export({ profile, writer });

    // users exportada; logs falló y su archivo parcial fue borrado.
    expect(summary.status).toBe("partial");
    expect(summary.tables).toBe(1);
    expect(summary.rows).toBe(2);
    expect(summary.warnings.some((warning) => warning.includes("connection lost"))).toBe(true);
    expect(existsSync(path.join(backupDir, "sql", "neofit", "tables", "logs.ndjson"))).toBe(false);

    const schema = JSON.parse(await readFile(path.join(backupDir, "sql", "neofit", "schema.json"), "utf8")) as Array<{ table: string }>;
    expect(schema.map((entry) => entry.table)).toEqual(["users"]);

    // meta.json cuenta solo la tabla buena (consistente con el schema).
    const meta = JSON.parse(await readFile(path.join(backupDir, "sql", "neofit", "meta.json"), "utf8")) as {
      counts: { tables: number; rows: number };
    };
    expect(meta.counts).toEqual({ tables: 1, rows: 2 });
  });

  it("skips unsafe database and table names with warnings", async () => {
    const scenario: MysqlScenario = {
      databases: ["ok-db", "bad db"],
      tablesByDatabase: { "ok-db": ["users", "bad!table"] },
      createTableByTable: { "ok-db.users": "CREATE TABLE `users` (`id` int)" },
      columnsByTable: { "ok-db.users": [{ COLUMN_NAME: "id", DATA_TYPE: "int" }] },
      rowsByTable: { "ok-db.users": [{ id: 1 }] },
    };
    const { pool } = makeFakePool(scenario);
    createPoolMock.mockReturnValue(pool);

    const summary = await createMysqlExporter().export({ profile, writer });

    expect(summary.status).toBe("partial");
    expect(summary.databases).toBe(1);
    expect(summary.tables).toBe(1);
    expect(summary.warnings.some((warning) => warning.includes("bad db"))).toBe(true);
    expect(summary.warnings.some((warning) => warning.includes("bad!table"))).toBe(true);
    expect(existsSync(path.join(backupDir, "sql", "ok-db"))).toBe(true);
    expect(existsSync(path.join(backupDir, "sql", "bad db"))).toBe(false);
  });

  it("truncates warnings at 50 entries plus a counter warning", async () => {
    // 60 tablas sin DDL disponible: todas fallan la captura → 60 warnings.
    const tables = Array.from({ length: 60 }, (_, index) => `t${index}`);
    const scenario: MysqlScenario = {
      databases: ["neofit"],
      tablesByDatabase: { neofit: tables },
      createTableByTable: {},
      columnsByTable: {},
      rowsByTable: {},
    };
    const { pool } = makeFakePool(scenario);
    createPoolMock.mockReturnValue(pool);

    const summary = await createMysqlExporter().export({ profile, writer });

    expect(summary.status).toBe("partial");
    expect(summary.tables).toBe(0);
    // 50 individuales + 1 de contador de suprimidos.
    expect(summary.warnings).toHaveLength(51);
    expect(summary.warnings[50]).toContain("Se omitieron 10 warnings");
  });

  it("throws when the connection fails (hard error propagates to the job)", async () => {
    createPoolMock.mockImplementation(() => {
      throw new Error("connect ECONNREFUSED 10.0.0.5:3306");
    });

    await expect(createMysqlExporter().export({ profile, writer })).rejects.toThrow("ECONNREFUSED");
  });

  it("rejects a profile of another engine type", async () => {
    const { pool } = makeFakePool({});
    createPoolMock.mockReturnValue(pool);

    await expect(
      createMysqlExporter().export({
        profile: { id: "02", name: "pg", type: "postgres", host: "h", port: 5432, user: "u", password: "p", databases: [] },
        writer,
      }),
    ).rejects.toThrow(/perfil de tipo "postgres"/);
  });
});