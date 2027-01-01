import { z } from "zod";
import { RelationshipType, RelationMutate, OrderBy, IndexType } from "node-appwrite";
import type { AppwriteServices } from "../../appwrite/client";
import { logger } from "../../utils/logger";
import { isDuplicateError, isNotFoundError } from "../errors";
import type { IdRemapper } from "../id-remapper";
import type { ImportModuleResult } from "./auth-importer";

/**
 * Appwrite serializa algunos campos numéricos como string en las respuestas de
 * listAttributes (p.ej. `min`/`max` de atributos integer con los límites int64
 * "-9223372036854775808"/"9223372036854775807"). Un backup real con esos
 * valores hacía fallar el parse estricto y se omitía el restore COMPLETO del
 * schema (causa raíz del incidente de notificaciones/payments: 0 atributos
 * restaurados y 3908 documentos rechazados). Se aceptan ambos formatos.
 */
const numericOrString = z.union([z.number(), z.string()]);

/** Convierte number|string a number finito; undefined si no es convertible. */
function toFiniteNumber(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Esquema Zod de un atributo exportado (el backup es entrada no confiable). */
const attributeSchema = z.looseObject({
  $id: z.string().optional(),
  key: z.string().min(1),
  type: z.string().min(1),
  required: z.boolean().optional(),
  // En Zod 4, z.unknown() marca la clave como requerida; .optional() la hace ausente-safe.
  default: z.unknown().optional(),
  array: z.boolean().optional(),
  size: numericOrString.optional(),
  elements: z.array(z.string()).optional(),
  min: numericOrString.optional(),
  max: numericOrString.optional(),
  encrypt: z.boolean().optional(),
  relatedCollectionId: z.string().optional(),
  twoWay: z.boolean().optional(),
  twoWayKey: z.string().optional(),
  onDelete: z.string().optional(),
  side: z.string().optional(),
});

/** Esquema Zod de un índice exportado. */
const indexSchema = z.looseObject({
  $id: z.string().optional(),
  key: z.string().min(1),
  type: z.string().min(1),
  attributes: z.array(z.string()),
  orders: z.array(z.string()).optional(),
  lengths: z.array(z.number().nullable()).optional(),
});

/** Esquema Zod de `databases/schema.json`. */
const schemaDataSchema = z.looseObject({
  exportedAt: z.string().optional(),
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
          }),
          attributes: z.array(attributeSchema),
          indexes: z.array(indexSchema),
        }),
      ),
    }),
  ),
});

type ExportedAttribute = z.infer<typeof attributeSchema>;
type ExportedIndex = z.infer<typeof indexSchema>;
type SchemaData = z.infer<typeof schemaDataSchema>;

const RELATIONSHIP_TYPES = ["oneToOne", "oneToMany", "manyToOne", "manyToMany"];

// Appwrite procesa la creación de atributos de forma asíncrona: la API responde
// de inmediato con status "processing", pero el atributo no está listo hasta
// que su status sea "available". El sondeo se hace EN PARALELO por atributo
// dentro de cada colección y con un presupuesto TOTAL acotado (60s por
// colección), para que un schema grande no multiplique las horas de importación.
const ATTRIBUTE_POLL_INTERVAL_MS = 1500;
const ATTRIBUTE_POLL_TIMEOUT_MS = 60_000;

/**
 * Restaura la estructura completa de esquemas (atributos e índices) desde el
 * archivo `databases/schema.json` generado por una exportación previa.
 *
 * Se invoca UNA SOLA VEZ por importación (fuera del bucle de directorios de
 * base de datos, A9). Las bases de datos del schema sin mapping confirmado en
 * el `IdRemapper` se saltean con un warning: sus colecciones pueden no existir
 * en el destino.
 *
 * @param services - Instancia de AppwriteServices con los clientes necesarios para operar sobre la base de datos.
 * @param backupRoot - Ruta al directorio raíz del backup que contiene el archivo databases/schema.json.
 * @param remapper - Instancia de IdRemapper para traducir los IDs originales a los nuevos destinos.
 * @returns Resultado del módulo de importación con el conteo de elementos creados, omitidos y errores encontrados.
 */
export async function restoreSchema(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
): Promise<ImportModuleResult> {
  const result: ImportModuleResult = { module: "databases", status: "complete", created: 0, skipped: 0, errors: [] };

  try {
    const { readFile } = await import("node:fs/promises");
    const path = await import("node:path");

    const schemaPath = path.join(backupRoot, "databases", "schema.json");
    let schemaData: SchemaData;
    try {
      const json: unknown = JSON.parse(await readFile(schemaPath, "utf8")) as unknown;
      const parsed = schemaDataSchema.safeParse(json);
      if (!parsed.success) {
        // Un schema.json ilegible NO puede ser un warning silencioso: sin schema,
        // TODOS los documentos fallarán después con "Unknown attribute". Se
        // reporta como error visible (UI + resultado del módulo) y status partial.
        const firstIssues = parsed.error.issues
          .slice(0, 5)
          .map((issue) => `[${issue.path.join(".")}] ${issue.message}`)
          .join("; ");
        const message = `schema.json failed validation (${parsed.error.issues.length} issue(s)): ${firstIssues}`;
        logger.error({ schemaPath, issueCount: parsed.error.issues.length }, "schema.json failed validation; schema restore SKIPPED — documents will fail");
        result.errors.push(`Schema restore omitted: ${message}`);
        result.status = "partial";
        return result;
      }
      schemaData = parsed.data;
    } catch (error) {
      if (isNotFoundError(error)) {
        logger.warn("No schema.json found, skipping schema restore");
      } else {
        logger.warn(
          { schemaPath, error: error instanceof Error ? error.message : String(error) },
          "schema.json could not be read or parsed; skipping schema restore",
        );
      }
      return result;
    }

    logger.info({ dbCount: schemaData.databases.length }, "Starting schema restore");

    for (const db of schemaData.databases) {
      const dbId = db.database.$id;
      const destDbId = remapper.getDestination("database", dbId);

      // A9: solo se restauran bases de datos cuyo mapping quedó confirmado
      // durante la fase de creación de bases/colecciones.
      if (destDbId === undefined) {
        logger.warn({ dbId }, "Database has no confirmed mapping; skipping schema restore for it");
        result.skipped += 1;
        continue;
      }

      logger.info({ dbId, destDbId, collCount: db.collections.length }, "Restoring schema for database");

      for (const coll of db.collections) {
        const collId = coll.collection.$id;
        const destCollId = remapper.getDestination("collection", collId) ?? collId;

        const nonRelationshipAttrs = coll.attributes.filter((a) => !RELATIONSHIP_TYPES.includes(a.type));
        const relationshipAttrs = coll.attributes.filter((a) => RELATIONSHIP_TYPES.includes(a.type));

        logger.info({ collId, destCollId, attrs: nonRelationshipAttrs.length, rels: relationshipAttrs.length, indexes: coll.indexes.length }, "Restoring collection schema");

        let collCreated = 0;
        let collExisting = 0;
        let collFailed = 0;

        for (const attr of nonRelationshipAttrs) {
          try {
            await createAttributeFromExport(services, destDbId, destCollId, attr);
            result.created += 1;
            collCreated += 1;
          } catch (error) {
            if (isDuplicateError(error)) {
              result.skipped += 1;
              collExisting += 1;
              logger.info({ collId, key: attr.key }, "Attribute already exists in target; skipped");
            } else {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`Attribute ${collId}/${attr.key}: ${msg}`);
              result.status = "partial";
              collFailed += 1;
              logger.error({ collId, key: attr.key, error: msg }, "Failed to create attribute");
            }
          }
        }

        for (const attr of relationshipAttrs) {
          try {
            await createAttributeFromExport(services, destDbId, destCollId, attr, remapper);
            result.created += 1;
            collCreated += 1;
          } catch (error) {
            if (isDuplicateError(error)) {
              result.skipped += 1;
              collExisting += 1;
              logger.info({ collId, key: attr.key }, "Relationship already exists in target; skipped");
            } else {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`Relationship ${collId}/${attr.key}: ${msg}`);
              result.status = "partial";
              collFailed += 1;
              logger.error({ collId, key: attr.key, error: msg }, "Failed to create relationship");
            }
          }
        }

        logger.info(
          { collId, destCollId, created: collCreated, existing: collExisting, failed: collFailed },
          "Collection schema summary",
        );

        if (nonRelationshipAttrs.length > 0) {
          await waitForAttributesAvailable(services, destDbId, destCollId, nonRelationshipAttrs.map((a) => a.key));
        }

        for (const idx of coll.indexes) {
          if (idx.key === "$id" || idx.key === "$sequence") continue;

          try {
            await createIndexFromExport(services, destDbId, destCollId, idx);
            result.created += 1;
          } catch (error) {
            if (isDuplicateError(error)) {
              result.skipped += 1;
            } else {
              const msg = error instanceof Error ? error.message : "Unknown error";
              result.errors.push(`Index ${collId}/${idx.key}: ${msg}`);
              result.status = "partial";
            }
          }
        }
      }
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Schema restore failed: ${msg}`);
    result.status = "failed";
    logger.error({ error: msg }, "Schema restore failed");
  }

  logger.info({ created: result.created, skipped: result.skipped, errorCount: result.errors.length, status: result.status }, "Schema restore complete");
  return result;
}

/**
 * Crea un atributo en una colección de Appwrite a partir de su representación exportada.
 *
 * Maneja los ~12 tipos de atributos soportados: boolean, datetime, email, enum,
 * float/double, integer, string, url y los 4 tipos de relación (oneToOne, oneToMany,
 * manyToOne, manyToMany). Para relaciones, traduce el `relatedCollectionId` original
 * al ID destino usando el `IdRemapper` proporcionado.
 *
 * Los valores por defecto solo se establecen si el atributo no es requerido y
 * el valor exportado no es null/undefined. Para enteros y floats, se validan
 * los rangos con `Number.isSafeInteger` y `Number.isFinite` respectivamente.
 *
 * @param services - Cliente de Appwrite con acceso al servicio `databases`.
 * @param databaseId - ID de la base de datos destino donde se creará el atributo.
 * @param collectionId - ID de la colección destino.
 * @param attr - Objeto del atributo exportado con su tipo, nombre, opciones y metadatos.
 * @param remapper - Instancia opcional de IdRemapper para resolver IDs de colecciones
 *   en relaciones. Si no se provee, se usan los IDs originales del export.
 * @returns Promise que se resuelve cuando el atributo ha sido creado en el servidor.
 * @throws Error si el tipo de atributo es desconocido (no está en el switch).
 * @throws Error si el atributo es una relación pero falta `relatedCollectionId`.
 */
async function createAttributeFromExport(
  services: AppwriteServices,
  databaseId: string,
  collectionId: string,
  attr: ExportedAttribute,
  remapper?: IdRemapper,
): Promise<void> {
  const key = attr.key;
  const required = attr.required ?? false;
  const array = attr.array ?? false;
  const hasDefault = attr.default !== undefined && attr.default !== null;
  const canSetDefault = !required && hasDefault;

  switch (attr.type) {
    case "boolean":
      await services.databases.createBooleanAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(canSetDefault ? { xdefault: Boolean(attr.default) } : {}),
        array,
      });
      break;

    case "datetime":
      await services.databases.createDatetimeAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(canSetDefault ? { xdefault: String(attr.default) } : {}),
        array,
      });
      break;

    case "email":
      await services.databases.createEmailAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(canSetDefault ? { xdefault: String(attr.default) } : {}),
        array,
      });
      break;

    case "enum":
      await services.databases.createEnumAttribute({
        databaseId,
        collectionId,
        key,
        elements: attr.elements ?? [],
        required,
        ...(canSetDefault ? { xdefault: String(attr.default) } : {}),
        array,
      });
      break;

    case "float":
    case "double": {
      const minVal = toFiniteNumber(attr.min);
      const maxVal = toFiniteNumber(attr.max);
      await services.databases.createFloatAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(minVal !== undefined && Number.isFinite(minVal) ? { min: minVal } : {}),
        ...(maxVal !== undefined && Number.isFinite(maxVal) ? { max: maxVal } : {}),
        ...(canSetDefault ? { xdefault: Number(attr.default) } : {}),
        array,
      });
      break;
    }

    case "integer": {
      // Los límites int64 ("-9223372036854775808"/"9223372036854775807") no son
      // safe integers ni aceptables como min/max explícitos: se omiten y Appwrite
      // aplica sus rangos por defecto (idénticos a los exportados).
      const minVal = toFiniteNumber(attr.min);
      const maxVal = toFiniteNumber(attr.max);
      await services.databases.createIntegerAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(minVal !== undefined && Number.isSafeInteger(minVal) ? { min: minVal } : {}),
        ...(maxVal !== undefined && Number.isSafeInteger(maxVal) ? { max: maxVal } : {}),
        ...(canSetDefault ? { xdefault: Number(attr.default) } : {}),
        array,
      });
      break;
    }

    case "string":
      await services.databases.createStringAttribute({
        databaseId,
        collectionId,
        key,
        size: toFiniteNumber(attr.size) ?? 256,
        required,
        ...(canSetDefault ? { xdefault: String(attr.default) } : {}),
        array,
        encrypt: attr.encrypt ?? false,
      });
      break;

    case "url":
      await services.databases.createUrlAttribute({
        databaseId,
        collectionId,
        key,
        required,
        ...(attr.default !== undefined ? { xdefault: String(attr.default) } : {}),
        array,
      });
      break;

    case "oneToOne":
    case "oneToMany":
    case "manyToOne":
    case "manyToMany": {
      if (!attr.relatedCollectionId) {
        throw new Error(`Relationship ${key} missing relatedCollectionId`);
      }

      const destRelatedId = remapper?.getDestination("collection", attr.relatedCollectionId) ?? attr.relatedCollectionId;

      const relType = attr.type === "oneToOne" ? RelationshipType.OneToOne
        : attr.type === "manyToOne" ? RelationshipType.ManyToOne
          : attr.type === "manyToMany" ? RelationshipType.ManyToMany
            : RelationshipType.OneToMany;

      const deleteAction = attr.onDelete === "restrict" ? RelationMutate.Restrict
        : attr.onDelete === "cascade" ? RelationMutate.Cascade
          : RelationMutate.SetNull;

      await services.databases.createRelationshipAttribute({
        databaseId,
        collectionId,
        relatedCollectionId: destRelatedId,
        type: relType,
        twoWay: attr.twoWay ?? false,
        key,
        ...(attr.twoWayKey !== undefined ? { twoWayKey: attr.twoWayKey } : {}),
        onDelete: deleteAction,
      });
      break;
    }

    default:
      throw new Error(`Unknown attribute type: ${attr.type}`);
  }
}

/**
 * Espera a que todos los atributos indicados estén en estado "available" en Appwrite.
 *
 * Appwrite procesa la creación de atributos de forma asíncrona: la API responde
 * inmediatamente con status "processing", pero el atributo no está realmente
 * listo hasta que su status cambie a "available". Esta función sondea TODOS los
 * atributos en paralelo (una llamada por atributo por ronda) con un presupuesto
 * de tiempo total acotado, en vez de sondeo secuencial por atributo (A9).
 *
 * Si un atributo no alcanza el estado "available" dentro del presupuesto, se
 * registra un warning en el logger pero no se lanza excepción (el proceso
 * continúa normalmente, y los atributos pendientes podrían fallar al crear
 * índices dependientes).
 *
 * @param services - Cliente de Appwrite con acceso al servicio `databases`.
 * @param databaseId - ID de la base de datos que contiene la colección.
 * @param collectionId - ID de la colección cuyos atributos se verifican.
 * @param attributeKeys - Arreglo de nombres de atributos a esperar.
 * @returns Promise que se resuelve cuando todos los atributos están disponibles
 *   o se agota el presupuesto de sondeo.
 */
async function waitForAttributesAvailable(
  services: AppwriteServices,
  databaseId: string,
  collectionId: string,
  attributeKeys: string[],
): Promise<void> {
  if (attributeKeys.length === 0) return;

  const deadline = Date.now() + ATTRIBUTE_POLL_TIMEOUT_MS;
  const pending = new Set(attributeKeys);

  while (pending.size > 0 && Date.now() < deadline) {
    const checks = await Promise.all(
      [...pending].map(async (key) => {
        try {
          const attr = await services.databases.getAttribute({ databaseId, collectionId, key });
          return (attr as unknown as Record<string, unknown>).status === "available" ? key : undefined;
        } catch {
          // Atributo aún no existe en el backend; se reintenta en la siguiente ronda.
          return undefined;
        }
      }),
    );

    for (const key of checks) {
      if (key !== undefined) {
        pending.delete(key);
      }
    }

    if (pending.size === 0) break;

    const waitMs = Math.min(ATTRIBUTE_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  for (const key of pending) {
    logger.warn({ databaseId, collectionId, key }, "Attribute not available after bounded polling");
  }
}

/**
 * Crea un índice en una colección de Appwrite a partir de su representación exportada.
 *
 * Mapea los tipos de índice exportados ("unique", "fulltext" y cualquier otro → "key")
 * a los enums correspondientes del SDK de Appwrite. Las órdenes de clasificación
 * ("asc"/"desc") se traducen a `OrderBy.Asc` / `OrderBy.Desc`.
 *
 * Si el índice exportado contiene `lengths`, se pasan directamente al SDK.
 *
 * @param services - Cliente de Appwrite con acceso al servicio `databases`.
 * @param databaseId - ID de la base de datos destino.
 * @param collectionId - ID de la colección destino.
 * @param idx - Objeto del índice exportado con tipo, atributos, órdenes y longitudes.
 * @returns Promise que se resuelve cuando el índice ha sido creado en el servidor.
 * @throws Error si la API de Appwrite rechaza la creación (atributo inexistente, etc.).
 */
async function createIndexFromExport(
  services: AppwriteServices,
  databaseId: string,
  collectionId: string,
  idx: ExportedIndex,
): Promise<void> {
  const orders = idx.orders?.map((o) => (o === "desc" ? OrderBy.Desc : OrderBy.Asc));

  const idxType = idx.type === "unique" ? IndexType.Unique
    : idx.type === "fulltext" ? IndexType.Fulltext
      : IndexType.Key;

  await services.databases.createIndex({
    databaseId,
    collectionId,
    key: idx.key,
    type: idxType,
    attributes: idx.attributes,
    ...(orders !== undefined ? { orders } : {}),
    ...(idx.lengths !== undefined ? { lengths: idx.lengths as number[] } : {}),
  });
}