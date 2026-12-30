import { statSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import * as tar from "tar";

import { loadAppwriteConfig } from "@/server/appwrite/config";
import { listBackupSummaries, resolveManagedBackupPath } from "@/server/backups/catalog";
import { buildDownloadFilename } from "@/server/backups/download-name";
import { isValidSessionToken, sessionCookieName } from "@/server/auth/session";
import { validateCsrfToken, getCsrfTokenFromRequest } from "@/server/auth/csrf";
import { isSessionRateLimited, recordSessionRequest } from "@/server/auth/rate-limit";
import { logApiRejection } from "@/server/utils/api-rejection";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";

type RouteContext = {
  params: Promise<{
    backupId: string;
  }>;
};

/**
 * Descarga un backup existente como archivo comprimido `.tar.gz`.
 *
 * Verifica que el directorio del backup exista en disco (antes de residir
 * la response) y crea un stream de datos comprimidos con gzip. El stream tar
 * tiene handler de error propio (log + destroy) para que un fallo de I/O no
 * tumbe el proceso. El archivo se descarga con un nombre amable
 * `{proyecto}_{YYYY-MM-DD_HH-mm}.tar.gz` (Fase 1.5); si el nombre no se
 * resuelve, fallback al comportamiento histórico `{backupId}.tar.gz`. El
 * backupId en disco no cambia.
 *
 * @param request - Request HTTP. El body no se usa; el backupId se obtiene de la URL.
 * @param context - Contexto de ruta con `params.backupId` (identificador del backup).
 * @returns Stream binario (`application/gzip`) con el contenido del backup comprimido.
 *
 * @requires_auth - Requiere un token de sesión válido en la cookie de sesión.
 * @requires_csrf - El token CSRF debe incluirse en la request y pasar la validación.
 *
 * @error 401 - No se proporcionó un token de sesión válido.
 * @error 403 - El token CSRF no es válido.
 * @error 404 - El backup no existe o su directorio no está en disco.
 * @error 429 - La sesión excedió el rate limit de requests.
 */
export async function POST(request: Request, context: RouteContext) {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("POST /api/backups/[backupId]/download", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // web-B2: rate limiting por sesión también en descargas.
  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("POST /api/backups/[backupId]/download", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("POST /api/backups/[backupId]/download", 403);
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  const { backupId } = await context.params;
  const config = loadAppwriteConfig();

  let backupRoot: string;
  try {
    backupRoot = resolveManagedBackupPath(config.BACKUP_OUTPUT_DIR, backupId);
    // web-B1: verificar existencia del directorio antes de residir la response.
    statSync(backupRoot);
  } catch {
    return NextResponse.json({ error: "Backup not found" }, { status: 404 });
  }

  // Nombre amable de descarga (Fase 1.5): el summary del catálogo ya resuelve
  // projectName (manifest ?? registro). Si el manifest fuera ilegible el summary
  // no existe y buildDownloadFilename cae al fallback `{backupId}.tar.gz`.
  const summaries = await listBackupSummaries(config.BACKUP_OUTPUT_DIR);
  const summary = summaries.find((candidate) => candidate.backupId === backupId);
  const filename = buildDownloadFilename({
    projectName: summary?.projectName ?? null,
    exportedAt: summary?.exportedAt ?? summary?.finishedAt,
    backupId,
  });

  const passthrough = new PassThrough();

  // tar >= 8 devuelve un ReadableStream web (sin .pipe/.on); Readable.fromWeb
  // lo adapta a stream de Node conservando los eventos 'error' para el handler.
  // El cast replica el de http-download.ts: el tipo global resuelve a la versión
  // DOM (sin asyncIterator) y fromWeb espera la de node:stream/web.
  const tarStream = Readable.fromWeb(
    tar.create(
      {
        cwd: backupRoot,
        gzip: true,
        portable: true,
      },
      ["."],
    ) as unknown as NodeReadableStream<Uint8Array>,
  );

  // web-B1: un stream tar sin handler de error lanza un 'error' no capturado
  // que tumba el proceso (DoS autenticado). Loguear y destruir en su lugar.
  tarStream.on("error", (err) => {
    logger.error(
      { backupId, err: err instanceof Error ? err.message : String(err) },
      "tar stream error during backup download",
    );
    passthrough.destroy(err instanceof Error ? err : undefined);
  });

  // Si el cliente corta la conexión, el destroy del passthrough puede emitir
  // error; absorberlo para no tumbar el proceso.
  passthrough.on("error", (err) => {
    logger.warn(
      { backupId, err: err instanceof Error ? err.message : String(err) },
      "download stream error (client disconnect or I/O failure)",
    );
  });

  tarStream.pipe(passthrough);

  return new Response(passthrough as unknown as ReadableStream, {
    headers: {
      "Content-Type": "application/gzip",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}