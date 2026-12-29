import { NextResponse } from "next/server";

import { logger } from "@/server/utils/logger";

/**
 * Endpoint de verificación de salud del servicio.
 *
 * Devuelve un JSON indicando que el servicio está operativo, junto con
 * un timestamp ISO 8601 de la hora actual del servidor y el estado del
 * scheduler de backups programados (ver A18): `{ registered, total }` —
 * cuántos schedules tienen cron activo y el total persistidos.
 * No requiere autenticación ni tokens CSRF.
 *
 * @returns JSON con `{ ok: true, timestamp: string, scheduler: { registered, total } }`
 *   y status 200.
 *
 * @error 500 - No es esperado, pero podría devolverse si el servicio no puede generar el timestamp.
 */
export async function GET() {
  // El scheduler puede no estar disponible (SCHEDULER_DISABLED=1 o runtime
  // no-Node): en ese caso se reporta 0/0 en vez de romper el health check.
  let scheduler: { registered: number; total: number } = { registered: 0, total: 0 };
  try {
    const { getSchedulerStatus } = await import("@/server/schedules/scheduler-engine");
    scheduler = getSchedulerStatus();
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err) },
      "Scheduler status unavailable for health check",
    );
  }

  return NextResponse.json({
    ok: true,
    timestamp: new Date().toISOString(),
    scheduler,
  });
}