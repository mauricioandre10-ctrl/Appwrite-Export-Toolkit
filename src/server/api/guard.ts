/**
 * Guard de requests API para las rutas NUEVAS (Fase 1 TRINITY).
 *
 * Replica EXACTAMENTE el patrón de las rutas existentes (ver
 * src/app/api/export/route.ts): cookies() → sesión → rate limit → CSRF →
 * registro de la request. Las 8 rutas existentes conservan su guard inline
 * (migración futura); este helper existe para no repetir el bloque en cada
 * ruta nueva.
 *
 * Nunca loguea ni devuelve tokens: los rechazos pasan por logApiRejection
 * con la ruta y el status, como el resto del repo.
 */

import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { getCsrfTokenFromRequest, validateCsrfToken } from "../auth/csrf";
import { isSessionRateLimited, recordSessionRequest } from "../auth/rate-limit";
import { isValidSessionToken, sessionCookieName } from "../auth/session";
import { logApiRejection } from "../utils/api-rejection";

/** Opciones del guard. */
export type GuardOptions = {
  /** Ruta en formato "METHOD /api/..." para los logs de rechazo. */
  route: string;
  /** Si la ruta modifica estado, debe exigir token CSRF válido. */
  requireCsrf: boolean;
};

/** Resultado del guard: sesión OK o respuesta HTTP de rechazo lista. */
export type GuardResult =
  | { ok: true; sessionToken: string }
  | { ok: false; response: NextResponse };

/**
 * Valida sesión + rate limit (+ CSRF opcional) y registra la request.
 *
 * @param request - Request entrante (se usa solo para extraer el token CSRF).
 * @param opts - Ruta para logs y si se exige CSRF.
 * @returns `{ ok: true, sessionToken }` o `{ ok: false, response }` con el
 *   401/429/403 ya logueado vía logApiRejection.
 */
export async function guardApiRequest(request: Request, opts: GuardOptions): Promise<GuardResult> {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  // La comprobación de undefined es redundante en runtime (isValidSessionToken
  // rechaza undefined) pero Narrowea el tipo para el resto del guard.
  if (sessionToken === undefined || !isValidSessionToken(sessionToken)) {
    logApiRejection(opts.route, 401);
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }

  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection(opts.route, 429);
    return { ok: false, response: NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 }) };
  }

  if (opts.requireCsrf) {
    const csrfToken = await getCsrfTokenFromRequest(request);
    if (!(await validateCsrfToken(csrfToken))) {
      logApiRejection(opts.route, 403);
      return { ok: false, response: NextResponse.json({ error: "CSRF validation failed" }, { status: 403 }) };
    }
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  return { ok: true, sessionToken };
}