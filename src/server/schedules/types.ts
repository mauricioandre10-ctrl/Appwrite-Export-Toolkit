import { z } from "zod";

/** Esquema Zod para los módulos programables: todos, autenticación, bases de datos o almacenamiento. */
export const scheduleModuleSchema = z.enum(["all", "auth", "databases", "storage"]);
/** Módulos sobre los que se puede programar un backup: todos, autenticación, bases de datos o almacenamiento. */
export type ScheduleModule = z.infer<typeof scheduleModuleSchema>;

/** Esquema Zod para el destino del backup programado: servidor origen o destino. */
export const scheduleTargetSchema = z.enum(["source", "target"]);
/** Indica si el backup programado aplica al servidor origen o al destino. */
export type ScheduleTarget = z.infer<typeof scheduleTargetSchema>;

/** Esquema Zod para el estado de una ejecución de backup programado. */
export const scheduleRunStatusSchema = z.enum(["success", "failed", "running"]);
/** Estado de una ejecución de backup programado. */
export type ScheduleRunStatus = z.infer<typeof scheduleRunStatusSchema>;

/** Esquema Zod para el tipo de activación que disparó la ejecución: manual o programada por cron. */
export const scheduleRunTriggerSchema = z.enum(["manual", "scheduled"]);
/** Tipo de activación que disparó la ejecución: manual o por cron programado. */
export type ScheduleRunTrigger = z.infer<typeof scheduleRunTriggerSchema>;

/**
 * Esquema Zod para el tipo de schedule (TRINITY Fase 4).
 * "appwrite" = backups del registro Appwrite (comportamiento histórico);
 * "sql" = backup de una fuente del registro SQL (SQL_NN_*, dirigida por
 * `sourceId`). AUSENTE = "appwrite" exactamente: los archivos de schedule
 * previos a la Fase 4 siguen parseando y ejecutándose igual que siempre.
 */
export const scheduleKindSchema = z.enum(["appwrite", "sql"]);
/** Tipo de schedule: Appwrite (histórico) o SQL (TRINITY Fase 4). */
export type ScheduleKind = z.infer<typeof scheduleKindSchema>;

/** Cantidad máxima de proyectos que puede dirigirse desde un solo schedule. */
export const MAX_PROJECT_IDS = 24;

/** Valor por defecto del espaciado (en segundos) entre proyectos de un tick multi-proyecto. */
export const DEFAULT_STAGGER_SECONDS = 30;

/** Esquema Zod para el resultado de un proyecto individual dentro de un run multi-proyecto. */
export const scheduleRunProjectSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().optional(),
  status: z.enum(["success", "failed"]),
  jobId: z.string().optional(),
  backupId: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  errorMessage: z.string().optional(),
});
/** Resultado de un proyecto individual dentro de un run multi-proyecto (Fase 2 TRINITY). */
export type ScheduleRunProject = z.infer<typeof scheduleRunProjectSchema>;

/** Esquema Zod para un registro individual de ejecución de un backup programado. */
export const scheduleRunSchema = z.object({
  ranAt: z.string().min(1),
  finishedAt: z.string().optional(),
  status: scheduleRunStatusSchema,
  trigger: scheduleRunTriggerSchema.default("scheduled"),
  jobId: z.string().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  errorMessage: z.string().optional(),
  // TRINITY Fase 2: detalle por proyecto en runs multi-proyecto (opcional;
  // los runs viejos sin el campo siguen parseando).
  projects: z.array(scheduleRunProjectSchema).max(MAX_PROJECT_IDS).optional(),
});
/** Registro de una ejecución individual de un backup programado. */
export type ScheduleRun = z.infer<typeof scheduleRunSchema>;

/** Esquema Zod para un backup programado completo con configuración, estado y historial. */
export const scheduleSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(100),
  cronExpression: z.string().min(1).max(120),
  timezone: z.string().min(1).max(80),
  module: scheduleModuleSchema,
  target: scheduleTargetSchema,
  enabled: z.boolean(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  lastRunAt: z.string().optional(),
  lastRunStatus: scheduleRunStatusSchema.optional(),
  lastRunJobId: z.string().optional(),
  history: z.array(scheduleRunSchema).max(50).default([]),
  // TRINITY Fase 2: proyectos dirigidos (opcional; ausente/vacío = comportamiento
  // legacy exacto) y espaciado entre proyectos del mismo tick.
  projectIds: z.array(z.string().min(1)).max(MAX_PROJECT_IDS).optional(),
  staggerSeconds: z.number().int().min(0).max(300).optional(),
  // TRINITY Fase 4: tipo de schedule y fuente SQL dirigida. Ausentes =
  // "appwrite" (comportamiento idéntico al de hoy). Con kind "sql" los campos
  // module/target/projectIds/staggerSeconds se IGNORAN: solo se usa sourceId.
  kind: scheduleKindSchema.optional(),
  sourceId: z.string().min(1).optional(),
});
/** Un backup programado completo con su configuración, estado y historial de ejecuciones. */
export type Schedule = z.infer<typeof scheduleSchema>;

/** Esquema Zod para los datos de entrada al crear un nuevo backup programado. */
export const scheduleInputSchema = z.object({
  name: z.string().min(1).max(100),
  cronExpression: z.string().min(1).max(120),
  timezone: z.string().min(1).max(80),
  module: scheduleModuleSchema.default("all"),
  target: scheduleTargetSchema.default("source"),
  enabled: z.boolean().default(true),
  projectIds: z.array(z.string().min(1)).max(MAX_PROJECT_IDS).optional(),
  staggerSeconds: z.number().int().min(0).max(300).optional(),
  // TRINITY Fase 4: kind "sql" exige sourceId (validado en la ruta contra el
  // registro SQL); module/target/projectIds/staggerSeconds se aceptan pero se
  // IGNORAN con kind "sql". Ausente/"appwrite" = comportamiento de hoy.
  kind: scheduleKindSchema.optional(),
  sourceId: z.string().min(1).optional(),
});
/** Datos de entrada para crear un nuevo backup programado. */
export type ScheduleInput = z.infer<typeof scheduleInputSchema>;

/** Esquema Zod para actualizar parcialmente un backup programado (todos los campos opcionales). */
export const schedulePatchSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    cronExpression: z.string().min(1).max(120).optional(),
    timezone: z.string().min(1).max(80).optional(),
    module: scheduleModuleSchema.optional(),
    target: scheduleTargetSchema.optional(),
    enabled: z.boolean().optional(),
    projectIds: z.array(z.string().min(1)).max(MAX_PROJECT_IDS).optional(),
    staggerSeconds: z.number().int().min(0).max(300).optional(),
    // TRINITY Fase 4: kind "sql" exige una fuente (del patch o la ya existente
    // en el schedule); module/target/projectIds/staggerSeconds se IGNORAN con
    // kind "sql". "appwrite" explícito equivale a ausente.
    kind: scheduleKindSchema.optional(),
    sourceId: z.string().min(1).optional(),
  })
  .strict();
/** Campos actualizables de un backup programado (todos opcionales). */
export type SchedulePatch = z.infer<typeof schedulePatchSchema>;

/**
 * Vista resumida de un backup programado sin el historial de ejecuciones.
 * `nextRunAt` NO se persiste: la UI lo recalcula en vivo con getNextRun.
 */
export type ScheduleSummary = Pick<
  Schedule,
  | "id"
  | "name"
  | "cronExpression"
  | "timezone"
  | "module"
  | "target"
  | "enabled"
  | "createdAt"
  | "updatedAt"
  | "lastRunAt"
  | "lastRunStatus"
  | "lastRunJobId"
  | "projectIds"
  | "staggerSeconds"
  // TRINITY Fase 4: tipo de schedule y fuente SQL dirigida.
  | "kind"
  | "sourceId"
> & {
  /**
   * TRINITY Fase 4: nombre legible de la fuente SQL del schedule, resuelto
   * ENRICHENDO en GET /api/schedules (el storage NO importa el registro SQL).
   * `undefined` si el schedule no es sql o la fuente ya no existe.
   */
  sourceName?: string | undefined;
};

/** Cantidad máxima de registros de ejecución que se conservan en el historial de un schedule. */
export const HISTORY_LIMIT = 20;
