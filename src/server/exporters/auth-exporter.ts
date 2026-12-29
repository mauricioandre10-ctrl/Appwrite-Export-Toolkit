import type { AppwriteServices } from "../appwrite/client";
import type { BackupWriter } from "../backup/backup-writer";
import { logger } from "../utils/logger";
import { listAll, paginateRows, type PaginationTruncation } from "../utils/pagination";
import { isObject, omitSensitiveFields } from "./sanitize";
import type { JsonObject, ModuleExportResult } from "./types";

/**
 * Exporta el módulo completo de Auth: usuarios, equipos, membresías y targets.
 * Redacta campos sensibles como contraseñas, hashes y datos operativos de push notifications.
 *
 * @param services - Cliente Appwrite con los SDKs de cada servicio (teams, users).
 * @param writer - BackupWriter encargado de crear directorios y escribir los archivos de backup.
 * @returns Resultado del export con contadores, warnings y lista de archivos generados.
 * @throws Si falla la escritura de archivos o la conexión con Appwrite.
 *
 * @remarks
 * - Los hashes de contraseña y campos `password` se excluyen del export por seguridad.
 * - Los push targets son datos de dispositivo y pueden no ser válidos tras restaurar.
 * - Los usuarios y sus push targets se procesan en una sola pasada de streaming
 *   (dos sinks NDJSON abiertos a la vez) para soportar volúmenes grandes sin
 *   acumular nada en memoria.
 * - Las membresías también se escriben en streaming, equipo por equipo.
 * - Si un team no tiene `$id` válido, se omite silenciosamente.
 */
export async function exportAuth(services: AppwriteServices, writer: BackupWriter): Promise<ModuleExportResult> {
  await writer.ensureDir("auth");

  const warnings = [
    "Auth password hashes and password fields are redacted from this export.",
    "Push targets are operational device data and may not be valid after restore.",
  ];
  const onTruncated = (info: PaginationTruncation) => {
    const warning = `La paginación de "${info.key}" terminó con ${info.received} de ${info.total} registros anunciados por la API; el export de Auth puede estar incompleto.`;
    warnings.push(warning);
    logger.warn(info, "Pagination truncated during Auth export");
  };

  const teams = await listAll("teams", (queries) => services.teams.list(queries), { onTruncated });
  const safeTeams = teams.rows.map((team) => omitSensitiveFields(team));

  let membershipCount = 0;
  const membershipsPath = await writer.writeNdjsonStream("auth/memberships.ndjson", async (append) => {
    for (const team of teams.rows) {
      if (!isObject(team) || typeof team.$id !== "string") {
        continue;
      }

      for await (const page of paginateRows("memberships", (queries) => services.teams.listMemberships(team.$id, queries), { onTruncated })) {
        for (const membership of page.rows) {
          membershipCount += 1;
          await append(omitSensitiveFields({ teamId: team.$id, ...safeObject(membership) }));
        }
      }
    }
  });

  let userCount = 0;
  let targetCount = 0;
  const usersSink = await writer.openNdjsonSink("auth/users.ndjson");
  const targetsSink = await writer.openNdjsonSink("auth/targets.ndjson");

  try {
    for await (const page of paginateRows("users", (queries) => services.users.list(queries), { onTruncated })) {
      userCount += page.rows.length;

      for (const user of page.rows) {
        if (isObject(user) && Array.isArray(user.targets)) {
          for (const target of user.targets) {
            targetCount += 1;
            await targetsSink.append(omitSensitiveFields({ userId: user.$id, ...safeObject(target) }));
          }
        }

        await usersSink.append(omitSensitiveFields(user));
      }
    }

    await usersSink.close();
    await targetsSink.close();
  } catch (error) {
    usersSink.destroy();
    targetsSink.destroy();
    throw error;
  }

  const files = [
    await writer.writeNdjson("auth/teams.ndjson", safeTeams),
    membershipsPath,
    usersSink.filePath,
    targetsSink.filePath,
    await writer.writeJson("auth/meta.json", {
      exportedAt: new Date().toISOString(),
      counts: {
        users: userCount,
        teams: teams.total,
        memberships: membershipCount,
        targets: targetCount,
      },
      warnings,
    }),
  ];

  return {
    module: "auth",
    status: "complete",
    counts: {
      users: userCount,
      teams: teams.total,
      memberships: membershipCount,
    },
    warnings,
    files,
  };
}

function safeObject(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}