/**
 * Tests del rate-limit (A2) — extracción de IP con la ÚLTIMA entrada de
 * X-Forwarded-For (el hop del proxy confiable), fallbacks documentados y
 * tope/evicción de los mapas de IPs y sesiones (~10k entradas).
 */
import { afterEach, describe, expect, it, vi } from "vitest";

type RateLimit = typeof import("./rate-limit");

describe("rate-limit", () => {
  afterEach(() => {
    vi.resetModules();
  });

  async function fresh(): Promise<RateLimit> {
    vi.resetModules();
    return await import("./rate-limit");
  }

  function headers(init: Record<string, string>): Headers {
    return new Headers(init);
  }

  describe("extractClientIp (A2)", () => {
    it("uses the LAST X-Forwarded-For entry (trusted proxy hop)", async () => {
      const rl = await fresh();
      // El cliente puede falsificar las entradas anteriores; Traefik añade
      // la IP real al final.
      const h = headers({ "x-forwarded-for": "203.0.113.7, 198.51.100.9, 10.0.0.1" });
      expect(rl.extractClientIp(h)).toBe("10.0.0.1");
    });

    it("returns the single X-Forwarded-For entry when there is only one", async () => {
      const rl = await fresh();
      expect(rl.extractClientIp(headers({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
    });

    it("skips trailing/empty X-Forwarded-For entries", async () => {
      const rl = await fresh();
      expect(rl.extractClientIp(headers({ "x-forwarded-for": "203.0.113.7, " }))).toBe("203.0.113.7");
      expect(rl.extractClientIp(headers({ "x-forwarded-for": ", , 203.0.113.7" }))).toBe("203.0.113.7");
    });

    it("falls back to x-real-ip when there is no XFF", async () => {
      const rl = await fresh();
      expect(rl.extractClientIp(headers({ "x-real-ip": "192.0.2.4" }))).toBe("192.0.2.4");
    });

    it("falls back to 127.0.0.1 when no proxy headers exist (dev only)", async () => {
      const rl = await fresh();
      expect(rl.extractClientIp(headers({}))).toBe("127.0.0.1");
    });
  });

  describe("IP attempts map cap (A2)", () => {
    it("blocks an IP after MAX_ATTEMPTS failed attempts", async () => {
      const rl = await fresh();
      for (let i = 0; i < 5; i += 1) {
        rl.recordFailedAttempt("10.1.0.1");
      }
      expect(rl.isRateLimited("10.1.0.1")).toBe(true);
      rl.resetAttempts("10.1.0.1");
      expect(rl.isRateLimited("10.1.0.1")).toBe(false);
    });

    it("evicts the oldest entry when the map reaches ~10k IPs", async () => {
      const rl = await fresh();
      // IP bloqueada (5 intentos) y la más antigua del mapa.
      for (let i = 0; i < 5; i += 1) {
        rl.recordFailedAttempt("10.9.9.9");
      }
      expect(rl.isRateLimited("10.9.9.9")).toBe(true);

      // Rellenar el mapa hasta el tope con IPs distintas.
      for (let i = 0; i < 10_000; i += 1) {
        rl.recordFailedAttempt(`10.${(i >> 8) & 0xff}.${i & 0xff}.${((i >> 4) & 0x0f) + 1}`);
      }
      // Una IP más fuerza la evicción de la entrada menos reciente (10.9.9.9).
      rl.recordFailedAttempt("10.8.8.8");

      expect(rl.isRateLimited("10.9.9.9")).toBe(false);
      // La IP recién registrada sigue bajo control.
      rl.recordFailedAttempt("10.8.8.8");
      rl.recordFailedAttempt("10.8.8.8");
      rl.recordFailedAttempt("10.8.8.8");
      rl.recordFailedAttempt("10.8.8.8");
      expect(rl.isRateLimited("10.8.8.8")).toBe(true);
    }, 20_000);
  });

  describe("session requests map cap", () => {
    it("evicts the oldest session window when the map reaches the cap", async () => {
      const rl = await fresh();
      // Sesión al límite (10 requests en la ventana).
      for (let i = 0; i < 10; i += 1) {
        rl.recordSessionRequest("session-oldest");
      }
      expect(rl.isSessionRateLimited("session-oldest")).toBe(true);

      for (let i = 0; i < 10_000; i += 1) {
        rl.recordSessionRequest(`session-${i}`);
      }
      // Una más fuerza la evicción de la ventana más antigua.
      rl.recordSessionRequest("session-newest");

      expect(rl.isSessionRateLimited("session-oldest")).toBe(false);
    }, 20_000);
  });
});