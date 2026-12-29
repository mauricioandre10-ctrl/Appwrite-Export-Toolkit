/**
 * Tests del store de sesiones (A1) — tokens opacos aleatorios (no derivados
 * de credenciales), expiración con deslizamiento (sliding) y revocación real
 * en logout. Además verifica que session.ts delega la validación al store y
 * que la persistencia en disco (SESSION_PERSIST) sobrevive a reinicios.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

describe("session-store persistence (SESSION_PERSIST)", () => {
  it("sessions survive a module reload (container restart) when persistence is on", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "sessions-test-"));
    const prevDir = process.env.BACKUP_OUTPUT_DIR;
    const prevPersist = process.env.SESSION_PERSIST;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    process.env.SESSION_PERSIST = "1";
    vi.resetModules();
    try {
      const first = await import("./session-store");
      const token = first.createSession("admin");
      await first._persistSessionsNow();

      // Reinicio simulado: instancia nueva del módulo → carga desde sessions.json.
      vi.resetModules();
      const reloaded = await import("./session-store");
      expect(reloaded.isValidSessionToken(token)).toBe(true);

      // El logout también persiste la revocación.
      reloaded.destroySession(token);
      await reloaded._persistSessionsNow();

      vi.resetModules();
      const afterLogout = await import("./session-store");
      expect(afterLogout.isValidSessionToken(token)).toBe(false);
      await afterLogout._persistSessionsNow();
    } finally {
      vi.resetModules();
      if (prevDir === undefined) delete process.env.BACKUP_OUTPUT_DIR;
      else process.env.BACKUP_OUTPUT_DIR = prevDir;
      if (prevPersist === undefined) delete process.env.SESSION_PERSIST;
      else process.env.SESSION_PERSIST = prevPersist;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it("does not touch disk when persistence is off (default under vitest)", async () => {
    vi.resetModules();
    const mod = await import("./session-store");
    const token = mod.createSession("admin");
    expect(mod.isValidSessionToken(token)).toBe(true);
    // No-op: la persistencia está desactivada bajo vitest por defecto.
    await mod._persistSessionsNow();
    mod.destroySession(token);
  });

  // Regresión del bug de producción (logs 2026-12-29 13:07): Next 16 ejecuta
  // route handlers y server components/actions con instancias SEPARADAS del
  // módulo. El login creaba la sesión en una instancia y las API routes (otra
  // instancia, importada antes del login) devolvían 401 para siempre. El fix
  // hace que el disco sea la fuente de verdad: la instancia B debe ver la
  // sesión de A sin re-importarse (refresh por mtime en cada validación).
  it("two module instances share sessions through disk (multi-registry runtime)", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "sessions-multi-"));
    const prevDir = process.env.BACKUP_OUTPUT_DIR;
    const prevPersist = process.env.SESSION_PERSIST;
    process.env.BACKUP_OUTPUT_DIR = tempDir;
    process.env.SESSION_PERSIST = "1";
    vi.resetModules();
    try {
      // Instancia "B" (lado route handlers): se importa ANTES del login → vacía.
      const second = await import("./session-store");
      expect(second.isValidSessionToken("nope")).toBe(false);

      // Instancia "A" (lado login/página): nueva instancia + login.
      vi.resetModules();
      const first = await import("./session-store");
      const token = first.createSession("admin");

      // B ve la sesión de A sin re-importarse (flush síncrono + refresh mtime).
      expect(second.isValidSessionToken(token)).toBe(true);

      // El logout de A se propaga a B.
      first.destroySession(token);
      expect(second.isValidSessionToken(token)).toBe(false);
    } finally {
      vi.resetModules();
      if (prevDir === undefined) delete process.env.BACKUP_OUTPUT_DIR;
      else process.env.BACKUP_OUTPUT_DIR = prevDir;
      if (prevPersist === undefined) delete process.env.SESSION_PERSIST;
      else process.env.SESSION_PERSIST = prevPersist;
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});