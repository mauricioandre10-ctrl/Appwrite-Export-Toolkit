import fs from "node:fs/promises";
import { mkdirSync, accessSync, constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { z } from "zod";

import { logger } from "../utils/logger";

const jobLocks = new Map<string, Promise<void>>();

/**
 * Patrón válido de jobId. Se valida ANTES de interpolarlo en una ruta de
 * disco para evitar path traversal (ver A3): un jobId de la URL como
 * `../../etc/passwd` o `export_../../x` nunca llega a `path.join`.
 */
const JOB_ID_REGEX = /^(export|import)_[A-Za-z0-9_.:-]+$/;

/**
 * Indica si un jobId tiene el formato válido (`export_…` / `import_…` con
 * caracteres seguros para nombres de archivo).
 *
 * @param jobId - Identificador a validar.
 * @returns true si el jobId es seguro para usarse como nombre de archivo.
 */
export function isValidJobId(jobId: string): boolean {
  return JOB_ID_REGEX.test(jobId);
}

/**
 * Serializa ejecuciones concurrentes para un mismo jobId usando un patrón
 * de cadena de promesas. Cada llamada se encola al final de la anterior,
 * garantizando que solo una operación modifica el job a la vez.
 *
 * El .then(fn, fn) ejecuta fn tanto si la promesa previa resolvió como si
 * falló, así que nunca se pierde una operación por un error previo. La
 * entrada del mapa es una promesa "limpia" (chainEntry) que nunca rechaza;
 * el cleanup del finally solo la borra si esta instancia sigue siendo la
 * última encolada (comparación por identidad — ver M1).
 *
 * @param jobId - Identificador del job sobre el que se aplica el lock.
 * @param fn - Función asíncrona que se ejecuta serializada dentro del lock.
 * @returns La resolución de fn.
 */
async function withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = jobLocks.get(jobId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  // chainEntry nunca rechaza: mantiene la cadena viva aunque fn falle.
  const chainEntry = next.then(
    () => {},
    () => {},
  );
  jobLocks.set(jobId, chainEntry);
  try {
    return await next;
  } finally {
    // Solo borramos la cadena si somos los últimos en encolarse (misma
    // referencia por identidad); si alguien más se encoló, su entrada sigue.
    if (jobLocks.get(jobId) === chainEntry) {
      jobLocks.delete(jobId);
    }
  }
}

/** Test hook: número de locks pendientes en el mapa (debe volver a 0). */
export function _jobLockCount(): number {
  return jobLocks.size;
}

/**
 * Representa los posibles estados de un job de importación o exportación.
 * Puede estar pendiente, en ejecución, completado o con error.
 */
export type JobStatus = "pending" | "running" | "completed" | "failed";

/** Esquema Zod de la forma esperada de un JobProgress persistido (ver M17). */
export const jobProgressSchema = z.object({
  jobId: z.string().min(1),
  type: z.enum(["import", "export"]),
  status: z.enum(["pending", "running", "completed", "failed"]),
  percent: z.number(),
  phase: z.string(),
  module: z.string(),
  detail: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  // TRINITY Fase 1: proyecto del registro al que pertenece el job (opcional;
  // los job files viejos sin el campo siguen parseando).
  projectRef: z.string().min(1).optional(),
  // TRINITY Fase 3: fuente SQL del registro SQL_NN_* a la que pertenece el job
  // (export SQL = origen; import SQL = destino). Opcional; los job files
  // viejos sin el campo siguen parseando (mismo patrón que projectRef).
  sourceRef: z.string().min(1).optional(),
  // TRINITY Fase 3: política de conflicto de un import SQL (opcional; solo lo
  // usan los jobs de import con sourceRef).
  policy: z.enum(["skip", "replace"]).optional(),
});

/**
 * Información completa del progreso de un job. Se persiste como archivo JSON
 * y se actualiza a medida que avanza la operación.
 */
export type JobProgress = {
  jobId: string;
  type: "import" | "export";
  status: JobStatus;
  percent: number;
  phase: string;
  module: string;
  detail: string;
  startedAt: string;
  finishedAt: string;
  result?: unknown;
  error?: string | undefined;
  /** TRINITY Fase 1: id del proyecto del registro al que pertenece el job. */
  projectRef?: string | undefined;
  /**
   * TRINITY Fase 3: id de la fuente SQL del registro (SQL_NN_*) a la que
   * pertenece el job. En exports SQL es la fuente de origen; en imports SQL es
   * la fuente destino. Su presencia redirige el dispatch de runJobExecution a
   * la ruta SQL (ver job-streamer).
   */
  sourceRef?: string | undefined;
  /** TRINITY Fase 3: política de conflicto de un import SQL ("skip" | "replace"). */
  policy?: "skip" | "replace" | undefined;
};

function resolveJobsDir(): string {
  const candidates = [
    process.env.BACKUP_OUTPUT_DIR,
    "/data",
    path.resolve(process.cwd(), ".data"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);

  for (const candidate of candidates) {
    const resolved = path.resolve(candidate, ".jobs");
    try {
      mkdirSync(resolved, { recursive: true });
      accessSync(resolved, constants.W_OK);
      return resolved;
    } catch {
      // try next candidate
    }
  }

  // M11: en producción nunca se hace fallback silencioso a tmpdir.
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "No writable jobs directory. Set BACKUP_OUTPUT_DIR to a writable path (e.g. /data).",
    );
  }

  const fallback = path.join(os.tmpdir(), ".jobs");
  mkdirSync(fallback, { recursive: true });
  return fallback;
}

let cachedJobsDir: string | null = null;

async function getJobsDir(): Promise<string> {
  if (cachedJobsDir !== null) return cachedJobsDir;
  const dir = resolveJobsDir();
  await fs.mkdir(dir, { recursive: true });
  cachedJobsDir = dir;
  return dir;
}

/**
 * Test hook: invalida la caché del directorio de jobs (mismo patrón que
 * `resetSchedulesDirCache`). Los tests que cambian BACKUP_OUTPUT_DIR entre
 * casos necesitan que la caché no apunte a un directorio borrado.
 */
export function _resetJobsDirCache(): void {
  cachedJobsDir = null;
}

let jobCounter = 0;

async function jobFilePath(jobId: string): Promise<string> {
  // A3: validar antes de tocar disco.
  if (!isValidJobId(jobId)) {
    throw new Error("Invalid jobId format");
  }
  const dir = await getJobsDir();
  return path.join(dir, `${jobId}.json`);
}

async function writeJob(job: JobProgress): Promise<void> {
  const filePath = await jobFilePath(job.jobId);
  // M2b: escritura atómica tmp + rename (lecturas nunca ven estado parcial).
  const tmpPath = `${filePath}.tmp`;
  await fs.writeFile(tmpPath, JSON.stringify(job, null, 2), "utf-8");
  await fs.rename(tmpPath, filePath);
}

/**
 * Genera un ID único para un job. El formato es
 * `{type}_{timestamp}_{counter}_{entropy}` (por ejemplo
 * `export_2026-06-01T12-00-00Z_1_a1b2c3d4`). El timestamp ISO sanitiza ":"
 * por "-" y elimina los milisegundos; el contador incrementa por proceso y
 * la entropía aleatoria evita colisiones entre procesos/restarts (ver M3).
 * Se asegura de que el directorio de jobs exista antes de generar el ID.
 *
 * @param type - Tipo de operación: "import" o "export".
 * @returns Una cadena con el ID en el formato descrito.
 */
export async function createJobId(type: "import" | "export"): Promise<string> {
  await getJobsDir();
  jobCounter += 1;
  const ts = new Date().toISOString().replaceAll(":", "-").replace(/\.\d{3}Z$/, "Z");
  const entropy = randomBytes(4).toString("hex");
  return `${type}_${ts}_${jobCounter}_${entropy}`;
}

/**
 * Crea un nuevo job con estado inicial "pending" y lo persiste como archivo JSON
 * en el directorio de jobs. Inicializa todos los campos con valores por defecto:
 * percent=0, phase="initializing", module y detail vacíos, startedAt con la fecha
 * actual y finishedAt vacío.
 *
 * Si ya existe un archivo con el mismo jobId, se sobreescribe sin advertencia.
 * Esto permite reutilizar un jobId si se llama dos veces con el mismo identificador.
 *
 * @param jobId - Identificador único del job (generado previamente con createJobId).
 * @param type - Tipo de operación: "import" o "export".
 * @throws Error si el jobId no pasa la validación de formato (A3).
 * @returns El objeto JobProgress creado con los valores por defecto.
 */
export async function createJob(jobId: string, type: "import" | "export"): Promise<JobProgress> {
  const job: JobProgress = {
    jobId,
    type,
    status: "pending",
    percent: 0,
    phase: "initializing",
    module: "",
    detail: "",
    startedAt: new Date().toISOString(),
    finishedAt: "",
    projectRef: undefined,
    sourceRef: undefined,
    policy: undefined,
  };
  await writeJob(job);
  logger.info({ jobId, type }, "Job created");
  return job;
}

/**
 * Aplica parciales actualizaciones a un job existente. Utiliza un lock por job
 * (withJobLock) para serializar escrituras concurrentes y evitar que se pierdan
 * datos. Si el job no existe en disco (archivo ausente o JSON inválido), la
 * operación retorna silenciosamente sin lanzar error.
 *
 * Los campos jobId y type no se pueden modificar; el objeto `updates` los excluye
 * por diseño (Partial<Omit<JobProgress, "jobId" | "type">>).
 *
 * @param jobId - Identificador del job a actualizar.
 * @param updates - Campos a modificar (parcial, sin jobId ni type).
 * @returns void — no retorna valor. Si el job no existe, no hace nada.
 */
export async function updateJob(jobId: string, updates: Partial<Omit<JobProgress, "jobId" | "type">>): Promise<void> {
  await withJobLock(jobId, async () => {
    const job = await getJob(jobId);
    if (job === undefined) return;
    Object.assign(job, updates);
    await writeJob(job);
  });
}

/**
 * Marca un job como terminado, estableciendo su estado final y registrando
 * timestamps y resultado/error. Utiliza withJobLock para garantizar atomicidad.
 *
 * El comportamiento depende del parámetro `error`:
 * - Si se provee `error`: el status se pone en "failed" y se mantiene el percent
 *   actual sin modificar.
 * - Si no se provee `error`: el status se pone en "completed" y el percent se
 *   fuerza a 100, independientemente del valor previo.
 *
 * En ambos casos se actualiza `finishedAt` con la fecha/hora actual y se almacena
 * el resultado o error proporcionado. Si el job no existe, la operación retorna
 * silenciosamente.
 *
 * @param jobId - Identificador del job a finalizar.
 * @param result - Resultado opcional de la operación (solo se guarda si no hay error).
 * @param error - Mensaje de error opcional. Si se provee, el job se marca como fallido.
 * @returns void — no retorna valor.
 */
export async function completeJob(jobId: string, result?: unknown, error?: string): Promise<void> {
  await withJobLock(jobId, async () => {
    const job = await getJob(jobId);
    if (job === undefined) return;
    job.status = error ? "failed" : "completed";
    job.percent = error ? job.percent : 100;
    job.finishedAt = new Date().toISOString();
    job.result = result;
    job.error = error;
    await writeJob(job);

    const startedMs = new Date(job.startedAt).getTime();
    const durationMs = Number.isFinite(startedMs) ? Date.now() - startedMs : undefined;
    if (error !== undefined) {
      logger.error({ jobId, type: job.type, error, durationMs }, "Job failed");
    } else {
      logger.info({ jobId, type: job.type, durationMs }, "Job completed");
    }
  });
}

/**
 * Lee y devuelve el estado de un job desde su archivo JSON persistido.
 * La lectura se valida contra `jobProgressSchema`: si el archivo no existe,
 * el JSON es inválido o la forma no coincide, devuelve undefined (ver M17).
 *
 * @param jobId - Identificador del job a consultar.
 * @returns El objeto JobProgress o undefined si no se encuentra.
 */
export async function getJob(jobId: string): Promise<JobProgress | undefined> {
  try {
    const filePath = await jobFilePath(jobId);
    const data = await fs.readFile(filePath, "utf-8");
    const parsed = jobProgressSchema.safeParse(JSON.parse(data));
    if (!parsed.success) {
      return undefined;
    }
    return parsed.data as JobProgress;
  } catch {
    return undefined;
  }
}

/**
 * Busca un job ACTIVO (status "pending" o "running", sin `finishedAt`) del tipo
 * indicado. Sirve para el guard de concurrencia de las rutas POST: sin él, un
 * refresh de la página dejaba al usuario sin visualización del job en curso y
 * podía lanzar un segundo job simultáneo del mismo tipo.
 *
 * Recorre el directorio de jobs (mismo patrón tolerante a archivos corruptos
 * que cleanupOldJobs: los que no parsean se ignoran).
 *
 * @param type - Tipo de operación a buscar: "import" o "export".
 * @returns El primer job activo encontrado, o undefined si no hay ninguno.
 */
export async function findActiveJob(type: "import" | "export"): Promise<JobProgress | undefined> {
  const dir = await getJobsDir();
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return undefined;
  }

  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = await fs.readFile(path.join(dir, file), "utf-8");
      const parsed = jobProgressSchema.safeParse(JSON.parse(data));
      if (!parsed.success) continue;
      const job = parsed.data;
      if (job.type !== type) continue;
      if (job.finishedAt) continue;
      if (job.status === "pending" || job.status === "running") {
        return job;
      }
    } catch {
      // Archivo ilegible: se ignora (mismo patrón que cleanupOldJobs).
    }
  }
  return undefined;
}

/**
 * Barrido de arranque: marca como "failed" todo job pendiente/en ejecución sin
 * `finishedAt`. Los jobs se ejecutan in-process (fire-and-forget), así que tras
 * un reinicio del servidor ningún job "running" puede estar vivo realmente:
 * quedarían como fantasma bloqueando el guard de concurrencia de por vida.
 *
 * Se invoca desde instrumentation.register() en cada cold start. Los jobs ya
 * finalizados (con `finishedAt`) y los archivos corruptos se ignoran.
 *
 * @param reason - Mensaje de error que se graba en cada job barrido.
 * @returns Los jobId barridos (para loguearlos en el arranque).
 */
export async function failJobsOnStartup(reason: string): Promise<string[]> {
  const dir = await getJobsDir();
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }

  const swept: string[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const filePath = path.join(dir, file);
      const data = await fs.readFile(filePath, "utf-8");
      const parsed = jobProgressSchema.safeParse(JSON.parse(data));
      if (!parsed.success) continue;
      const job = parsed.data;
      if (job.finishedAt) continue;
      if (job.status !== "running" && job.status !== "pending") continue;

      job.status = "failed";
      job.finishedAt = new Date().toISOString();
      job.error = reason;
      await writeJob(job);
      swept.push(job.jobId);
    } catch {
      // Archivo ilegible: se ignora.
    }
  }
  return swept;
}

/**
 * Elimina archivos de jobs cuya fecha de finalización (o inicio) sea anterior
 * al límite de edad especificado. Útil para limpiar jobs obsoletos del
 * directorio; se llama al final de ticks/runs para acotar el crecimiento
 * de `.jobs/` (ver A18).
 *
 * Para cada archivo JSON en el directorio de jobs, se parsea el contenido
 * (validado con `jobProgressSchema`) y se determina la fecha de referencia:
 * se usa `finishedAt` si el job tiene fecha de finalización (trabajos
 * completados o fallidos), o `startedAt` si el job nunca terminó (trabajos
 * pendientes o en ejecución). Si la diferencia entre "ahora" y esa fecha
 * supera `maxAgeMs`, el archivo se elimina.
 *
 * NUNCA se borran jobs en estado "running" sin `finishedAt` (ver M12): un
 * export de horas no puede ser eliminado en mitad de su ejecución.
 *
 * Los archivos que no se pueden parsear se ignoran silenciosamente.
 *
 * @param maxAgeMs - Edad máxima en milisegundos. Por defecto 1 hora (3 600 000 ms).
 * @returns La cantidad de archivos eliminados.
 */
export async function cleanupOldJobs(maxAgeMs = 3600000): Promise<number> {
  const dir = await getJobsDir();
  const files = await fs.readdir(dir);
  let cleaned = 0;
  const now = Date.now();

  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const data = await fs.readFile(path.join(dir, file), "utf-8");
      const parsed = jobProgressSchema.safeParse(JSON.parse(data));
      if (!parsed.success) continue;
      const job = parsed.data;
      // M12: un job running sin finishedAt está en vuelo; nunca se borra.
      if (!job.finishedAt && job.status === "running") continue;
      const finished = job.finishedAt ? new Date(job.finishedAt).getTime() : new Date(job.startedAt).getTime();
      if (now - finished > maxAgeMs) {
        await fs.unlink(path.join(dir, file));
        cleaned += 1;
      }
    } catch {
      // ignore
    }
  }
  return cleaned;
}