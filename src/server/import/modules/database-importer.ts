import path from "node:path";
import { z } from "zod";
import type { AppwriteServices } from "../../appwrite/client";
import { logger } from "../../utils/logger";
import { isDuplicateError, isNotFoundError } from "../errors";
import type { IdRemapper } from "../id-remapper";
import { remapPermissionStrings } from "../id-remapper";
import { streamNdjsonLines } from "../ndjson";
import { listAll } from "../../utils/pagination";
import type { ImportModuleResult } from "./auth-importer";
import { restoreSchema } from "./schema-restorer";

/**
 * Esquema Zod de `databases/schema.json` (el backup es entrada no confiable).
 * Solo se declaran los campos que consume el importador de bases de datos;
 * atributos e índices los valida y consume `schema-restorer`.
 */
const schemaFileSchema = z.object({
  databases: z.array(
    z.looseObject({
      database: z.looseObject({
        $id: z.string().min(1),
        name: z.string().optional(),
      }),
      collections: z.array(
        z.looseObject({
          collection: z.looseObject({
            $id: z.string().min(1),
            name: z.string().optional(),
            $permissions: z.array(z.string()).optional(),
            documentSecurity: z.boolean().optional(),
          }),
        }),
      ),
    }),
  ),
});

type SchemaDatabase = z.infer<typeof schemaFileSchema>["databases"][number];

/** Esquema Zod de una línea de documentos NDJSON (campos críticos que se consumen). */
const documentLineSchema = z.looseObject({
  $id: z.string().min(1),
  $permissions: z.array(z.string()).optional(),
});

/**
 * Parsea y valida una línea de documento con su esquema Zod.
 *
 * @param line - Línea NDJSON cruda.
 * @returns El dato validado, o `null` si la línea no es JSON válido o no pasa el esquema.
 */
function parseDocumentLine(line: string): z.infer<typeof documentLineSchema> | null {
  try {
    const json: unknown = JSON.parse(line) as unknown;
    const parsed = documentLineSchema.safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Construye un índice (Map) de bases de datos a partir del archivo schema.json.
 *
 * Lee y valida el JSON del esquema con Zod, extrae cada base de datos y la
 * indexa por su `$id`. Si el archivo no existe, no es JSON válido o no pasa la
 * validación, registra un warning y devuelve un Map vacío (los nombres de bases
 * y colecciones caerán en sus IDs) sin lanzar excepciones.
 *
 * @param schemaPath - Ruta completa al archivo `schema.json` del backup.
 * @returns Promise que se resuelve con un Map donde la clave es el `$id` de la
 *   base de datos y el valor es el objeto de base de datos validado.
 */
async function buildSchemaIndex(schemaPath: string): Promise<Map<string, SchemaDatabase>> {
  const map = new Map<string, SchemaDatabase>();

  let raw: string;
  try {
    const { readFile } = await import("node:fs/promises");
    raw = await readFile(schemaPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      logger.warn({ schemaPath }, "No schema.json found; database and collection names will fall back to IDs");
    } else {
      logger.warn(
        { schemaPath, error: error instanceof Error ? error.message : String(error) },
        "schema.json could not be read; continuing without schema",
      );
    }
    return map;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch {
    logger.warn({ schemaPath }, "schema.json is not valid JSON; continuing without schema");
    return map;
  }

  const parsed = schemaFileSchema.safeParse(json);
  if (!parsed.success) {
    logger.warn(
      { schemaPath, issueCount: parsed.error.issues.length },
      "schema.json failed Zod validation; continuing without schema",
    );
    return map;
  }

  for (const db of parsed.data.databases) {
    map.set(db.database.$id, db);
  }
  return map;
}

function buildCollectionIndex(schemaDb: SchemaDatabase | undefined): Map<string, SchemaDatabase["collections"][number]> {
  const map = new Map<string, SchemaDatabase["collections"][number]>();
  if (!schemaDb) return map;
  for (const coll of schemaDb.collections) {
    map.set(coll.collection.$id, coll);
  }
  return map;
}

/**
 * Importa todas las bases de datos, colecciones y documentos desde un backup.
 *
 * Ejecuta tres fases (A9):
 * 1. Crea/mapea bases de datos y colecciones (recorriendo `databases/db_*`).
 * 2. Restaura el schema completo (atributos e índices) UNA SOLA VEZ con
 *    `restoreSchema`, fuera del bucle de directorios.
 * 3. Importa los documentos colección por colección, remapeando y restaurando
 *    sus `$permissions` (M5).
 *
 * La detección de duplicados se hace vía `AppwriteException.code === 409` (M4).
 * Los documentos NDJSON se leen en streaming y sus líneas se validan con Zod;
 * las líneas inválidas se reportan como error.
 *
 * @param services - Cliente de Appwrite con los servicios disponibles (databases, etc.).
 * @param backupRoot - Ruta raíz del directorio de backup.
 * @param remapper - Instancia de IdRemapper para traducir IDs originales a IDs destino.
 * @returns Un {@link ImportModuleResult} con el resumen de la importación (creados, omitidos, errores).
 */
export async function importDatabases(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
): Promise<ImportModuleResult> {
  const result: ImportModuleResult = { module: "databases", status: "complete", created: 0, skipped: 0, errors: [] };

  try {
    const { readdir, stat } = await import("node:fs/promises");

    const databasesDir = path.join(backupRoot, "databases");
    let entries: string[];
    try {
      entries = await readdir(databasesDir);
    } catch {
      logger.warn("No databases/ directory found, skipping databases import");
      return result;
    }

    const dbDirs = entries.filter((e) => e.startsWith("db_"));
    logger.info({ dbCount: dbDirs.length, dbDirs }, "Found database directories");

    const schemaIndex = await buildSchemaIndex(path.join(databasesDir, "schema.json"));

    // ---- Fase 1: bases de datos y colecciones ----
    for (const dbDir of dbDirs) {
      const dbId = dbDir.replace("db_", "");
      const destDbId = remapper.getDestination("database", dbId) ?? dbId;
      logger.info({ dbId, destDbId }, "Processing database");

      const schemaDb = schemaIndex.get(dbId);

      try {
        const existing = await services.databases.get({ databaseId: destDbId });
        remapper.addMapping("database", dbId, String(existing.$id));
        logger.info({ dbId, existingDbId: existing.$id }, "Database already exists, mapped");
      } catch {
        const dbName = schemaDb?.database.name ?? dbId;
        try {
          const created = await services.databases.create({
            databaseId: destDbId,
            name: dbName,
          });
          remapper.addMapping("database", dbId, String(created.$id));
          result.created += 1;
          logger.info({ dbId, createdDbId: created.$id }, "Created database");
        } catch (error) {
          if (isDuplicateError(error)) {
            // Carrera: la base de datos se creó entre el get y el create.
            try {
              const existing = await services.databases.get({ databaseId: destDbId });
              remapper.addMapping("database", dbId, String(existing.$id));
              result.skipped += 1;
            } catch {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`Database ${dbId}: ${msg}`);
              result.status = "partial";
              logger.error({ dbId, error: msg }, "Failed to create database");
              continue;
            }
          } else {
            const msg = error instanceof Error ? error.message : "Unknown error";
            result.errors.push(`Database ${dbId}: ${msg}`);
            result.status = "partial";
            logger.error({ dbId, error: msg }, "Failed to create database");
            continue;
          }
        }
      }

      const dbDirPath = path.join(databasesDir, dbDir);
      let dirEntries: string[];
      try {
        dirEntries = await readdir(dbDirPath);
      } catch {
        continue;
      }

      const collSchemaIndex = buildCollectionIndex(schemaDb);

      const allCollIds = new Set<string>();
      for (const f of dirEntries) {
        if (f.startsWith("collection_") && f.endsWith(".ndjson")) {
          allCollIds.add(f.replace("collection_", "").replace(".ndjson", ""));
        }
      }
      for (const d of dirEntries) {
        if (d.startsWith("coll_")) {
          allCollIds.add(d.replace("coll_", ""));
        }
      }

      logger.info({ dbId, collCount: allCollIds.size, collIds: [...allCollIds] }, "Found collections");

      for (const collId of allCollIds) {
        const destCollId = remapper.getDestination("collection", collId) ?? collId;
        const collSchema = collSchemaIndex.get(collId);

        try {
          const existing = await services.databases.getCollection({ databaseId: destDbId, collectionId: destCollId });
          remapper.addMapping("collection", collId, String(existing.$id));
          logger.info({ dbId, collId, existingCollId: existing.$id }, "Collection already exists, mapped");
        } catch {
          const collName = collSchema?.collection.name ?? collId;
          try {
            const created = await services.databases.createCollection({
              databaseId: destDbId,
              collectionId: destCollId,
              name: collName,
              permissions: collSchema?.collection.$permissions ?? [],
              // M5: documentSecurity se restaura tal cual vino el schema.
              ...(collSchema?.collection.documentSecurity !== undefined
                ? { documentSecurity: collSchema.collection.documentSecurity }
                : {}),
            });
            remapper.addMapping("collection", collId, String(created.$id));
            result.created += 1;
            logger.info({ dbId, collId, createdCollId: created.$id }, "Created collection");
          } catch (error) {
            if (isDuplicateError(error)) {
              result.skipped += 1;
              remapper.addMapping("collection", collId, destCollId);
            } else {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`Collection ${dbId}/${collId}: ${msg}`);
              result.status = "partial";
              logger.error({ dbId, collId, error: msg }, "Failed to create collection");
              continue;
            }
          }
        }
      }
    }

    // ---- Fase 2: schema completo, UNA sola vez (A9) ----
    logger.info({ dbDirCount: dbDirs.length }, "Restoring schema (attributes/indexes) before documents");
    const schemaResult = await restoreSchema(services, backupRoot, remapper);
    result.created += schemaResult.created;
    result.skipped += schemaResult.skipped;
    result.errors.push(...schemaResult.errors);
    if (schemaResult.status === "failed") {
      result.status = "failed";
    } else if (schemaResult.status === "partial" && result.status !== "failed") {
      result.status = "partial";
    }

    // ---- Fase 3: documentos ----
    for (const dbDir of dbDirs) {
      const dbId = dbDir.replace("db_", "");
      const destDbId = remapper.getDestination("database", dbId) ?? dbId;
      const dbDirPath = path.join(databasesDir, dbDir);
      let dirEntries: string[];
      try {
        dirEntries = await readdir(dbDirPath);
      } catch {
        continue;
      }

      const collIds = new Set<string>();
      for (const f of dirEntries) {
        if (f.startsWith("collection_") && f.endsWith(".ndjson")) {
          collIds.add(f.replace("collection_", "").replace(".ndjson", ""));
        }
      }
      for (const d of dirEntries) {
        if (d.startsWith("coll_")) {
          collIds.add(d.replace("coll_", ""));
        }
      }

      for (const collId of collIds) {
        const destCollId = remapper.getDestination("collection", collId) ?? collId;

        // Red de seguridad: conocer los atributos reales del destino permite filtrar
        // campos que Appwrite rechazaría con "Unknown attribute" (p.ej. si la Fase 2
        // no pudo crear algún atributo). null = no se pudo listar → no se filtra.
        let destAttributeKeys: Set<string> | null = null;
        try {
          const attrs = await listAll("attributes", (queries) =>
            services.databases.listAttributes(destDbId, destCollId, queries),
          );
          destAttributeKeys = new Set(attrs.rows.map((attr) => attr.key));
        } catch (error) {
          logger.warn(
            { destDbId, destCollId, error: error instanceof Error ? error.message : String(error) },
            "Could not list destination attributes; document fields will not be filtered",
          );
        }

        let docsPath = path.join(dbDirPath, `collection_${collId}.ndjson`);
        let isOldFormat = false;
        try {
          await stat(docsPath);
        } catch {
          docsPath = path.join(dbDirPath, `coll_${collId}`, "documents.ndjson");
          isOldFormat = true;
        }

        let importedCount = 0;
        let invalidLines = 0;
        let filteredOccurrences = 0;

        try {
          for await (const line of streamNdjsonLines(docsPath)) {
            const doc = parseDocumentLine(line);
            if (doc === null) {
              invalidLines += 1;
              continue;
            }

            const sourceDocId = doc.$id;

            try {
              await services.databases.getDocument({
                databaseId: destDbId,
                collectionId: destCollId,
                documentId: sourceDocId,
              });
              result.skipped += 1;
              continue;
            } catch {
              // Document does not exist in target — create it below.
            }

            // Se descartan los campos de sistema no restaurables; $permissions
            // se extrae para remapearla y pasarla explícitamente (M5).
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { $id: _docId, $collectionId: _cid, $databaseId: _did, $createdAt: _ca, $updatedAt: _ua, $permissions, ...rawData } = doc;

            // cleanData solo puede contener atributos usuario: todo campo con
            // prefijo "$" es de sistema ($sequence, $text, etc.) y Appwrite lo
            // rechaza al crear documentos; además se filtra contra los atributos
            // reales del destino cuando están disponibles (ver preflight arriba).
            const cleanData: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(rawData)) {
              if (v === null || v === undefined) continue;
              if (k.startsWith("$")) continue;
              if (destAttributeKeys !== null && !destAttributeKeys.has(k)) {
                filteredOccurrences += 1;
                continue;
              }
              cleanData[k] = v;
            }

            try {
              await services.databases.createDocument({
                databaseId: destDbId,
                collectionId: destCollId,
                documentId: sourceDocId,
                data: cleanData,
                ...($permissions !== undefined
                  ? { permissions: remapPermissionStrings($permissions, remapper) }
                  : {}),
              });
              remapper.addMapping("document", sourceDocId, sourceDocId);
              result.created += 1;
              importedCount++;
            } catch (error) {
              if (isDuplicateError(error)) {
                result.skipped += 1;
              } else {
                const msg = error instanceof Error ? error.message : "Unknown error";
                result.errors.push(`Document ${collId}/${sourceDocId}: ${msg}`);
                result.status = "partial";
                logger.error({ docId: sourceDocId, collId, error: msg, keys: Object.keys(rawData) }, "Failed to create document");
              }
            }
          }

          if (invalidLines > 0) {
            result.errors.push(`databases/${dbDir}/collection_${collId}: ${invalidLines} línea(s) NDJSON inválida(s).`);
            result.status = "partial";
          }

          if (filteredOccurrences > 0) {
            // Campos filtrados = datos que el destino no pudo aceptar: siempre
            // visible como error del módulo (status partial), nunca silencioso.
            const message = `Colección ${collId}: ${filteredOccurrences} campo(s) filtrados por no existir en el destino (schema incompleto).`;
            result.errors.push(message);
            result.status = "partial";
            logger.warn({ dbId, collId, filteredOccurrences }, "Unknown fields filtered from documents");
          }

          logger.info({ dbId, collId, imported: importedCount, filtered: filteredOccurrences, format: isOldFormat ? "old" : "new" }, "Collection import summary");
        } catch (error) {
          if (isNotFoundError(error)) {
            logger.warn({ dbId, collId, docsPath }, "No documents file found");
          } else {
            logger.warn(
              { dbId, collId, docsPath, error: error instanceof Error ? error.message : String(error) },
              "Failed reading documents file",
            );
          }
        }
      }
    }

    logger.info({ created: result.created, skipped: result.skipped, errorCount: result.errors.length, status: result.status }, "Database import complete");
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Database import failed: ${msg}`);
    result.status = "failed";
  }

  return result;
}