/**
 * Tests del importador SQL (TRINITY Fase 3) con ROUND-TRIP REAL sobre
 * `node:sqlite` (cero mocks de motor): archivo temporal → export completo
 * (executeSqlExport: manifest + checksums) → DROP de la tabla → import con
 * política skip (crea tabla + restaura datos; idempotente) → import con
 * replace (pisa la fila modificada) → verificación de datos y binarios.
 *
 * Además: validación fail-closed (backup corrupto → failed con
 * validationErrors), manifest no-SQL, fuente inexistente, cross-engine y el
 * warning de vistas no restauradas.
 */
import { mkdtemp, readFile, rm, appendFile } from "node:fs/promises";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { executeSqlExport } from "../export-execution";
import { _resetJobsDirCache } from "../../import/progress-store";
import { _resetSqlSourcesCache, getSqlSource } from "../registry";
import type { SqlBackupExportResult } from "../export-execution";
import { importSqlBackup, type SqlImportResult } from "./sql-importer";

type UserRow = { id: number; name: string; data: Uint8Array | null; score: number };

const SQL_ENV_KEYS = ["SQL_01_NAME", "SQL_01_TYPE", "SQL_01_PATH", "SQL_02_NAME", "SQL_02_TYPE", "SQL_02_HOST", "SQL_02_PORT", "SQL_02_USER", "SQL_02_PASSWORD", "SQL_02_DATABASES", "BACKUP_OUTPUT_DIR"];

describe("sql-importer (round-trip real con node:sqlite)", () => {
  let workDir: string;
  let backupDir: string;
  let sourcePath: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = {};
    for (const key of SQL_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }

    workDir = await mkdtemp(path.join(tmpdir(), "aet-sql-roundtrip-"));
    backupDir = path.join(workDir, "backups");
    sourcePath = path.join(workDir, "roundtrip.sqlite");

    process.env.BACKUP_OUTPUT_DIR = backupDir;
    process.env.SQL_01_NAME = "roundtrip";
    process.env.SQL_01_TYPE = "sqlite";
    process.env.SQL_01_PATH = sourcePath;
    _resetSqlSourcesCache();
    _resetJobsDirCache();
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    _resetSqlSourcesCache();
    _resetJobsDirCache();
    await rm(workDir, { recursive: true, force: true });
  });

  /** Crea la BD de origen con una tabla users (PK + BLOB + REAL + TEXT). */
  function createSourceDatabase(): void {
    const db = new DatabaseSync(sourcePath);
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, data BLOB, score REAL)");
    const insert = db.prepare("INSERT INTO users VALUES (?, ?, ?, ?)");
    insert.run(1, "ana", Buffer.from("hello-bytes"), 1.5);
    insert.run(2, "luis", null, 2.5);
    insert.run(3, "marta", Buffer.from("marta-bytes"), 3.25);
    db.close();
  }

  function readSourceRows(): UserRow[] {
    const db = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      return db.prepare("SELECT id, name, data, score FROM users ORDER BY id").all() as unknown as UserRow[];
    } finally {
      db.close();
    }
  }

  async function exportSource(): Promise<SqlBackupExportResult> {
    const source = getSqlSource("01");
    expect(source).not.toBeNull();
    return executeSqlExport({ source: source as NonNullable<typeof source> });
  }

  it("exports a manifest kind=sql with the contract fields", async () => {
    createSourceDatabase();

    const result = await exportSource();

    expect(result.status).toBe("complete");
    expect(result.kind).toBe("sql");
    expect(result.counts).toEqual({ databases: 1, tables: 1, rows: 3 });
    expect(result.warnings).toEqual([]);

    const manifest = JSON.parse(await readFile(path.join(result.backupRoot, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(manifest["kind"]).toBe("sql");
    expect(manifest["endpoint"]).toBe(`sqlite:${sourcePath}`);
    expect(manifest["projectId"]).toBe("01");
    expect(manifest["projectName"]).toBe("roundtrip");
    expect(manifest["modules"]).toEqual(["sql"]);
    expect(manifest["counts"]).toEqual({ databases: 1, tables: 1, rows: 3 });
    expect(manifest["restoreOrder"]).toEqual(["sql"]);

    // Checksums cubren TODO salvo manifest.json (incluye logs/export.log).
    const checksums = manifest["checksums"] as Record<string, string>;
    expect(Object.keys(checksums).length).toBeGreaterThan(0);
    expect(checksums["manifest.json"]).toBeUndefined();
    expect(Object.keys(checksums).some((key) => key.endsWith("schema.json"))).toBe(true);
    expect(Object.keys(checksums).some((key) => key.endsWith("users.ndjson"))).toBe(true);
    expect(Object.keys(checksums).some((key) => key.endsWith("logs/export.log"))).toBe(true);
  });

  it("round-trips: drop table → import skip recreates it with exact data (idempotent)", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Simular pérdida: borrar la tabla (y su vista dependiente si existiera).
    const db = new DatabaseSync(sourcePath);
    db.exec("DROP TABLE users");
    db.close();
    expect(() => readSourceRows()).toThrow();

    // Import con destino por DEFAULT (manifest.projectId = "01").
    const imported = await importSqlBackup({ backupId: exported.backupId });

    expect(imported.status).toBe("complete");
    expect(imported.errors).toEqual([]);
    expect(imported.created).toBe(3);
    expect(imported.skipped).toBe(0);
    expect(imported.targetSourceId).toBe("01");
    expect(imported.targetEngine).toBe("sqlite");

    // Datos exactos: tipos, textos unicode y binarios intactos.
    const rows = readSourceRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ id: 1, name: "ana", score: 1.5 });
    expect(rows[0]?.data).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(rows[0]?.data ?? new Uint8Array()).toString()).toBe("hello-bytes");
    expect(rows[1]?.data).toBeNull();
    expect(rows[2]).toMatchObject({ id: 3, name: "marta", score: 3.25 });
    expect(Buffer.from(rows[2]?.data ?? new Uint8Array()).toString()).toBe("marta-bytes");

    // Idempotencia: re-importar con skip no duplica ni pisa.
    const again = await importSqlBackup({ backupId: exported.backupId, policy: "skip" });
    expect(again.status).toBe("complete");
    expect(again.created).toBe(0);
    expect(again.skipped).toBe(3);
    expect(readSourceRows()).toHaveLength(3);
  });

  it("replace policy recreates a dropped table with the backup data", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Borrar la tabla: replace la recrea con los datos del backup.
    const db = new DatabaseSync(sourcePath);
    db.exec("DROP TABLE users");
    db.close();

    const imported = await importSqlBackup({ backupId: exported.backupId, policy: "replace" });

    expect(imported.status).toBe("complete");
    expect(imported.created).toBe(3);

    const rows = readSourceRows();
    expect(rows).toHaveLength(3);
    expect(rows[0]?.name).toBe("ana");
  });

  it("replace overwrites a pre-existing modified row (conflict semantics)", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Modificar una fila existente SIN borrar la tabla: replace debe pisarla.
    const db = new DatabaseSync(sourcePath);
    db.exec("UPDATE users SET score = 99 WHERE id = 2");
    db.close();

    const imported = await importSqlBackup({ backupId: exported.backupId, policy: "replace" });

    expect(imported.status).toBe("complete");
    const rows = readSourceRows();
    expect(rows.find((row) => row.id === 2)?.score).toBe(2.5);
  });

  it("fails closed on a corrupted backup (checksum mismatch) without touching the target", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Destino "limpio": la tabla se borra; si la validación NO abortara, el
    // import la recrearía. Con el backup corrupto debe seguir ausente.
    const db = new DatabaseSync(sourcePath);
    db.exec("DROP TABLE users");
    db.close();

    // Corromper el NDJSON DESPUÉS de los checksums (la línea vacía no rompe
    // el parseo, pero sí el hash del archivo).
    const ndjsonPath = path.join(exported.backupRoot, "sql", "roundtrip", "tables", "users.ndjson");
    await appendFile(ndjsonPath, "\n");

    const imported = await importSqlBackup({ backupId: exported.backupId });

    expect(imported.status).toBe("failed");
    expect(imported.validationErrors).toBeDefined();
    expect(imported.validationErrors?.some((error) => error.includes("checksum.mismatch"))).toBe(true);
    expect(imported.created).toBe(0);
    expect(() => readSourceRows()).toThrow();
  });

  it("rejects a non-SQL manifest", async () => {
    // Backup inventado con manifest Appwrite-shaped (sin kind).
    const fakeBackupId = "2026-12-30T00-00-00Z_all_99_aa";
    const fakeRoot = path.join(backupDir, fakeBackupId);
    mkdirSync(fakeRoot, { recursive: true });
    writeFileSync(
      path.join(fakeRoot, "manifest.json"),
      JSON.stringify({
        formatVersion: "1.0.0",
        exportedAt: new Date().toISOString(),
        endpoint: "https://example.com/v1",
        projectId: "appwrite-proj",
        modules: ["auth"],
        counts: {},
        restoreOrder: ["auth"],
        warnings: [],
        checksums: { "auth/users.ndjson": "abc" },
      }),
      "utf8",
    );

    const imported = await importSqlBackup({ backupId: fakeBackupId });

    expect(imported.status).toBe("failed");
    expect(imported.errors.some((error) => error.includes("no es un backup SQL"))).toBe(true);
  });

  it("fails when the target source does not exist in the registry", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    const imported = await importSqlBackup({ backupId: exported.backupId, targetSourceId: "99" });

    expect(imported.status).toBe("failed");
    expect(imported.errors.some((error) => error.includes("Fuente SQL «99» no encontrada"))).toBe(true);
  });

  it("rejects cross-engine restore with a clear error", async () => {
    // Segunda fuente: mysql (fake — el chequeo cross-engine es antes de conectar).
    process.env.SQL_02_NAME = "mysql-destino";
    process.env.SQL_02_TYPE = "mysql";
    process.env.SQL_02_HOST = "10.0.0.9";
    process.env.SQL_02_PORT = "3306";
    process.env.SQL_02_USER = "u";
    process.env.SQL_02_PASSWORD = "p";
    _resetSqlSourcesCache();

    createSourceDatabase();
    const exported = await exportSource();

    const imported = await importSqlBackup({ backupId: exported.backupId, targetSourceId: "02" });

    expect(imported.status).toBe("failed");
    expect(imported.errors.some((error) => error.includes("Cross-engine restore no soportado"))).toBe(true);
  });

  it("warns that views are not restored", async () => {
    const db = new DatabaseSync(sourcePath);
    db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)");
    db.exec("CREATE VIEW big_users AS SELECT * FROM users WHERE id > 0");
    db.prepare("INSERT INTO users VALUES (?, ?)").run(1, "ana");
    db.close();

    const exported = await exportSource();

    // views.json existe con la vista (información, no datos).
    const views = JSON.parse(await readFile(path.join(exported.backupRoot, "sql", "roundtrip", "views.json"), "utf8")) as Array<{ name: string }>;
    expect(views.map((view) => view.name)).toContain("big_users");

    // Borrar tabla Y vista: el import recreate la tabla pero NO la vista.
    const dbAfter = new DatabaseSync(sourcePath);
    dbAfter.exec("DROP VIEW big_users");
    dbAfter.exec("DROP TABLE users");
    dbAfter.close();

    const imported = await importSqlBackup({ backupId: exported.backupId });

    expect(imported.status).toBe("partial");
    expect(imported.warnings.some((warning) => warning.includes("vista(s) del backup NO se restauran"))).toBe(true);

    const verify = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      const rows = verify.prepare("SELECT id, name FROM users").all() as Array<{ id: number; name: string }>;
      expect(rows).toEqual([{ id: 1, name: "ana" }]);
    } finally {
      verify.close();
    }

    const master = new DatabaseSync(sourcePath, { readOnly: true });
    try {
      const viewsAfter = master.prepare("SELECT name FROM sqlite_master WHERE type = 'view'").all() as Array<{ name: string }>;
      expect(viewsAfter).toEqual([]);
    } finally {
      master.close();
    }
  });

  it("import creates missing parent directories for a fresh target file path", async () => {
    const sourceNested = path.join(workDir, "source", "mi.sqlite");
    process.env.SQL_01_PATH = sourceNested;
    _resetSqlSourcesCache();
    mkdirSync(path.dirname(sourceNested), { recursive: true });

    const db = new DatabaseSync(sourceNested);
    db.exec("CREATE TABLE t (a INTEGER)");
    db.prepare("INSERT INTO t VALUES (?)").run(7);
    db.close();

    const exported = await exportSource();

    // Destino NUEVO en una carpeta inexistente: el import debe crearla.
    const targetNested = path.join(workDir, "target", "deep", "dir", "mi.sqlite");
    process.env.SQL_01_PATH = targetNested;
    _resetSqlSourcesCache();

    const imported = await importSqlBackup({ backupId: exported.backupId });

    expect(imported.status).toBe("complete");
    expect(imported.created).toBe(1);
    expect(existsSync(targetNested)).toBe(true);

    const verify = new DatabaseSync(targetNested, { readOnly: true });
    try {
      const rows = verify.prepare("SELECT a FROM t").all() as Array<{ a: number }>;
      expect(rows).toEqual([{ a: 7 }]);
    } finally {
      verify.close();
    }
  });

  it("skipValidation bypasses checksums but still restores (documented escape hatch)", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Destino limpio + backup corrupto: con skipValidation el import procede.
    const db = new DatabaseSync(sourcePath);
    db.exec("DROP TABLE users");
    db.close();

    const ndjsonPath = path.join(exported.backupRoot, "sql", "roundtrip", "tables", "users.ndjson");
    await appendFile(ndjsonPath, "\n");

    const imported = await importSqlBackup({ backupId: exported.backupId, skipValidation: true });

    expect(imported.validationSkipped).toBe(true);
    // El apéndice de línea vacía no rompe el parseo: restaura igual.
    expect(imported.created).toBe(3);
    expect(readSourceRows()).toHaveLength(3);
  });

  it("writes progress through the job file when jobId is provided", async () => {
    createSourceDatabase();
    const exported = await exportSource();

    // Job real en el progress-store (mismo BACKUP_OUTPUT_DIR temporal).
    const { createJob, createJobId, getJob } = await import("../../import/progress-store");
    const jobId = await createJobId("import");
    await createJob(jobId, "import");

    const imported: SqlImportResult = await importSqlBackup({ backupId: exported.backupId, jobId });

    expect(imported.status).toBe("complete");
    const job = await getJob(jobId);
    expect(job?.status).toBe("running");
    expect(job?.percent).toBe(100);
    expect(job?.phase).toBe("completed");
  });
});