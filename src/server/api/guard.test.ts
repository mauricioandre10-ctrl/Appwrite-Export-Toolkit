/**
 * Tests del guard de rutas API nuevas (TRINITY Fase 1): verifica que el
 * helper replica el patrón de las rutas existentes — 401 sin sesión, 429 con
 * rate limit, 403 con CSRF inválido (solo si requireCsrf) y registro de la
 * request cuando todo pasa. Todos los módulos de auth/next están mockeados;
 * no hay disco ni red involucrada.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Cookie de sesión controlable por test (disponible antes del hoisting de vi.mock). */
const harness = vi.hoisted(() => ({ sessionToken: undefined as string | undefined }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) =>
      name === "test_session" && harness.sessionToken !== undefined ? { name, value: harness.sessionToken } : undefined,
  })),
}));

vi.mock("../auth/session", () => ({
  sessionCookieName: "test_session",
  isValidSessionToken: vi.fn((token: string | undefined) => token === "valid-session"),
}));

vi.mock("../auth/csrf", () => ({
  getCsrfTokenFromRequest: vi.fn(async () => "csrf-token"),
  validateCsrfToken: vi.fn(async (token: string | null | undefined) => token === "valid-csrf"),
}));

vi.mock("../auth/rate-limit", () => ({
  isSessionRateLimited: vi.fn(() => false),
  recordSessionRequest: vi.fn(),
}));

vi.mock("../utils/api-rejection", () => ({
  logApiRejection: vi.fn(),
}));

import { getCsrfTokenFromRequest, validateCsrfToken } from "../auth/csrf";
import { isSessionRateLimited, recordSessionRequest } from "../auth/rate-limit";
import { logApiRejection } from "../utils/api-rejection";
import { guardApiRequest } from "./guard";

const OPTIONS = { route: "GET /api/test", requireCsrf: false } as const;

describe("api/guard", () => {
  beforeEach(() => {
    harness.sessionToken = undefined;
    vi.mocked(isSessionRateLimited).mockClear().mockReturnValue(false);
    vi.mocked(getCsrfTokenFromRequest).mockClear().mockResolvedValue("csrf-token");
    vi.mocked(validateCsrfToken).mockClear().mockImplementation(async (token) => token === "valid-csrf");
    vi.mocked(logApiRejection).mockClear();
    vi.mocked(recordSessionRequest).mockClear();
  });

  it("rejects with 401 when there is no valid session", async () => {
    const result = await guardApiRequest(new Request("http://localhost/api/test"), OPTIONS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(401);
      await expect(result.response.json()).resolves.toEqual({ error: "Unauthorized" });
    }
    expect(logApiRejection).toHaveBeenCalledWith("GET /api/test", 401);
    expect(recordSessionRequest).not.toHaveBeenCalled();
  });

  it("rejects with 429 when the session is rate limited", async () => {
    harness.sessionToken = "valid-session";
    vi.mocked(isSessionRateLimited).mockReturnValue(true);

    const result = await guardApiRequest(new Request("http://localhost/api/test"), OPTIONS);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(429);
      await expect(result.response.json()).resolves.toEqual({ error: "Rate limit exceeded" });
    }
    expect(logApiRejection).toHaveBeenCalledWith("GET /api/test", 429);
  });

  it("rejects with 403 when CSRF is required and invalid", async () => {
    harness.sessionToken = "valid-session";

    const result = await guardApiRequest(new Request("http://localhost/api/test"), {
      route: "POST /api/test",
      requireCsrf: true,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(403);
      await expect(result.response.json()).resolves.toEqual({ error: "CSRF validation failed" });
    }
    expect(logApiRejection).toHaveBeenCalledWith("POST /api/test", 403);
    expect(recordSessionRequest).not.toHaveBeenCalled();
  });

  it("passes with a valid session and CSRF token, recording the request", async () => {
    harness.sessionToken = "valid-session";
    vi.mocked(getCsrfTokenFromRequest).mockResolvedValue("valid-csrf");

    const result = await guardApiRequest(new Request("http://localhost/api/test"), {
      route: "POST /api/test",
      requireCsrf: true,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.sessionToken).toBe("valid-session");
    }
    expect(validateCsrfToken).toHaveBeenCalledWith("valid-csrf");
    expect(recordSessionRequest).toHaveBeenCalledWith("valid-session");
    expect(logApiRejection).not.toHaveBeenCalled();
  });

  it("skips CSRF validation when requireCsrf is false", async () => {
    harness.sessionToken = "valid-session";

    const result = await guardApiRequest(new Request("http://localhost/api/test"), OPTIONS);

    expect(result.ok).toBe(true);
    expect(validateCsrfToken).not.toHaveBeenCalled();
    expect(getCsrfTokenFromRequest).not.toHaveBeenCalled();
    expect(recordSessionRequest).toHaveBeenCalledWith("valid-session");
  });
});