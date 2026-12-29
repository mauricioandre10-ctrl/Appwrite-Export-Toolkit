import { AppwriteException } from "node-appwrite";

/**
 * Detecta errores de recurso duplicado (HTTP 409) lanzados por el SDK de Appwrite.
 *
 * La detección se hace por `error.code` y no por substring del mensaje, porque
 * los mensajes no son una API estable y varían entre versiones del servidor.
 *
 * @param error - Valor capturado en un bloque catch.
 * @returns `true` si el error es una {@link AppwriteException} con código 409.
 */
export function isDuplicateError(error: unknown): boolean {
  return error instanceof AppwriteException && error.code === 409;
}

/**
 * Detecta errores de archivo inexistente (ENOENT) del sistema de archivos.
 *
 * @param error - Valor capturado en un bloque catch.
 * @returns `true` si el error es un `ErrnoException` con código ENOENT.
 */
export function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}