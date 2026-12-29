/**
 * Helper compartido para traducir respuestas de error de las API routes en
 * mensajes accionables en español dentro de los paneles cliente.
 *
 * El caso 401 (sesión expirada — ver A1 en docs/REVISION-2026-12-29.md) además
 * dispara un redirect al login con motivo `expired`, una sola vez por carga de
 * página, para evitar bucles.
 */

const SESSION_EXPIRED_URL = "/?error=expired";

let sessionExpiredRedirected = false;

/** Trunca un texto largo para no inundar el mensaje con bodies crudos. */
function clip(value: string, max = 120): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/**
 * Lee una respuesta fallida de la API y devuelve un mensaje amigable en español.
 * Conserva un fragmento del detalle del servidor cuando aporta (400/422 y 5xx).
 * Para 401 también redirige al login (una sola vez) con motivo "expirada".
 *
 * @param res - Respuesta fetch con `ok === false`.
 * @param fallback - Mensaje por defecto si nada más aplica.
 * @returns Mensaje para mostrar al usuario.
 */
export async function toFriendlyApiError(
  res: Response,
  fallback = "Algo salió mal. Inténtalo de nuevo.",
): Promise<string> {
  let details = "";
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text) as { error?: unknown };
      if (typeof body.error === "string") details = body.error;
    } catch {
      details = text;
    }
  } catch {
    // Body ilegible: se confía solo en el status.
  }

  const clipped = clip(details);

  switch (res.status) {
    case 400:
      return `Los datos enviados no son válidos${clipped ? ` (${clipped})` : ""}. Revisa el formulario.`;
    case 401:
      if (typeof window !== "undefined" && !sessionExpiredRedirected) {
        sessionExpiredRedirected = true;
        window.location.assign(SESSION_EXPIRED_URL);
      }
      return "Tu sesión expiró. Te llevamos al login para que vuelvas a entrar.";
    case 403:
      return "No tienes permisos para esta acción (token CSRF inválido). Recarga la página e inténtalo de nuevo.";
    case 404:
      return clipped ? `No encontrado: ${clipped}` : "No encontrado.";
    case 409:
      return "Hay otra ejecución en curso para este recurso. Espera a que termine e inténtalo de nuevo.";
    case 422:
      return `Los datos no pasaron la validación${clipped ? ` (${clipped})` : ""}.`;
    case 429:
      return "Demasiadas solicitudes. Espera un momento antes de reintentar.";
    default:
      if (res.status >= 500) {
        return `Error del servidor (${res.status})${clipped ? `: ${clipped}` : ""}. Revisa los logs si persiste.`;
      }
      return clipped || fallback;
  }
}