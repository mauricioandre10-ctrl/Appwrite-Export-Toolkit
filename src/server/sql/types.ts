/**
 * Tipos del registro de fuentes SQL (TRINITY Fase 3).
 *
 * `SqlSourceProfile` incluye la password (uso interno del servidor);
 * `SqlSourceSummary` es la proyección SEGURA para la UI/API: nunca lleva la
 * password, solo su longitud (`passwordLength`). Mismo patrón que el registro
 * de proyectos (src/server/projects/types.ts).
 */

/** Motores SQL soportados por la sección SQL de TRINITY. */
export type SqlSourceType = "mysql" | "postgres" | "sqlite";

/**
 * Perfil completo de una fuente MySQL/MariaDB registrada (incluye credenciales).
 * `databases` es la lista de bases a exportar: si está vacía, el exporter
 * exporta todas salvo las del sistema (mysql/sys/information_schema/performance_schema).
 */
export type MysqlSourceProfile = {
  id: string;
  name: string;
  type: "mysql";
  host: string;
  port: number;
  user: string;
  password: string;
  databases: string[];
};

/**
 * Perfil completo de una fuente PostgreSQL registrada (incluye credenciales).
 * `databases` sigue la misma regla que mysql (vacío = todas salvo template0/template1).
 */
export type PostgresSourceProfile = {
  id: string;
  name: string;
  type: "postgres";
  host: string;
  port: number;
  user: string;
  password: string;
  databases: string[];
};

/**
 * Perfil completo de una fuente SQLite registrada.
 * `path` es SIEMPRE una ruta absoluta (validada en el registro). El export
 * nunca lee el archivo vivo: hace snapshot con `VACUUM INTO` y lee la copia.
 */
export type SqliteSourceProfile = {
  id: string;
  name: string;
  type: "sqlite";
  path: string;
};

/** Unión de perfiles de fuente SQL (discriminada por `type`). */
export type SqlSourceProfile = MysqlSourceProfile | PostgresSourceProfile | SqliteSourceProfile;

/**
 * Resumen seguro de una fuente SQL para la UI/API (jamás expone la password).
 * mysql/postgres llevan host+port+databases; sqlite lleva path.
 */
export type SqlSourceSummary = {
  id: string;
  name: string;
  type: SqlSourceType;
  host?: string;
  port?: number;
  databases?: string[];
  path?: string;
  /** Longitud de la password (mysql/postgres); NUNCA la password en sí. */
  passwordLength?: number;
};

/**
 * Bases de datos del sistema que NUNCA se exportan cuando `DATABASES` está
 * vacío (mismo criterio que el filtrado por defecto de cada motor).
 */
export const MYSQL_SYSTEM_DATABASES: readonly string[] = ["mysql", "sys", "information_schema", "performance_schema"];

/** PostgreSQL: se excluyen las dos templates; `postgres` (la base de mantenimiento) SÍ se incluye. */
export const POSTGRES_SYSTEM_DATABASES: readonly string[] = ["template0", "template1"];

/** Puerto por defecto de MySQL/MariaDB. */
export const MYSQL_DEFAULT_PORT = 3306;

/** Puerto por defecto de PostgreSQL. */
export const POSTGRES_DEFAULT_PORT = 5432;