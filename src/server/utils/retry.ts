/**
 * Opciones de configuración para el mecanismo de reintentos con backoff exponencial.
 */
export type RetryOptions = {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  shouldRetry?: (error: unknown) => boolean;
  onRetry?: (input: { attempt: number; delayMs: number; error: unknown }) => void | Promise<void>;
};

/** Códigos de sistema (syscall) que indican errores de red transitorios. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

/**
 * Ejecuta una operación asíncrona con reintentos y backoff exponencial si ocurre un error transitorio.
 *
 * La fórmula de backoff es: `min(maxDelayMs, baseDelayMs * 2^(attempt - 1))`, con jitter
 * multiplicativo (`delay * (0.5 + random/2)`) para evitar que clientes concurrentes reintenten
 * en exactamente los mismos instantes.
 *
 * Solo se reintentan errores transitorios:
 * - Códigos HTTP 408, 425, 429 y >= 500 (el 409 NO se reintenta: es un conflicto de estado,
 *   no un fallo transitorio).
 * - Códigos de sistema de red conocidos (ECONNRESET, ETIMEDOUT, …).
 * - `TypeError` sin código (típico fallo de red de `fetch`).
 *
 * El resto de errores (4xx de lógica, errores de programación) se propagan de inmediato.
 *
 * @typeParam T - Tipo del valor retornado por la operación.
 * @param operation - Función asíncrona que se ejecuta en cada intento. Se invoca una vez
 *   adicional si todos los reintentos fallan (ya que el último intento también lanza).
 * @param options - Configuración del mecanismo de reintentos.
 * @param options.attempts - Número máximo de intentos (default: 3). Debe ser >= 1.
 * @param options.baseDelayMs - Delay base en milisegundos para el backoff (default: 300).
 * @param options.maxDelayMs - Delay máximo en milisegundos para el backoff (default: 3000).
 * @param options.shouldRetry - Predicate que decide si se reintenta dado un error.
 *   Si retorna `true`, se reintenta. Por defecto usa la clasificación transitoria descrita arriba.
 * @param options.onRetry - Callback que se ejecuta antes de cada espera, recibe el número
 *   de intento actual, el delay calculado y el error. Puede ser async.
 * @returns El resultado de la operación si tiene éxito en cualquier intento.
 * @throws {unknown} El último error capturado si se agotaron todos los reintentos, o el
 *   error original si `shouldRetry` retorna `false` para ese error.
 *
 * @example
 * ```ts
 * const data = await withRetry(() => fetch("/api/data"), {
 *   attempts: 5,
 *   baseDelayMs: 500,
 *   shouldRetry: (err) => isNetworkError(err),
 *   onRetry: ({ attempt, delayMs }) => console.log(`Reintento ${attempt}, espera ${delayMs}ms`),
 * });
 * ```
 */
export async function withRetry<T>(operation: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 300;
  const maxDelayMs = options.maxDelayMs ?? 3_000;
  const shouldRetry = options.shouldRetry ?? isRetryableError;

  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;

      if (attempt >= attempts || !shouldRetry(error)) {
        throw error;
      }

      const backoffMs = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
      const delayMs = Math.round(backoffMs * (0.5 + Math.random() / 2));
      await options.onRetry?.({ attempt, delayMs, error });
      await sleep(delayMs);
    }
  }

  throw lastError;
}

function isRetryableError(error: unknown): boolean {
  if (!isObject(error)) {
    // Errores no-objeto (strings, numbers) son bugs, no fallos transitorios.
    return false;
  }

  const code = error.code;

  if (typeof code === "number") {
    // 409 (conflict) es un estado, no una falla transitoria: no reintentar.
    return code === 408 || code === 425 || code === 429 || code >= 500;
  }

  if (typeof code === "string") {
    return NETWORK_ERROR_CODES.has(code);
  }

  // Sin código: solo se reintenta el fallo de red típico de fetch (TypeError).
  return error instanceof TypeError;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isObject(value: unknown): value is { code?: unknown } {
  return typeof value === "object" && value !== null;
}