import { Cron } from "croner";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import { isValidSessionToken, sessionCookieName } from "@/server/auth/session";
import { validateCsrfToken, getCsrfTokenFromRequest } from "@/server/auth/csrf";
import { isSessionRateLimited, recordSessionRequest } from "@/server/auth/rate-limit";
import { validateKnownIds } from "@/server/api/validate-ids";
import { getProjects } from "@/server/projects/registry";
import { deleteSchedule, getSchedule, updateSchedule } from "@/server/schedules/storage";
import { refreshAfterPatch, unregister } from "@/server/schedules/scheduler-engine";
import { schedulePatchSchema, type SchedulePatch } from "@/server/schedules/types";
import { getSqlSources } from "@/server/sql/registry";
import { logApiRejection } from "@/server/utils/api-rejection";
import { logger } from "@/server/utils/logger";

export const dynamic = "force-dynamic";

/** Valida una expresión cron devolviendo null si es válida o el mensaje de error si no lo es. */
function validateCron(expression: string, timezone: string): string | null {
  try {
    new Cron(expression, { timezone });
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Actualiza los campos de un schedule existente (cron, timezone, nombre, módulo, etc.).
 *
 * TRINITY Fase 4: admite `kind`/`sourceId`. El kind efectivo (patch o
 * persistido) "sql" exige una fuente válida (400 si falta, 400 si la fuente es
 * desconocida, 503 si la config SQL está rota) e ignora
 * module/target/projectIds/staggerSeconds; cualquier otro kind conserva el
 * comportamiento histórico (projectIds validados contra el registro Appwrite).
 *
 * @param request - Request HTTP con el body JSON que contiene los campos a actualizar.
 * @param context - Contexto de la ruta con el parámetro `id` del schedule.
 * @returns JSON con el schedule actualizado, o un error si la validación falla.
 */
export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("PATCH /api/schedules/[id]", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // web-B2: rate limiting por sesión también en mutaciones de schedules.
  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("PATCH /api/schedules/[id]", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("PATCH /api/schedules/[id]", 403);
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  const { id } = await context.params;
  const existing = getSchedule(id);
  if (existing === null) {
    return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = schedulePatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }

  // TRINITY Fase 4: el kind efectivo del schedule (el del patch o el ya
  // persistido). kind "appwrite" explícito equivale a ausente.
  const effectiveKind = parsed.data.kind ?? existing.kind;

  let patch: SchedulePatch = parsed.data;

  if (effectiveKind === "sql") {
    // kind "sql" exige una fuente: la del patch o la que el schedule ya tenga.
    // Con kind "sql" los campos module/target/projectIds/staggerSeconds se
    // IGNORAN (se aceptan en el payload pero no se usan; el runner solo lee
    // sourceId), así que projectIds NO se valida contra el registro Appwrite.
    if ((parsed.data.sourceId ?? existing.sourceId) === undefined) {
      logApiRejection("PATCH /api/schedules/[id]", 400);
      return NextResponse.json(
        { error: "Fuente SQL requerida para schedules SQL" },
        { status: 400 },
      );
    }
  }

  // sourceId del patch (si lo trae) validado contra el registro SQL vía el
  // validador genérico compartido (400 por id desconocido; 503 si la
  // configuración de fuentes SQL está rota — SqlConfigError con issues).
  if (parsed.data.sourceId !== undefined) {
    const sourceCheck = validateKnownIds({
      raw: [parsed.data.sourceId],
      listKnown: () => getSqlSources().map((source) => source.id),
      configErrorMessage: "Configuración de fuentes SQL inválida",
      unknownErrorMessage: (id) => `Fuente SQL desconocida: ${id}`,
    });
    if (!sourceCheck.ok) {
      logApiRejection("PATCH /api/schedules/[id]", sourceCheck.status);
      return NextResponse.json(sourceCheck.body, { status: sourceCheck.status });
    }
  }

  if (effectiveKind !== "sql") {
    // TRINITY Fase 2: projectIds deduplicados y validados contra el registro
    // vía el validador genérico compartido (400 id desconocido; 503 config
    // rota). Comportamiento idéntico al de hoy (kind ausente o "appwrite").
    const projectIdsCheck = validateKnownIds({
      raw: parsed.data.projectIds,
      listKnown: () => getProjects().map((project) => project.id),
      configErrorMessage: "Configuración de proyectos inválida",
      unknownErrorMessage: (id) => `Proyecto desconocido: ${id}`,
    });
    if (!projectIdsCheck.ok) {
      logApiRejection("PATCH /api/schedules/[id]", projectIdsCheck.status);
      return NextResponse.json(projectIdsCheck.body, { status: projectIdsCheck.status });
    }

    if (projectIdsCheck.ids !== undefined) {
      patch = { ...parsed.data, projectIds: projectIdsCheck.ids };
    }
  }

  const nextCron = parsed.data.cronExpression ?? existing.cronExpression;
  const nextTz = parsed.data.timezone ?? existing.timezone;
  const cronError = validateCron(nextCron, nextTz);
  if (cronError !== null) {
    return NextResponse.json(
      { error: "Invalid cron expression", detail: cronError },
      { status: 400 },
    );
  }

  const updated = updateSchedule(id, patch);
  if (updated === null) {
    return NextResponse.json({ error: "Failed to update schedule" }, { status: 500 });
  }

  try {
    refreshAfterPatch(id);
  } catch (err) {
    logger.error(
      { id, err: err instanceof Error ? err.message : String(err) },
      "Failed to refresh schedule in engine after patch",
    );
  }

  return NextResponse.json({ schedule: updated });
}

/**
 * Elimina un schedule y lo desregistra del motor de cron.
 *
 * @param request - Request HTTP (no se usa body).
 * @param context - Contexto de la ruta con el parámetro `id` del schedule.
 * @returns JSON con `{ success: true }` o un error si no se encuentra o falla la eliminación.
 */
export async function DELETE(request: Request, context: RouteContext): Promise<NextResponse> {
  const cookieStore = await cookies();
  const sessionToken = cookieStore.get(sessionCookieName)?.value;

  if (!isValidSessionToken(sessionToken)) {
    logApiRejection("DELETE /api/schedules/[id]", 401);
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // web-B2: rate limiting por sesión también en mutaciones de schedules.
  if (sessionToken && isSessionRateLimited(sessionToken)) {
    logApiRejection("DELETE /api/schedules/[id]", 429);
    return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
  }

  const csrfToken = await getCsrfTokenFromRequest(request);
  if (!(await validateCsrfToken(csrfToken))) {
    logApiRejection("DELETE /api/schedules/[id]", 403);
    return NextResponse.json({ error: "CSRF validation failed" }, { status: 403 });
  }

  if (sessionToken) {
    recordSessionRequest(sessionToken);
  }

  const { id } = await context.params;
  const existing = getSchedule(id);
  if (existing === null) {
    return NextResponse.json({ error: "Schedule not found" }, { status: 404 });
  }

  unregister(id);
  const ok = deleteSchedule(id);
  if (!ok) {
    return NextResponse.json({ error: "Failed to delete schedule file" }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}

/**
 * POST no-op en este endpoint. Redirige al cliente a usar POST /api/schedules/[id]/run.
 *
 * @param _request - Request HTTP (no se usa).
 * @param context - Contexto de la ruta con el parámetro `id` del schedule.
 * @returns JSON con error 405 indicando el endpoint correcto.
 */
export async function POST(_request: Request, context: RouteContext): Promise<NextResponse> {
  // POST on a single schedule is a no-op; exists to avoid 404 when client retries.
  const { id } = await context.params;
  return NextResponse.json(
    { error: "Use POST /api/schedules/[id]/run to trigger a manual run", id },
    { status: 405 },
  );
}
