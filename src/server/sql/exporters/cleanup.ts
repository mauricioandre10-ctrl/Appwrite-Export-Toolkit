/**
 * Limpieza best-effort de archivos del backup SQL (TRINITY Fase 3).
 *
 * Cuando una tabla falla a mitad de export (stream roto, error de DDL), el
 * archivo NDJSON parcial se borra: un backup SIN la tabla (con su warning)
 * es más honesto y consistente para el validador que un backup con datos a
 * medio escribir.
 */

import { unlink } from "node:fs/promises";

import type { BackupWriter } from "../../backup/backup-writer";

/** Borra (best-effort) un archivo ya escrito dentro del backup. */
export async function removeBackupFileQuietly(writer: BackupWriter, relativePath: string): Promise<void> {
  try {
    await unlink(writer.resolvePath(relativePath));
  } catch {
    // Best-effort: el archivo puede no existir (el fallo fue antes de escribir).
  }
}