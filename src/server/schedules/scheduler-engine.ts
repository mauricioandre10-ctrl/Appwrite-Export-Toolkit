import { Cron } from "croner";
import { readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

import { logger } from "../utils/logger";
import { cleanupOldJobs } from "../import/progress-store";
import { acquireLock, releaseLock } from "./lock";
import { getSchedule, getSchedulesDir, listSchedules } from "./storage";
import type { Schedule } from "./types";

const jobs = new Map<string, Cron>();

/** Ticks en vuelo (promesas), para el drain del shutdown (ver A18). */
const inflightTicks = new Set<Promise<void>>();

/** Tope por defecto del drain al apagar (ver A18). */
const SHUTDOWN_DRAIN_MS = 30_000;

/** Archivo donde la instancia dueña del engine publica su estado (ver /api/health). */
const ENGINE_STATE_FILENAME = "engine-state.json";

/** Intervalo del watcher: escanea el dir de schedules buscando cambios (fingerprint). */
const WATCH_INTERVAL_MS = 5_000;

/** Heartbeat: la instancia dueña reescribe engine-state.json cada este intervalo. */
const STATE_HEARTBEAT_MS = 30_000;

/** Ventana de validez de engine-state.json (dentro de ella, el owner se supone vivo). */
const STATE_FRESH_MS = 90_000;

/** Schema del estado publicado por la instancia dueña. */
const engineStateSchema = z.object({
  registered: z.number(),
  ids: z.array(z.string()),
  updatedAt: z.number(),
});

let watchTimer: ReturnType<typeof setInterval> | null = null;
let lastFingerprint = "";
let lastStateWriteMs = 0;

function computeNextRun(schedule: Schedule): string | undefined {
  try {
    const next = new Cron(schedule.cronExpression, { timezone: schedule.timezone }).nextRun();
    return next ? next.toISOString() : undefined;
  } catch (err) {
    logger.warn(
      { id: schedule.id, err: err instanceof Error ? err.message : String(err) },
      "Failed to compute next run",
    );
    return undefined;
  }
}

// Flujo de cada tick del cron:
// 1) Intentamos adquirir un lock por ID para evitar ejecuciones
//    superpuestas (por ejemplo si un tick anterior aún no terminó).
// 2) Si el lock se obtuvo, importamos dinámicamente schedule-runner
//    y ejecutamos la exportación programada. El import es lazy para
//    no cargar módulos innecesariamente al arrancar el servidor.
// 3) En el finally, siempre liberamos el lock sin importar si hubo
//    éxito o error, para que el próximo tick pueda ejecutarse, y
//    encolamos la limpieza de jobs viejos (ver A18).
async function handleTick(schedule: Schedule): Promise<void> {
  if (!acquireLock(schedule.id)) {
    logger.info({ id: schedule.id, name: schedule.name }, "Schedule skipped (already running)");
    return;
  }

  logger.info(
    { id: schedule.id, name: schedule.name, module: schedule.module, trigger: "scheduled" },
    "Schedule triggered (cron tick)",
  );

  try {
    const { runScheduledExport } = await import("./schedule-runner");
    await runScheduledExport(schedule, "scheduled");
  } catch (err) {
    logger.error(
      { id: schedule.id, name: schedule.name, err: err instanceof Error ? err.message : String(err) },
      "Schedule tick crashed (unexpected)",
    );
  } finally {
    releaseLock(schedule.id);
    // A18: acotar el crecimiento de .jobs/ al final de cada tick.
    void cleanupOldJobs().catch((err: unknown) => {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "cleanupOldJobs failed");
    });
  }
}

function makeCron(schedule: Schedule): Cron {
  return new Cron(
    schedule.cronExpression,
    {
      name: `schedule-${schedule.id}`,
      timezone: schedule.timezone,
      protect: true,
    },
    () => {
      const tick = handleTick(schedule).catch((err) => {
        logger.error(
          { id: schedule.id, err: err instanceof Error ? err.message : String(err) },
          "Unhandled schedule tick error",
        );
      });
      inflightTicks.add(tick);
      void tick.finally(() => {
        inflightTicks.delete(tick);
      });
    },
  );
}

/**
 * Registra un schedule en el motor de cron.
 *
 * Si ya existía un job con el mismo ID, se detiene primero. La próxima
 * ejecución NO se persiste: la UI la recalcula en vivo con {@link getNextRun}.
 *
 * @param schedule - El schedule a registrar con su expresión cron y timezone.
 * @returns `true` si se registró correctamente, `false` si la expresión cron es inválida.
 */
export function register(schedule: Schedule): boolean {
  if (jobs.has(schedule.id)) {
    unregister(schedule.id);
  }

  try {
    const cron = makeCron(schedule);
    jobs.set(schedule.id, cron);
    logger.info(
      { id: schedule.id, name: schedule.name, cron: schedule.cronExpression, timezone: schedule.timezone },
      "Schedule registered",
    );
    return true;
  } catch (err) {
    logger.error(
      { id: schedule.id, cron: schedule.cronExpression, err: err instanceof Error ? err.message : String(err) },
      "Failed to register schedule (invalid cron expression?)",
    );
    return false;
  }
}

/**
 * Desregistra un schedule y detiene su job de cron asociado.
 *
 * Limpia el mapa interno de jobs.
 *
 * @param id - El identificador del schedule a desregistrar.
 * @returns `true` si se encontró y detuvo el job, `false` si no existía.
 */
export function unregister(id: string): boolean {
  const cron = jobs.get(id);
  if (cron === undefined) return false;
  cron.stop();
  jobs.delete(id);
  logger.info({ id }, "Schedule unregistered");
  return true;
}

/**
 * Verifica si un schedule está registrado activamente en el motor.
 *
 * @param id - El identificador del schedule a consultar.
 * @returns `true` si el schedule tiene un job de cron activo, `false` en caso contrario.
 */
export function isRegistered(id: string): boolean {
  return jobs.has(id);
}

// ---------------------------------------------------------------------------
// Coordinación multi-instancia (Next 16): las route handlers y la
// instrumentation NO comparten el módulo (dos Maps `jobs` separados en el
// mismo proceso — verificado en logs de producción 2026-12-29: /api/health
// reportaba 0 crons activos teniendo la instancia dueña 1). El estado
// compartido es el DISCO:
//
// - La instancia dueña (la que ejecutó {@link bootstrap}) publica su estado en
//   `<schedules-dir>/engine-state.json` (heartbeat cada STATE_HEARTBEAT_MS) y
//   {@link getSchedulerStatus} lo consume como fallback → /api/health deja de
//   mentir y el aviso de "programador no sincronizado" desaparece.
// - El mismo owner vigila una fingerprint del dir de schedules (nombres+mtimes,
//   excluyendo locks/tmp/state): creaciones, ediciones y borrados hechos desde
//   la UI (route handlers, que escriben a disco) se propagan al engine en
//   WATCH_INTERVAL_MS sin reiniciar el servidor. Sin esto, un schedule BORRADO
//   seguiría disparando su cron huérfano hasta el próximo reinicio.
// - Los disparos duplicados (owner + route con crons propios) ya están
//   acotados por el lock en disco de ./lock (mkdir atómico + token + heartbeat).
// ---------------------------------------------------------------------------

/** Escribe (atómico) el estado del engine para las demás instancias. */
function writeEngineState(): void {
  try {
    const state = { registered: jobs.size, ids: Array.from(jobs.keys()), updatedAt: Date.now() };
    const file = path.join(getSchedulesDir(), ENGINE_STATE_FILENAME);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), "utf-8");
    renameSync(tmp, file);
    lastStateWriteMs = Date.now();
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Engine state write failed");
  }
}

/**
 * Lee el estado publicado por la instancia dueña. Solo es válido si el
 * archivo es reciente (mtime < STATE_FRESH_MS): un archivo viejo significa
 * owner muerto o scheduler deshabilitado, y reportarlo mentiría.
 */
function readEngineState(): { registered: number; ids: string[]; updatedAt: number } | null {
  try {
    const file = path.join(getSchedulesDir(), ENGINE_STATE_FILENAME);
    const st = statSync(file);
    if (Date.now() - st.mtimeMs > STATE_FRESH_MS) return null;
    const parsed = engineStateSchema.safeParse(JSON.parse(readFileSync(file, "utf-8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Huella del contenido del dir de schedules: `<nombre>:<mtime>` de cada
 * archivo, excluyendo locks (dirs), temporales y el propio engine-state.
 * Detecta creaciones, ediciones y borrados de schedules.
 */
function scheduleFingerprint(): string {
  let entries: string[];
  try {
    entries = readdirSync(getSchedulesDir());
  } catch {
    return "";
  }
  const parts: string[] = [];
  for (const name of entries.sort()) {
    if (name === ENGINE_STATE_FILENAME || name === `${ENGINE_STATE_FILENAME}.tmp`) continue;
    if (name.endsWith(".lock") || name.endsWith(".tmp")) continue;
    try {
      const st = statSync(path.join(getSchedulesDir(), name));
      if (st.isFile()) parts.push(`${name}:${st.mtimeMs}`);
    } catch {
      // El archivo desapareció entre readdir y stat: se ignora (la huella
      // siguiente lo reflejará).
    }
  }
  return parts.join("|");
}

/**
 * Compara la fingerprint actual con la última vista; si cambió, recarga el
 * engine desde disco. Lo llama el watcher del owner (y los tests vía hook).
 *
 * @returns `true` si el disco cambió y se recargó el engine.
 */
function syncEngineWithDisk(): boolean {
  const fingerprint = scheduleFingerprint();
  if (fingerprint === lastFingerprint) return false;
  lastFingerprint = fingerprint;
  logger.info("Schedules changed on disk; reloading engine");
  reloadAll();
  return true;
}

/** Arranca el watcher del owner (idempotente; timer unref'd). */
function startEngineWatcher(): void {
  if (watchTimer !== null) return;
  lastFingerprint = scheduleFingerprint();
  watchTimer = setInterval(() => {
    try {
      if (syncEngineWithDisk()) return; // reloadAll ya escribió el estado
      if (Date.now() - lastStateWriteMs >= STATE_HEARTBEAT_MS) writeEngineState();
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "Engine watcher error");
    }
  }, WATCH_INTERVAL_MS);
  watchTimer.unref?.();
  logger.info({ intervalMs: WATCH_INTERVAL_MS }, "Engine watcher started");
}

/** Detiene el watcher del owner (shutdown). */
function stopEngineWatcher(): void {
  if (watchTimer !== null) {
    clearInterval(watchTimer);
    watchTimer = null;
  }
  lastFingerprint = "";
}

/**
 * Hook de test (convención `_`): ejecuta un ciclo del watcher sin timers.
 */
export function _syncEngineWithDisk(): boolean {
  return syncEngineWithDisk();
}

/**
 * Detiene todos los jobs activos y vuelve a cargar todos los schedules
 * habilitados desde el storage.
 *
 * Es útil después de cambios manuales en la base de datos de schedules
 * para sincronizar el estado del motor. Publica el resultado en
 * engine-state.json para las demás instancias (ver coordinación multi-instancia).
 *
 * @returns Un objeto con el total de schedules encontrados y cuántos se registraron exitosamente.
 */
export function reloadAll(): { total: number; registered: number } {
  jobs.forEach((cron, id) => {
    cron.stop();
    jobs.delete(id);
  });

  const all = listSchedules();
  let registered = 0;
  for (const schedule of all) {
    if (!schedule.enabled) continue;
    if (register(schedule)) registered += 1;
  }
  logger.info({ total: all.length, registered }, "All schedules reloaded");
  writeEngineState();
  return { total: all.length, registered };
}

/**
 * Punto de entrada para inicializar el motor de schedules al arrancar el servidor.
 *
 * Ejecuta {@link reloadAll} para cargar todos los schedules habilitados y
 * arranca el watcher del directorio (propagación de cambios desde las route
 * handlers sin reiniciar el servidor).
 */
export function bootstrap(): void {
  reloadAll();
  startEngineWatcher();
}

/**
 * Calcula la próxima fecha de ejecución de un schedule según su expresión cron.
 *
 * @param schedule - El schedule cuyo próximo run se quiere calcular.
 * @returns La fecha en formato ISO 8601 o `undefined` si no se pudo calcular.
 */
export function getNextRun(schedule: Schedule): string | undefined {
  return computeNextRun(schedule);
}

/**
 * Actualiza el estado de un schedule después de que fue modificado externamente.
 *
 * Si el schedule ya no existe o está deshabilitado, lo desregistra.
 * Si está habilitado, lo (re)registra para que los cambios surtan efecto.
 *
 * @param id - El identificador del schedule que fue actualizado.
 */
export function refreshAfterPatch(id: string): void {
  const schedule = getSchedule(id);
  if (schedule === null) {
    unregister(id);
    return;
  }
  if (schedule.enabled) {
    register(schedule);
  } else {
    unregister(id);
  }
}

/**
 * Estado del scheduler para /api/health (ver A18).
 *
 * Multi-instancia (Next 16): esta instancia puede no ser la dueña de los
 * crons (instrumentation vs route handlers no comparten el Map `jobs`). Se
 * toma el MÁXIMO entre la vista local y el estado publicado por la instancia
 * dueña en engine-state.json (solo si es reciente). El `total` siempre sale
 * del disco (listSchedules), que es la misma fuente que usa la UI.
 *
 * @returns `{ registered, total }`: cuántos schedules tienen cron activo y
 *   el total de schedules persistidos (incluidos los deshabilitados).
 */
export function getSchedulerStatus(): { registered: number; total: number } {
  const state = readEngineState();
  return {
    registered: Math.max(jobs.size, state?.registered ?? 0),
    total: listSchedules().length,
  };
}

/**
 * Detiene todos los jobs de cron activos, espera el drain de los ticks en
 * vuelo (acotado, por defecto ~30s) y limpia el mapa interno.
 *
 * Se llama durante el apagado ordenado del servidor (SIGTERM/SIGINT cableados
 * en instrumentation.ts) para no cortar un export a mitad. Si el drain excede
 * el timeout, se loguea un warning y se continúa (el proceso finalizará de
 * todas formas).
 *
 * @param drainTimeoutMs - Tope del drain en milisegundos.
 */
export async function shutdown(drainTimeoutMs: number = SHUTDOWN_DRAIN_MS): Promise<void> {
  stopEngineWatcher();
  jobs.forEach((cron, id) => {
    cron.stop();
    logger.info({ id }, "Schedule stopped (shutdown)");
  });
  jobs.clear();

  if (inflightTicks.size === 0) return;

  logger.info({ inflight: inflightTicks.size }, "Waiting for in-flight schedule runs to drain");
  const timeout = new Promise<"timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), drainTimeoutMs);
    timer.unref?.();
  });
  const result = await Promise.race([
    Promise.allSettled(Array.from(inflightTicks)).then(() => "drained" as const),
    timeout,
  ]);
  if (result === "timeout") {
    logger.warn({ inflight: inflightTicks.size }, "Shutdown drain timed out; exiting anyway");
  }
}