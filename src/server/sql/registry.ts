/**
 * Registro de fuentes SQL (TRINITY Fase 3).
 *
 * Parsea de forma PEREZA (lazy, con caché de proceso) las variables de
 * entorno numeradas `SQL_NN_{NAME,TYPE,HOST,PORT,USER,PASSWORD,DATABASES,PATH}`
 * (NN = 01..24), siguiendo EXACTAMENTE el patrón del registro de proyectos
 * (src/server/projects/registry.ts).
 *
 * Campos por tipo (fail-closed):
 * - Todos: `NAME` y `TYPE` obligatorios (`TYPE` ∈ mysql | postgres | sqlite).
 * - mysql/postgres: `HOST`, `USER`, `PASSWORD` obligatorios; `PORT` opcional
 *   (default 3306/5432); `DATABASES` opcional CSV (vacío = todas salvo las
 *   del sistema).
 * - sqlite: `PATH` obligatorio y SIEMPRE absoluto.
 *
 * Un grupo numerado incompleto, un NN fuera de 01..24 o un `TYPE`/`PATH`
 * inválido lanzan `SqlConfigError` con issues legibles en español: un grupo a
 * medias no existe (mismo criterio que PROJECT_NN).
 *
 * Seguridad: los logs de este módulo nunca incluyen passwords — solo ids,
 * nombres, tipos y longitudes.
 */

import path from "node:path";

import { logger } from "../utils/logger";
import type { MysqlSourceProfile, PostgresSourceProfile, SqlSourceProfile, SqliteSourceProfile, SqlSourceType, SqlSourceSummary } from "./types";
import {
  MYSQL_DEFAULT_PORT,
  MYSQL_SYSTEM_DATABASES,
  POSTGRES_DEFAULT_PORT,
  POSTGRES_SYSTEM_DATABASES,
} from "./types";

/** Campos de entorno que reconoce el parser de un grupo numerado SQL. */
type SqlField = "NAME" | "TYPE" | "HOST" | "PORT" | "USER" | "PASSWORD" | "DATABASES" | "PATH";

/** Enclave de una variable de entorno SQL; NN dos dígitos (01..99). */
const SQL_ENV_REGEX = /^SQL_(\d{2})_(NAME|TYPE|HOST|PORT|USER|PASSWORD|DATABASES|PATH)$/;

const MIN_SQL_NUMBER = 1;
const MAX_SQL_NUMBER = 24;

const SQL_TYPES: readonly SqlSourceType[] = ["mysql", "postgres", "sqlite"];

/**
 * Error de configuración del registro SQL. Se lanza en vez de devolver
 * resultados parciales: un grupo incompleto o inválido es un error de config
 * visible al arrancar (fail-closed), no una fuente que "casi" existe.
 */
export class SqlConfigError extends Error {
  /** Problemas concretos encontrados, legibles en español (grupo + campo). */
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Configuración de fuentes SQL inválida: ${issues.join("; ")}`);
    this.name = "SqlConfigError";
    this.issues = issues;
  }
}

type SqlGroup = Partial<Record<SqlField, string>>;

let cachedSqlSources: SqlSourceProfile[] | null = null;

/** Recoge los grupos numerados presentes en process.env (sin validar aún). */
function collectGroups(): Map<number, SqlGroup> {
  const groups = new Map<number, SqlGroup>();
  for (const [key, value] of Object.entries(process.env)) {
    const match = SQL_ENV_REGEX.exec(key);
    if (match === null) continue;
    const [, nnRaw, fieldRaw] = match;
    const field = fieldRaw as SqlField;
    // Una variable vacía se trata como ausente (mismo criterio que "falta").
    if (value === undefined || value.length === 0) continue;
    const nn = Number(nnRaw);
    const group = groups.get(nn) ?? {};
    group[field] = value;
    groups.set(nn, group);
  }
  return groups;
}

/** Parsea el CSV de DATABASES: trim, descarta vacíos, dedupe preservando orden. */
function parseDatabasesCsv(raw: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of raw.split(",")) {
    const name = part.trim();
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

/** Valida PORT: entero 1..65535; undefined si la env no está. Lanza issue si es inválido. */
function parsePort(label: string, raw: string | undefined, fallback: number, issues: string[]): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    issues.push(`${label}: PORT inválido «${raw}» (debe ser un entero entre 1 y 65535)`);
    return fallback;
  }
  return parsed;
}

/** Construye el perfil mysql/postgres de un grupo ya validado (campos obligatorios presentes). */
function buildNetworkProfile(
  nn: string,
  group: SqlGroup,
  type: "mysql" | "postgres",
  issues: string[],
): MysqlSourceProfile | PostgresSourceProfile {
  const label = `SQL_${nn}`;
  const host = group.HOST ?? "";
  const user = group.USER ?? "";
  const password = group.PASSWORD ?? "";
  const port = parsePort(label, group.PORT, type === "mysql" ? MYSQL_DEFAULT_PORT : POSTGRES_DEFAULT_PORT, issues);
  const databases = group.DATABASES !== undefined ? parseDatabasesCsv(group.DATABASES) : [];

  if (type === "mysql") {
    const profile: MysqlSourceProfile = { id: nn, name: group.NAME ?? "", type: "mysql", host, port, user, password, databases };
    return profile;
  }
  const profile: PostgresSourceProfile = { id: nn, name: group.NAME ?? "", type: "postgres", host, port, user, password, databases };
  return profile;
}

/** Valida el rango NN, la completitud de cada grupo y los campos específicos de su TYPE; acumula issues. */
function validateGroups(groups: Map<number, SqlGroup>): string[] {
  const issues: string[] = [];

  for (const nn of [...groups.keys()].sort((a, b) => a - b)) {
    const label = `SQL_${String(nn).padStart(2, "0")}`;
    if (nn < MIN_SQL_NUMBER || nn > MAX_SQL_NUMBER) {
      issues.push(`${label}: el número de fuente SQL debe estar entre 01 y ${String(MAX_SQL_NUMBER).padStart(2, "0")}`);
      continue;
    }
    const group = groups.get(nn) ?? {};
    for (const field of ["NAME", "TYPE"] as const) {
      if (group[field] === undefined) {
        issues.push(`${label}: falta el campo obligatorio ${field}`);
      }
    }

    const type = group.TYPE;
    if (type === undefined) continue;
    if (!SQL_TYPES.includes(type as SqlSourceType)) {
      issues.push(`${label}: TYPE inválido «${type}» (válidos: ${SQL_TYPES.join(", ")})`);
      continue;
    }

    if (type === "sqlite") {
      if (group.PATH === undefined) {
        issues.push(`${label}: falta el campo obligatorio PATH`);
      } else if (!path.isAbsolute(group.PATH)) {
        issues.push(`${label}: PATH debe ser una ruta absoluta (recibió «${group.PATH}»)`);
      }
      continue;
    }

    // mysql / postgres
    for (const field of ["HOST", "USER", "PASSWORD"] as const) {
      if (group[field] === undefined) {
        issues.push(`${label}: falta el campo obligatorio ${field} (tipo ${type})`);
      }
    }
    if (group.PORT !== undefined) {
      parsePort(label, group.PORT, type === "mysql" ? MYSQL_DEFAULT_PORT : POSTGRES_DEFAULT_PORT, issues);
    }
  }

  return issues;
}

function parseSqlSources(): SqlSourceProfile[] {
  const issues: string[] = [];
  const groups = collectGroups();
  issues.push(...validateGroups(groups));

  if (issues.length > 0) {
    throw new SqlConfigError(issues);
  }

  return [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .map(([nn, group]) => {
      const id = String(nn).padStart(2, "0");
      const type = group.TYPE as SqlSourceType;
      if (type === "sqlite") {
        const profile: SqliteSourceProfile = { id, name: group.NAME ?? "", type: "sqlite", path: group.PATH ?? "" };
        return profile;
      }
      return buildNetworkProfile(id, group, type === "mysql" ? "mysql" : "postgres", []);
    });
}

/**
 * Devuelve todas las fuentes SQL registradas (orden ascendente por NN). El
 * parseo es perezoso: la primera llamada lee process.env y cachea el
 * resultado; las siguientes devuelven la caché.
 *
 * @throws {SqlConfigError} Si algún grupo numerado está incompleto, fuera de
 *   rango o con campos inválidos.
 */
export function getSqlSources(): SqlSourceProfile[] {
  if (cachedSqlSources === null) {
    const sources = parseSqlSources();
    cachedSqlSources = sources;
    // NUNCA se loguean passwords: solo ids, nombres, tipos y longitudes.
    logger.info(
      {
        sources: sources.length,
        details: sources.map((source) => ({
          id: source.id,
          name: source.name,
          type: source.type,
          ...(source.type === "sqlite" ? {} : { passwordLength: source.password.length }),
        })),
      },
      "SQL registry loaded",
    );
  }
  return [...cachedSqlSources];
}

/**
 * Busca una fuente SQL por id.
 * @param id - Id de la fuente (NN con cero a la izquierda, p. ej. "01").
 * @returns El perfil completo (con password, uso interno) o null si no existe.
 */
export function getSqlSource(id: string): SqlSourceProfile | null {
  return getSqlSources().find((source) => source.id === id) ?? null;
}

/**
 * Proyección SEGURA del registro para la UI/API: incluye `passwordLength`
 * pero NUNCA la propiedad `password`. mysql/postgres llevan host+port+
 * databases; sqlite lleva path.
 */
export function listSqlSourceSummaries(): SqlSourceSummary[] {
  return getSqlSources().map((source): SqlSourceSummary => {
    if (source.type === "sqlite") {
      return { id: source.id, name: source.name, type: source.type, path: source.path };
    }
    return {
      id: source.id,
      name: source.name,
      type: source.type,
      host: source.host,
      port: source.port,
      databases: [...source.databases],
      passwordLength: source.password.length,
    };
  });
}

/** Bases del sistema que se excluyen del export por defecto (DATABASES vacío). */
export function systemDatabasesFor(type: SqlSourceType): readonly string[] {
  if (type === "mysql") return MYSQL_SYSTEM_DATABASES;
  if (type === "postgres") return POSTGRES_SYSTEM_DATABASES;
  return [];
}

/** Test hook: invalida la caché del registro SQL (forza re-parseo de process.env). */
export function _resetSqlSourcesCache(): void {
  cachedSqlSources = null;
}