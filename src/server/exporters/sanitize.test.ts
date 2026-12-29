/**
 * Tests para sanitize.ts — valida el set ampliado de claves sensibles con match
 * case-insensitive sobre clave normalizada (sin `_`/`-`), la preservación de
 * banderas `false`/`null` y la recursión sobre objetos anidados y arrays.
 */
import { describe, expect, it } from "vitest";

import { omitSensitiveFields } from "./sanitize";

describe("omitSensitiveFields", () => {
  it("redacta las claves sensibles clásicas", () => {
    const clean = omitSensitiveFields({
      name: "test",
      password: "secret123",
      hash: "abc",
      hashOptions: { algorithm: "sha256" },
      credentials: {},
      serviceAccountJSON: "{}",
      authKey: "k",
      privateKey: "k",
      certificate: "c",
    }) as Record<string, unknown>;

    expect(clean.name).toBe("test");
    expect(clean.password).toBe("[redacted]");
    expect(clean.hash).toBe("[redacted]");
    expect(clean.hashOptions).toBe("[redacted]");
    expect(clean.credentials).toBe("[redacted]");
    expect(clean.serviceAccountJSON).toBe("[redacted]");
    expect(clean.authKey).toBe("[redacted]");
    expect(clean.privateKey).toBe("[redacted]");
    expect(clean.certificate).toBe("[redacted]");
  });

  it("redacta el set ampliado: token, accessToken, refreshToken, secret, apiKey", () => {
    const clean = omitSensitiveFields({
      token: "t",
      accessToken: "at",
      refreshToken: "rt",
      secret: "s",
      apiKey: "ak",
      secretKey: "sk",
    }) as Record<string, unknown>;

    expect(clean.token).toBe("[redacted]");
    expect(clean.accessToken).toBe("[redacted]");
    expect(clean.refreshToken).toBe("[redacted]");
    expect(clean.secret).toBe("[redacted]");
    expect(clean.apiKey).toBe("[redacted]");
    expect(clean.secretKey).toBe("[redacted]");
  });

  it("hace match case-insensitive y normaliza separadores (api_key, API-KEY, ApiKey)", () => {
    for (const key of ["api_key", "API-KEY", "ApiKey", "APIKEY", "aPi_kEy"]) {
      const clean = omitSensitiveFields({ [key]: "valor" }) as Record<string, unknown>;
      expect(clean[key]).toBe("[redacted]");
    }
  });

  it("preserva banderas false y null en claves sensibles", () => {
    const clean = omitSensitiveFields({ secret: false, token: null, apiKey: false }) as Record<string, unknown>;

    expect(clean.secret).toBe(false);
    expect(clean.token).toBe(null);
    expect(clean.apiKey).toBe(false);
  });

  it("no redacta claves no sensibles parecidas", () => {
    const clean = omitSensitiveFields({ tokenizer: "ok", secretsManager: "ok", passwordPolicy: "ok" }) as Record<string, unknown>;

    expect(clean.tokenizer).toBe("ok");
    expect(clean.secretsManager).toBe("ok");
    expect(clean.passwordPolicy).toBe("ok");
  });

  it("redacta recursivamente en objetos anidados y arrays", () => {
    const clean = omitSensitiveFields({
      user: { name: "ana", password: "p" },
      items: [{ token: "t", label: "a" }, { apiKey: "k" }],
    }) as { user: Record<string, unknown>; items: Array<Record<string, unknown>> };

    expect(clean.user.password).toBe("[redacted]");
    expect(clean.user.name).toBe("ana");
    expect(clean.items[0]!.token).toBe("[redacted]");
    expect(clean.items[0]!.label).toBe("a");
    expect(clean.items[1]!.apiKey).toBe("[redacted]");
  });

  it("devuelve primitivos y undefined tal cual, y no muta el original", () => {
    expect(omitSensitiveFields("str")).toBe("str");
    expect(omitSensitiveFields(42)).toBe(42);
    expect(omitSensitiveFields(undefined)).toBe(undefined);

    const original = { password: "p" };
    omitSensitiveFields(original);
    expect(original.password).toBe("p");
  });
});