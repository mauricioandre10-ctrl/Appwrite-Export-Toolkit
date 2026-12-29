import { logger } from "./logger";

/**
 * Loguea un rechazo de API (401/403/409/429) en un formato único: ruta,
 * status y contexto relevante. Nunca incluye tokens, passwords ni bodies.
 *
 * Motivación: hasta ahora los rechazos eran invisibles en consola — un 401
 * por sesión inválida (p. ej. cookie de un login anterior a un redeploy)
 * producía un redirect del cliente sin dejar rastro server-side, y el
 * diagnóstico era imposible sin reproducir el error a ciegas.
 *
 * @param route - Ruta en formato "METHOD /api/..." (p. ej. "POST /api/export").
 * @param status - Status HTTP que se va a devolver.
 * @param details - Contexto adicional (p. ej. id de schedule). Jamás secretos.
 */
export function logApiRejection(route: string, status: number, details: Record<string, unknown> = {}): void {
  logger.warn({ route, status, ...details }, "API request rejected");
}