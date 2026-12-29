/**
 * Rate limiting en memoria para protección contra fuerza bruta.
 *
 * Limita intentos de login por IP y requests de API por sesión. Cuando se
 * alcanza el máximo de intentos fallidos, la IP queda bloqueada por un
 * período configurable.
 *
 * Se pierde estado al reiniciar el servidor (suficiente para una app
 * self-hosted con un solo usuario). Los mapas tienen tope (~10k entradas)
 * con evicción para evitar DoS de memoria (ver A2).
 */

type RateLimitEntry = {
  attempts: number;
  blockedUntil: number;
  updatedAt: number;
};

const attempts = new Map<string, RateLimitEntry>();

const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60 * 1000; // 15 minutos
const MAX_TRACKED_IPS = 10_000;

/**
 * Mantiene el mapa de IPs bajo el tope MAX_TRACKED_IPS: primero descarta
 * bloqueos ya expirados y, si aún está lleno, evicts la entrada menos
 * recientemente usada.
 */
function evictIpsIfFull(): void {
  while (attempts.size >= MAX_TRACKED_IPS) {
    const now = Date.now();
    for (const [ip, entry] of attempts) {
      if (entry.blockedUntil > 0 && entry.blockedUntil <= now) {
        attempts.delete(ip);
      }
    }
    if (attempts.size < MAX_TRACKED_IPS) return;

    let oldestIp: string | null = null;
    let oldestAt = Infinity;
    for (const [ip, entry] of attempts) {
      if (entry.updatedAt < oldestAt) {
        oldestAt = entry.updatedAt;
        oldestIp = ip;
      }
    }
    if (oldestIp === null) break;
    attempts.delete(oldestIp);
  }
}

/**
 * Verifica si una IP está bloqueada por exceso de intentos fallidos.
 * @param ip - Dirección IP del cliente.
 * @returns true si la IP está bloqueada, false si puede continuar.
 */
export function isRateLimited(ip: string): boolean {
  const entry = attempts.get(ip);
  if (!entry) {
    return false;
  }
  if (Date.now() < entry.blockedUntil) {
    return true;
  }
  attempts.delete(ip);
  return false;
}

/**
 * Registra un intento fallido para una IP.
 * Si se alcanza el máximo, bloquea la IP por WINDOW_MS.
 * @param ip - Dirección IP del cliente.
 */
export function recordFailedAttempt(ip: string): void {
  evictIpsIfFull();
  const entry = attempts.get(ip);
  if (!entry) {
    attempts.set(ip, { attempts: 1, blockedUntil: 0, updatedAt: Date.now() });
    return;
  }
  entry.attempts += 1;
  entry.updatedAt = Date.now();
  if (entry.attempts >= MAX_ATTEMPTS) {
    entry.blockedUntil = Date.now() + WINDOW_MS;
  }
}

/**
 * Resetea el contador de intentos para una IP (llamar tras login exitoso).
 * @param ip - Dirección IP del cliente.
 */
export function resetAttempts(ip: string): void {
  attempts.delete(ip);
}

/**
 * Extrae la IP del cliente de los headers HTTP entrantes.
 *
 * Usa la ÚLTIMA entrada de X-Forwarded-For: es el hop que añade el proxy
 * inverso de confianza. Las entradas anteriores las puede falsificar el
 * cliente (Traefik añade al XFF, no lo sobreescribe), así que tomar la
 * primera permitiría evadir el rate limit (verificado en A2).
 *
 * Config recomendada en Traefik (el XFF solo se confía desde el proxy real):
 *
 *   [entryPoints.web.forwardedHeaders]
 *     trustedIPs = "127.0.0.1/32, <CIDR-de-la-red-docker>"
 *   [entryPoints.websecure.forwardedHeaders]
 *     trustedIPs = "127.0.0.1/32, <CIDR-de-la-red-docker>"
 *
 * Fallback: `x-real-ip` y, en último caso, "127.0.0.1". El fallback solo
 * aplica en desarrollo sin proxy; en producción el proxy SIEMPRE debe
 * enviar XFF, si no todas las requests comparten bucket y un abusador
 * podría bloquear a todos.
 *
 * @param headerStore - Headers de la request (next/headers o Fetch API).
 * @returns La IP del cliente a usar como clave de rate limit.
 */
export function extractClientIp(headerStore: Headers): string {
  const xff = headerStore.get("x-forwarded-for");
  if (xff !== null) {
    const parts = xff.split(",");
    for (let i = parts.length - 1; i >= 0; i -= 1) {
      const candidate = parts[i]?.trim();
      if (candidate !== undefined && candidate.length > 0) {
        return candidate;
      }
    }
  }
  const realIp = headerStore.get("x-real-ip");
  if (realIp !== null && realIp.trim().length > 0) {
    return realIp.trim();
  }
  return "127.0.0.1";
}

// --- Rate limiting por sesión para rutas API ---

type SessionLimitEntry = {
  count: number;
  resetAt: number;
};

const sessionLimits = new Map<string, SessionLimitEntry>();

const API_MAX_REQUESTS = 10;
const API_WINDOW_MS = 60 * 1000; // 1 minuto
const MAX_TRACKED_SESSIONS = 10_000;

/** Mantiene el mapa de sesiones bajo el tope, evicting ventanas expiradas o las más antiguas. */
function evictSessionsIfFull(): void {
  while (sessionLimits.size >= MAX_TRACKED_SESSIONS) {
    const now = Date.now();
    for (const [token, entry] of sessionLimits) {
      if (entry.resetAt <= now) {
        sessionLimits.delete(token);
      }
    }
    if (sessionLimits.size < MAX_TRACKED_SESSIONS) return;

    let oldestToken: string | null = null;
    let oldestReset = Infinity;
    for (const [token, entry] of sessionLimits) {
      if (entry.resetAt < oldestReset) {
        oldestReset = entry.resetAt;
        oldestToken = token;
      }
    }
    if (oldestToken === null) break;
    sessionLimits.delete(oldestToken);
  }
}

/**
 * Verifica si una sesión ha excedido el límite de requests por ventana de tiempo.
 * @param sessionToken - Token de sesión del usuario.
 * @returns true si la sesión está limitada, false si puede continuar.
 */
export function isSessionRateLimited(sessionToken: string): boolean {
  const entry = sessionLimits.get(sessionToken);
  if (!entry) {
    return false;
  }
  if (Date.now() > entry.resetAt) {
    sessionLimits.delete(sessionToken);
    return false;
  }
  return entry.count >= API_MAX_REQUESTS;
}

/**
 * Incrementa el contador de requests para una sesión.
 * @param sessionToken - Token de sesión del usuario.
 */
export function recordSessionRequest(sessionToken: string): void {
  evictSessionsIfFull();
  const entry = sessionLimits.get(sessionToken);
  if (!entry || Date.now() > entry.resetAt) {
    sessionLimits.set(sessionToken, { count: 1, resetAt: Date.now() + API_WINDOW_MS });
    return;
  }
  entry.count += 1;
}