/**
 * Nombre amable para la descarga de backups (Fase 1.5 TRINITY).
 *
 * Genera un `.tar.gz` con el nombre del proyecto y la fecha del export
 * (`{proyecto}_{YYYY-MM-DD_HH-mm}.tar.gz`). El backupId en disco NO cambia:
 * esto sólo afecta el header `Content-Disposition` de la descarga.
 */

/** Largo máximo del tramo del nombre de proyecto sanitizeado. */
const MAX_NAME_LENGTH = 60;

/**
 * Timestamp inicial de un backupId creado por `createBackupId`:
 * `{ISO UTC con ":" reemplazadas por "-"}_{module}_{projectId}_{entropía}`.
 */
const BACKUP_ID_TIMESTAMP_REGEX = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})/;

/**
 * Construye el nombre del archivo de descarga de un backup.
 *
 * Reglas:
 * - Con nombre de proyecto: `{sanitize(projectName)}_{YYYY-MM-DD_HH-mm}.tar.gz`,
 *   usando `exportedAt` (o lo que el llamador pase como fecha) formateado en UTC.
 * - Si la fecha es inválida o falta, se intenta el timestamp embebido en el
 *   `backupId`; si tampoco dá, sólo el nombre sanitizeado.
 * - Si no hay nombre o el sanitizeado queda vacío, fallback al comportamiento
 *   histórico: `{backupId}.tar.gz`.
 *
 * @param input - Datos del backup.
 * @param input.projectName - Nombre legible del proyecto (opcional; `null`/vacío → fallback).
 * @param input.exportedAt - Fecha de referencia para el tramo temporal (ISO 8601; opcional).
 * @param input.backupId - ID del backup en disco (siempre presente; base del fallback).
 * @returns Nombre de archivo seguro (sólo `[a-z0-9._-]` + extensión `.tar.gz`).
 */
export function buildDownloadFilename(input: {
  projectName?: string | null;
  exportedAt?: string | undefined;
  backupId: string;
}): string {
  const sanitizedName = input.projectName === null || input.projectName === undefined ? "" : sanitizeProjectName(input.projectName);

  if (sanitizedName.length === 0) {
    return `${input.backupId}.tar.gz`;
  }

  const datePart = formatTimestamp(input.exportedAt) ?? formatTimestamp(timestampFromBackupId(input.backupId));
  return datePart === null ? `${sanitizedName}.tar.gz` : `${sanitizedName}_${datePart}.tar.gz`;
}

/**
 * Sanitiza un nombre de proyecto para usarlo en un nombre de archivo:
 * minúsculas, conserva `[a-z0-9._-]`, todo lo demás → `-`, sin guiones
 * repetidos ni al inicio/final, y largo máximo {@link MAX_NAME_LENGTH}.
 */
function sanitizeProjectName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, MAX_NAME_LENGTH)
    .replace(/-+$/, "");
}

/** Formatea una fecha ISO 8601 como `YYYY-MM-DD_HH-mm` (UTC); `null` si es inválida. */
function formatTimestamp(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return null;
  }

  const iso = date.toISOString();
  return `${iso.slice(0, 10)}_${iso.slice(11, 16).replace(":", "-")}`;
}

/**
 * Reconstruye el timestamp ISO embebido en un backupId estándar
 * (`2026-01-01T00-05-00Z_auth_...` → `2026-01-01T00:05:00Z`); `undefined`
 * si el ID no sigue el formato (backups a mano, tests, etc.).
 */
function timestampFromBackupId(backupId: string): string | undefined {
  const match = BACKUP_ID_TIMESTAMP_REGEX.exec(backupId);
  if (match === null) {
    return undefined;
  }

  const [, datePart, hours, minutes, seconds] = match;
  return `${datePart}T${hours}:${minutes}:${seconds}Z`;
}
