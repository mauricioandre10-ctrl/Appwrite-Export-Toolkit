/**
 * Prueba de conexión liviana de fuentes SQL (TRINITY Fase 3).
 *
 * La hace la ruta POST /api/sql-sources/test con un timeout de 10s
 * (Promise.race, mismo patrón que POST /api/projects/test). Consulta mínima
 * por motor:
 * - mysql: pool efímero + `SELECT 1` + cierre inmediato.
 * - postgres: client efímero contra la base de mantenimiento `postgres` +
 *   `SELECT 1`.
 * - sqlite: abrir el archivo en readOnly + `SELECT 1` + cierre (nunca se
 *   escribe el archivo vivo).
 *
 * Nunca expone credenciales: solo lanza el error del driver (la ruta lo
 * trunca a 200 chars y lo devuelve sin secretos).
 */

import { createPool } from "mysql2";
import { Client } from "pg";
import { DatabaseSync } from "node:sqlite";

import type { SqlSourceProfile } from "./types";

/** Timeout de la prueba (lo aplica la ruta con Promise.race; aquí hay un tope de red extra). */
export const SQL_TEST_TIMEOUT_MS = 10_000;

/** Base de mantenimiento usada para la prueba de PostgreSQL. */
const MAINTENANCE_DATABASE = "postgres";

/**
 * Ejecuta la consulta de prueba de la fuente.
 *
 * @param profile - Perfil del registro SQL (con credenciales; uso interno).
 * @throws Error con el mensaje del driver si la conexión o la consulta fallan.
 */
export async function testSqlSourceConnection(profile: SqlSourceProfile): Promise<void> {
  if (profile.type === "mysql") {
    await testMysql(profile);
    return;
  }
  if (profile.type === "postgres") {
    await testPostgres(profile);
    return;
  }
  testSqlite(profile);
}

async function testMysql(profile: Extract<SqlSourceProfile, { type: "mysql" }>): Promise<void> {
  const pool = createPool({
    host: profile.host,
    port: profile.port,
    user: profile.user,
    password: profile.password,
    connectTimeout: SQL_TEST_TIMEOUT_MS,
  });

  try {
    await pool.query("SELECT 1");
  } finally {
    await new Promise<void>((resolve) => {
      try {
        pool.end(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

async function testPostgres(profile: Extract<SqlSourceProfile, { type: "postgres" }>): Promise<void> {
  const client = new Client({
    host: profile.host,
    port: profile.port,
    user: profile.user,
    password: profile.password,
    database: MAINTENANCE_DATABASE,
    connectionTimeoutMillis: SQL_TEST_TIMEOUT_MS,
  });

  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end().catch(() => {});
  }
}

function testSqlite(profile: Extract<SqlSourceProfile, { type: "sqlite" }>): void {
  // readOnly: la prueba nunca escribe el archivo vivo; si no existe o no es
  // legible, el propio open lanza (fail visible).
  const db = new DatabaseSync(profile.path, { readOnly: true });
  try {
    db.prepare("SELECT 1").get();
  } finally {
    db.close();
  }
}