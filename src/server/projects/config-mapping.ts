/**
 * Mapeo de un perfil del registro TRINITY a la forma de configuración que
 * consumen el client y los orquestadores de Appwrite.
 *
 * El `base` aporta todo lo demás (BACKUP_OUTPUT_DIR, versión de formato,
 * retención); solo se sobreescriben las tres claves de conexión del
 * proyecto elegido.
 */

import type { AppwriteConfig } from "../appwrite/config";
import type { ProjectProfile } from "./types";

/**
 * Devuelve una copia de `base` con las credenciales del proyecto `profile`.
 *
 * @param profile - Perfil del registro de proyectos (con apiKey).
 * @param base - Configuración base normalmente cargada por `loadAppwriteConfig()`.
 */
export function projectToAppwriteConfig(profile: ProjectProfile, base: AppwriteConfig): AppwriteConfig {
  return {
    ...base,
    APPWRITE_ENDPOINT: profile.endpoint,
    APPWRITE_PROJECT_ID: profile.projectId,
    APPWRITE_API_KEY: profile.apiKey,
  };
}