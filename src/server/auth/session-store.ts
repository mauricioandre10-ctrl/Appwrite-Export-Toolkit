import { randomBytes } from "node:crypto";

/**
 * Store de sesiones en memoria (token → { user, expiresAt }).
 *
 * El token es un valor OPACO aleatorio (crypto.randomBytes(32), base64url):
 * no se deriva de las credenciales, por lo que robar la formula no permite
 * computar sesiones (ver A1 en docs/CORRECCIONES-2026-12-29.md).
 *
 * - Expiración deslizante de 8 horas: cada validación exitosa renueva el TTL.
 * - Logout llama a {@link destroySession} y revoca la sesión de verdad.
 * - IMPORTANTE: el store es en memoria; reiniciar el proceso invalida todas
 *   las sesiones (el usuario deberá volver a iniciar sesión). Aceptable para
 *   un despliegue de una sola réplica (Dokploy).
 */

/** Duración por defecto de una sesión (8 horas, deslizante). */
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** Tope de sesiones concurrentes (protección de memoria). */
const MAX_SESSIONS = 10_000;

type SessionEntry = {
  user: string;
  expiresAt: number;
  ttlMs: number;
};

const sessions = new Map<string, SessionEntry>();

function evictExpired(): void {
  const now = Date.now();
  for (const [token, entry] of sessions) {
    if (now > entry.expiresAt) {
      sessions.delete(token);
    }
  }
}

function evictOldestIfNeeded(): void {
  if (sessions.size < MAX_SESSIONS) return;
  // Evict first the session closest to expiring.
  let oldestToken: string | null = null;
  let oldestExpiry = Infinity;
  for (const [token, entry] of sessions) {
    if (entry.expiresAt < oldestExpiry) {
      oldestExpiry = entry.expiresAt;
      oldestToken = token;
    }
  }
  if (oldestToken !== null) {
    sessions.delete(oldestToken);
  }
}

export type CreateSessionOptions = {
  /** Overrides the default 8h TTL. Mainly useful for tests. */
  ttlMs?: number;
};

/**
 * Creates a new session for `user` and returns its opaque random token.
 * The token must be stored in the session cookie; the mapping lives here.
 *
 * @param user - Authenticated user name.
 * @param options - Optional overrides (e.g. custom TTL for tests).
 * @returns The random session token (base64url, 32 bytes of entropy).
 */
export function createSession(user: string, options: CreateSessionOptions = {}): string {
  evictExpired();
  evictOldestIfNeeded();
  const token = randomBytes(32).toString("base64url");
  const ttlMs = options.ttlMs ?? SESSION_TTL_MS;
  sessions.set(token, { user, expiresAt: Date.now() + ttlMs, ttlMs });
  return token;
}

/**
 * Validates a session token: it must exist in the store and not be expired.
 * A successful validation slides (refreshes) the expiry by the session's TTL.
 *
 * @param token - Session token from the cookie (may be undefined).
 * @returns true if the session is valid.
 */
export function isValidSessionToken(token: string | undefined): boolean {
  if (!token) {
    return false;
  }
  const entry = sessions.get(token);
  if (!entry) {
    return false;
  }
  const now = Date.now();
  if (now > entry.expiresAt) {
    sessions.delete(token);
    return false;
  }
  // Sliding expiration: refresh on activity.
  entry.expiresAt = now + entry.ttlMs;
  return true;
}

/**
 * Revokes a session for real (logout). Subsequent validations of the token fail.
 *
 * @param token - Session token to destroy (may be undefined).
 */
export function destroySession(token: string | undefined): void {
  if (!token) {
    return;
  }
  sessions.delete(token);
}