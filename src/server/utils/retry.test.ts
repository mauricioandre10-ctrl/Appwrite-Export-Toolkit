/**
 * Tests para retry.ts — valida que el 409 ya no se reintenta, que solo se
 * reintentan errores transitorios (red/408/425/429/5xx) y que el backoff
 * incluye jitter acotado.
 */
import { describe, expect, it, vi } from "vitest";

import { withRetry } from "./retry";

function errorWithCode(code: number): Error {
  return Object.assign(new Error(`HTTP ${code}`), { code });
}

describe("withRetry", () => {
  it("no reintenta un 409 (conflict): lanza de inmediato tras un solo intento", async () => {
    const operation = vi.fn(async () => {
      throw errorWithCode(409);
    });

    await expect(withRetry(operation, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow("HTTP 409");
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("no reintenta 4xx de lógica (400, 401, 403, 404, 422)", async () => {
    for (const code of [400, 401, 403, 404, 422]) {
      const operation = vi.fn(async () => {
        throw errorWithCode(code);
      });

      await expect(withRetry(operation, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow();
      expect(operation).toHaveBeenCalledTimes(1);
    }
  });

  it("reintenta 408, 425, 429 y 5xx", async () => {
    for (const code of [408, 425, 429, 500, 502, 503]) {
      const operation = vi.fn(async () => {
        throw errorWithCode(code);
      });

      await expect(withRetry(operation, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow();
      expect(operation).toHaveBeenCalledTimes(3);
    }
  });

  it("reintenta errores de red con código de sistema (ECONNRESET, ETIMEDOUT)", async () => {
    for (const code of ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN"]) {
      const operation = vi.fn(async () => {
        throw Object.assign(new Error("network"), { code });
      });

      await expect(withRetry(operation, { attempts: 2, baseDelayMs: 1 })).rejects.toThrow("network");
      expect(operation).toHaveBeenCalledTimes(2);
    }
  });

  it("reintenta TypeError sin código (fallo de red típico de fetch) pero no errores genéricos", async () => {
    const typeOp = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(withRetry(typeOp, { attempts: 2, baseDelayMs: 1 })).rejects.toThrow("fetch failed");
    expect(typeOp).toHaveBeenCalledTimes(2);

    const plainOp = vi.fn(async () => {
      throw new Error("bug de lógica");
    });
    await expect(withRetry(plainOp, { attempts: 3, baseDelayMs: 1 })).rejects.toThrow("bug de lógica");
    expect(plainOp).toHaveBeenCalledTimes(1);
  });

  it("recupera si un intento transitorio luego tiene éxito", async () => {
    let calls = 0;
    const result = await withRetry(
      async () => {
        calls += 1;
        if (calls < 3) {
          throw errorWithCode(503);
        }
        return "ok";
      },
      { attempts: 3, baseDelayMs: 1 },
    );

    expect(result).toBe("ok");
    expect(calls).toBe(3);
  });

  it("aplica jitter: el delay notificado está entre el 50% y el 100% del backoff", async () => {
    const delays: number[] = [];
    const operation = vi.fn(async () => {
      throw errorWithCode(500);
    });

    await expect(
      withRetry(operation, {
        attempts: 3,
        baseDelayMs: 100,
        maxDelayMs: 10_000,
        onRetry: ({ delayMs }) => {
          delays.push(delayMs);
        },
      }),
    ).rejects.toThrow();

    expect(delays).toHaveLength(2);
    // backoff intento 1 = 100ms → jitter ∈ [50, 100]; intento 2 = 200ms → jitter ∈ [100, 200]
    expect(delays[0]!).toBeGreaterThanOrEqual(50);
    expect(delays[0]!).toBeLessThanOrEqual(100);
    expect(delays[1]!).toBeGreaterThanOrEqual(100);
    expect(delays[1]!).toBeLessThanOrEqual(200);
  });

  it("respeta un shouldRetry personalizado", async () => {
    const operation = vi.fn(async () => {
      throw errorWithCode(404);
    });

    await expect(
      withRetry(operation, {
        attempts: 2,
        baseDelayMs: 1,
        shouldRetry: () => true,
      }),
    ).rejects.toThrow();
    expect(operation).toHaveBeenCalledTimes(2);
  });
});