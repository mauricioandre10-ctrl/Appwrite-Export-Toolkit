import path from "node:path";
import { Query } from "node-appwrite";
import { z } from "zod";

import type { AppwriteServices } from "../../appwrite/client";
import { isDuplicateError, isNotFoundError } from "../errors";
import type { IdRemapper } from "../id-remapper";
import { streamNdjsonLines } from "../ndjson";
import type { TempPasswordStore } from "../temp-passwords";
import { generateTempPassword } from "../temp-passwords";

/** Resultado del proceso de importación de un módulo, con conteo de elementos creados, omitidos y errores. */
export type ImportModuleResult = {
  module: string;
  status: "complete" | "partial" | "failed";
  created: number;
  skipped: number;
  errors: string[];
  /** Observaciones para el operador (p. ej. ubicación de las contraseñas temporales). */
  warnings?: string[];
};

/** Esquema Zod de una línea de `auth/users.ndjson` (el backup es entrada no confiable). */
const userLineSchema = z.looseObject({
  $id: z.string().min(1),
  email: z.string().optional(),
  name: z.string().optional(),
  labels: z.array(z.string()).optional(),
  prefs: z.record(z.string(), z.unknown()).optional(),
});

/** Esquema Zod de una línea de `auth/teams.ndjson`. */
const teamLineSchema = z.looseObject({
  $id: z.string().min(1),
  name: z.string().optional(),
});

/** Esquema Zod de una línea de `auth/memberships.ndjson`. */
const membershipLineSchema = z.looseObject({
  teamId: z.string().min(1),
  userId: z.string().min(1),
  roles: z.array(z.string()).optional(),
});

/**
 * Parsea y valida una línea NDJSON con su esquema Zod.
 *
 * @param schema - Esquema de validación de la línea.
 * @param line - Línea NDJSON cruda.
 * @returns El dato validado, o `null` si la línea no es JSON válido o no pasa el esquema.
 */
function parseLine<TSchema extends z.ZodType>(schema: TSchema, line: string): z.infer<TSchema> | null {
  try {
    const json: unknown = JSON.parse(line) as unknown;
    const parsed = schema.safeParse(json);
    return parsed.success ? (parsed.data as z.infer<TSchema>) : null;
  } catch {
    return null;
  }
}

/**
 * Importa el módulo Auth completo desde un backup: equipos, usuarios y membresías.
 *
 * Orden de restauración: **teams → users → memberships** (las membresías
 * necesitan que usuarios y equipos ya existan y estén mapeados). Cada archivo
 * NDJSON se lee en streaming; las líneas se validan con Zod y las líneas
 * inválidas se reportan como error del archivo (nunca se salta en silencio).
 *
 * **Contraseñas temporales (C2):** cada usuario creado recibe una contraseña
 * aleatoria (nunca derivada de IDs públicos). Las contraseñas se registran en
 * un {@link TempPasswordStore} que vive FUERA del directorio del backup con
 * permisos 0600; el resultado incluye un warning indicando al operador que las
 * entregue y las borre.
 *
 * **Detección de duplicados:** se hace vía `AppwriteException.code === 409`
 * (M4), no por substring del mensaje. Si un usuario ya existe, se intenta
 * resolver el mapeo buscando por email en el destino.
 *
 * `auth/targets.ndjson` NO se importa: los push targets son datos de
 * dispositivo que deben re-registrarse en el cliente; se documenta en el
 * resultado (A7).
 *
 * @param services - Cliente de Appwrite con los servicios necesarios (users, teams).
 * @param backupRoot - Ruta raíz del backup en disco.
 * @param remapper - Instancia de IdRemapper para traducir IDs de origen a destino.
 * @param passwordStore - Almacén opcional donde registrar las contraseñas temporales generadas.
 * @returns Resultado del módulo con conteo de creados, omitidos y errores.
 *   Estado `"failed"` si la lectura de un archivo esencial falla completamente;
 *   `"partial"` si algunos elementos fallaron pero otros se procesaron.
 */
export async function importAuth(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
  passwordStore?: TempPasswordStore,
): Promise<ImportModuleResult> {
  const result: ImportModuleResult = {
    module: "auth",
    status: "complete",
    created: 0,
    skipped: 0,
    errors: [],
    warnings: [
      "auth/targets.ndjson no se importa: los push targets son datos de dispositivo y deben re-registrarse en el cliente destino.",
    ],
  };

  try {
    await importTeams(services, backupRoot, remapper, result);
    await importUsers(services, backupRoot, remapper, passwordStore, result);
    await importMemberships(services, backupRoot, remapper, result);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "Unknown error";
    result.errors.push(`Auth import failed: ${msg}`);
    result.status = "failed";
  }

  if (passwordStore !== undefined && passwordStore.entryCount > 0) {
    result.warnings?.push(
      `Se generaron ${passwordStore.entryCount} contraseña(s) temporal(es) aleatoria(s). ` +
        `Entrégalas al operador y bórralas tras el primer inicio de sesión. Archivo (permisos 0600, fuera del backup): ${passwordStore.filePath}`,
    );
  }

  return result;
}

async function importTeams(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
  result: ImportModuleResult,
): Promise<void> {
  const filePath = path.join(backupRoot, "auth", "teams.ndjson");
  let invalidLines = 0;

  try {
    for await (const line of streamNdjsonLines(filePath)) {
      const team = parseLine(teamLineSchema, line);
      if (team === null) {
        invalidLines += 1;
        continue;
      }

      const sourceId = team.$id;
      const destId = remapper.getDestination("team", sourceId) ?? sourceId;

      try {
        const existing = await services.teams.get({ teamId: destId });
        remapper.addMapping("team", sourceId, String(existing.$id));
        result.skipped += 1;
        continue;
      } catch {
        // Team does not exist in target — create it below.
      }

      try {
        const created = await services.teams.create({ teamId: destId, name: team.name ?? destId });
        remapper.addMapping("team", sourceId, String(created.$id));
        result.created += 1;
      } catch (error) {
        if (isDuplicateError(error)) {
          result.skipped += 1;
          remapper.addMapping("team", sourceId, destId);
        } else {
          const msg = error instanceof Error ? error.message : "Unknown error";
          result.errors.push(`Team ${sourceId}: ${msg}`);
          result.status = "partial";
        }
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Failed to read auth/teams.ndjson: ${msg}`);
      result.status = "partial";
    }
  }

  if (invalidLines > 0) {
    result.errors.push(`auth/teams.ndjson: ${invalidLines} línea(s) NDJSON inválida(s).`);
    result.status = "partial";
  }
}

async function importUsers(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
  passwordStore: TempPasswordStore | undefined,
  result: ImportModuleResult,
): Promise<void> {
  const filePath = path.join(backupRoot, "auth", "users.ndjson");
  let invalidLines = 0;

  try {
    for await (const line of streamNdjsonLines(filePath)) {
      const user = parseLine(userLineSchema, line);
      if (user === null) {
        invalidLines += 1;
        continue;
      }

      const sourceId = user.$id;

      if (!user.email && !user.name) {
        result.skipped += 1;
        continue;
      }

      const existingMapping = remapper.getDestination("user", sourceId);
      if (existingMapping !== undefined) {
        // Verify the mapped user still exists in the target. The IdRemapper
        // persists across imports — if the target project was wiped and the
        // user was deleted, the old mapping is stale and we should re-create.
        try {
          await services.users.get({ userId: existingMapping });
          result.skipped += 1;
          continue;
        } catch {
          // User no longer exists; clear the stale mapping and create fresh.
          remapper.removeMapping("user", sourceId);
        }
      }

      const password = generateTempPassword();

      try {
        const params: { userId: string; email?: string; name?: string; password: string } = {
          userId: sourceId,
          password,
        };
        if (user.email !== undefined) params.email = user.email;
        if (user.name !== undefined) params.name = user.name;

        const created = await services.users.create(params);
        const userId = String(created.$id);

        if (user.labels !== undefined && user.labels.length > 0) {
          try {
            await services.users.updateLabels({ userId, labels: user.labels });
          } catch {
            // Best effort
          }
        }

        if (user.prefs !== undefined && Object.keys(user.prefs).length > 0) {
          try {
            await services.users.updatePrefs({ userId, prefs: user.prefs });
          } catch {
            // Best effort
          }
        }

        remapper.addMapping("user", sourceId, userId);

        if (passwordStore !== undefined) {
          try {
            await passwordStore.record(sourceId, user.email, password);
          } catch (error) {
            const msg = error instanceof Error ? error.message : "Unknown error";
            result.errors.push(`No se pudo persistir la contraseña temporal de ${sourceId}: ${msg}`);
            result.status = "partial";
          }
        }

        result.created += 1;
      } catch (error) {
        if (isDuplicateError(error)) {
          if (user.email !== undefined) {
            try {
              const existing = await services.users.list([Query.equal("email", [user.email])]);
              const foundUser = existing.users[0];
              if (foundUser !== undefined) {
                remapper.addMapping("user", sourceId, String(foundUser.$id));
              }
            } catch {
              // Could not find existing user
            }
          }
          result.skipped += 1;
        } else {
          const msg = error instanceof Error ? error.message : "Unknown error";
          result.errors.push(`User ${sourceId}: ${msg}`);
          result.status = "partial";
        }
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Failed to read auth/users.ndjson: ${msg}`);
      result.status = "partial";
    }
  }

  if (invalidLines > 0) {
    result.errors.push(`auth/users.ndjson: ${invalidLines} línea(s) NDJSON inválida(s).`);
    result.status = "partial";
  }
}

async function importMemberships(
  services: AppwriteServices,
  backupRoot: string,
  remapper: IdRemapper,
  result: ImportModuleResult,
): Promise<void> {
  const filePath = path.join(backupRoot, "auth", "memberships.ndjson");
  let invalidLines = 0;
  let unmappedSkips = 0;

  try {
    for await (const line of streamNdjsonLines(filePath)) {
      const membership = parseLine(membershipLineSchema, line);
      if (membership === null) {
        invalidLines += 1;
        continue;
      }

      const sourceTeamId = membership.teamId;
      const sourceUserId = membership.userId;

      // Las membresías se remapean con los IDs destino de users y teams
      // (importados antes). Sin mapeo confirmado no se intenta crear.
      const destTeamId = remapper.getDestination("team", sourceTeamId);
      const destUserId = remapper.getDestination("user", sourceUserId);
      if (destTeamId === undefined || destUserId === undefined) {
        unmappedSkips += 1;
        result.skipped += 1;
        continue;
      }

      try {
        await services.teams.createMembership({
          teamId: destTeamId,
          userId: destUserId,
          roles: membership.roles ?? [],
        });
        result.created += 1;
      } catch (error) {
        if (isDuplicateError(error)) {
          result.skipped += 1;
        } else {
          const msg = error instanceof Error ? error.message : "Unknown error";
          result.errors.push(`Membership ${sourceTeamId}/${sourceUserId}: ${msg}`);
          result.status = "partial";
        }
      }
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      result.errors.push(`Failed to read auth/memberships.ndjson: ${msg}`);
      result.status = "partial";
    }
  }

  if (unmappedSkips > 0) {
    result.warnings?.push(
      `Se omitieron ${unmappedSkips} membresía(s) porque su usuario o equipo de origen no quedó mapeado en esta importación.`,
    );
    if (result.status === "complete") {
      result.status = "partial";
    }
  }

  if (invalidLines > 0) {
    result.errors.push(`auth/memberships.ndjson: ${invalidLines} línea(s) NDJSON inválida(s).`);
    result.status = "partial";
  }
}