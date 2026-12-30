import { access, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

import { sha256File } from "../backup/checksum-service";
import { validateSqlBackup } from "../sql/backup-validator";
import type { BackupCounts, BackupManifest, BackupModule } from "../types/backup";

/** Nivel de severidad de un problema de validación encontrado en el backup. */
export type ValidationSeverity = "error" | "warning";

/** Problema individual encontrado durante la validación de un backup. */
export type ValidationIssue = {
  /** Severidad del problema: "error" para fallos críticos, "warning" para observaciones. */
  severity: ValidationSeverity;
  /** Código identificador del problema (e.g. "checksum.mismatch"). */
  code: string;
  /** Descripción legible del problema. */
  message: string;
  /** Ruta relativa al archivo o recurso involucrado, si aplica. */
  path?: string;
};

/** Resultado completo de la validación de un backup. */
export type BackupValidationResult = {
  /** `true` si no se encontraron errores (los warnings no afectan). */
  ok: boolean;
  /** Ruta absoluta a la raíz del backup validado. */
  backupRoot: string;
  /** Timestamp ISO 8601 de cuándo se ejecutó la validación. */
  checkedAt: string;
  /** Conteos resumen de lo que se revisó. */
  counts: {
    errors: number;
    warnings: number;
    checksums: number;
    users: number;
    storageFiles: number;
    databaseDocuments: number;
    /** TRINITY Fase 3: bases de datos del backup (solo backups kind=sql). */
    databases?: number;
    /** TRINITY Fase 3: tablas del backup (solo backups kind=sql). */
    tables?: number;
    /** TRINITY Fase 3: filas totales del backup (solo backups kind=sql). */
    rows?: number;
  };
  /** Lista de todos los problemas encontrados durante la validación. */
  issues: ValidationIssue[];
};

type JsonObject = Record<string, unknown>;

type BackupContext = {
  root: string;
  issues: ValidationIssue[];
  userIds: Set<string>;
  storageFileIds: Set<string>;
  databaseIds: Set<string>;
  collectionIdsByDatabase: Map<string, Set<string>>;
  databaseDocumentCount: number;
};

/** IDs de Appwrite admitidos como segmento de ruta (misma regex que el export/import). */
const SAFE_RESOURCE_ID = /^[A-Za-z0-9._-]+$/;

/** Directorios de módulo esperables en la raíz de un backup Appwrite. */
const MODULE_DIRECTORIES: readonly BackupModule[] = ["auth", "databases", "storage"];

/**
 * Valida la integridad completa de un backup exportado por Appwrite.
 *
 * El backup en disco es entrada NO confiable (quien controla el volumen controla
 * el backup), por lo que las expectativas se derivan del DISCO y el manifest se
 * usa solo como dato auxiliar (C4b):
 *
 * - Checksums bidireccionales: todo archivo del disco (salvo `manifest.json`)
 *   debe estar en `manifest.checksums` y viceversa; `checksums: {}` es error.
 * - Las rutas de checksum y los `blobPath` deben resolverse estrictamente dentro
 *   del root (con separador); los symlinks del backup son error.
 * - Las líneas NDJSON inválidas generan un error por archivo (no se salta en silencio).
 * - La validación de auth/storage/databases se ejecuta según lo presente en disco,
 *   no según `manifest.modules` (input del atacante).
 * - `counts` ausentes generan un warning fuerte (no apagan las comparaciones).
 * - TRINITY Fase 3: si el manifest trae `kind: "sql"`, la validación se rutea a
 *   {@link validateSqlBackup} (layout `sql/<database>/…`). Sin `kind`, el
 *   comportamiento es idéntico al histórico (backups Appwrite).
 *
 * @param backupRootInput - Ruta (absoluta o relativa) al directorio raíz del backup.
 * @returns Objeto con el resultado de la validación, incluyendo errores, warnings y conteos.
 * @throws No lanza excepciones directamente; los errores de archivo se registran como issues en el resultado.
 */
export async function validateBackup(backupRootInput: string): Promise<BackupValidationResult> {
  const root = path.resolve(/* turbopackIgnore: true */ backupRootInput);
  const issues: ValidationIssue[] = [];
  const context: BackupContext = {
    root,
    issues,
    userIds: new Set<string>(),
    storageFileIds: new Set<string>(),
    databaseIds: new Set<string>(),
    collectionIdsByDatabase: new Map<string, Set<string>>(),
    databaseDocumentCount: 0,
  };

  const manifest = await readManifest(root, issues);

  // TRINITY Fase 3: los backups `kind: "sql"` se validan con su propio layout
  // (`sql/<database>/…`). Un manifest sin `kind` (o con `"appwrite"`) sigue la
  // ruta histórica EXACTAMENTE igual (retrocompatibilidad por diseño).
  if (manifest !== null && manifest.kind === "sql") {
    return validateSqlBackup(root);
  }

  // Expectativas derivadas del disco: se recorren todos los archivos reales.
  const diskFiles = await collectDiskFiles(context);

  if (manifest !== null) {
    await validateManifestFiles(context, manifest);
    await validateChecksums(context, manifest, diskFiles);
    validateModuleStatus(context, manifest);
    validateRestoreOrder(context, manifest);
  }

  await validateAuth(context, manifest?.counts);
  await validateStorage(context, manifest?.counts);
  await validateDatabases(context, manifest?.counts);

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
      users: context.userIds.size,
      storageFiles: context.storageFileIds.size,
      databaseDocuments: context.databaseDocumentCount,
    },
    issues,
  };
}

/**
 * Extrae los IDs de usuario únicos de un array de permisos de Appwrite.
 *
 * Busca patrones del tipo "user:<userId>" en cada string del array y devuelve
 * los IDs encontrados sin duplicados.
 *
 * @param permissions - Array de strings de permisos (e.g. `["user:abc123", "team:def456/true"]`).
 * @returns Array con los IDs de usuario únicos extraídos de los permisos.
 */
export function extractUserIdsFromPermissions(permissions: readonly unknown[]): string[] {
  const userIds = new Set<string>();
  const userPermissionPattern = /user:([^"\)]+)/g;

  for (const permission of permissions) {
    if (typeof permission !== "string") {
      continue;
    }

    for (const match of permission.matchAll(userPermissionPattern)) {
      const userId = match[1];
      if (userId !== undefined && userId.length > 0) {
        userIds.add(userId);
      }
    }
  }

  return [...userIds];
}

/**
 * Busca referencias a archivos de Storage dentro de un valor anidado.
 *
 * Recorre el objeto de forma recursiva buscando claves que parezcan
 * referencias a archivos (photo, avatar, fileId, etc.) y extrae los IDs.
 *
 * @param value - Objeto o valor a inspeccionar (puede ser un documento, array, etc.).
 * @param sourcePath - Ruta JSON descriptiva del origen del valor, para los issues.
 * @returns Array de objetos con la ruta del campo y el fileId detectado.
 */
export function findLikelyFileReferences(value: unknown, sourcePath: string): Array<{ path: string; fileId: string }> {
  const refs: Array<{ path: string; fileId: string }> = [];
  visitLikelyFileReferences(value, sourcePath, refs);
  return refs;
}

async function readManifest(root: string, issues: ValidationIssue[]): Promise<BackupManifest | null> {
  const manifestPath = path.join(/* turbopackIgnore: true */ root, "manifest.json");

  try {
    const manifest = await readJson(manifestPath);
    if (!isManifest(manifest)) {
      issues.push({
        severity: "error",
        code: "manifest.invalid",
        message: "manifest.json does not match the expected backup manifest shape.",
        path: "manifest.json",
      });
      return null;
    }

    return manifest;
  } catch (error) {
    issues.push({
      severity: "error",
      code: "manifest.missing",
      message: error instanceof Error ? error.message : "Unable to read manifest.json.",
      path: "manifest.json",
    });
    return null;
  }
}

/**
 * Recorre recursivamente el backup y devuelve las rutas relativas (separador `/`)
 * de todos los archivos, excluyendo `manifest.json` (que el export excluye de
 * los checksums). Los symlinks se reportan como error: un backup legítimo nunca
 * los contiene y pueden redirigir lecturas fuera del root.
 */
async function collectDiskFiles(context: BackupContext): Promise<Set<string>> {
  const files = new Set<string>();
  await walkDirectory(context, context.root, "", files);
  return files;
}

async function walkDirectory(
  context: BackupContext,
  dir: string,
  relative: string,
  files: Set<string>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    addIssue(
      context,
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
      addIssue(context, "error", "backup.symlink", `Backup contains a symbolic link: ${entryRelative}.`, entryRelative);
      continue;
    }

    if (entry.isDirectory()) {
      await walkDirectory(context, path.join(/* turbopackIgnore: true */ context.root, entryRelative), entryRelative, files);
    } else if (entry.isFile()) {
      files.add(entryRelative);
    }
  }
}

async function validateManifestFiles(context: BackupContext, manifest: BackupManifest): Promise<void> {
  const expectedPaths = ["project.json"];

  for (const moduleName of manifest.modules) {
    if (moduleName === "project") {
      continue;
    }

    if (!MODULE_DIRECTORIES.includes(moduleName)) {
      addIssue(context, "warning", "manifest.module_unknown", `Manifest lists an unknown module: ${moduleName}.`, "manifest.json");
      continue;
    }

    expectedPaths.push(moduleName);
  }

  await Promise.all(
    expectedPaths.map(async (relativePath) => {
      try {
        await access(path.join(/* turbopackIgnore: true */ context.root, relativePath));
      } catch {
        addIssue(context, "error", "backup.path_missing", `Expected backup path is missing: ${relativePath}`, relativePath);
      }
    }),
  );

  // Un módulo presente en disco pero ausente de manifest.modules es una señal
  // de manipulación (manifest.modules es input del atacante). La validación de
  // ese módulo se ejecuta de todos modos porque se deriva del disco.
  for (const moduleName of MODULE_DIRECTORIES) {
    if (manifest.modules.includes(moduleName)) {
      continue;
    }
    if (await directoryExists(path.join(/* turbopackIgnore: true */ context.root, moduleName))) {
      addIssue(
        context,
        "warning",
        "manifest.module_not_declared",
        `Directory ${moduleName}/ exists on disk but is not declared in manifest.modules.`,
        "manifest.json",
      );
    }
  }
}

/**
 * Verifica los checksums en ambas direcciones (C4b):
 * - manifest → disco: cada entrada de `manifest.checksums` debe existir en disco
 *   y coincidir, y su ruta debe resolverse dentro del root.
 * - disco → manifest: todo archivo del backup (salvo `manifest.json`) debe estar
 *   cubierto por `manifest.checksums`.
 * - `checksums: {}` es error (apagaba toda la verificación de integridad).
 */
async function validateChecksums(
  context: BackupContext,
  manifest: BackupManifest,
  diskFiles: ReadonlySet<string>,
): Promise<void> {
  const checksums = manifest.checksums;

  if (Object.keys(checksums).length === 0) {
    addIssue(context, "error", "checksums.empty", "manifest.checksums is empty; backup integrity cannot be verified.", "manifest.json");
  }

  const rootPrefix = `${context.root}${path.sep}`;

  for (const [relativePath, expectedChecksum] of Object.entries(checksums)) {
    const absolutePath = path.resolve(/* turbopackIgnore: true */ context.root, relativePath);
    if (!absolutePath.startsWith(rootPrefix)) {
      addIssue(context, "error", "checksum.path_escape", `Checksum entry escapes the backup root: ${relativePath}.`, relativePath);
      continue;
    }

    try {
      const actualChecksum = await sha256File(absolutePath);
      if (actualChecksum !== expectedChecksum) {
        addIssue(
          context,
          "error",
          "checksum.mismatch",
          `Checksum mismatch for ${relativePath}.`,
          relativePath,
        );
      }
    } catch (error) {
      addIssue(
        context,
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
        context,
        "error",
        "checksum.missing_entry",
        `File on disk is not covered by manifest.checksums: ${relativePath}.`,
        relativePath,
      );
    }
  }
}

async function validateAuth(context: BackupContext, counts: BackupCounts | undefined): Promise<void> {
  if (!(await directoryExists(path.join(/* turbopackIgnore: true */ context.root, "auth")))) {
    return;
  }

  const users = await readNdjsonStrict(context, "auth/users.ndjson");
  const teams = await readNdjsonStrict(context, "auth/teams.ndjson");
  const memberships = await readNdjsonStrict(context, "auth/memberships.ndjson");

  for (const user of users) {
    if (isObject(user) && typeof user.$id === "string") {
      context.userIds.add(user.$id);
    }
  }

  compareCount(context, "users", counts?.users, users.length, "auth/users.ndjson");
  compareCount(context, "teams", counts?.teams, teams.length, "auth/teams.ndjson");
  compareCount(context, "memberships", counts?.memberships, memberships.length, "auth/memberships.ndjson");
}

async function validateStorage(context: BackupContext, counts: BackupCounts | undefined): Promise<void> {
  if (!(await directoryExists(path.join(/* turbopackIgnore: true */ context.root, "storage")))) {
    return;
  }

  const buckets = await readJsonSafe(context, "storage/buckets.json");
  const bucketRows = Array.isArray(buckets) ? buckets : [];
  let fileCount = 0;

  for (const bucketRow of bucketRows) {
    if (!isObject(bucketRow) || !isObject(bucketRow.bucket) || typeof bucketRow.bucket.$id !== "string") {
      addIssue(context, "warning", "storage.bucket_shape", "Storage bucket entry has unexpected shape.", "storage/buckets.json");
      continue;
    }

    const bucketId = bucketRow.bucket.$id;
    if (!SAFE_RESOURCE_ID.test(bucketId)) {
      addIssue(context, "error", "storage.bucket_id_invalid", `Storage bucket $id is not a safe path segment: ${bucketId}.`, "storage/buckets.json");
      continue;
    }

    const filesPath = `storage/bucket_${bucketId}/files.ndjson`;
    const files = await readNdjsonStrict(context, filesPath);
    fileCount += files.length;

    validatePermissions(context, bucketRow.bucket.$permissions, `storage bucket ${bucketId}`, "storage/buckets.json");

    for (const file of files) {
      if (!isObject(file) || typeof file.$id !== "string") {
        addIssue(context, "warning", "storage.file_shape", "Storage file entry has unexpected shape.", filesPath);
        continue;
      }

      if (!SAFE_RESOURCE_ID.test(file.$id)) {
        addIssue(context, "error", "storage.file_id_invalid", `Storage file $id is not a safe path segment: ${file.$id}.`, filesPath);
        continue;
      }

      context.storageFileIds.add(file.$id);
      validatePermissions(context, file.$permissions, `storage file ${bucketId}/${file.$id}`, filesPath);

      const blobPath = typeof file.blobPath === "string" ? file.blobPath : `storage/bucket_${bucketId}/blobs/${file.$id}`;
      const blobAbsolutePath = path.resolve(/* turbopackIgnore: true */ context.root, blobPath);

      // Containment del blobPath: debe resolverse estrictamente dentro del root.
      if (!blobAbsolutePath.startsWith(`${context.root}${path.sep}`)) {
        addIssue(context, "error", "storage.blob_escape", `blobPath escapes the backup root: ${blobPath}.`, blobPath);
        continue;
      }

      let blobExists = true;
      try {
        await access(blobAbsolutePath);
      } catch {
        blobExists = false;
        addIssue(context, "error", "storage.blob_missing", `Missing storage blob ${bucketId}/${file.$id}.`, blobPath);
      }

      if (blobExists && typeof file.blobSha256 === "string") {
        try {
          const actualSha256 = await sha256File(blobAbsolutePath);
          if (actualSha256 !== file.blobSha256) {
            addIssue(context, "error", "storage.blob_checksum", `Blob checksum mismatch for ${bucketId}/${file.$id}.`, blobPath);
          }
        } catch {
          addIssue(context, "error", "storage.blob_checksum", `Failed to compute checksum for ${bucketId}/${file.$id}.`, blobPath);
        }
      }
    }
  }

  compareCount(context, "buckets", counts?.buckets, bucketRows.length, "storage/buckets.json");
  compareCount(context, "files", counts?.files, fileCount, "storage/buckets.json");
}

async function validateDatabases(context: BackupContext, counts: BackupCounts | undefined): Promise<void> {
  if (!(await directoryExists(path.join(/* turbopackIgnore: true */ context.root, "databases")))) {
    return;
  }

  const schema = await readJsonSafe(context, "databases/schema.json");
  const databases = isObject(schema) && Array.isArray(schema.databases) ? schema.databases : [];
  let collectionCount = 0;

  for (const databaseRow of databases) {
    if (!isObject(databaseRow) || !isObject(databaseRow.database) || typeof databaseRow.database.$id !== "string") {
      addIssue(context, "warning", "database.schema_shape", "Database schema entry has unexpected shape.", "databases/schema.json");
      continue;
    }

    const databaseId = databaseRow.database.$id;
    if (!SAFE_RESOURCE_ID.test(databaseId)) {
      addIssue(context, "error", "database.id_invalid", `Database $id is not a safe path segment: ${databaseId}.`, "databases/schema.json");
      continue;
    }

    context.databaseIds.add(databaseId);
    const collectionIds = new Set<string>();
    context.collectionIdsByDatabase.set(databaseId, collectionIds);
    const collections = Array.isArray(databaseRow.collections) ? databaseRow.collections : [];
    collectionCount += collections.length;

    for (const collectionRow of collections) {
      if (!isObject(collectionRow) || !isObject(collectionRow.collection) || typeof collectionRow.collection.$id !== "string") {
        addIssue(context, "warning", "database.collection_shape", "Collection schema entry has unexpected shape.", "databases/schema.json");
        continue;
      }

      const collectionId = collectionRow.collection.$id;
      if (!SAFE_RESOURCE_ID.test(collectionId)) {
        addIssue(context, "error", "database.id_invalid", `Collection $id is not a safe path segment: ${collectionId}.`, "databases/schema.json");
        continue;
      }

      collectionIds.add(collectionId);
      validatePermissions(context, collectionRow.collection.$permissions, `collection ${databaseId}/${collectionId}`, "databases/schema.json");

      const documentsPath = `databases/db_${databaseId}/collection_${collectionId}.ndjson`;
      const documents = await readNdjsonStrict(context, documentsPath);
      context.databaseDocumentCount += documents.length;

      for (const document of documents) {
        validateDocument(context, document, documentsPath);
      }
    }
  }

  compareCount(context, "databases", counts?.databases, databases.length, "databases/schema.json");
  compareCount(context, "collections", counts?.collections, collectionCount, "databases/schema.json");
  compareCount(context, "documents", counts?.documents, context.databaseDocumentCount, "databases/schema.json");
}

function validateDocument(context: BackupContext, document: unknown, sourcePath: string): void {
  if (!isObject(document)) {
    addIssue(context, "warning", "database.document_shape", "Document entry has unexpected shape.", sourcePath);
    return;
  }

  validatePermissions(context, document.$permissions, `document ${document.$id ?? "unknown"}`, sourcePath);

  for (const ref of findLikelyFileReferences(document, sourcePath)) {
    if (!context.storageFileIds.has(ref.fileId)) {
      addIssue(context, "warning", "reference.file_missing", `Possible file reference not found in Storage export: ${ref.fileId}.`, ref.path);
    }
  }
}

function validatePermissions(context: BackupContext, permissions: unknown, label: string, sourcePath: string): void {
  if (!Array.isArray(permissions)) {
    return;
  }

  for (const userId of extractUserIdsFromPermissions(permissions)) {
    if (!context.userIds.has(userId)) {
      addIssue(context, "warning", "reference.user_missing", `${label} references missing Auth user ${userId}.`, sourcePath);
    }
  }
}

function validateRestoreOrder(context: BackupContext, manifest: BackupManifest): void {
  const requiredOrder: BackupModule[] = ["auth", "databases", "storage"];
  const actual = manifest.restoreOrder;

  for (const moduleName of requiredOrder) {
    if (!actual.includes(moduleName)) {
      addIssue(context, "warning", "restore_order.missing_module", `Restore order is missing ${moduleName}.`, "manifest.json");
    }
  }

  const authIndex = actual.indexOf("auth");
  const databaseIndex = actual.indexOf("databases");
  const storageIndex = actual.indexOf("storage");

  if (authIndex === -1) {
    addIssue(context, "error", "restore_order.missing_auth", "Auth is missing from restore order.", "manifest.json");
  } else {
    if (databaseIndex !== -1 && authIndex > databaseIndex) {
      addIssue(context, "error", "restore_order.auth_before_databases", "Auth must be restored before Databases.", "manifest.json");
    }
    if (storageIndex !== -1 && authIndex > storageIndex) {
      addIssue(context, "error", "restore_order.auth_before_storage", "Auth must be restored before Storage.", "manifest.json");
    }
  }
}

function validateModuleStatus(context: BackupContext, manifest: BackupManifest): void {
  if (manifest.moduleStatus === undefined) {
    addIssue(context, "warning", "module_status.missing", "Manifest does not include moduleStatus.", "manifest.json");
    return;
  }

  for (const [moduleName, status] of Object.entries(manifest.moduleStatus)) {
    if (status === "failed") {
      addIssue(context, "error", "module_status.failed", `Module ${moduleName} failed during export.`, "manifest.json");
    }

    if (status === "partial") {
      addIssue(context, "warning", "module_status.partial", `Module ${moduleName} exported partially.`, "manifest.json");
    }
  }
}

// Recorrido DFS de un objeto JSON arbitrario para detectar referencias
// a archivos de Storage. La idea es que los documentos de Appwrite
// pueden tener campos como "photo", "avatar", "fileId" que contienen
// IDs de archivos almacenados en Storage. Este visitor recorre arrays
// y objetos anidados, y cuando encuentra una clave que parece una
// referencia a archivo (según isLikelyFileReferenceKey), extrae el ID.
// Si la clave no es candidata, sigue recursivamente hacia adentro.
function visitLikelyFileReferences(value: unknown, currentPath: string, refs: Array<{ path: string; fileId: string }>): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => visitLikelyFileReferences(item, `${currentPath}[${index}]`, refs));
    return;
  }

  if (!isObject(value)) {
    return;
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    const nestedPath = `${currentPath}.${key}`;

    // Si la clave parece una referencia a archivo, extraemos los IDs
    // en lugar de seguir recursivamente (podría causar falsos positivos).
    if (isLikelyFileReferenceKey(key)) {
      for (const fileId of normalizeFileReferenceValues(nestedValue)) {
        refs.push({ path: nestedPath, fileId });
      }
      continue;
    }

    visitLikelyFileReferences(nestedValue, nestedPath, refs);
  }
}

function normalizeFileReferenceValues(value: unknown): string[] {
  if (typeof value === "string" && isLikelyAppwriteId(value)) {
    return [value];
  }

  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string" && isLikelyAppwriteId(item));
  }

  return [];
}

function isLikelyFileReferenceKey(key: string): boolean {
  return /^(photo|avatar|fileId|fileIds|image|imageId|imageIds|imageUrl|imageUrls|attachment|attachments)$/i.test(key);
}

function isLikelyAppwriteId(value: string): boolean {
  return /^[A-Za-z0-9._-]{8,64}$/.test(value) && !value.startsWith("http");
}

async function readJsonSafe(context: BackupContext, relativePath: string): Promise<unknown> {
  try {
    return await readJson(path.join(/* turbopackIgnore: true */ context.root, relativePath));
  } catch (error) {
    addIssue(context, "error", "json.read_failed", error instanceof Error ? error.message : `Failed to read ${relativePath}.`, relativePath);
    return null;
  }
}

/**
 * Lee un archivo NDJSON reportando un error por archivo si contiene líneas
 * inválidas (C4b: antes se saltaban en silencio). El parseo continúa con las
 * líneas válidas para poder contar el resto del contenido.
 */
async function readNdjsonStrict(context: BackupContext, relativePath: string): Promise<unknown[]> {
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
        context,
        "error",
        "ndjson.invalid_lines",
        `${relativePath} contains ${invalidLines} invalid NDJSON line(s) (first at line ${firstInvalidLine}).`,
        relativePath,
      );
    }

    return results;
  } catch (error) {
    addIssue(context, "error", "ndjson.read_failed", error instanceof Error ? error.message : `Failed to read ${relativePath}.`, relativePath);
    return [];
  }
}

async function readJson(filePath: string): Promise<unknown> {
  const content = await readFile(filePath, "utf8");
  return JSON.parse(content) as unknown;
}

async function directoryExists(target: string): Promise<boolean> {
  try {
    const stats = await stat(target);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Compara un conteo declarado en el manifest contra lo encontrado en disco.
 * Un conteo ausente es un warning fuerte (ya no apaga la comparación en silencio).
 */
function compareCount(
  context: BackupContext,
  label: string,
  expected: number | undefined,
  actual: number,
  sourcePath: string,
): void {
  if (expected === undefined) {
    addIssue(context, "warning", "count.missing", `Manifest does not declare a count for ${label}; found ${actual} on disk.`, sourcePath);
    return;
  }

  if (expected !== actual) {
    addIssue(context, "error", "count.mismatch", `Count mismatch for ${label}: expected ${expected}, found ${actual}.`, sourcePath);
  }
}

function addIssue(
  context: BackupContext,
  severity: ValidationSeverity,
  code: string,
  message: string,
  issuePath?: string,
): void {
  const issue: ValidationIssue = { severity, code, message };
  if (issuePath !== undefined) {
    issue.path = issuePath;
  }
  context.issues.push(issue);
}

function isManifest(value: unknown): value is BackupManifest {
  return (
    isObject(value) &&
    typeof value.formatVersion === "string" &&
    typeof value.exportedAt === "string" &&
    typeof value.endpoint === "string" &&
    typeof value.projectId === "string" &&
    (value.projectName === undefined || typeof value.projectName === "string") &&
    Array.isArray(value.modules) &&
    isObject(value.counts) &&
    Array.isArray(value.restoreOrder) &&
    Array.isArray(value.warnings) &&
    isObject(value.checksums)
  );
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null;
}