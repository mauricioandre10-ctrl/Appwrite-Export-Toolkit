/**
 * Validador de integridad de backups SQL (TRINITY Fase 3).
 *
 * Decisión de diseño: es un módulo SEPARADO del validador Appwrite
 * (src/server/validators/backup-validator.ts) en vez de extenderlo, porque el
 * layout esperado difiere por completo (`sql/<database>/…` vs
 * `auth/databases/storage`). El validador Appwrite RUTEA aquí cuando el
 * manifest trae `kind: "sql"`; sin `kind`, la ruta Appwrite queda idéntica.
 *
 * Mismos principios que el validador Appwrite (el backup es entrada NO
 * confiable; las expectativas se derivan del DISCO y el manifest es dato
 * auxiliar):
 * - Checksums bidireccionales: todo archivo del disco (salvo `manifest.json`)
 *   debe estar en `manifest.checksums` y viceversa; `checksums: {}` es error.
 * - Las rutas de checksum deben resolverse estrictamente dentro del root; los
 *   symlinks del backup son error.
 * - Las líneas NDJSON inválidas generan un error por archivo (no se salta).
 * - `counts` ausentes generan un warning fuerte; los que no cuadran, error.
 *
 * Layout esperado:
 * ```
 * manifest.json
 * sql/<database>/schema.json   [{ table, ddl, columns: [{name, type}], primaryKey? }]
 * sql/<database>/meta.json     (opcional; warning si falta)
 * sql/<database>/views.json    (opcional, solo sqlite; info de vistas)
 * sql/<database>/tables/<table>.ndjson
 * ```
 */

import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { sha256File } from "../backup/checksum-service";
import { isManifest } from "../manifest/manifest-shape";
import type { BackupValidationResult, ValidationIssue, ValidationSeverity } from "../validators/backup-validator";
import type { BackupManifest } from "../types/backup";

/** IDs admitidos como segmento de ruta (misma regex que el resto del repo). */
const SAFE_RESOURCE_ID = /^[A-Za-z0-9._-]+$/;

type SqlValidationContext = {
  root: string;
  issues: ValidationIssue[];
  /** Conteos derivados del disco (las expectativas NO salen del manifest). */
  databaseCount: number;
  tableCount: number;
  rowCount: number;
};

type SqlSchemaEntry = {
  table: string;
  ddl: string;
  columns: Array<{ name: string; type: string }>;
  primaryKey?: string[];
};

/**
 * Valida la integridad completa de un backup SQL (manifest kind=sql).
 * No lanza excepciones: los errores de archivo se registran como issues.
 *
 * @param backupRootInput - Ruta (absoluta o relativa) al directorio raíz del backup.
 * @returns Resultado con la misma forma que el validador Appwrite (los counts
 *   `users`/`storageFiles`/`databaseDocuments` van en 0; se pueblan
 *   `databases`/`tables`/`rows`).
 */
export async function validateSqlBackup(backupRootInput: string): Promise<BackupValidationResult> {
  const root = path.resolve(/* turbopackIgnore: true */ backupRootInput);
  const issues: ValidationIssue[] = [];
  const context: SqlValidationContext = { root, issues, databaseCount: 0, tableCount: 0, rowCount: 0 };

  const manifest = await readSqlManifest(root, issues);

  const diskFiles = await collectDiskFiles(context);

  if (manifest !== null) {
    await validateChecksums(context, manifest, diskFiles);
    validateModules(context, manifest);
  }

  await validateLayout(context, manifest?.counts);

  const errors = issues.filter((issue) => issue.severity === "error").length;
  const warnings = issues.filter((issue) => issue.severity === "warning").length;

  return {
    ok: errors === 0,
    backupRoot: root,
    checkedAt: new Date().toISOString(),
    counts: {
      errors,
      warnings,
      checksums: manifest === null ? 0 : Object.keys(manifest.checksums).length,
      users: 0,
      storageFiles: 0,
      databaseDocuments: 0,
      databases: context.databaseCount,
      tables: context.tableCount,
      rows: context.rowCount,
    },
    issues,
  };
}

async function readSqlManifest(root: string, issues: ValidationIssue[]): Promise<BackupManifest | null> {
  const manifestPath = path.join(/* turbopackIgnore: true */ root, "manifest.json");

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    addIssue(issues, "error", "manifest.missing", error instanceof Error ? error.message : "Unable to read manifest.json.", "manifest.json");
    return null;
  }

  if (!isManifest(parsed)) {
    addIssue(issues, "error", "manifest.invalid", "manifest.json does not match the expected backup manifest shape.", "manifest.json");
    return null;
  }

  if (parsed.kind !== "sql") {
    addIssue(issues, "error", "manifest.not_sql", `Backup is not a SQL backup (manifest.kind=${String(parsed.kind)}).`, "manifest.json");
    return null;
  }

  return parsed;
}

/** Recorre el backup y devuelve las rutas relativas (separador `/`) de todos los archivos, salvo manifest.json. */
async function collectDiskFiles(context: SqlValidationContext): Promise<Set<string>> {
  const files = new Set<string>();
  await walkDirectory(context, context.root, "", files);
  return files;
}

async function walkDirectory(
  context: SqlValidationContext,
  dir: string,
  relative: string,
  files: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    addIssue(
      context.issues,
      "error",
      "backup.directory_unreadable",
      `Unable to read backup directory ${relative === "" ? "." : relative}: ${error instanceof Error ? error.message : String(error)}.`,
      relative === "" ? undefined : relative,
    );
    return;
  }

  for (const entry of entries) {
    const entryRelative = relative === "" ? entry.name : `${relative}/${entry.name}`;

    if (relative === "" && entry.name === "manifest.json") {
      continue;
    }

    if (entry.isSymbolicLink()) {
      addIssue(context.issues, "error", "backup.symlink", `Backup contains a symbolic link: ${entryRelative}.`, entryRelative);
      continue;
    }

    if (entry.isDirectory()) {
      await walkDirectory(context, path.join(/* turbopackIgnore: true */ context.root, entryRelative), entryRelative, files);
    } else if (entry.isFile()) {
      files.add(entryRelative);
    }
  }
}

/** Checksums en ambas direcciones (mismo criterio C4b que el validador Appwrite). */
async function validateChecksums(
  context: SqlValidationContext,
  manifest: BackupManifest,
  diskFiles: ReadonlySet<string>,
): Promise<void> {
  const checksums = manifest.checksums;

  if (Object.keys(checksums).length === 0) {
    addIssue(context.issues, "error", "checksums.empty", "manifest.checksums is empty; backup integrity cannot be verified.", "manifest.json");
  }

  const rootPrefix = `${context.root}${path.sep}`;

  for (const [relativePath, expectedChecksum] of Object.entries(checksums)) {
    const absolutePath = path.resolve(/* turbopackIgnore: true */ context.root, relativePath);
    if (!absolutePath.startsWith(rootPrefix)) {
      addIssue(context.issues, "error", "checksum.path_escape", `Checksum entry escapes the backup root: ${relativePath}.`, relativePath);
      continue;
    }

    try {
      const actualChecksum = await sha256File(absolutePath);
      if (actualChecksum !== expectedChecksum) {
        addIssue(context.issues, "error", "checksum.mismatch", `Checksum mismatch for ${relativePath}.`, relativePath);
      }
    } catch (error) {
      addIssue(
        context.issues,
        "error",
        "checksum.file_missing",
        error instanceof Error ? error.message : `Unable to checksum ${relativePath}.`,
        relativePath,
      );
    }
  }

  for (const relativePath of diskFiles) {
    if (!Object.hasOwn(checksums, relativePath)) {
      addIssue(
        context.issues,
        "error",
        "checksum.missing_entry",
        `File on disk is not covered by manifest.checksums: ${relativePath}.`,
        relativePath,
      );
    }
  }
}

function validateModules(context: SqlValidationContext, manifest: BackupManifest): void {
  if (!manifest.modules.includes("sql")) {
    addIssue(context.issues, "warning", "manifest.module_missing", "Manifest does not declare the 'sql' module.", "manifest.json");
  }
}

/** Valida el layout `sql/<database>/…` derivándolo del disco. */
async function validateLayout(context: SqlValidationContext, counts: BackupManifest["counts"] | undefined): Promise<void> {
  const sqlDir = path.join(/* turbopackIgnore: true */ context.root, "sql");

  if (!(await directoryExists(sqlDir))) {
    addIssue(context.issues, "error", "sql.directory_missing", "Expected backup directory is missing: sql/", "sql");
    return;
  }

  let entries;
  try {
    entries = await readdir(sqlDir, { withFileTypes: true });
  } catch (error) {
    addIssue(context.issues, "error", "sql.directory_unreadable", `Unable to read sql/: ${error instanceof Error ? error.message : String(error)}.`, "sql");
    return;
  }

  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      addIssue(context.issues, "error", "backup.symlink", `Backup contains a symbolic link: sql/${entry.name}.`, `sql/${entry.name}`);
      continue;
    }
    if (!entry.isDirectory()) {
      addIssue(context.issues, "error", "sql.unexpected_file", `Unexpected file directly under sql/: ${entry.name}.`, `sql/${entry.name}`);
      continue;
    }

    const database = entry.name;
    context.databaseCount += 1;

    if (!SAFE_RESOURCE_ID.test(database) || database === "." || database === "..") {
      addIssue(context.issues, "error", "sql.database_name_invalid", `Database directory name is not a safe path segment: ${database}.`, `sql/${database}`);
      continue;
    }

    await validateDatabaseDirectory(context, database);
  }

  compareCount(context, "databases", counts?.databases, context.databaseCount, "manifest.json");
  compareCount(context, "tables", counts?.tables, context.tableCount, "manifest.json");
  compareCount(context, "rows", counts?.rows, context.rowCount, "manifest.json");
}

async function validateDatabaseDirectory(context: SqlValidationContext, database: string): Promise<void> {
  const databaseDir = `sql/${database}`;

  const schema = await readSchemaJson(context, databaseDir);
  if (schema === null) {
    return;
  }

  // meta.json: el exporter siempre lo escribe; su ausencia es un warning.
  await checkMetaJson(context, `${databaseDir}/meta.json`);
  // views.json: solo existe en backups sqlite; si está presente, debe parsear.
  await checkViewsJson(context, `${databaseDir}/views.json`);

  for (const entry of schema) {
    const tableFile = `${databaseDir}/tables/${entry.table}.ndjson`;

    try {
      await access(path.join(/* turbopackIgnore: true */ context.root, tableFile));
    } catch {
      addIssue(context.issues, "error", "sql.table_file_missing", `Table data file is missing: ${tableFile}.`, tableFile);
      continue;
    }

    const rows = await readNdjsonStrict(context, tableFile);
    context.rowCount += rows.length;
  }

  context.tableCount += schema.length;
}

/** Lee y valida `schema.json`; null si el archivo es irrecuperable (ya reportó el issue). */
async function readSchemaJson(context: SqlValidationContext, databaseDir: string): Promise<SqlSchemaEntry[] | null> {
  const schemaPath = path.join(/* turbopackIgnore: true */ context.root, databaseDir, "schema.json");

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(schemaPath, "utf8"));
  } catch (error) {
    addIssue(
      context.issues,
      "error",
      "sql.schema_invalid",
      `Unable to read schema.json for ${databaseDir}: ${error instanceof Error ? error.message : String(error)}.`,
      `${databaseDir}/schema.json`,
    );
    return null;
  }

  if (!Array.isArray(parsed)) {
    addIssue(context.issues, "error", "sql.schema_invalid", `schema.json for ${databaseDir} is not an array.`, `${databaseDir}/schema.json`);
    return null;
  }

  const entries: SqlSchemaEntry[] = [];

  for (const [index, raw] of parsed.entries()) {
    const sourcePath = `${databaseDir}/schema.json[${index}]`;
    const entry = parseSchemaEntry(raw);
    if (entry === null) {
      addIssue(context.issues, "error", "sql.schema_entry_invalid", "Schema entry has an invalid shape (requires table, ddl and columns[{name, type}]).", sourcePath);
      continue;
    }
    entries.push(entry);
  }

  return entries;
}

/**
 * Valida la forma de una entrada del schema (table/ddl/columns obligatorios;
 * primaryKey opcional). Null si la forma no coincide — el llamador reporta el
 * issue con la ruta exacta de la entrada.
 */
function parseSchemaEntry(raw: unknown): SqlSchemaEntry | null {
  if (!isObject(raw) || typeof raw.table !== "string" || raw.table.length === 0) {
    return null;
  }

  if (typeof raw.ddl !== "string") {
    return null;
  }

  if (
    !Array.isArray(raw.columns) ||
    raw.columns.some((column) => !isObject(column) || typeof column.name !== "string" || typeof column.type !== "string")
  ) {
    return null;
  }

  if (raw.primaryKey !== undefined && (!Array.isArray(raw.primaryKey) || raw.primaryKey.some((key) => typeof key !== "string"))) {
    return null;
  }

  if (!SAFE_RESOURCE_ID.test(raw.table) || raw.table === "." || raw.table === "..") {
    return null;
  }

  return {
    table: raw.table,
    ddl: raw.ddl,
    columns: raw.columns.map((column: { name: string; type: string }) => ({ name: column.name, type: column.type })),
    ...(Array.isArray(raw.primaryKey) ? { primaryKey: raw.primaryKey as string[] } : {}),
  };
}

/** meta.json es auxiliar del restore: warning si falta o no parsea (no rompe la validación). */
async function checkMetaJson(context: SqlValidationContext, relativePath: string): Promise<void> {
  try {
    JSON.parse(await readFile(path.join(/* turbopackIgnore: true */ context.root, relativePath), "utf8")) as unknown;
  } catch (error) {
    const isMissing = (error as NodeJS.ErrnoException).code === "ENOENT";
    addIssue(
      context.issues,
      "warning",
      isMissing ? "sql.meta_missing" : "sql.meta_invalid",
      isMissing ? `Auxiliary file is missing: ${relativePath}.` : `Auxiliary file ${relativePath} is not valid JSON.`,
      relativePath,
    );
  }
}

/** views.json solo existe en backups sqlite: se valida únicamente si está presente. */
async function checkViewsJson(context: SqlValidationContext, relativePath: string): Promise<void> {
  try {
    const content = await readFile(path.join(/* turbopackIgnore: true */ context.root, relativePath), "utf8");
    const parsed: unknown = JSON.parse(content);
    if (!Array.isArray(parsed) || parsed.some((view) => !isObject(view) || typeof view.name !== "string" || typeof view.sql !== "string")) {
      addIssue(context.issues, "warning", "sql.views_invalid", `views.json has an unexpected shape (expected [{name, sql}]).`, relativePath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      addIssue(context.issues, "warning", "sql.views_invalid", `views.json is not valid JSON: ${relativePath}.`, relativePath);
    }
  }
}

/** Lee un NDJSON reportando un error por archivo si contiene líneas inválidas. */
async function readNdjsonStrict(context: SqlValidationContext, relativePath: string): Promise<unknown[]> {
  try {
    const content = await readFile(path.join(/* turbopackIgnore: true */ context.root, relativePath), "utf8");
    const results: unknown[] = [];
    let invalidLines = 0;
    let firstInvalidLine = 0;

    for (const [index, line] of content.split("\n").entries()) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        results.push(JSON.parse(trimmed) as unknown);
      } catch {
        invalidLines += 1;
        if (firstInvalidLine === 0) {
          firstInvalidLine = index + 1;
        }
      }
    }

    if (invalidLines > 0) {
      addIssue(
        context.issues,
        "error",
        "ndjson.invalid_lines",
        `${relativePath} contains ${invalidLines} invalid NDJSON line(s) (first at line ${firstInvalidLine}).`,
        relativePath,
      );
    }

    return results;
  } catch (error) {
    addIssue(context.issues, "error", "ndjson.read_failed", error instanceof Error ? error.message : `Failed to read ${relativePath}.`, relativePath);
    return [];
  }
}

function compareCount(
  context: SqlValidationContext,
  label: string,
  expected: number | undefined,
  actual: number,
  sourcePath: string,
): void {
  if (expected === undefined) {
    addIssue(context.issues, "warning", "count.missing", `Manifest does not declare a count for ${label}; found ${actual} on disk.`, sourcePath);
    return;
  }

  if (expected !== actual) {
    addIssue(context.issues, "error", "count.mismatch", `Count mismatch for ${label}: expected ${expected}, found ${actual}.`, sourcePath);
  }
}

function addIssue(
  issues: ValidationIssue[],
  severity: ValidationSeverity,
  code: string,
  message: string,
  issuePath?: string,
): void {
  const issue: ValidationIssue = { severity, code, message };
  if (issuePath !== undefined) {
    issue.path = issuePath;
  }
  issues.push(issue);
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    const stats = await stat(target);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}