/**
 * Validación de `projectIds` para las rutas API de schedules (TRINITY Fase 2).
 *
 * Reglas del contrato:
 * - `undefined` → el schedule queda en modo legacy (sin proyectos dirigidos).
 * - Los ids se deduplican preservando el orden de aparición.
 * - Cada id debe existir en el registro de proyectos; si no → 400
 *   `{ error: "Proyecto desconocido: <id>" }`.
 * - Si el registro lanza `ProjectConfigError` → 503
 *   `{ error: "Configuración de proyectos inválida", issues }`.
 */

import { getProjects, ProjectConfigError } from "@/server/projects/registry";

/** Resultado de validar una lista de projectIds contra el registro. */
export type ProjectIdsValidation =
  | { ok: true; projectIds: string[] | undefined }
  | { ok: false; status: 400 | 503; body: { error: string; issues?: string[] } };

/**
 * Valida y normaliza una lista opcional de projectIds contra el registro de
 * proyectos. No lanza: los errores de config se devuelven como respuesta 503
 * para que la ruta los traduzca a HTTP.
 *
 * @param projectIds - Lista cruda recibida del cliente (o undefined).
 * @returns `{ ok: true, projectIds }` con la lista deduplicada (o undefined),
 *   o `{ ok: false, status, body }` con el error listo para responder.
 */
export function validateScheduleProjectIds(projectIds: string[] | undefined): ProjectIdsValidation {
  if (projectIds === undefined) {
    return { ok: true, projectIds: undefined };
  }

  // Dedupe preservando el orden de aparición del cliente.
  const deduped = [...new Set(projectIds)];

  let knownIds: string[];
  try {
    knownIds = getProjects().map((project) => project.id);
  } catch (err) {
    if (err instanceof ProjectConfigError) {
      return {
        ok: false,
        status: 503,
        body: { error: "Configuración de proyectos inválida", issues: err.issues },
      };
    }
    throw err;
  }

  for (const id of deduped) {
    if (!knownIds.includes(id)) {
      return { ok: false, status: 400, body: { error: `Proyecto desconocido: ${id}` } };
    }
  }

  return { ok: true, projectIds: deduped };
}
