/**
 * Hook de instrumentación de Next.js: arranca el motor de schedules al iniciar
 * el servidor Node.js y cablea SIGTERM/SIGINT para un drain acotado (ver A18).
 *
 * Se ejecuta una sola vez durante el cold start del servidor. Verifica que el
 * runtime sea Node.js (no Edge) y que el scheduler no esté deshabilitado por
 * variable de entorno. Si todo está correcto, importa dinámicamente el motor
 * de schedules, lo arranca (logueando con pino, nunca console) e instala los
 * handlers de apagado.
 *
 * @returns `Promise<void>` — no retorna valores; los errores se capturan y loguean.
 *
 * @errors
 * - Si la importación dinámica falla (módulo no encontrado), se loguea el error y se ignora.
 * - Si `bootstrap()` lanza excepción, se loguea y se ignora (el servidor sigue levantando),
 *   pero los schedules quedarán muertos: el error es visible en los logs y en
 *   /api/health (scheduler.registered = 0).
 *
 * @edge-cases
 * - En runtime Edge (`NEXT_RUNTIME !== "nodejs"`) no hace nada.
 * - Si `SCHEDULER_DISABLED=1`, no arranca el motor ni instala handlers de shutdown.
 * - El import dinámico evita que los módulos de schedules se carguen en Edge runtime.
 * - Un segundo `register()` (hot reload en dev) no vuelve a arrancar ni a
 *   registrar handlers.
 */

/** Tope del drain de ticks en vuelo al recibir SIGTERM/SIGINT (ver A18). */
const SHUTDOWN_DRAIN_MS = 30_000;

let bootstrapped = false;
let shutdownHandlersInstalled = false;
let staleJobsSwept = false;

export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }

  // Independiente del scheduler: los jobs "running" de un arranque anterior son
  // fantasma (la ejecución es in-process) y bloquearían el guard de concurrencia
  // de /api/import para siempre. Se barre ANTES del check de SCHEDULER_DISABLED.
  await failStaleJobsOnStartup();

  if (process.env.SCHEDULER_DISABLED === "1") {
    return;
  }

  if (bootstrapped) {
    return;
  }

  const { logger } = await import("@/server/utils/logger");

  try {
    const { bootstrap } = await import("./server/schedules/scheduler-engine");
    const { getSchedulesDir } = await import("./server/schedules/storage");
    bootstrap();
    bootstrapped = true;
    logger.info({ dir: getSchedulesDir() }, "Schedules bootstrap completed");
    await logAppwriteConfigSummary();
    await preloadProjectRegistry();
    await preloadSqlSourceRegistry();
    installShutdownHandlers();
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "Failed to bootstrap schedules",
    );
  }
}

/**
 * Barrido de jobs fantasma del arranque anterior (ver failJobsOnStartup en
 * progress-store). Fail-soft: un fallo aquí NUNCA tumba el arranque del
 * servidor; solo se loguea.
 */
async function failStaleJobsOnStartup(): Promise<void> {
  // Una sola vez por proceso: en dev, un hot reload no debe barrer jobs que
  // siguen ejecutándose en el mismo servidor (mismo patrón que `bootstrapped`).
  if (staleJobsSwept) {
    return;
  }
  staleJobsSwept = true;

  try {
    const { failJobsOnStartup } = await import("./server/import/progress-store");
    const { logger } = await import("@/server/utils/logger");
    const swept = await failJobsOnStartup("Servidor reiniciado: el job quedó abortado (sin ejecución en proceso)");
    if (swept.length > 0) {
      logger.warn({ count: swept.length, jobIds: swept }, "Stale jobs from previous run marked as failed");
    }
  } catch (err) {
    const { logger } = await import("@/server/utils/logger");
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Stale jobs sweep failed; concurrency guard may block until jobs are cleaned manually",
    );
  }
}

/**
 * Resume en consola la config de Appwrite de origen al arrancar, SIN secretos:
 * endpoint, projectId y la LONGITUD de la API key. Una key cortada/inválida en el
 * contenedor se detecta aquí en el arranque y en cada "Module export failed" con
 * 401 (ver export-orchestrator). Los imports son dinámicos por el mismo motivo
 * que el resto de este módulo (evitar cargar código de servidor en Edge).
 */
async function logAppwriteConfigSummary(): Promise<void> {
  const { logger } = await import("@/server/utils/logger");
  try {
    const { loadAppwriteConfig } = await import("./server/appwrite/config");
    const config = loadAppwriteConfig();
    logger.info(
      {
        endpoint: config.APPWRITE_ENDPOINT,
        projectId: config.APPWRITE_PROJECT_ID,
        apiKeyLength: config.APPWRITE_API_KEY.length,
      },
      "Appwrite source config loaded",
    );
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Appwrite source config not available; exports will fail until it is configured",
    );
  }
}

/**
 * Precarga (dispara la carga perezosa) del registro de proyectos TRINITY al
 * arrancar para que un `ProjectConfigError` sea visible en la consola desde el
 * primer momento. El resumen ("Project registry loaded") lo loguea el propio
 * registry — acá NO se duplica el log. El error se loguea con sus issues pero
 * NUNCA tumba el arranque (mismo patrón fail-soft que el resto de este módulo).
 */
async function preloadProjectRegistry(): Promise<void> {
  const { logger } = await import("@/server/utils/logger");
  try {
    const { getProjects } = await import("./server/projects/registry");
    getProjects();
  } catch (err) {
    const { ProjectConfigError } = await import("./server/projects/registry");
    if (err instanceof ProjectConfigError) {
      logger.error({ issues: err.issues }, "Project registry invalid");
    } else {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "Project registry could not be loaded");
    }
  }
}

/**
 * Precarga (dispara la carga perezosa) del registro SQL TRINITY al arrancar
 * para que un `SqlConfigError` sea visible en la consola desde el primer
 * momento. El resumen ("SQL registry loaded") lo loguea el propio registry —
 * acá NO se duplica el log. El error se loguea con sus issues pero NUNCA
 * tumba el arranque (mismo patrón fail-soft que preloadProjectRegistry).
 */
async function preloadSqlSourceRegistry(): Promise<void> {
  const { logger } = await import("@/server/utils/logger");
  try {
    const { getSqlSources } = await import("./server/sql/registry");
    getSqlSources();
  } catch (err) {
    const { SqlConfigError } = await import("./server/sql/registry");
    if (err instanceof SqlConfigError) {
      logger.error({ issues: err.issues }, "SQL source registry invalid");
    } else {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "SQL source registry could not be loaded");
    }
  }
}

/**
 * Cablea SIGTERM/SIGINT al shutdown del scheduler con drain acotado (A18).
 *
 * Al recibir la señal: se detienen los crons (no hay nuevos ticks), se espera
 * a que los ticks en vuelo terminen (tope SHUTDOWN_DRAIN_MS) y se termina el
 * proceso. Un export en curso tiene hasta 30s para terminar limpiamente;
 * pasado ese tiempo se termina igualmente (el drain está acotado a propósito).
 *
 * Solo se instala tras un bootstrap exitoso: con SCHEDULER_DISABLED=1 o si el
 * bootstrap falla, prevalece el manejo de señales por defecto de la plataforma.
 */
function installShutdownHandlers(): void {
  if (shutdownHandlersInstalled) {
    return;
  }
  shutdownHandlersInstalled = true;

  const handleSignal = (signal: string): void => {
    void (async () => {
      const { logger } = await import("@/server/utils/logger");
      logger.info({ signal }, "Shutdown signal received; draining schedules");
      try {
        const { shutdown } = await import("./server/schedules/scheduler-engine");
        await shutdown(SHUTDOWN_DRAIN_MS);
        logger.info("Schedule drain completed");
      } catch (err) {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          "Error during shutdown drain",
        );
      }
      process.exit(0);
    })();
  };

  process.once("SIGTERM", () => handleSignal("SIGTERM"));
  process.once("SIGINT", () => handleSignal("SIGINT"));
}