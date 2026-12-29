import { mkdirSync, rmSync, statSync, utimesSync, writeFileSync, readFileSync } from "node:fs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";

import { logger } from "../utils/logger";
import { getSchedulesDir } from "./storage";

const LOCK_STALE_MS = 30 * 60 * 1000;

/** Intervalo del heartbeat que refresca el mtime del lock (ver A16). */
export const LOCK_HEARTBEAT_MS = 60 * 1000;

const TOKEN_FILENAME = "token";

/** Locks sostenidos por este proceso: scheduleId → token escrito en el lock dir. */
const heldTokens = new Map<string, string>();
/** Timers de heartbeat por schedule. */
const heartbeats = new Map<string, ReturnType<typeof setInterval>>();

function lockDirPath(scheduleId: string): string {
  const safe = scheduleId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return path.join(getSchedulesDir(), `${safe}.lock`);
}

function tokenFilePath(scheduleId: string): string {
  return path.join(lockDirPath(scheduleId), TOKEN_FILENAME);
}

function readLockToken(scheduleId: string): string | null {
  try {
    return readFileSync(tokenFilePath(scheduleId), "utf-8").trim();
  } catch {
    return null;
  }
}

/** Comparación de tokens a prueba de timing (hash + timingSafeEqual). */
function tokenEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

function touchLockDir(scheduleId: string): void {
  try {
    const now = new Date();
    utimesSync(lockDirPath(scheduleId), now, now);
  } catch {
    // El lock puede haber sido liberado externamente; el heartbeat se detendrá solo.
  }
}

function stopHeartbeat(scheduleId: string): void {
  const timer = heartbeats.get(scheduleId);
  if (timer !== undefined) {
    clearInterval(timer);
    heartbeats.delete(scheduleId);
  }
}

/**
 * Heartbeat (A16): mientras el lock está tomado, refresca su mtime cada
 * LOCK_HEARTBEAT_MS y verifica que el token en disco siga siendo el nuestro.
 * Si la propiedad cambió (otro proceso lo recuperó), el heartbeat se detiene.
 */
function startHeartbeat(scheduleId: string): void {
  stopHeartbeat(scheduleId);
  const timer = setInterval(() => {
    const ourToken = heldTokens.get(scheduleId);
    if (ourToken === undefined) {
      stopHeartbeat(scheduleId);
      return;
    }
    const diskToken = readLockToken(scheduleId);
    if (diskToken === null || !tokenEquals(ourToken, diskToken)) {
      stopHeartbeat(scheduleId);
      return;
    }
    touchLockDir(scheduleId);
  }, LOCK_HEARTBEAT_MS);
  // No bloquear la salida del proceso por el heartbeat.
  timer.unref?.();
  heartbeats.set(scheduleId, timer);
}

/**
 * Intenta adquirir un lock exclusivo para un schedule.
 *
 * El lock es un directorio atómico (mkdir) que contiene un archivo `token`
 * con un valor único aleatorio. Mientras se sostiene, un heartbeat refresca
 * el mtime cada 60s; la recuperación de locks stale (mtime > 30 min) y la
 * liberación solo operan con verificación de token/estado (ver A16).
 *
 * @param scheduleId - Identificador del schedule a bloquear.
 * @returns `true` si se obtuvo el lock, `false` si ya está ocupado o no se pudo adquirir.
 */
export function acquireLock(scheduleId: string): boolean {
  const dir = lockDirPath(scheduleId);

  try {
    mkdirSync(dir, { recursive: false });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") return false;
    if (!isLockStale(dir)) return false;

    logger.warn({ scheduleId }, "Stale schedule lock detected, removing");
    try {
      // Re-verificar staleness justo antes de borrar (reduce la ventana TOCTOU:
      // con el heartbeat activo, un lock vivo tiene mtime < 60s).
      if (!isLockStale(dir)) return false;
      rmSync(dir, { recursive: true, force: true });
    } catch {
      return false;
    }
    try {
      mkdirSync(dir, { recursive: false });
    } catch {
      return false;
    }
  }

  const token = randomBytes(16).toString("hex");
  try {
    writeFileSync(tokenFilePath(scheduleId), token, "utf-8");
  } catch {
    // Sin token no podemos garantizar propiedad; descartar el lock.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return false;
  }

  heldTokens.set(scheduleId, token);
  startHeartbeat(scheduleId);
  return true;
}

/**
 * Libera el lock de un schedule eliminando su directorio.
 *
 * Solo elimina el lock si el token en disco coincide con el que este proceso
 * escribió al adquirirlo (ver A16): si otro proceso lo recuperó como stale y
 * tomó posesión con un token nuevo, este lock NO se toca. Si el lock no
 * existe o hay un error de I/O, se loguea un warning pero no se lanza (fail-safe).
 *
 * @param scheduleId - Identificador del schedule cuyo lock se desea liberar.
 *
 * @edge-cases
 * - Si el lock ya fue liberado previamente, la operación es un no-op.
 * - Si el token en disco no coincide, se conserva el lock ajeno y se loguea.
 */
export function releaseLock(scheduleId: string): void {
  stopHeartbeat(scheduleId);
  const ourToken = heldTokens.get(scheduleId);
  heldTokens.delete(scheduleId);

  const diskToken = readLockToken(scheduleId);
  if (ourToken === undefined || diskToken === null) {
    return;
  }
  if (!tokenEquals(ourToken, diskToken)) {
    logger.warn({ scheduleId }, "Schedule lock token mismatch; keeping foreign lock");
    return;
  }

  try {
    rmSync(lockDirPath(scheduleId), { recursive: true, force: true });
  } catch (err) {
    logger.warn(
      { scheduleId, err: err instanceof Error ? err.message : String(err) },
      "Failed to release schedule lock",
    );
  }
}

function isLockStale(dir: string): boolean {
  try {
    const stat = statSync(dir);
    return Date.now() - stat.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}