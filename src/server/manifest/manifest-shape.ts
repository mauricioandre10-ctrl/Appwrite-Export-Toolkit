import type { BackupManifest } from "../types/backup";

/**
 * Valida que un valor parseado de `manifest.json` tenga la forma esperada de un
 * manifiesto de backup.
 *
 * Módulo compartido para que el catálogo de backups, el borrado y el validador
 * usen el mismo chequeo de forma (evita que un manifest mal formado reviente el
 * dashboard o la retención: quien lo consuma debe skip/ignorar con warning).
 *
 * @param value - Valor arbitrario (tipicamente el resultado de `JSON.parse`).
 * @returns `true` si la forma coincide con {@link BackupManifest}.
 */
export function isManifest(value: unknown): value is BackupManifest {
  return (
    isObject(value) &&
    typeof value.formatVersion === "string" &&
    typeof value.exportedAt === "string" &&
    (value.finishedAt === undefined || typeof value.finishedAt === "string") &&
    typeof value.endpoint === "string" &&
    typeof value.projectId === "string" &&
    (value.projectName === undefined || typeof value.projectName === "string") &&
    (value.kind === undefined || value.kind === "appwrite" || value.kind === "sql") &&
    Array.isArray(value.modules) &&
    isObject(value.counts) &&
    Array.isArray(value.restoreOrder) &&
    Array.isArray(value.warnings) &&
    isObject(value.checksums) &&
    (value.moduleStatus === undefined || isObject(value.moduleStatus))
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}