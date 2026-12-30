/**
 * Tests del validador de backups SQL (TRINITY Fase 3): fixture válida
 * hand-crafted, corrupta por checksum/línea NDJSON/archivo faltante, y el
 * RUTEO por kind en validateBackup (kind sql → layout SQL; manifest sin kind
 * → ruta Appwrite idéntica).
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { sha256String } from "../backup/checksum-service";
import { validateBackup } from "../validators/backup-validator";
import { validateSqlBackup } from "./backup-validator";

type SqlManifestShape = {
  formatVersion: string;
  exportedAt: string;
  kind?: "appwrite" | "sql" | undefined;
  endpoint: string;
  projectId: string;
  projectName?: string | undefined;
  modules: string[];
  counts: Record<string, number>;
  restoreOrder: string[];
  warnings: string[];
  checksums: Record<string, string>;
  moduleStatus?: Record<string, string> | undefined;
};

/**
 * Construye un backup SQL mínimo válido (1 BD, 1 tabla, 2 filas) con
 * checksums correctos. Devuelve los archivos para poder mutarlos.
 */
async function makeValidSqlBackup(root: string): Promise<{ files: Record<string, string>; manifest: SqlManifestShape }> {
  const schema = [
    {
      table: "users",
      ddl: 'CREATE TABLE "users" (\n  "id" INTEGER PRIMARY KEY,\n  "name" TEXT\n)',
      columns: [
        { name: "id", type: "INTEGER" },
        { name: "name", type: "TEXT" },
      ],
      primaryKey: ["id"],
    },
  ];
  const files: Record<string, string> = {
    "sql/mydb/schema.json": JSON.stringify(schema),
    "sql/mydb/meta.json": JSON.stringify({ exportedAt: "2026-12-30T00:00:00.000Z", counts: { tables: 1, rows: 2 } }),
    "sql/mydb/tables/users.ndjson": `${JSON.stringify({ id: 1, name: "ana" })}\n${JSON.stringify({ id: 2, name: "luis" })}\n`,
  };

  for (const [relative, content] of Object.entries(files)) {
    const full = path.join(root, relative);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }

  const checksums: Record<string, string> = {};
  for (const [relative, content] of Object.entries(files)) {
    checksums[relative] = sha256String(content);
  }

  const manifest: SqlManifestShape = {
    formatVersion: "1.0.0",
    exportedAt: "2026-12-30T00:00:00.000Z",
    kind: "sql",
    endpoint: "sqlite:/data/dbs/mydb.sqlite",
    projectId: "01",
    projectName: "mi-mysql",
    modules: ["sql"],
    counts: { databases: 1, tables: 1, rows: 2 },
    restoreOrder: ["sql"],
    warnings: [],
    checksums,
  };

  await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { files, manifest };
}

async function writeManifest(root: string, manifest: SqlManifestShape): Promise<void> {
  await writeFile(path.join(root, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

describe("validateSqlBackup", () => {
  let backupRoot: string;

  beforeEach(async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "validate-sql-backup-"));
    backupRoot = path.join(outputDir, "bkp_sql_1");
    await mkdir(backupRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(path.dirname(backupRoot), { recursive: true, force: true });
  });

  it("accepts a well-formed SQL backup", async () => {
    await makeValidSqlBackup(backupRoot);

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(true);
    expect(result.counts.errors).toBe(0);
    expect(result.counts.databases).toBe(1);
    expect(result.counts.tables).toBe(1);
    expect(result.counts.rows).toBe(2);
    expect(result.counts.checksums).toBe(3);
  });

  it("flags a tampered NDJSON file (checksum mismatch)", async () => {
    await makeValidSqlBackup(backupRoot);
    await writeFile(path.join(backupRoot, "sql", "mydb", "tables", "users.ndjson"), '{"id":9,"name":"tampered"}\n', "utf8");

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksum.mismatch")).toBe(true);
  });

  it("flags invalid NDJSON lines", async () => {
    await makeValidSqlBackup(backupRoot);
    await writeFile(
      path.join(backupRoot, "sql", "mydb", "tables", "users.ndjson"),
      '{"id":1,"name":"ana"}\n{broken\n',
      "utf8",
    );

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "ndjson.invalid_lines")).toBe(true);
  });

  it("flags files on disk not covered by manifest.checksums", async () => {
    await makeValidSqlBackup(backupRoot);
    await writeFile(path.join(backupRoot, "sql", "mydb", "tables", "extra.ndjson"), "{}\n", "utf8");

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksum.missing_entry")).toBe(true);
  });

  it("flags empty checksums", async () => {
    const { manifest } = await makeValidSqlBackup(backupRoot);
    await writeManifest(backupRoot, { ...manifest, checksums: {} });

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "checksums.empty")).toBe(true);
  });

  it("flags a missing schema.json", async () => {
    await makeValidSqlBackup(backupRoot);
    await rm(path.join(backupRoot, "sql", "mydb", "schema.json"));

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "sql.schema_invalid")).toBe(true);
  });

  it("flags a missing sql/ directory", async () => {
    await makeValidSqlBackup(backupRoot);
    await rm(path.join(backupRoot, "sql"), { recursive: true, force: true });

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "sql.directory_missing")).toBe(true);
  });

  it("flags a table file missing from disk", async () => {
    await makeValidSqlBackup(backupRoot);
    await rm(path.join(backupRoot, "sql", "mydb", "tables", "users.ndjson"));

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "sql.table_file_missing")).toBe(true);
  });

  it("flags count mismatches against the manifest", async () => {
    const { manifest } = await makeValidSqlBackup(backupRoot);
    await writeManifest(backupRoot, { ...manifest, counts: { ...manifest.counts, rows: 99 } });

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "count.mismatch" && issue.message.includes("rows"))).toBe(true);
  });

  it("rejects a manifest that is not kind=sql", async () => {
    const { manifest } = await makeValidSqlBackup(backupRoot);
    await writeManifest(backupRoot, { ...manifest, kind: undefined });

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "manifest.not_sql")).toBe(true);
  });

  it("rejects a missing manifest", async () => {
    await makeValidSqlBackup(backupRoot);
    await rm(path.join(backupRoot, "manifest.json"));

    const result = await validateSqlBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "manifest.missing")).toBe(true);
  });
});

describe("validateBackup routing por kind", () => {
  let backupRoot: string;

  beforeEach(async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "validate-backup-route-"));
    backupRoot = path.join(outputDir, "bkp_route");
    await mkdir(backupRoot, { recursive: true });
  });

  afterEach(async () => {
    await rm(path.dirname(backupRoot), { recursive: true, force: true });
  });

  it("routes kind=sql backups to the SQL layout validation", async () => {
    await makeValidSqlBackup(backupRoot);

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(true);
    // Counts SQL poblados (la ruta Appwrite no los toca).
    expect(result.counts.databases).toBe(1);
    expect(result.counts.tables).toBe(1);
    expect(result.counts.rows).toBe(2);
    expect(result.counts.users).toBe(0);
  });

  it("keeps the Appwrite path EXACTLY the same for manifests without kind", async () => {
    // Fixture Appwrite mínima (sin kind) con layout auth/: la ruta histórica
    // la acepta; el mismo contenido con layout sql/ NO le interesa.
    const files: Record<string, string> = {
      "project.json": JSON.stringify({ exportedAt: "2026-12-30T00:00:00.000Z", endpoint: "https://appwrite.test", projectId: "proj_1" }),
      "auth/users.ndjson": `${JSON.stringify({ $id: "u1", email: "u1@test.com" })}\n`,
      "auth/teams.ndjson": "",
      "auth/memberships.ndjson": "",
    };
    for (const [relative, content] of Object.entries(files)) {
      const full = path.join(backupRoot, relative);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, "utf8");
    }
    const checksums: Record<string, string> = {};
    for (const [relative, content] of Object.entries(files)) {
      checksums[relative] = sha256String(content);
    }
    await writeManifest(backupRoot, {
      formatVersion: "1.0.0",
      exportedAt: "2026-12-30T00:00:00.000Z",
      endpoint: "https://appwrite.test",
      projectId: "proj_1",
      modules: ["project", "auth"],
      counts: { users: 1 },
      restoreOrder: ["auth", "databases", "storage"],
      warnings: [],
      checksums,
      moduleStatus: { auth: "complete" },
    });

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(true);
    expect(result.counts.users).toBe(1);
    expect(result.counts.databases).toBeUndefined();
  });

  it("an Appwrite-kind manifest with SQL content still goes the Appwrite route (and fails it)", async () => {
    // kind explícito "appwrite" + contenido SQL: la ruta Appwrite lo juzga
    // con sus expectativas (project.json/auth faltantes) → errores.
    await makeValidSqlBackup(backupRoot);
    const manifest = JSON.parse(await readFile(path.join(backupRoot, "manifest.json"), "utf8")) as SqlManifestShape;
    await writeManifest(backupRoot, { ...manifest, kind: "appwrite" });

    const result = await validateBackup(backupRoot);

    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.code === "backup.path_missing")).toBe(true);
  });
});