/**
 * Tests del store de sesiones (A1) — tokens opacos aleatorios (no derivados
 * de credenciales), expiración con deslizamiento (sliding) y revocación real
 * en logout. Además verifica que session.ts delega la validación al store.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createSession, destroySession, isValidSessionToken } from "./session-store";

describe("session-store", () => {
  const createdTokens: string[] = [];

  afterEach(() => {
    for (const token of createdTokens) {
      destroySession(token);
    }
    createdTokens.length = 0;
  });

  function track(token: string): string {
    createdTokens.push(token);
    return token;
  }

  it("creates random opaque tokens, not derived from credentials", () => {
    const a = track(createSession("admin"));
    const b = track(createSession("admin"));
    // Mismo usuario → tokens distintos (entropía aleatoria, sin deriva determinista).
    expect(a).not.toBe(b);
    // 32 bytes en base64url → 43 caracteres.
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(isValidSessionToken(a)).toBe(true);
    expect(isValidSessionToken(b)).toBe(true);
  });

  it("rejects undefined, empty and unknown tokens", () => {
    expect(isValidSessionToken(undefined)).toBe(false);
    expect(isValidSessionToken("")).toBe(false);
    expect(isValidSessionToken("nope-no-such-session")).toBe(false);
  });

  it("revokes the session for real on destroy (logout)", () => {
    const token = track(createSession("admin"));
    expect(isValidSessionToken(token)).toBe(true);
    destroySession(token);
    expect(isValidSessionToken(token)).toBe(false);
    // Doble destroy es un no-op.
    destroySession(token);
    expect(isValidSessionToken(token)).toBe(false);
  });

  it("destroySession on undefined is a no-op", () => {
    expect(() => destroySession(undefined)).not.toThrow();
  });

  it("expires the session after the TTL", () => {
    // Fake timers: el store usa Date.now(), determinista sin sleeps reales.
    vi.useFakeTimers();
    try {
      const token = track(createSession("admin", { ttlMs: 50 }));
      expect(isValidSessionToken(token)).toBe(true);
      vi.advanceTimersByTime(51);
      expect(isValidSessionToken(token)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("slides the expiry on activity", () => {
    vi.useFakeTimers();
    try {
      const token = track(createSession("admin", { ttlMs: 150 }));
      vi.advanceTimersByTime(60);
      // Validación a los 60ms: viva; el TTL se renueva (expira a los 210ms).
      expect(isValidSessionToken(token)).toBe(true);
      vi.advanceTimersByTime(100);
      // A los 160ms: sin sliding ya habría expirado (a los 150ms); con sliding
      // sigue viva porque la validación anterior refrescó la expiración (a 310ms).
      expect(isValidSessionToken(token)).toBe(true);
      vi.advanceTimersByTime(151);
      // A los 311ms: superó la ventana deslizante (310ms) → expirada.
      expect(isValidSessionToken(token)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("session.ts delegates validation to the store", async () => {
    const { isValidSessionToken: isValidViaSession } = await import("./session");
    const token = track(createSession("admin", { ttlMs: 50 }));
    expect(isValidViaSession(token)).toBe(true);
    destroySession(token);
    expect(isValidViaSession(token)).toBe(false);
    expect(isValidViaSession(undefined)).toBe(false);
  });
});