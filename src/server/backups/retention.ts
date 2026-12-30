import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import { logger } from "../utils/logger";
import { isSafeBackupId } from "../backup/paths";
import { listBackupSummaries, type BackupSummary } from "./catalog";
import { deleteBackup } from "./delete-catalog";

/** Opciones de la pasada de retención. */
export type RetentionOptions = {
  /** ID del backup actual (el recién exportado): nunca se borra, aunque exceda el límite. */
  keep?: string;
  /** Edad mínima (ms) de un directorio huérfano sin manifest para barrerlo (default: 24 h). */
  orphanMaxAgeMs?: number;
};

/** Resultado de una pasada de retención: backups eliminados y backups conservados (IDs). */
export type RetentionResult = {
  removed: string[];
  kept: string[];
};

/** Edad por defecto de un directorio huérfano antes de barrerlo: 24 horas. */
const DEFAULT_ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Aplica la política de retención POR PROYECTO Y POR TIPO de backup (`kind`
 * Appwrite/SQL): conserva los `maxRetention` backups más recientes de CADA
 * grupo y elimina los excedentes de cada grupo (los más antiguos de ese
 * proyecto). Un export de un proyecto NUNCA borra backups de otro proyecto
 * ni de otro tipo (los ids numerados SQL_01..24 y PROJECT_01..24 colisionan).
 *
 * Reglas de protección:
 * - El límite se aplica por grupo: los backups elegibles se agrupan por
 *   `projectId` preservando el orden de recencia y se conservan los primeros
 *   `maxRetention` de cada grupo. Un backup sin projectId identificable se
 *   trata como su propio grupo (nunca se mezcla con los demás).
 * - El backup indicado en `opts.keep` (el recién exportado) nunca se borra, aunque
 *   exceda el límite configurado de su grupo.
 * - Los backups con algún módulo en estado `failed` en su `moduleStatus` NO cuentan
 *   para la retención: un export fallido no debe empujar hacia el borrado a los buenos.
 * - Los directorios huérfanos (sin manifest legible, típicamente exports muertos a
 *   mitad) con mtime mayor a 24 h se barren del directorio de salida.
 *
 * `listBackupSummaries` devuelve los backups ordenados del más reciente al más antiguo
 * (por `finishedAt ?? exportedAt`), por lo que dentro de cada grupo los primeros
 * `maxRetention` elegibles se conservan y el resto se elimina.
 *
 * @param outputDir - Directorio raíz donde se almacenan los backups.
 * @param maxRetention - Número máximo de copias a conservar POR PROYECTO. `0` desactiva
 *   la poda por cantidad (aun así se barren los huérfanos caducos).
 * @param opts - Opciones: `keep` (backup actual a proteger) y `orphanMaxAgeMs`.
 * @returns Los IDs de los backups eliminados y conservados.
 * @throws {Error} Si `maxRetention` no es un entero no negativo.
 */
export async function pruneRetainedBackups(
  outputDir: string,
  maxRetention: number,
  opts: RetentionOptions = {},
): Promise<RetentionResult> {
  if (!Number.isInteger(maxRetention) || maxRetention < 0) {
    throw new Error("maxRetention must be a non-negative integer");
  }

  const orphanMaxAgeMs = opts.orphanMaxAgeMs ?? DEFAULT_ORPHAN_MAX_AGE_MS;
  const removed = await sweepOrphanDirectories(outputDir, orphanMaxAgeMs, opts.keep);

  if (maxRetention === 0) {
    return { removed, kept: [] };
  }

  const summaries = await listBackupSummaries(outputDir);

  // Los backups con algún módulo failed no cuentan para la retención.
  const eligible = summaries.filter((summary) => !hasFailedModule(summary));

  // Agrupación por proyecto preservando el orden de recencia (eligible ya viene
  // del más reciente al más antiguo). Cada grupo conserva sus propios N más recientes.
  const groups = groupByProject(eligible);
  const kept: string[] = [];
  const toDelete: BackupSummary[] = [];

  for (const group of groups.values()) {
    kept.push(...group.slice(0, maxRetention).map((summary) => summary.backupId));
    toDelete.push(...group.slice(maxRetention));
  }

  // El backup actual (keep) nunca se borra, aunque haya caído fuera del límite de su grupo.
  if (opts.keep !== undefined && !kept.includes(opts.keep)) {
    kept.push(opts.keep);
  }

  for (const summary of toDelete) {
    if (opts.keep !== undefined && summary.backupId === opts.keep) {
      continue;
    }

    try {
      await deleteBackup(outputDir, summary.backupId);
      removed.push(summary.backupId);
      logger.info({ backupId: summary.backupId, projectId: summary.projectId }, "Backup removed by retention policy");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      logger.warn({ backupId: summary.backupId, reason }, "Failed to remove backup during retention prune");
    }
  }

  logger.info(
    { projects: groups.size, kept: kept.length, removed: removed.length },
    "Retención por proyecto aplicada",
  );

  return { removed, kept };
}

/**
 * Agrupa los summaries elegibles por `kind` + `projectId` preservando el orden
 * de aparición (recencia). La clave incluye el tipo de backup porque los ids
 * numerados de las fuentes SQL (SQL_01..24) colisionan con los de proyectos
 * Appwrite (PROJECT_01..24): un backup SQL NUNCA poda backups Appwrite ni
 * viceversa. Un summary sin projectId (vacío) se trata como su PROPIO grupo:
 * nunca se mezcla con backups de otros proyectos desconocidos.
 */
function groupByProject(eligible: BackupSummary[]): Map<string, BackupSummary[]> {
  const groups = new Map<string, BackupSummary[]>();

  for (const summary of eligible) {
    const kind = summary.kind === "sql" ? "sql" : "appwrite";
    const key = summary.projectId.length > 0 ? `${kind}:${summary.projectId}` : `unknown:${summary.backupId}`;
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [summary]);
    } else {
      group.push(summary);
    }
  }

  return groups;
}

/** True si el manifest del backup reporta algún módulo en estado `failed`. */
function hasFailedModule(summary: BackupSummary): boolean {
  return Object.values(summary.moduleStatus).includes("failed");
}

/**
 * Borra directorios huérfanos del directorio de salida: entradas seguras que no tienen
 * un manifest legible y cuyo mtime supera la edad máxima. Cubre exports muertos antes
 * de escribir el manifest (A15), que serían invisibles para el catálogo para siempre.
 *
 * @returns IDs de los directorios huérfanos barridos.
 */
async function sweepOrphanDirectories(outputDir: string, orphanMaxAgeMs: number, keep?: string): Promise<string[]> {
  const root = path.resolve(outputDir);
  let entries: string[];

  try {
    entries = await readdir(root);
  } catch {
    return [];
  }

  const removed: string[] = [];
  const now = Date.now();

  for (const entry of entries) {
    if (!isSafeBackupId(entry) || entry === keep) {
      continue;
    }

    const entryPath = path.join(root, entry);

    try {
      const entryStat = await stat(entryPath);
      if (!entryStat.isDirectory()) {
        continue;
      }

      if (await hasReadableManifest(entryPath)) {
        continue;
      }

      if (now - entryStat.mtimeMs <= orphanMaxAgeMs) {
        continue;
      }

      await rm(entryPath, { recursive: true, force: true });
      removed.push(entry);
      logger.info({ backupId: entry, ageMs: now - entryStat.mtimeMs }, "Directorio huérfano de export eliminado por retención");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      logger.warn({ backupId: entry, reason }, "Failed to sweep orphan backup directory");
    }
  }

  return removed;
}

/** True si el directorio contiene un manifest.json legible (aunque su forma sea inválida). */
async function hasReadableManifest(backupRoot: string): Promise<boolean> {
  try {
    await readFile(path.join(backupRoot, "manifest.json"), "utf8");
    return true;
  } catch {
    return false;
  }
}