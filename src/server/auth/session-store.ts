import fs from "node:fs/promises";
import { accessSync, constants, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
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
 *
 * ARQUITECTURA (diseño disk-authoritative): en Next 16 las route handlers y
 * los server components/actions NO comparten la instancia del módulo (dos Maps
 * en memoria separados dentro del mismo proceso). Síntoma en producción
 * (logs 2026-12-29 13:07): el login creaba la sesión y la página la veía, pero
 * `POST /api/export` devolvía 401 dos segundos después con la misma cookie.
 * Por eso el estado compartido es el DISCO (`<data-dir>/.sessions/sessions.json`,
 * misma convención de dirs que `.jobs`/`.schedules`), no el Map:
 *
 * - `createSession`/`destroySession` escriben el archivo de forma SÍNCRONA
 *   (tmp + rename, permisos 0600): el cambio es visible para las demás
 *   instancias antes de que el redirect del login llegue al navegador.
 * - Cada `isValidSessionToken` hace un `statSync` barato del archivo; si el
 *   mtime/tamaño cambiaron, recarga el Map desde disco. Las instancias se
 *   sincronizan en la siguiente request (login/logout/creación se propagan).
 * - El sliding TTL se persiste con debounce async (1s) para no escribir disco
 *   en cada request; la propagación de esos refrescos es tolerante (solo
 *   alargan expiraciones, y cualquier validación las vuelve a refrescar).
 * - Los tokens jamás se loguean; archivo corrupto → warn + store tal cual
 *   (el próximo write lo repara; se actualiza el mtime cache para no spamear).
 * - Límite conocido: una sola réplica. Con dos contenedores sobre el mismo
 *   volumen, los writes concurrentes son last-writer-wins (aceptable: Dokploy
 *   despliega una réplica).
 */

/** Nombre del directorio de sesiones dentro del data dir (como `.jobs`/`.schedules`). */
const SESSIONS_DIRNAME = ".sessions";

/** Nombre del archivo JSON que persiste las sesiones. */
const SESSIONS_FILENAME = "sessions.json";

/** Duración por defecto de una sesión (8 horas, deslizante). */
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

/** Tope de sesiones concurrentes (protección de memoria). */
const MAX_SESSIONS = 10_000;

/** Debounce de las escrituras async del sliding TTL. */
const PERSIST_DEBOUNCE_MS = 1_000;

type SessionEntry = {
  user: string;
  expiresAt: number;
  ttlMs: number;
};

/** Schema del archivo sessions.json: un archivo corrupto → warn + store actual. */
const sessionsFileSchema = z.record(
  z.string(),
  z.object({ user: z.string(), expiresAt: z.number(), ttlMs: z.number() }),
);

const sessions = new Map<string, SessionEntry>();

let cachedDir: string | null = null;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

/** Mtime/tamaño de la última lectura del archivo (detección de cambios entre instancias). */
let lastMtimeMs = -1;
let lastSize = -1;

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

/** Stat del archivo de sesiones; null si no existe (o no se puede leer). */
function statSessionsFile(file: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(file);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * Recarga el Map desde el archivo (síncrono) y actualiza la caché de
 * mtime/tamaño. Archivo ausente → store vacío; corrupto → warn + caché
 * actualizada (no se reintenta el parse hasta el próximo cambio).
 */
function reloadFromDisk(): void {
  const dir = resolveSessionsDir();
  if (dir === null) return;

  const file = path.join(dir, SESSIONS_FILENAME);
  const st = statSessionsFile(file);
  if (st === null) {
    // El archivo ya no existe (borrado externo): store vacío.
    sessions.clear();
    lastMtimeMs = -1;
    lastSize = -1;
    return;
  }

  try {
    const raw = readFileSync(file, "utf8");
    const parsed = sessionsFileSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) {
      logger.warn("Sessions file is corrupt; keeping current store until next write");
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
      return;
    }
    const now = Date.now();
    sessions.clear();
    for (const [token, entry] of Object.entries(parsed.data)) {
      if (now <= entry.expiresAt && sessions.size < MAX_SESSIONS) {
        sessions.set(token, entry);
      }
    }
    lastMtimeMs = st.mtimeMs;
    lastSize = st.size;
  } catch {
    logger.warn("Sessions file is not valid JSON; keeping current store until next write");
    lastMtimeMs = st.mtimeMs;
    lastSize = st.size;
  }
}

/**
 * Barato stat por request: si el archivo cambió (otra instancia creó/revocó
 * una sesión, o wrote un slide), recarga el Map. Es el mecanismo que mantiene
 * sincronizadas las distintas instancias del módulo (route handlers vs
 * server components/actions) sin depender de compartir memoria.
 */
function refreshIfChanged(): void {
  if (!persistenceEnabled()) return;
  const dir = resolveSessionsDir();
  if (dir === null) return;

  const file = path.join(dir, SESSIONS_FILENAME);
  const st = statSessionsFile(file);
  if (st === null) {
    if (lastMtimeMs !== -1) reloadFromDisk(); // había contenido y desapareció
    return;
  }
  if (st.mtimeMs !== lastMtimeMs || st.size !== lastSize) {
    reloadFromDisk();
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

/** Serializa el Map (descartando expiradas) al objeto del archivo. */
function serializeSessions(): Record<string, SessionEntry> {
  const now = Date.now();
  const data: Record<string, SessionEntry> = {};
  for (const [token, entry] of sessions) {
    if (now <= entry.expiresAt) data[token] = entry;
  }
  return data;
}

/**
 * Escritura SÍNCRONA y atómica (tmp 0600 + rename) usada en login/logout:
 * el cambio debe ser visible para las demás instancias del módulo antes de
 * que el navegador reciba el redirect. Bloquea el event loop ~1ms; aceptable
 * porque login/logout son raros.
 */
function flushSyncNow(): void {
  if (!persistenceEnabled()) return;
  const dir = resolveSessionsDir();
  if (dir === null) return;

  const file = path.join(dir, SESSIONS_FILENAME);
  const tmp = path.join(dir, `${SESSIONS_FILENAME}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(serializeSessions()), { mode: 0o600 });
    renameSync(tmp, file);
    const st = statSessionsFile(file);
    if (st !== null) {
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
    }
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, "Session persistence failed");
  }
}

/**
 * Escritura asíncrona (debounce) para los slides del TTL: una escritura como
 * máximo cada PERSIST_DEBOUNCE_MS aunque haya activity sostenida.
 */
async function persistToDisk(): Promise<void> {
  const dir = resolveSessionsDir();
  if (dir === null) return;

  const file = path.join(dir, SESSIONS_FILENAME);
  const tmp = path.join(dir, `${SESSIONS_FILENAME}.tmp`);
  try {
    await fs.writeFile(tmp, JSON.stringify(serializeSessions()), { mode: 0o600 });
    await fs.rename(tmp, file);
    const st = statSessionsFile(file);
    if (st !== null) {
      lastMtimeMs = st.mtimeMs;
      lastSize = st.size;
    }
  } catch (err) {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, "Session persistence failed");
  }
}

/** Programa un flush async con debounce (para slides del TTL). */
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
 * The token must be stored in the session cookie; el estado compartido vive en
 * el archivo (flush síncrono) y el Map es la caché local de cada instancia.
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
  flushSyncNow();
  logger.info({ user }, "Session created");
  return token;
}

/**
 * Validates a session token: it must exist in the store and not be expired.
 * A successful validation slides (refreshes) the expiry by the session's TTL.
 * Antes de consultar el Map se hace refreshIfChanged() (stat barato) para que
 * las sesiones creadas/revocadas por OTRA instancia del módulo (p. ej. el
 * login en server actions vs route handlers) sean visibles de inmediato.
 *
 * @param token - Session token from the cookie (may be undefined).
 * @returns true if the session is valid.
 */
export function isValidSessionToken(token: string | undefined): boolean {
  if (!token) {
    return false;
  }
  refreshIfChanged();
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
 * La revocación se persiste de forma síncrona para que las demás instancias
 * (route handlers) la vean en su siguiente request.
 *
 * @param token - Session token to destroy (may be undefined).
 */
export function destroySession(token: string | undefined): void {
  if (!token) {
    return;
  }
  const existed = sessions.delete(token);
  if (existed) {
    flushSyncNow();
    logger.info("Session destroyed");
  }
}

/**
 * Hook de test (convención `_` como `_jobLockCount` en progress-store):
 * flush inmediato de los slides pendientes (cancela el debounce). No-op si la
 * persistencia está desactivada.
 */
export function _persistSessionsNow(): Promise<void> {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!persistenceEnabled()) return Promise.resolve();
  return persistToDisk();
}

// Carga inicial al importar el módulo: puebla el Map con las sesiones
// persistidas (sobreviven reinicios y redeploys) y fija la caché de mtime.
if (persistenceEnabled()) {
  reloadFromDisk();
}