/**
 * Tipos del registro de proyectos (Fase 1 TRINITY).
 *
 * `ProjectProfile` incluye la API key (uso interno del servidor);
 * `ProjectSummary` es la proyección SEGURA para la UI/API: nunca lleva la
 * key, solo su longitud.
 */

/** Perfil completo de un proyecto Appwrite registrado (incluye credenciales). */
export type ProjectProfile = {
  id: string;
  name: string;
  endpoint: string;
  projectId: string;
  apiKey: string;
};

/** Resumen seguro de un proyecto para la UI/API (jamás expone la apiKey). */
export type ProjectSummary = {
  id: string;
  name: string;
  endpoint: string;
  projectId: string;
  apiKeyLength: number;
  isDefault: boolean;
};