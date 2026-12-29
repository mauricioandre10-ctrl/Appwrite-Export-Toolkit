import type { AppwriteServices } from "../appwrite/client";
import type { AppwriteConfig } from "../appwrite/config";
import { resolveManagedBackupPath } from "../backups/catalog";
import { logger } from "../utils/logger";
import { validateBackup } from "../validators/backup-validator";
import { IdRemapper } from "./id-remapper";
import { importAuth } from "./modules/auth-importer";
import { importDatabases } from "./modules/database-importer";
import { importStorage } from "./modules/storage-importer";
import type { ImportModuleResult } from "./modules/auth-importer";
import { TempPasswordStore } from "./temp-passwords";
import { updateJob } from "./progress-store";

/**
 * Tipo que define la selección de módulos para importar.
 * Contiene la lista de módulos que se van a restaurar desde el backup.
 */
export type ImportSelection = {
  /** Lista de nombres de módulos a importar */
  modules: string[];
};

/**
 * Tipo que representa el resultado completo de una importación de backup.
 * Contiene información sobre los módulos importados y el estado general de la operación.
 */
export type ImportResult = {
  /** ID del backup que se está importando */
  backupId: string;
  /** Endpoint de Appwrite destino de la importación */
  targetEndpoint: string;
  /** Resultados individuales de cada módulo importado */
  modules: ImportModuleResult[];
  /** Estado general de la importación */
  status: "complete" | "partial" | "failed";
  /** Fecha y hora de inicio de la importación */
  startedAt: string;
  /** Fecha y hora de finalización de la importación */
  finishedAt: string;
  /** Errores de validación del backup (presente cuando la validación abortó la importación). */
  validationErrors?: string[];
  /** `true` si la validación del backup se omitió explícitamente vía `skipValidation`. */
  validationSkipped?: boolean;
};

const RESTORE_ORDER = ["auth", "databases", "storage"];

const MODULE_WEIGHTS: Record<string, number> = {
  auth: 20,
  databases: 60,
  storage: 20,
};

/**
 * Parsea y valida una selección de importación desde un string (A8, fail-closed).
 *
 * - `"all"` o `undefined` → todos los módulos en orden de restauración.
 * - Lista separada por comas → se normaliza (trim + lowercase), se deduplica y
 *   se conserva el orden indicado.
 * - Cualquier módulo desconocido → `Error` con la lista de desconocidos (nunca
 *   hay fallback silencioso a "importar todo": un typo ya no importa de más).
 * - Selección vacía tras el parseo (p. ej. `""`) → `Error`.
 *
 * @param input - String con la selección de módulos (puede ser "all" o lista separada por comas), o undefined.
 * @returns La selección validada de importación con los módulos a restaurar.
 * @throws Error si hay módulos desconocidos o la selección queda vacía.
 */
export function parseImportSelection(input: string | undefined): ImportSelection {
  if (input === undefined || input === "all") {
    return { modules: [...RESTORE_ORDER] };
  }

  const modules: string[] = [];
  const unknown: string[] = [];

  for (const raw of input.split(",")) {
    const name = raw.trim().toLowerCase();
    if (name.length === 0) continue;

    if (!RESTORE_ORDER.includes(name)) {
      unknown.push(name);
      continue;
    }
    if (!modules.includes(name)) {
      modules.push(name);
    }
  }

  if (unknown.length > 0) {
    throw new Error(
      `Módulos de importación desconocidos: ${unknown.join(", ")}. ` +
        `Módulos válidos: ${RESTORE_ORDER.join(", ")} (o "all").`,
    );
  }

  if (modules.length === 0) {
    throw new Error(
      `Selección de importación vacía. Indica módulos separados por comas (${RESTORE_ORDER.join(", ")}) o "all".`,
    );
  }

  return { modules };
}

/**
 * Calcula el porcentaje de progreso ponderado de la importación basándose en los
 * módulos procesados y sus pesos relativos. Especular a `computeExportPercent`
 * del export-orchestrator, pero operando sobre strings genéricos en vez de
 * ExportableModule.
 *
 * Cada módulo tiene un peso que refleja su costo relativo de tiempo:
 * - `databases`: peso 60 (la fase más lenta y costosa)
 * - `auth`: peso 20 (relativamente rápido)
 * - `storage`: peso 20 (relativamente rápido)
 *
 * El cálculo suma los pesos de todos los módulos para obtener el total, y luego
 * suma los pesos de los módulos cuyo índice es menor a `completedIndex` (los que
 * ya terminaron). El resultado es `(pesoCompletado / pesoTotal) * 100`, redondeado
 * al entero más cercano.
 *
 * Si un módulo no está en el mapa de pesos, se usa un peso por defecto de 10.
 * Si la lista de módulos está vacía, retorna 0.
 *
 * @param modules - Lista ordenada de módulos que se están importando.
 * @param completedIndex - Índice del próximo módulo a procesar. Los módulos con
 *                         índice menor a este se consideran completados.
 * @returns Porcentaje de progreso (0-100), redondeado al entero más cercano.
 */
function computePercent(modules: string[], completedIndex: number): number {
  if (modules.length === 0) return 0;
  let weightSum = 0;
  let completedWeight = 0;
  for (let i = 0; i < modules.length; i++) {
    const w = MODULE_WEIGHTS[modules[i]!] ?? 10;
    weightSum += w;
    if (i < completedIndex) {
      completedWeight += w;
    }
  }
  return Math.round((completedWeight / weightSum) * 100);
}

/**
 * Orquesta el proceso completo de importación de backup hacia Appwrite.
 * Restaura los módulos seleccionados desde un backup existente, manejando el remapeo de IDs.
 *
 * **Validación (C4):** el backup en disco es entrada no confiable, por lo que
 * `importBackup` ejecuta `validateBackup(backupRoot)` al inicio y ABORTA con
 * `status: "failed"` y los errores listados en `validationErrors` si el backup
 * no pasa. La única forma de omitirla es el parámetro explícito
 * {@link ImportBackupInput.skipValidation}, pensado para casos documentados.
 *
 * **Mapeos de IDs (A6):** se cargan y guardan FUERA del directorio del backup,
 * indexados por `sha256(endpoint + projectId)` del destino.
 *
 * **Contraseñas temporales (C2):** el módulo auth genera contraseñas aleatorias
 * por usuario y las persiste una sola vez en
 * `<dirname(backupRoot)>/.temp-passwords/<jobId>.json` (permisos 0600).
 *
 * @param input - Objeto con los parámetros de configuración para la importación
 * @returns Resultado completo de la importación realizada con estadísticas por módulo
 */
export async function importBackup(input: {
  selection: ImportSelection;
  config: AppwriteConfig;
  services: AppwriteServices;
  backupPath: string;
  jobId?: string;
  /**
   * Omisión EXPLÍCITA de la validación de integridad del backup (C4).
   *
   * Solo debe activarse en casos documentados (p. ej. un flag de CLI de
   * emergencia cuando el manifest de checksums se perdió pero el operador
   * confía en el origen). Por defecto el import valida el backup completo y
   * aborta si no pasa.
   */
  skipValidation?: boolean;
  onProgress?: (percent: number, phase: string, module: string) => void;
}): Promise<ImportResult> {
  const { selection, config, services, backupPath, jobId, skipValidation = false } = input;
  const backupRoot = resolveManagedBackupPath(config.BACKUP_OUTPUT_DIR, backupPath);

  const result: ImportResult = {
    backupId: backupPath,
    targetEndpoint: config.APPWRITE_ENDPOINT,
    modules: [],
    status: "complete",
    startedAt: new Date().toISOString(),
    finishedAt: "",
  };

  logger.info({ backupPath, modules: selection.modules, targetEndpoint: config.APPWRITE_ENDPOINT }, "Starting import");

  if (jobId !== undefined) {
    await updateJob(jobId, { status: "running", phase: "validating backup", module: "", percent: 0 });
  }
  input.onProgress?.(0, "validating backup", "");

  if (skipValidation) {
    result.validationSkipped = true;
    logger.warn({ backupPath }, "Backup validation SKIPPED (skipValidation=true); importing an unvalidated backup");
  } else {
    const validation = await validateBackup(backupRoot);
    if (!validation.ok) {
      const errors = validation.issues
        .filter((issue) => issue.severity === "error")
        .map((issue) =>
          issue.path !== undefined ? `${issue.code}: ${issue.message} (${issue.path})` : `${issue.code}: ${issue.message}`,
        );

      result.status = "failed";
      result.validationErrors = errors;
      result.finishedAt = new Date().toISOString();

      logger.error({ backupPath, errorCount: errors.length }, "Import aborted: backup validation failed");

      if (jobId !== undefined) {
        await updateJob(jobId, {
          status: "running",
          phase: "validation failed",
          module: "",
          percent: 0,
          detail: errors[0] ?? "",
        });
      }

      return result;
    }
  }

  const remapper = await IdRemapper.load({
    backupRoot,
    endpoint: config.APPWRITE_ENDPOINT,
    projectId: config.APPWRITE_PROJECT_ID,
  });

  const passwordStore = new TempPasswordStore(backupRoot, jobId);

  for (let i = 0; i < selection.modules.length; i++) {
    const moduleName = selection.modules[i]!;
    let moduleResult: ImportModuleResult;

    const percent = computePercent(selection.modules, i);
    if (jobId !== undefined) {
      await updateJob(jobId, { status: "running", phase: "importing", module: moduleName, percent });
    }
    input.onProgress?.(percent, "importing", moduleName);

    logger.info({ moduleName }, "Importing module");

    try {
      switch (moduleName) {
        case "auth":
          moduleResult = await importAuth(services, backupRoot, remapper, passwordStore);
          break;
        case "databases":
          moduleResult = await importDatabases(services, backupRoot, remapper);
          break;
        case "storage":
          moduleResult = await importStorage(services, backupRoot, remapper);
          break;
        default:
          moduleResult = {
            module: moduleName,
            status: "failed",
            created: 0,
            skipped: 0,
            errors: [`Unknown module: ${moduleName}`],
          };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      moduleResult = {
        module: moduleName,
        status: "failed",
        created: 0,
        skipped: 0,
        errors: [`Module ${moduleName} failed: ${msg}`],
      };
    }

    result.modules.push(moduleResult);

    logger.info({ moduleName, status: moduleResult.status, created: moduleResult.created, skipped: moduleResult.skipped, errors: moduleResult.errors.length }, "Module import complete");

    if (moduleResult.status === "failed") {
      result.status = "failed";
    } else if (moduleResult.status === "partial" && result.status !== "failed") {
      result.status = "partial";
    }
  }

  result.finishedAt = new Date().toISOString();

  try {
    await remapper.save({ endpoint: config.APPWRITE_ENDPOINT, projectId: config.APPWRITE_PROJECT_ID });
  } catch (error) {
    // Best effort - remapper save failure doesn't affect import result
    logger.warn(
      { error: error instanceof Error ? error.message : String(error) },
      "Id mappings save failed; the import result is unaffected but the next import will not reuse these mappings",
    );
  }

  logger.info({ status: result.status, totalCreated: result.modules.reduce((a, m) => a + m.created, 0) }, "Import finished");

  return result;
}