/**
 * Tests de los schemas de schedules (TRINITY Fase 2): retrocompatibilidad con
 * archivos viejos (sin projectIds/staggerSeconds ni projects en el historial)
 * y límites del contrato (projectIds ≤ 24, staggerSeconds 0..300, projects ≤ 24).
 */
import { describe, expect, it } from "vitest";

import {
  MAX_PROJECT_IDS,
  scheduleInputSchema,
  schedulePatchSchema,
  scheduleRunSchema,
  scheduleSchema,
} from "./types";

/** Schedule mínimo válido (formato legacy: sin projectIds ni staggerSeconds). */
function legacyScheduleObject(): Record<string, unknown> {
  return {
    id: "sch_legacy",
    name: "neofit diario",
    cronExpression: "0 3 * * *",
    timezone: "Europe/Madrid",
    module: "all",
    target: "source",
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    history: [],
  };
}

describe("schedules/types (Fase 2)", () => {
  it("parsea un schedule file viejo sin projectIds ni staggerSeconds", () => {
    const parsed = scheduleSchema.safeParse(legacyScheduleObject());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.projectIds).toBeUndefined();
    expect(parsed.data.staggerSeconds).toBeUndefined();
  });

  it("parsea un run viejo sin el campo projects", () => {
    const parsed = scheduleRunSchema.safeParse({
      ranAt: "2026-12-01T03:00:00.000Z",
      status: "success",
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data.projects).toBeUndefined();
    expect(parsed.data.trigger).toBe("scheduled");
  });

  it("rechaza projectIds con más de MAX_PROJECT_IDS entradas", () => {
    const tooMany = Array.from({ length: MAX_PROJECT_IDS + 1 }, (_, i) => `p${String(i).padStart(2, "0")}`);
    const parsed = scheduleSchema.safeParse({ ...legacyScheduleObject(), projectIds: tooMany });
    expect(parsed.success).toBe(false);

    const ok = scheduleSchema.safeParse({
      ...legacyScheduleObject(),
      projectIds: tooMany.slice(0, MAX_PROJECT_IDS),
    });
    expect(ok.success).toBe(true);
  });

  it.each([301, -1, 1.5, Number.NaN])("rechaza staggerSeconds inválido: %s", (value) => {
    const parsed = scheduleSchema.safeParse({ ...legacyScheduleObject(), staggerSeconds: value });
    expect(parsed.success).toBe(false);
  });

  it.each([0, 30, 300])("acepta staggerSeconds dentro de rango: %s", (value) => {
    const parsed = scheduleSchema.safeParse({ ...legacyScheduleObject(), staggerSeconds: value });
    expect(parsed.success).toBe(true);
  });

  it("rechaza un run con más de MAX_PROJECT_IDS entradas en projects", () => {
    const projects = Array.from({ length: MAX_PROJECT_IDS + 1 }, (_, i) => ({
      projectId: `p${String(i).padStart(2, "0")}`,
      status: "success" as const,
    }));
    const parsed = scheduleRunSchema.safeParse({ ranAt: "2026-12-01T03:00:00.000Z", status: "failed", projects });
    expect(parsed.success).toBe(false);
  });

  it("parsea un run multi-proyecto completo con projects[]", () => {
    const parsed = scheduleRunSchema.safeParse({
      ranAt: "2026-12-01T03:00:00.000Z",
      finishedAt: "2026-12-01T03:10:00.000Z",
      status: "failed",
      trigger: "scheduled",
      jobId: "export_last",
      durationMs: 600000,
      errorMessage: "1 de 2 proyectos falló; ver detalle",
      projects: [
        {
          projectId: "01",
          name: "neofit",
          status: "success",
          jobId: "export_1",
          backupId: "bkp_1",
          durationMs: 300000,
        },
        {
          projectId: "02",
          status: "failed",
          jobId: "export_2",
          errorMessage: "boom",
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("scheduleInputSchema y schedulePatchSchema aceptan los campos nuevos", () => {
    const input = scheduleInputSchema.safeParse({
      name: "multi",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      projectIds: ["01", "02"],
      staggerSeconds: 60,
    });
    expect(input.success).toBe(true);

    const patch = schedulePatchSchema.safeParse({ projectIds: [], staggerSeconds: 0 });
    expect(patch.success).toBe(true);

    const badPatch = schedulePatchSchema.safeParse({ staggerSeconds: 301 });
    expect(badPatch.success).toBe(false);
  });
});
