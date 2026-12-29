import path from "node:path";
import type { Compression } from "node-appwrite";
import { z } from "zod";

import type { AppwriteServices } from "../../appwrite/client";
import { logger } from "../../utils/logger";
import { isDuplicateError, isNotFoundError } from "../errors";
import type { IdRemapper } from "../id-remapper";
import { remapPermissionStrings } from "../id-remapper";
import { streamNdjsonLines } from "../ndjson";
import type { ImportModuleResult } from "./auth-importer";

/** IDs de Appwrite admitidos como segmento de ruta (misma regex que el export). */
const SAFE_RESOURCE_ID = /^[A-Za-z0-9._-]+$/;

/** Límite por defecto de tamaño de blob: 100 MB (configurable vía IMPORT_MAX_BLOB_BYTES). */
const DEFAULT_MAX_BLOB_BYTES = 100 * 1024 * 1024;

/** Esquema Zod de `storage/buckets.json` (el backup es entrada no confiable). */
const bucketsSchema = z.array(
  z.looseObject({
    bucket: z.looseObject({
      $id: z.string().min(1),
      name: z.string().optional(),
      $permissions: z.array(z.string()).optional(),
      fileSecurity: z.boolean().optional(),
      maximumFileSize: z.number().int().positive().optional(),
      allowedFileExtensions: z.array(z.string()).optional(),
      compression: z.string().optional(),
      encryption: z.boolean().optional(),
      antivirus: z.boolean().optional(),
    }),
  }),
);

/** Esquema Zod de una línea de `storage/bucket_<id>/files.ndjson`. */
const fileLineSchema = z.looseObject({
  $id: z.string().min(1),
  name: z.string().optional(),
  blobPath: z.string().optional(),
  mimeType: z.string().optional(),
  $permissions: z.array(z.string()).optional(),
});

type FileLine = z.infer<typeof fileLineSchema>;

/** Resultado de resolver y verificar la seguridad de un blob del backup. */
type SafeBlobPath = { ok: true; absolute: string } | { ok: false; reason: string };

/**
 * Lee el límite máximo de tamaño de blob desde el entorno.
 *
 * @returns Tamaño máximo en bytes (default 100 MB si el env no es un entero positivo).
 */
function resolveMaxBlobBytes(): number {
  const raw = process.env.IMPORT_MAX_BLOB_BYTES;
  if (raw === undefined || raw.length === 0) return DEFAULT_MAX_BLOB_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_BLOB_BYTES;
}

/**
 * Resuelve un `blobPath` del backup y verifica que sea seguro de leer (C3).
 *
 * Controles aplicados, en orden:
 * 1. El camino resuelto debe estar estrictamente dentro del backup root, con
 *    separador de ruta (`${root}${path.sep}`) — un directorio hermano como
 *    `<root>SIBLE` no pasa.
 * 2. El blob no puede ser un symlink (`lstat`).
 * 3. La ruta resuelta con `realpath` debe seguir dentro del backup root
 *    (rechaza directorios padre symlinkeados que escapen del root).
 *
 * @param backupRoot - Ruta raíz del backup.
 * @param blobPath - Valor `blobPath` crudo leído del backup (no confiable).
 * @returns La ruta absoluta segura, o el motivo por el que se rechazó.
 */
async function resolveSafeBlobPath(backupRoot: string, blobPath: string): Promise<SafeBlobPath> {
  const { lstat, realpath } = await import("node:fs/promises");

  const root = path.resolve(backupRoot);
  const resolved = path.resolve(root, blobPath);

  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    return { ok: false, reason: `path traversal attempt blocked: ${blobPath}` };
  }

  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch {
    return { ok: false, reason: `backup root unreadable: ${blobPath}` };
  }

  let blobStats;
  try {
    blobStats = await lstat(resolved);
  } catch {
    return { ok: false, reason: `blob not found: ${blobPath}` };
  }
  if (blobStats.isSymbolicLink()) {
    return { ok: false, reason: `symlink blob rejected: ${blobPath}` };
  }

  let realBlob: string;
  try {
    realBlob = await realpath(resolved);
  } catch {
    return { ok: false, reason: `blob unreadable: ${blobPath}` };
  }
  if (!realBlob.startsWith(`${rootReal}${path.sep}`)) {
    return { ok: false, reason: `symlinked path escapes the backup root: ${blobPath}` };
  }

  return { ok: true, absolute: resolved };
}

/**
 * Parsea y valida una línea NDJSON con su esquema Zod.
 *
 * @param line - Línea NDJSON cruda.
 * @returns El dato validado, o `null` si la línea no es JSON válido o no pasa el esquema.
 */
function parseLine(line: string): FileLine | null {
  try {
    const json: unknown = JSON.parse(line) as unknown;
    const parsed = fileLineSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Importa buckets y archivos de storage desde un backup.
 *
 * Lee `storage/buckets.json` para crear cada bucket en el proyecto destino.
 * Para cada bucket, recorre `bucket_<id>/files.ndjson` en streaming y sube
 * cada archivo referenciado.
 *
 * **Comportamiento clave:**
 * - Saltas buckets/archivos que ya existen (detección vía `code === 409`, M4).
 * - Protege contra lectura/exfiltración de archivos arbitrarios (C3): el
 *   `blobPath` debe resolverse estrictamente dentro del backup root (con
 *   separador), se rechazan symlinks (blob y directorios padre vía realpath)
 *   y se aplica un límite de tamaño por blob (default 100 MB, env
 *   `IMPORT_MAX_BLOB_BYTES`).
 * - Valida `bucket.$id` y `file.$id` con `/^[A-Za-z0-9._-]+$/` antes de
 *   interpolarlos en rutas.
 * - Remapea permisos de usuario/equipo en archivos usando el `IdRemapper`.
 * - Los archivos se mapean con tipo `"file"` (antes se mapeaban como
 *   `"bucket"`, lo que contaminaba los mapeos).
 * - Las líneas NDJSON inválidas se reportan como error del archivo.
 *
 * @param services - Cliente de Appwrite con servicios de storage.
 * @param backupRoot - Ruta raíz del backup en disco.
 * @param remapper - Instancia de IdRemapper para traducir IDs entre proyectos.
 * @returns Resultado del módulo con conteo de creados, omitidos y errores.
 *   Estado `"failed"` si la lectura/validación de `buckets.json` falla;
 *   `"partial"` si hubo errores parciales en buckets o archivos.
 */
export async function importStorage(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
): Promise<ImportModuleResult> {
  const result: ImportModuleResult = { module: "storage", status: "complete", created: 0, skipped: 0, errors: [] };

  try {
    const { readFile, stat } = await import("node:fs/promises");

    const bucketsJsonPath = path.join(backupRoot, "storage", "buckets.json");
    let rawBuckets: string;
    try {
      rawBuckets = await readFile(bucketsJsonPath, "utf8");
    } catch (error) {
      if (isNotFoundError(error)) {
        // This backup has no storage module.
        return result;
      }
      throw error;
    }

    let bucketsJson: unknown;
    try {
      bucketsJson = JSON.parse(rawBuckets) as unknown;
    } catch {
      result.errors.push("storage/buckets.json is not valid JSON.");
      result.status = "failed";
      return result;
    }

    const parsedBuckets = bucketsSchema.safeParse(bucketsJson);
    if (!parsedBuckets.success) {
      result.errors.push(`storage/buckets.json failed validation (${parsedBuckets.error.issues.length} issue(s)).`);
      result.status = "failed";
      return result;
    }

    const maxBlobBytes = resolveMaxBlobBytes();

    for (const { bucket } of parsedBuckets.data) {
      const sourceId = bucket.$id;

      if (!SAFE_RESOURCE_ID.test(sourceId)) {
        result.errors.push(`Bucket ${sourceId}: bucket $id is not a safe path segment.`);
        result.status = "partial";
        continue;
      }

      const name = bucket.name ?? sourceId;
      const destId = remapper.getDestination("bucket", sourceId) ?? sourceId;

      try {
        const existing = await services.storage.getBucket({ bucketId: destId });
        remapper.addMapping("bucket", sourceId, String(existing.$id));
        result.skipped += 1;
      } catch {
        try {
          const created = await services.storage.createBucket({
            bucketId: destId,
            name: name,
            permissions: bucket.$permissions ?? [],
            fileSecurity: bucket.fileSecurity ?? false,
            maximumFileSize: bucket.maximumFileSize ?? 30000000,
            allowedFileExtensions: bucket.allowedFileExtensions ?? [],
            compression: (bucket.compression ?? "none") as Compression,
            encryption: bucket.encryption ?? false,
            antivirus: bucket.antivirus ?? false,
          });
          remapper.addMapping("bucket", sourceId, String(created.$id));
          result.created += 1;
        } catch (error) {
          if (isDuplicateError(error)) {
            result.skipped += 1;
            remapper.addMapping("bucket", sourceId, destId);
          } else {
            const msg = error instanceof Error ? error.message : "Unknown error";
            result.errors.push(`Bucket ${sourceId}: ${msg}`);
            result.status = "partial";
            continue;
          }
        }
      }

      const bucketDir = path.join(backupRoot, "storage", `bucket_${sourceId}`);
      const filesNdjsonPath = path.join(bucketDir, "files.ndjson");
      let invalidLines = 0;

      try {
        for await (const line of streamNdjsonLines(filesNdjsonPath)) {
          const fileMeta = parseLine(line);
          if (fileMeta === null) {
            invalidLines += 1;
            continue;
          }

          const sourceFileId = fileMeta.$id;
          if (!SAFE_RESOURCE_ID.test(sourceFileId)) {
            result.errors.push(`File ${sourceFileId}: file $id is not a safe path segment.`);
            result.status = "partial";
            continue;
          }

          const blobPath = fileMeta.blobPath;
          if (blobPath === undefined || blobPath.length === 0) {
            result.skipped += 1;
            continue;
          }

          const safeBlob = await resolveSafeBlobPath(backupRoot, blobPath);
          if (!safeBlob.ok) {
            logger.warn({ file: sourceFileId, reason: safeBlob.reason }, "Blob rejected during storage import");
            result.errors.push(`Blob ${sourceFileId}: ${safeBlob.reason}`);
            result.status = "partial";
            continue;
          }

          let blobStats;
          try {
            blobStats = await stat(safeBlob.absolute);
          } catch {
            result.errors.push(`Blob not found: ${sourceFileId}`);
            result.status = "partial";
            continue;
          }

          if (blobStats.size > maxBlobBytes) {
            result.errors.push(`Blob ${sourceFileId}: exceeds size limit of ${maxBlobBytes} bytes.`);
            result.status = "partial";
            continue;
          }

          let fileBuffer: Buffer;
          try {
            fileBuffer = await readFile(safeBlob.absolute);
          } catch {
            result.errors.push(`Blob not found: ${sourceFileId}`);
            result.status = "partial";
            continue;
          }

          const mimeType = fileMeta.mimeType ?? "application/octet-stream";
          const file = new File([new Uint8Array(fileBuffer)], fileMeta.name ?? sourceFileId, { type: mimeType });

          try {
            const created = await services.storage.createFile({
              bucketId: destId,
              fileId: sourceFileId,
              file: file,
              ...(fileMeta.$permissions !== undefined
                ? { permissions: remapPermissionStrings(fileMeta.$permissions, remapper) }
                : {}),
            });
            remapper.addMapping("file", sourceFileId, String(created.$id));
            result.created += 1;
          } catch (error) {
            if (isDuplicateError(error)) {
              result.skipped += 1;
            } else {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`File ${sourceFileId}: ${msg}`);
              result.status = "partial";
            }
          }
        }
      } catch (error) {
        if (!isNotFoundError(error)) {
          const msg = error instanceof Error ? error.message : "Unknown error";
          result.errors.push(`Failed to read storage/bucket_${sourceId}/files.ndjson: ${msg}`);
          result.status = "partial";
        }
      }

      if (invalidLines > 0) {
        result.errors.push(`storage/bucket_${sourceId}/files.ndjson: ${invalidLines} línea(s) NDJSON inválida(s).`);
        result.status = "partial";
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Storage import failed: ${msg}`);
    result.status = "failed";
  }

  return result;
}