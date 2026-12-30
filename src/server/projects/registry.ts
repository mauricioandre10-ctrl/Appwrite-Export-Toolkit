/**
 * Registro de proyectos Appwrite (Fase 1 TRINITY).
 *
 * Parsea de forma PEREZA (lazy, con caché de proceso) las variables de
 * entorno numeradas `PROJECT_NN_{NAME,ENDPOINT,ID,API_KEY}` (NN = 01..24)
 * más la configuración legacy `APPWRITE_ENDPOINT`/`APPWRITE_PROJECT_ID`/
 * `APPWRITE_API_KEY` como proyecto "default" (retrocompatibilidad). El
 * nombre del perfil legacy puede personalizarse con la env OPCIONAL
 * `APPWRITE_PROJECT_NAME` (si falta o está vacía → "Default (env)").
 *
 * Fail-closed: un grupo numerado incompleto (falta NAME, ENDPOINT, ID o
 * API_KEY), un NN fuera de 01..24 o una configuración legacy parcial
 * lanzan `ProjectConfigError` con issues legibles en español.
 *
 * Seguridad: los logs de este módulo nunca incluyen API keys — solo ids y
 * longitudes.
 */

import { logger } from "../utils/logger";
import type { ProjectProfile, ProjectSummary } from "./types";

/** Claves de entorno de un grupo numerado; las cuatro son obligatorias. */
const PROJECT_FIELDS = ["NAME", "ENDPOINT", "ID", "API_KEY"] as const;

type ProjectField = (typeof PROJECT_FIELDS)[number];

/** Enclave de una variable de entorno de proyecto; NN dos dígitos (01..99). */
const PROJECT_ENV_REGEX = /^PROJECT_(\d{2})_(NAME|ENDPOINT|ID|API_KEY)$/;

const MIN_PROJECT_NUMBER = 1;
const MAX_PROJECT_NUMBER = 24;

/** Id del proyecto legacy derivado de APPWRITE_* (retrocompatible). */
const DEFAULT_PROJECT_ID = "default";
/** Nombre por defecto del perfil legacy; `APPWRITE_PROJECT_NAME` (opcional) lo sobrescribe. */
const FALLBACK_PROJECT_NAME = "Default (env)";

/**
 * Error de configuración del registro de proyectos. Se lanza en vez de
 * devolver resultados parciales: un grupo incompleto o fuera de rango es
 * un error de config visible al arrancar (fail-closed), no un proyecto
 * que "casi" existe.
 */
export class ProjectConfigError extends Error {
  /** Problemas concretos encontrados, legibles en español (grupo + campo). */
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Configuración de proyectos inválida: ${issues.join("; ")}`);
    this.name = "ProjectConfigError";
    this.issues = issues;
  }
}

type ProjectGroup = Partial<Record<ProjectField, string>>;

let cachedProjects: ProjectProfile[] | null = null;

/** Recoge los grupos numerados presentes en process.env (sin validar aún). */
function collectGroups(): Map<number, ProjectGroup> {
  const groups = new Map<number, ProjectGroup>();
  for (const [key, value] of Object.entries(process.env)) {
    const match = PROJECT_ENV_REGEX.exec(key);
    if (match === null) continue;
    const [, nnRaw, fieldRaw] = match;
    const field = fieldRaw as ProjectField;
    // Una variable vacía se trata como ausente (mismo criterio que "falta").
    if (value === undefined || value.length === 0) continue;
    const nn = Number(nnRaw);
    const group = groups.get(nn) ?? {};
    group[field] = value;
    groups.set(nn, group);
  }
  return groups;
}

/** Valida el rango NN y la completitud de cada grupo; acumula issues. */
function validateGroups(groups: Map<number, ProjectGroup>): string[] {
  const issues: string[] = [];

  for (const nn of [...groups.keys()].sort((a, b) => a - b)) {
    const label = `PROJECT_${String(nn).padStart(2, "0")}`;
    if (nn < MIN_PROJECT_NUMBER || nn > MAX_PROJECT_NUMBER) {
      issues.push(`${label}: el número de proyecto debe estar entre 01 y ${String(MAX_PROJECT_NUMBER).padStart(2, "0")}`);
      continue;
    }
    const group = groups.get(nn) ?? {};
    for (const field of PROJECT_FIELDS) {
      if (group[field] === undefined) {
        issues.push(`${label}: falta el campo obligatorio ${field}`);
      }
    }
  }

  return issues;
}

/** Lee la configuración legacy APPWRITE_*; parcial = error (fail-closed). */
function collectLegacy(issues: string[]): ProjectProfile | null {
  const endpoint = process.env.APPWRITE_ENDPOINT;
  const projectId = process.env.APPWRITE_PROJECT_ID;
  const apiKey = process.env.APPWRITE_API_KEY;
  // Nombre legible opcional del perfil legacy (Fase 1.5): si falta o está
  // vacía, se conserva el nombre histórico "Default (env)".
  const projectNameRaw = process.env.APPWRITE_PROJECT_NAME;
  const projectName = projectNameRaw !== undefined && projectNameRaw.length > 0 ? projectNameRaw : FALLBACK_PROJECT_NAME;
  const present = [endpoint, projectId, apiKey].filter((value) => value !== undefined && value.length > 0);

  if (present.length === 0) return null;
  if (present.length < 3) {
    const missing = [
      endpoint === undefined || endpoint.length === 0 ? "APPWRITE_ENDPOINT" : null,
      projectId === undefined || projectId.length === 0 ? "APPWRITE_PROJECT_ID" : null,
      apiKey === undefined || apiKey.length === 0 ? "APPWRITE_API_KEY" : null,
    ].filter((name): name is string => name !== null);
    issues.push(`Configuración legacy incompleta: falta ${missing.join(", ")}`);
    return null;
  }

  return {
    id: DEFAULT_PROJECT_ID,
    name: projectName,
    endpoint: endpoint ?? "",
    projectId: projectId ?? "",
    apiKey: apiKey ?? "",
  };
}

function parseProjects(): ProjectProfile[] {
  const issues: string[] = [];
  const groups = collectGroups();
  issues.push(...validateGroups(groups));

  const legacy = collectLegacy(issues);
  if (issues.length > 0) {
    throw new ProjectConfigError(issues);
  }

  const numbered: ProjectProfile[] = [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([nn, group]) => ({
      id: String(nn).padStart(2, "0"),
      name: group.NAME ?? "",
      endpoint: group.ENDPOINT ?? "",
      projectId: group.ID ?? "",
      apiKey: group.API_KEY ?? "",
    }));

  // El proyecto legacy encabeza la lista (retrocompatible con la config
  // histórica); los numerados siguen en orden ascendente por NN.
  return legacy === null ? numbered : [legacy, ...numbered];
}

/**
 * Devuelve todos los proyectos registrados (default legacy + numerados en
 * orden ascendente por NN). El parseo es perezoso: la primera llamada lee
 * process.env y cachea el resultado; las siguientes devuelven la caché.
 *
 * @throws {ProjectConfigError} Si algún grupo numerado está incompleto o
 *   fuera de rango, o la configuración legacy es parcial.
 */
export function getProjects(): ProjectProfile[] {
  if (cachedProjects === null) {
    const projects = parseProjects();
    cachedProjects = projects;
    logger.info({ projects: projects.length, ids: projects.map((project) => project.id) }, "Project registry loaded");
  }
  return [...cachedProjects];
}

/**
 * Busca un proyecto por id.
 * @param id - Id del proyecto (NN con cero a la izquierda, p. ej. "01", o "default").
 * @returns El perfil completo (con apiKey, uso interno) o null si no existe.
 */
export function getProject(id: string): ProjectProfile | null {
  return getProjects().find((project) => project.id === id) ?? null;
}

/**
 * Resuelve el nombre legible de un proyecto a partir de su endpoint y su
 * projectId (match EXACTO de ambos contra el registro).
 *
 * Lo usan el orquestador de export (para estampan `projectName` en el
 * manifest) y el catálogo de backups (para dar nombre amable a los backups
 * viejos que no traen el campo).
 *
 * @param endpoint - Endpoint del servidor Appwrite (tal cual figure en el manifest/config).
 * @param projectId - Id del proyecto Appwrite (tal cual figure en el manifest/config).
 * @returns El nombre del proyecto registrado, o `null` si nadie coincide.
 */
export function resolveProjectName(endpoint: string, projectId: string): string | null {
  return getProjects().find((project) => project.endpoint === endpoint && project.projectId === projectId)?.name ?? null;
}

/**
 * Proyección SEGURA del registro para la UI/API: incluye `apiKeyLength`
 * pero NUNCA la propiedad `apiKey`.
 */
export function listProjectSummaries(): ProjectSummary[] {
  return getProjects().map((project) => ({
    id: project.id,
    name: project.name,
    endpoint: project.endpoint,
    projectId: project.projectId,
    apiKeyLength: project.apiKey.length,
    isDefault: project.id === DEFAULT_PROJECT_ID,
  }));
}

/** Test hook: invalida la caché del registro (forza re-parseo de process.env). */
export function _resetProjectsCache(): void {
  cachedProjects = null;
}