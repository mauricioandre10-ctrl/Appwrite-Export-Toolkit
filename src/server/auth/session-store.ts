import fs from "node:fs/promises";
import { accessSync, constants, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { logger } from "../utils/logger";

/**
 * Store de sesiones (A1) — tokens opacos aleatorios (crypto.randomBytes(32),
 * base64url): no se deriva de las credenciales, por lo que robar la formula no
 * permite computar sesiones (ver A1 en docs/CORRECCIONES-2026-12-29.md).
 *
 * - Expiración deslizante de 8 horas: cada validación exitosa renueva el TTL.
 * - Logout llama a {@link destroySession} y revoca la sesión de verdad.
 * - DURABILIDAD: las sesiones se persisten en `<data-dir>/.sessions/sessions.json`
 *   (escritura atómica tmp+rename, permisos 0600) para sobrevivir reinicios del
 *   proceso (redeploys en Dokploy). Antes el store era solo-en-memoria y cada
 *   redeploy desconectaba a todos los usuarios: la cookie vieja devolvía 401 en
 *   cada API y el cliente redirigía al login con "sesión expirada", aunque la
 *   causa real fuera el reinicio del contenedor.
 * - El Map en memoria sigue siendo la fuente de verdad para lecturas
 *   sincrónicas (`isValidSessionToken` es sync y se usa en server components y
 *   route handlers); la carga desde disco es sincrónica al importar el módulo
 *   (las sesiones están listas antes de la primera request) y las escrituras
 *   son asíncronas con debounce de 1s (el sliding TTL refrescaría una entrada
 *   por request; el debounce limita el I/O).
 * - Una sola réplica: el archivo no se comparte entre procesos ni réplicas
 *   (Dokploy despliega una sola réplica).
 */

/** Nombre del directorio de sesiones dentro del data dir (como `.jobs`/`.schedules`). */
const SESSIONS_DIRNAME = ".sessions";

/** Nombre del archivo JSON que persiste las sesiones. */
const SESSIONS_FILENAME = "sessions.json";

/** Duración por defecto de una sesión (8 horas, deslizante). */
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** Tope de sesiones concurrentes (protección de memoria). */
const MAX_SESSIONS = 10_000;

/** Debounce de las escrituras asíncronas a disco. */
const PERSIST_DEBOUNCE_MS = 1_000;

type SessionEntry = {
  user: string;
  expiresAt: number;
  ttlMs: number;
};

/** Schema del archivo sessions.json: un archivo corrupto → store vacío + warn. */
const sessionsFileSchema = z.record(
  z.string(),
  z.object({ user: z.string(), expiresAt: z.number(), ttlMs: z.number() }),
);

const sessions = new Map<string, SessionEntry>();

let cachedDir: string | null = null;
let loaded = false;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Indica si la persistencia en disco está activa. Override explícito con
 * `SESSION_PERSIST` ("1" encendido / "0" apagado); por defecto queda
 * encendida FUERA de tests (vitest establece VITEST=true), para que la suite
 * siga siendo hermética (sin escrituras a disco).
 */
function persistenceEnabled(): boolean {
  if (process.env.SESSION_PERSIST === "1") return true;
  if (process.env.SESSION_PERSIST === "0") return false;
  return process.env.VITEST !== "true";
}

/**
 * Resuelve (y cachea) el directorio de sesiones siguiendo la misma convención
 * que `.jobs` y `.schedules`: BACKUP_OUTPUT_DIR → /data → <cwd>/.data.
 *
 * @returns Ruta absoluta del directorio, o null si no hay ninguno escribible.
 */
function resolveSessionsDir(): string | null {
  if (cachedDir !== null) return cachedDir;

  const candidates = [
    process.env.BACKUP_OUTPUT_DIR,
    "/data",
    path.resolve(process.cwd(), ".data"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate, SESSIONS_DIRNAME);
    try {
      mkdirSync(resolved, { recursive: true });
      accessSync(resolved, constants.W_OK);
      cachedDir = resolved;
      return resolved;
    } catch {
      // try next candidate
    }
  }

  // M11 (desviación documentada): a diferencia de jobs/backups, aquí NO se
  // lanza — un fallo del directorio de sesiones no debe impedir que el
  // servidor arranque. Se loguea el error con fuerza y se sigue en memoria
  // (las sesiones se perderán en el reinicio, pero el backup funciona).
  if (process.env.NODE_ENV === "production") {
    logger.error(
      "No writable sessions directory. Set BACKUP_OUTPUT_DIR to a writable path (e.g. /data). Sessions will be lost on restart.",
    );
    return null;
  }

  // En dev el fallback a tmpdir es aceptable (no hay volumen persistente).
  const fallback = path.join(os.tmpdir(), SESSIONS_DIRNAME);
  try {
    mkdirSync(fallback, { recursive: true });
    cachedDir = fallback;
    return fallback;
  } catch {
    return null;
  }
}

/**
 * Carga sincrónica de sessions.json al importar el módulo (una sola vez por
 * instancia). Las sesiones quedan disponibles antes de la primera request;
 * un archivo inexistente (primer arranque) o corrupto deja el store vacío.
 */
function loadFromDisk(): void {
  if (loaded) return;
  loaded = true;

  if (!persistenceEnabled()) return;

  const dir = resolveSessionsDir();
  if (dir === null) return;

  const file = path.join(dir, SESSIONS_FILENAME);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Could not read sessions file; starting with empty store",
      );
    }
    return; // ENOENT: primer arranque, aún no hay archivo.
  }

  try {
    const parsed = sessionsFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      logger.warn("Sessions file is corrupt; starting with empty store");
      return;
    }
    const now = Date.now();
    let count = 0;
    for (const [token, entry] of Object.entries(parsed.data)) {
      if (now <= entry.expiresAt && sessions.size < MAX_SESSIONS) {
        sessions.set(token, entry);
        count += 1;
      }
    }
    logger.info({ dir, count }, "Sessions loaded from disk");
  } catch {
    logger.warn("Sessions file is not valid JSON; starting with empty store");
  }
}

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

/**
 * Escritura atómica del store a disco: archivo tmp (permisos 0600, solo el
 * owner puede leer los tokens) + rename. Nunca deja un archivo a medio
 * escribir; los tokens jamás se loguean.
 */
async function persistToDisk(): Promise<void> {
  const dir = resolveSessionsDir();
  if (dir === null) return;

  const now = Date.now();
  const data: Record<string, SessionEntry> = {};
  for (const [token, entry] of sessions) {
    if (now <= entry.expiresAt) data[token] = entry;
  }

  const tmp = path.join(dir, `${SESSIONS_FILENAME}.tmp`);
  const file = path.join(dir, SESSIONS_FILENAME);
  try {
    await fs.writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await fs.rename(tmp, file);
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, "Session persistence failed");
  }
}

/** Programa un flush con debounce (una escritura como máximo cada PERSIST_DEBOUNCE_MS). */
function schedulePersist(): void {
  if (!persistenceEnabled() || persistTimer !== null) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistToDisk();
  }, PERSIST_DEBOUNCE_MS);
}

export type CreateSessionOptions = {
  /** Overrides the default 8h TTL. Mainly useful for tests. */
  ttlMs?: number;
};

/**
 * Creates a new session for `user` and returns its opaque random token.
 * The token must be stored in the session cookie; the mapping lives here
 * (en memoria + persistido en disco con debounce).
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
  schedulePersist();
  logger.info({ user }, "Session created");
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
    schedulePersist();
    return false;
  }
  // Sliding expiration: refresh on activity.
  entry.expiresAt = now + entry.ttlMs;
  schedulePersist();
  return true;
}

/**
 * Revokes a session for real (logout). Subsequent validations of the token fail.
 * La revocación se persiste para que sobreviva a un reinicio posterior.
 *
 * @param token - Session token to destroy (may be undefined).
 */
export function destroySession(token: string | undefined): void {
  if (!token) {
    return;
  }
  const existed = sessions.delete(token);
  if (existed) {
    schedulePersist();
    logger.info("Session destroyed");
  }
}

/**
 * Hook de test (convención `_` como `_jobLockCount` en progress-store):
 * flush inmediato de las escrituras pendientes, cancelando el debounce.
 * No-op si la persistencia está desactivada.
 */
export function _persistSessionsNow(): Promise<void> {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!persistenceEnabled()) return Promise.resolve();
  return persistToDisk();
}

// Carga diferida al importar el módulo: las sesiones persistidas están
// disponibles antes de que el primer request valide su cookie.
loadFromDisk();