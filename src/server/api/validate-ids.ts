/**
 * Validación genérica de listas de ids contra un registro (TRINITY).
 *
 * Patrón ÚNICO compartido por los call-sites que antes lo duplicaban:
 * - `POST /api/schedules` y `PATCH /api/schedules/[id]` (projectIds),
 * - `POST /api/sql-export` (sourceIds),
 * - `POST /api/export/batch` (projectIds).
 *
 * Reglas:
 * - `undefined` → passthrough (lo decide el call-site: p.ej. schedules sin
 *   projectIds = modo legacy).
 * - Dedupe preservando el orden de aparición del cliente.
 * - Id desconocido → 400 con mensaje del call-site.
 * - Error de config del registro que traiga `issues: string[]`
 *   (ProjectConfigError, SqlConfigError) → 503 con mensaje del call-site;
 *   cualquier otro error se relanza.
 *
 * No lanza errores de validación: devuelve el body HTTP listo para usar.
 */

/** Resultado de validar ids: lista deduplicada o error HTTP listo. */
export type KnownIdsValidation =
  | { ok: true; ids: string[] | undefined }
  | { ok: false; status: 400 | 503; body: { error: string; issues?: string[] } };

/** Opciones de {@link validateKnownIds}. */
export type KnownIdsOptions = {
  /** Lista cruda del cliente (undefined = el campo no viene). */
  raw: string[] | undefined;
  /** Ids conocidos del registro; puede lanzar un error de config con `issues`. */
  listKnown: () => string[];
  /** Mensaje 503 cuando el registro está mal configurado. */
  configErrorMessage: string;
  /** Mensaje 400 por id desconocido (recibe el id). */
  unknownErrorMessage: (id: string) => string;
};

/**
 * Valida y normaliza una lista de ids contra un registro.
 *
 * @param opts - Opciones del call-site (raw, listKnown y los dos mensajes).
 * @returns `{ ok: true, ids }` con la lista deduplicada (o undefined), o
 *   `{ ok: false, status, body }` con el error listo para responder.
 */
export function validateKnownIds(opts: KnownIdsOptions): KnownIdsValidation {
  const { raw, listKnown, configErrorMessage, unknownErrorMessage } = opts;
  if (raw === undefined) {
    return { ok: true, ids: undefined };
  }

  // Dedupe preservando el orden de aparición del cliente.
  const deduped = [...new Set(raw)];

  let knownIds: string[];
  try {
    knownIds = listKnown();
  } catch (err) {
    // Duck-typing de errores de config: cualquier Error con `issues: string[]`
    // (ProjectConfigError, SqlConfigError) se degrada a 503 accionable.
    const issues = err instanceof Error ? (err as { issues?: unknown }).issues : undefined;
    if (issues !== undefined && Array.isArray(issues)) {
      return { ok: false, status: 503, body: { error: configErrorMessage, issues: issues as string[] } };
    }
    throw err;
  }

  for (const id of deduped) {
    if (!knownIds.includes(id)) {
      return { ok: false, status: 400, body: { error: unknownErrorMessage(id) } };
    }
  }

  return { ok: true, ids: deduped };
}
