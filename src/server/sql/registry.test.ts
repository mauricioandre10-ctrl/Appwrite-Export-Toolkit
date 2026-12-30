/**
 * Tests del registry de fuentes SQL (TRINITY Fase 3): parseo perezoso de las
 * envs SQL_NN_*, fail-closed campo a campo (NAME/TYPE obligatorios;
 * HOST/USER/PASSWORD en mysql/postgres; PATH absoluto en sqlite), DATABASES
 * CSV, tope 01..24, caché con _resetSqlSourcesCache y garantía de que
 * listSqlSourceSummaries() NUNCA expone la password.
 *
 * Mismo patrón hermético que projects/registry.test.ts: se guardan y borran
 * las envs involucradas, y cada caso importa un módulo fresco.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Registry = typeof import("./registry");

/** Spy del logger: el registry loguea "SQL registry loaded" (sin passwords). */
const { loggerInfoMock } = vi.hoisted(() => ({ loggerInfoMock: vi.fn() }));

vi.mock("../utils/logger", () => ({
  logger: {
    info: loggerInfoMock,
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  },
}));

const NUMBERED_ENV_KEYS = ["00", "01", "02", "03", "24", "25"].flatMap((nn) =>
  ["NAME", "TYPE", "HOST", "PORT", "USER", "PASSWORD", "DATABASES", "PATH"].map((field) => `SQL_${nn}_${field}`),
);

describe("sql/registry", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of NUMBERED_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    loggerInfoMock.mockClear();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
  });

  /** Importa el módulo fresco (sin caché de fuentes SQL). */
  async function freshRegistry(): Promise<Registry> {
    vi.resetModules();
    return await import("./registry");
  }

  function setMysql(nn: string, name: string): void {
    process.env[`SQL_${nn}_NAME`] = name;
    process.env[`SQL_${nn}_TYPE`] = "mysql";
    process.env[`SQL_${nn}_HOST`] = `db${nn}.example.com`;
    process.env[`SQL_${nn}_USER`] = `user-${nn}`;
    process.env[`SQL_${nn}_PASSWORD`] = `secret-${nn}-password`;
  }

  function setPostgres(nn: string, name: string): void {
    process.env[`SQL_${nn}_NAME`] = name;
    process.env[`SQL_${nn}_TYPE`] = "postgres";
    process.env[`SQL_${nn}_HOST`] = `pg${nn}.example.com`;
    process.env[`SQL_${nn}_USER`] = `pguser-${nn}`;
    process.env[`SQL_${nn}_PASSWORD`] = `pg-secret-${nn}-password`;
  }

  function setSqlite(nn: string, name: string, filePath = `/data/dbs/db-${nn}.sqlite`): void {
    process.env[`SQL_${nn}_NAME`] = name;
    process.env[`SQL_${nn}_TYPE`] = "sqlite";
    process.env[`SQL_${nn}_PATH`] = filePath;
  }

  /** Captura el SqlConfigError lanzado por fn (o lanza un fallo de test). */
  async function captureConfigError(registry: Registry, fn: () => unknown): Promise<InstanceType<Registry["SqlConfigError"]>> {
    let caught: unknown;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(registry.SqlConfigError);
    return caught as InstanceType<Registry["SqlConfigError"]>;
  }

  describe("getSqlSources", () => {
    it("parses a complete mysql group with defaults and CSV databases", async () => {
      setMysql("01", "neo-mysql");
      process.env.SQL_01_DATABASES = "neofit, otro-db ,neofit";

      const registry = await freshRegistry();
      const sources = registry.getSqlSources();

      expect(sources).toHaveLength(1);
      expect(sources[0]).toMatchObject({
        id: "01",
        name: "neo-mysql",
        type: "mysql",
        host: "db01.example.com",
        port: 3306,
        user: "user-01",
        password: "secret-01-password",
        databases: ["neofit", "otro-db"],
      });
    });

    it("parses a complete postgres group with its default port", async () => {
      setPostgres("02", "neo-postgres");

      const registry = await freshRegistry();
      const sources = registry.getSqlSources();

      expect(sources[0]).toMatchObject({
        id: "02",
        name: "neo-postgres",
        type: "postgres",
        host: "pg02.example.com",
        port: 5432,
        databases: [],
      });
    });

    it("parses a sqlite group with an absolute path", async () => {
      setSqlite("03", "mi-sqlite", "/data/dbs/mi.sqlite");

      const registry = await freshRegistry();
      const sources = registry.getSqlSources();

      expect(sources[0]).toMatchObject({ id: "03", name: "mi-sqlite", type: "sqlite", path: "/data/dbs/mi.sqlite" });
    });

    it("parses multiple groups in ascending NN order", async () => {
      // Se setean en orden deliberadamente no ascendente.
      setSqlite("03", "tres");
      setMysql("02", "dos");
      setMysql("01", "uno");

      const registry = await freshRegistry();
      expect(registry.getSqlSources().map((source) => source.id)).toEqual(["01", "02", "03"]);
      expect(registry.getSqlSources().map((source) => source.name)).toEqual(["uno", "dos", "tres"]);
    });

    it("respects an explicit PORT for mysql and postgres", async () => {
      setMysql("01", "mysql-custom");
      process.env.SQL_01_PORT = "3307";
      setPostgres("02", "pg-custom");
      process.env.SQL_02_PORT = "6432";

      const registry = await freshRegistry();
      const sources = registry.getSqlSources();

      expect(sources[0]).toMatchObject({ type: "mysql", port: 3307 });
      expect(sources[1]).toMatchObject({ type: "postgres", port: 6432 });
    });

    it("returns an empty array when no SQL envs are set", async () => {
      const registry = await freshRegistry();
      expect(registry.getSqlSources()).toEqual([]);
      expect(registry.getSqlSource("01")).toBeNull();
      expect(registry.listSqlSourceSummaries()).toEqual([]);
    });

    it("caches the parse result until _resetSqlSourcesCache is called", async () => {
      setMysql("01", "uno");

      const registry = await freshRegistry();
      expect(registry.getSqlSources()).toHaveLength(1);

      // Cambio de envs SIN reset: la caché sigue devolviendo lo parseado.
      setMysql("02", "dos");
      expect(registry.getSqlSources()).toHaveLength(1);

      registry._resetSqlSourcesCache();
      expect(registry.getSqlSources()).toHaveLength(2);
    });

    it("never includes passwords in logs (only passwordLength)", async () => {
      setMysql("01", "neo-mysql");
      setSqlite("02", "mi-sqlite");

      const registry = await freshRegistry();
      registry.getSqlSources();

      expect(loggerInfoMock).toHaveBeenCalled();
      const serialized = JSON.stringify(loggerInfoMock.mock.calls);
      expect(serialized).toContain("SQL registry loaded");
      expect(serialized).toContain("passwordLength");
      expect(serialized).not.toContain("secret-01-password");
    });
  });

  describe("fail-closed", () => {
    it("throws when a group is missing NAME", async () => {
      process.env.SQL_01_TYPE = "mysql";
      process.env.SQL_01_HOST = "h";
      process.env.SQL_01_USER = "u";
      process.env.SQL_01_PASSWORD = "p";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("SQL_01");
      expect(error.issues.join(" | ")).toContain("NAME");
    });

    it("throws when a group is missing TYPE", async () => {
      process.env.SQL_01_NAME = "sin-tipo";
      process.env.SQL_01_HOST = "h";
      process.env.SQL_01_USER = "u";
      process.env.SQL_01_PASSWORD = "p";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("TYPE");
    });

    it("rejects an invalid TYPE", async () => {
      setMysql("01", "malo");
      process.env.SQL_01_TYPE = "oracle";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("TYPE inválido");
    });

    it("lists every missing credential field of a mysql group", async () => {
      // Grupo 01 solo con NAME + TYPE: faltan HOST, USER y PASSWORD.
      process.env.SQL_01_NAME = "incompleto";
      process.env.SQL_01_TYPE = "mysql";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());

      for (const field of ["HOST", "USER", "PASSWORD"]) {
        expect(error.issues.some((issue) => issue.includes("SQL_01") && issue.includes(field))).toBe(true);
      }
    });

    it("lists every missing credential field of a postgres group", async () => {
      process.env.SQL_02_NAME = "incompleto";
      process.env.SQL_02_TYPE = "postgres";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());

      for (const field of ["HOST", "USER", "PASSWORD"]) {
        expect(error.issues.some((issue) => issue.includes("SQL_02") && issue.includes(field))).toBe(true);
      }
    });

    it("requires PATH for sqlite", async () => {
      process.env.SQL_03_NAME = "sin-path";
      process.env.SQL_03_TYPE = "sqlite";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("PATH");
    });

    it("rejects a relative sqlite PATH", async () => {
      setSqlite("03", "relativo", "dbs/mi.sqlite");

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("ruta absoluta");
    });

    it("rejects an invalid PORT", async () => {
      setMysql("01", "puerto-malo");
      process.env.SQL_01_PORT = "no-es-numero";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("PORT inválido");
    });

    it("rejects source numbers outside 01..24 (fail-closed)", async () => {
      setMysql("25", "fuera-de-rango");

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.some((issue) => issue.includes("SQL_25") && issue.includes("01") && issue.includes("24"))).toBe(true);
    });

    it("rejects NN 00 as out of range", async () => {
      setMysql("00", "cero");

      const registry = await freshRegistry();
      await expect(() => registry.getSqlSources()).toThrowError(/SQL_00/);
    });

    it("treats empty values as missing (a half-filled group is invalid)", async () => {
      setMysql("01", "a-medias");
      process.env.SQL_01_PASSWORD = "";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getSqlSources());
      expect(error.issues.join(" | ")).toContain("PASSWORD");
    });
  });

  describe("getSqlSource", () => {
    it("returns the profile for known ids and null for unknown ones", async () => {
      setMysql("01", "uno");

      const registry = await freshRegistry();
      expect(registry.getSqlSource("01")?.name).toBe("uno");
      expect(registry.getSqlSource("02")).toBeNull();
      expect(registry.getSqlSource("")).toBeNull();
    });
  });

  describe("listSqlSourceSummaries", () => {
    it("never exposes the password property (only passwordLength)", async () => {
      setMysql("01", "neo-mysql");
      setPostgres("02", "neo-postgres");
      setSqlite("03", "mi-sqlite");

      const registry = await freshRegistry();
      const summaries = registry.listSqlSourceSummaries();

      expect(summaries).toHaveLength(3);
      for (const summary of summaries) {
        expect("password" in summary).toBe(false);
        expect(JSON.stringify(summary)).not.toContain("secret");
      }

      expect(summaries[0]).toMatchObject({
        id: "01",
        name: "neo-mysql",
        type: "mysql",
        host: "db01.example.com",
        port: 3306,
        databases: [],
        passwordLength: "secret-01-password".length,
      });
      expect(summaries[1]).toMatchObject({ id: "02", type: "postgres", port: 5432 });
      expect(summaries[2]).toMatchObject({ id: "03", type: "sqlite", path: "/data/dbs/db-03.sqlite" });
      // sqlite no lleva passwordLength (no hay credencial).
      expect("passwordLength" in (summaries[2] ?? {})).toBe(false);
    });
  });

  describe("systemDatabasesFor", () => {
    it("excludes mysql system databases and postgres templates", async () => {
      const registry = await freshRegistry();

      expect(registry.systemDatabasesFor("mysql")).toContain("information_schema");
      expect(registry.systemDatabasesFor("mysql")).toContain("performance_schema");
      expect(registry.systemDatabasesFor("mysql")).toContain("mysql");
      expect(registry.systemDatabasesFor("mysql")).toContain("sys");
      expect(registry.systemDatabasesFor("postgres")).toEqual(["template0", "template1"]);
      expect(registry.systemDatabasesFor("postgres")).not.toContain("postgres");
      expect(registry.systemDatabasesFor("sqlite")).toEqual([]);
    });
  });
});