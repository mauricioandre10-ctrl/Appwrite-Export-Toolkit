import { createHash, timingSafeEqual } from "node:crypto";

import { logger } from "../utils/logger";
import { isValidSessionToken as isSessionStored } from "./session-store";

/** Nombre de la cookie que almacena el token de sesión del usuario. */
export const sessionCookieName = "appwrite_export_toolkit_session";

/** Configuración de login con credenciales y estado de disponibilidad. */
export type LoginConfig = {
  ready: boolean;
  user: string;
  password: string;
};

/**
 * Lee las credenciales de login desde las variables de entorno.
 * @returns Configuración de login con usuario, password y si están disponibles.
 */
export function getLoginConfig(): LoginConfig {
  const user = process.env.APP_LOGIN_USER ?? "";
  const password = process.env.APP_LOGIN_PASSWORD ?? "";

  if (user.length === 0 || password.length === 0) {
    logger.warn(
      "APP_LOGIN_USER and APP_LOGIN_PASSWORD must be set. Login is disabled until configured.",
    );
  }

  return {
    ready: user.length > 0 && password.length > 0,
    user,
    password,
  };
}

/**
 * Verifica si un token de sesión es válido contra el store server-side.
 *
 * Las sesiones son tokens OPACOS aleatorios (crypto.randomBytes) registrados
 * en login con expiración deslizante de 8h; el logout los revoca de verdad
 * vía destroySession (ver A1 en docs/CORRECCIONES-2026-12-29.md).
 *
 * Reiniciar el proceso invalida todas las sesiones (re-login) — aceptable en
 * el despliegue actual de una sola réplica.
 *
 * @param token - Token de sesión a validar (valor de la cookie).
 * @returns true si la sesión existe, no ha expirado y no fue revocada.
 */
export function isValidSessionToken(token: string | undefined): boolean {
  return isSessionStored(token);
}

/**
 * Compara dos strings de forma segura contra timing attacks usando SHA-256.
 * @param input - Valor a comparar.
 * @param expected - Valor esperado.
 * @returns true si ambos valores son equivalentes, false en caso contrario.
 */
export function safeEqual(input: string, expected: string): boolean {
  const inputHash = createHash("sha256").update(input).digest();
  const expectedHash = createHash("sha256").update(expected).digest();

  return timingSafeEqual(inputHash, expectedHash);
}