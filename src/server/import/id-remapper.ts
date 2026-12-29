import { createHash } from "node:crypto";
import { accessSync, constants, mkdirSync } from "node:fs";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { logger } from "../utils/logger";

/** Mapeo de un ID de origen a su equivalente en el destino, usado durante la importación. */
export type IdMapping = {
  /** ID del recurso en el servidor de origen. */
  source: string;
  /** ID del recurso en el servidor de destino (asignado tras la creación). */
  destination: string;
  /** Tipo de recurso al que pertenece el mapeo. */
  type: "user" | "team" | "database" | "collection" | "bucket" | "file" | "document";
};

const idMappingSchema = z.object({
  source: z.string().min(1),
  destination: z.string().min(1),
  type: z.enum(["user", "team", "database", "collection", "bucket", "file", "document"]),
});

/** Esquema Zod del almacén de mapeos persistido en disco (validación en el borde). */
const idRemapStoreSchema = z.looseObject({
  mappings: z.array(idMappingSchema),
  createdAt: z.string().min(1),
});

/** Almacén serializable de todos los mapeos de IDs generados durante una importación. */
export type IdRemapStore = z.infer<typeof idRemapStoreSchema>;

/** Identidad del proyecto destino sobre la que se indexa el archivo de mapeos. */
export type MappingsTarget = {
  /** Endpoint de Appwrite destino. */
  endpoint: string;
  /** ID del proyecto destino. */
  projectId: string;
};

/** Nombre del archivo de mapeos que los backups antiguos guardaban dentro de sí mismos. */
const LEGACY_MAPPINGS_FILENAME = "import-id-mappings.json";

/**
 * Resuelve el directorio `id-mappings/` fuera del backup, probando los mismos
 * candidatos que el resto de la aplicación (BACKUP_OUTPUT_DIR → /data →
 * `<cwd>/.data`). No depende del backup: quien controla el volumen del backup
 * no debe poder controlar los mapeos de IDs.
 *
 * @returns Ruta absoluta del directorio, o `null` si ningún candidato es escribible.
 */
function resolveMappingsDirectory(): string | null {
  const candidates = [
    process.env.BACKUP_OUTPUT_DIR,
    "/data",
    path.resolve(process.cwd(), ".data"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const candidate of candidates) {
    const dir = path.join(candidate, "id-mappings");
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, constants.W_OK);
      return dir;
    } catch {
      // try next candidate
    }
  }

  return null;
}

/**
 * Calcula la ruta del archivo de mapeos para un proyecto destino.
 *
 * El nombre se deriva de `sha256(endpoint + projectId)` para que distintos
 * destinos compartan el directorio sin colisionar, y el endpoint/projectId
 * nunca aparezcan en claro en el nombre del archivo.
 */
function mappingsFilePath(target: MappingsTarget): string | null {
  const dir = resolveMappingsDirectory();
  if (dir === null) return null;
  const key = createHash("sha256").update(`${target.endpoint}\n${target.projectId}`, "utf8").digest("hex");
  return path.join(dir, `${key}.json`);
}

/**
 * Mapa bidireccional para reasignar IDs durante la importación.
 *
 * Almacena los mapeos entre IDs del servidor de origen (old) y los IDs
 * generados en el servidor de destino (new), agrupados por tipo de recurso.
 * Permite consultas en ambas direcciones para resolver referencias cruzadas
 * durante el proceso de importación.
 *
 * Los mapeos se persisten FUERA del directorio del backup (ver
 * {@link resolveMappingsDirectory}): el backup es entrada no confiable y no
 * debe poder redirigir la importación hacia recursos preexistentes del destino.
 */
export class IdRemapper {
  private mappings: Map<string, Map<string, string>> = new Map();

  /**
   * Agrega un mapeo entre un ID de origen y un ID de destino para un tipo de recurso dado.
   *
   * Si ya existía un mapeo para el mismo sourceId, se sobrescribe.
   *
   * @param type - Tipo de recurso (user, database, collection, etc.).
   * @param sourceId - ID del recurso en el servidor de origen.
   * @param destinationId - ID asignado en el servidor de destino.
   */
  addMapping(type: IdMapping["type"], sourceId: string, destinationId: string): void {
    if (!this.mappings.has(type)) {
      this.mappings.set(type, new Map());
    }
    this.mappings.get(type)!.set(sourceId, destinationId);
  }

  /**
   * Busca el ID de destino correspondiente a un ID de origen.
   *
   * @param type - Tipo de recurso a buscar.
   * @param sourceId - ID del recurso en el servidor de origen.
   * @returns El ID de destino si existe el mapeo, o `undefined` si no se encontró.
   */
  getDestination(type: IdMapping["type"], sourceId: string): string | undefined {
    return this.mappings.get(type)?.get(sourceId);
  }

  /**
   * Elimina el mapeo asociado a un ID de origen para un tipo de recurso.
   *
   * @param type - Tipo de recurso del mapeo a eliminar.
   * @param sourceId - ID del recurso en el servidor de origen a quitar.
   */
  removeMapping(type: IdMapping["type"], sourceId: string): void {
    this.mappings.get(type)?.delete(sourceId);
  }

  /**
   * Busca el ID de origen correspondiente a un ID de destino (inverso).
   *
   * Realiza un recorrido lineal O(n) sobre los mapeos del tipo indicado
   * para encontrar el sourceId que corresponde al destinationId dado.
   *
   * @param type - Tipo de recurso a buscar.
   * @param destinationId - ID del recurso en el servidor de destino.
   * @returns El ID de origen si existe el mapeo, o `undefined` si no se encontró.
   */
  getSource(type: IdMapping["type"], destinationId: string): string | undefined {
    const typeMap = this.mappings.get(type);
    if (!typeMap) return undefined;
    for (const [source, dest] of typeMap) {
      if (dest === destinationId) return source;
    }
    return undefined;
  }

  /**
   * Devuelve todos los mapeos de un tipo de recurso.
   *
   * @param type - Tipo de recurso cuyos mapeos se quieren obtener.
   * @returns Mapa de sourceId → destinationId. Si no hay mapeos para el tipo, devuelve un Map vacío.
   */
  getAll(type: IdMapping["type"]): Map<string, string> {
    return this.mappings.get(type) ?? new Map();
  }

  /**
   * Carga un IdRemapper desde el archivo de mapeos persistido fuera del backup.
   *
   * El archivo se indexa por `sha256(endpoint + projectId)` del destino. Si no
   * existe (primera importación a ese destino), el remapper queda vacío. Si
   * existe pero es JSON inválido o no pasa la validación Zod, se registra un
   * warning y se continua con un remapper vacío (nunca se confía en un archivo
   * corrupto o inesperado).
   *
   * Por compatibilidad, si el backup contiene el archivo antiguo
   * `import-id-mappings.json` dentro de sí mismo, se ignora con un log informativo:
   * los mapeos viven ahora fuera del backup.
   *
   * @param options - Ruta del backup (solo para detectar el archivo legacy) e identidad del destino.
   * @returns Promise que se resuelve con el IdRemapper cargado (o vacío).
   */
  static async load(options: { backupRoot: string; endpoint: string; projectId: string }): Promise<IdRemapper> {
    const remapper = new IdRemapper();

    try {
      await access(path.join(options.backupRoot, LEGACY_MAPPINGS_FILENAME));
      logger.info(
        { backupRoot: options.backupRoot },
        "Ignoring legacy import-id-mappings.json inside the backup; mappings now live outside it",
      );
    } catch {
      // No legacy mappings file in the backup
    }

    const filePath = mappingsFilePath({ endpoint: options.endpoint, projectId: options.projectId });
    if (filePath === null) {
      logger.warn("No writable id-mappings directory available; starting with an empty remapper");
      return remapper;
    }

    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      // No mappings yet for this target — normal on first import.
      return remapper;
    }

    let json: unknown;
    try {
      json = JSON.parse(content) as unknown;
    } catch {
      logger.warn({ filePath }, "Id mappings file is not valid JSON; starting with an empty remapper");
      return remapper;
    }

    const parsed = idRemapStoreSchema.safeParse(json);
    if (!parsed.success) {
      logger.warn(
        { filePath, issueCount: parsed.error.issues.length },
        "Id mappings file failed Zod validation; starting with an empty remapper",
      );
      return remapper;
    }

    for (const mapping of parsed.data.mappings) {
      remapper.addMapping(mapping.type, mapping.source, mapping.destination);
    }

    return remapper;
  }

  /**
   * Serializa todos los mapeos de IDs a un archivo JSON fuera del backup.
   *
   * Escribe en `<mappingsDir>/<sha256(endpoint+projectId)>.json` de forma atómica
   * (`*.tmp` + rename), sobrescribiendo cualquier versión previa para el mismo destino.
   *
   * @param target - Identidad del proyecto destino (endpoint + projectId).
   * @throws Error si ningún candidato de directorio es escribible.
   */
  async save(target: MappingsTarget): Promise<void> {
    const filePath = mappingsFilePath(target);
    if (filePath === null) {
      throw new Error("No writable id-mappings directory available to save mappings.");
    }

    const store: IdRemapStore = {
      mappings: [],
      createdAt: new Date().toISOString(),
    };

    for (const [type, typeMap] of this.mappings) {
      for (const [source, destination] of typeMap) {
        store.mappings.push({ source, destination, type: type as IdMapping["type"] });
      }
    }

    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(store, null, 2), "utf8");
    await rename(tmpPath, filePath);
  }
}

/**
 * Remapea los IDs de usuario y equipo referenciados en strings de permisos de Appwrite.
 *
 * Busca patrones `user:<id>` y `team:<id>` y sustituye el ID de origen por el
 * ID de destino cuando existe mapeo. Los IDs sin mapeo (y los permisos `role:*`)
 * se conservan tal cual. El matching respeta los límites del ID (caracteres
 * `[A-Za-z0-9._-]`), por lo que un ID prefijo de otro no se remapea erróneamente.
 *
 * @param permissions - Array de strings de permisos Appwrite (ej. `["user:abc123", "role:member"]`).
 * @param remapper - Instancia de IdRemapper con los mapeos de user y team.
 * @returns Nuevo array con los permisos actualizados.
 */
export function remapPermissionStrings(permissions: readonly string[], remapper: IdRemapper): string[] {
  return permissions.map((permission) => {
    const withUsers = permission.replace(/user:([A-Za-z0-9._-]+)/g, (match, userId: string) => {
      const destination = remapper.getDestination("user", userId);
      return destination !== undefined ? `user:${destination}` : match;
    });

    return withUsers.replace(/team:([A-Za-z0-9._-]+)/g, (match, teamId: string) => {
      const destination = remapper.getDestination("team", teamId);
      return destination !== undefined ? `team:${destination}` : match;
    });
  });
}