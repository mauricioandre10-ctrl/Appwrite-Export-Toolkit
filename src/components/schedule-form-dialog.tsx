"use client";

import { useEffect, useRef, useState } from "react";

import { ProjectPicker } from "./project-picker";
import { ScheduleCronInput } from "./schedule-cron-input";
import { useProjects } from "./use-projects";
import { useSqlSources } from "./use-sql-sources";

/**
 * Valores del formulario para crear o editar un schedule de backups.
 * `kind`/`sourceId` son del contrato TRINITY Fase 4 (backend en paralelo):
 * ausente = "appwrite" (legacy). El payload Appwrite NO los incluye nunca.
 */
export type ScheduleFormValues = {
  name: string;
  cronExpression: string;
  timezone: string;
  module: "all" | "auth" | "databases" | "storage";
  target: "source" | "target";
  enabled: boolean;
  /**
   * Proyectos a respaldar (contrato multi-proyecto del backend). Si falta o
   * viene vacío, el schedule usa el proyecto default por env: comportamiento
   * legacy, idéntico al de antes de la Fase 2.
   */
  projectIds?: string[] | undefined;
  /** Segundos de espera entre respaldos de un proyecto y el siguiente (0–300). Solo aplica con ≥2 proyectos. */
  staggerSeconds?: number | undefined;
  /** Tipo de schedule (Fase 4): ausente = "appwrite". */
  kind?: "appwrite" | "sql" | undefined;
  /** Fuente SQL del schedule; obligatorio con kind "sql". */
  sourceId?: string | undefined;
};

/**
 * Payload de un schedule SQL (Fase 4): NADA de module/target/projectIds/
 * staggerSeconds (el backend los ignora con kind sql; no se mandan).
 */
export type SqlScheduleFormValues = {
  name: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  kind: "sql";
  sourceId: string;
};

const MODULES: Array<{ value: ScheduleFormValues["module"]; label: string }> = [
  { value: "all", label: "Todos los módulos" },
  { value: "auth", label: "Solo Auth (usuarios)" },
  { value: "databases", label: "Solo Bases de datos" },
  { value: "storage", label: "Solo Storage" },
];

const TARGETS: Array<{ value: ScheduleFormValues["target"]; label: string; hint: string; detail: string }> = [
  {
    value: "source",
    label: "Source (origen)",
    hint: "Recomendado para backups programados",
    detail: "Usa las variables APPWRITE_ENDPOINT, APPWRITE_PROJECT_ID y APPWRITE_API_KEY del .env. Es el proyecto del que quieres sacar backups.",
  },
  {
    value: "target",
    label: "Target (destino)",
    hint: "Requiere APPWRITE_TARGET_* configurado",
    detail: "Usa las variables APPWRITE_TARGET_ENDPOINT, APPWRITE_TARGET_PROJECT_ID y APPWRITE_TARGET_API_KEY. Esto programa exports de la instancia destino, normalmente la copia restaurada. Solo útil si quieres monitorear/copiar el destino periódicamente.",
  },
];

/** Opciones de espaciado entre proyectos (stagger) del plan 9.4. */
const STAGGER_OPTIONS: number[] = [0, 30, 60, 120];
const DEFAULT_STAGGER_SECONDS = 30;

const DEFAULT_TIMEZONES = [
  "UTC",
  "Europe/Madrid",
  "Europe/London",
  "America/New_York",
  "America/Los_Angeles",
  "America/Mexico_City",
  "America/Bogota",
  "America/Buenos_Aires",
  "Asia/Tokyo",
];

type Props = {
  open: boolean;
  initial?: ScheduleFormValues | undefined;
  onClose: () => void;
  onSubmit: (values: ScheduleFormValues | SqlScheduleFormValues) => Promise<void>;
  mode: "create" | "edit";
};

const DEFAULTS: ScheduleFormValues = {
  name: "",
  cronExpression: "0 2 * * *",
  timezone: "Europe/Madrid",
  module: "all",
  target: "source",
  enabled: true,
};

/** Timezone IANA del navegador, con fallback al default si no se puede detectar. */
function detectBrowserTimezone(): string {
  if (typeof window === "undefined") return DEFAULTS.timezone;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || DEFAULTS.timezone;
  } catch {
    return DEFAULTS.timezone;
  }
}

/**
 * Valores por defecto del modo creación, con la timezone detectada en el cliente.
 * Se calcula de forma lazy en el initializer de useState: en SSR devuelve el fallback
 * y en el cliente la timezone del navegador. Como el diálogo renderiza `null` mientras
 * está cerrado, nunca hay mismatch de hidratación visible.
 */
function createDefaultValues(): ScheduleFormValues {
  return { ...DEFAULTS, timezone: detectBrowserTimezone() };
}

/** Diálogo modal con formulario para crear o editar un schedule programado. */
export function ScheduleFormDialog({ open, initial, onClose, onSubmit, mode }: Props) {
  const [values, setValues] = useState<ScheduleFormValues>(() => initial ?? createDefaultValues());
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);

  // Selección multi-proyecto (Fase 2 / plan 9.4). Default VACÍO: sin selección
  // el schedule usa el proyecto default por env (comportamiento legacy seguro).
  // A diferencia del export manual, acá NO se preselecciona todo.
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>(() => initial?.projectIds ?? []);
  const [staggerSeconds, setStaggerSeconds] = useState<number>(initial?.staggerSeconds ?? DEFAULT_STAGGER_SECONDS);
  const { projects, error: projectsError } = useProjects();

  // Tipo de schedule (Fase 4 / plan TRINITY): default "appwrite"; los schedules
  // viejos sin `kind` también caen a Appwrite. El payload Appwrite nunca
  // incluye kind/sourceId: se construye explícitamente en handleSubmit.
  const [kind, setKind] = useState<"appwrite" | "sql">(initial?.kind === "sql" ? "sql" : "appwrite");
  const [sourceId, setSourceId] = useState<string>(initial?.sourceId ?? "");
  const { sources: sqlSources, loading: sqlSourcesLoading, error: sqlSourcesError } = useSqlSources();

  // Sin fuentes disponibles el segmentado deja SQL deshabilitado con hint
  // (mejor que esconderlo: la feature existe pero el registro SQL_NN_* no
  // responde). Excepción: editar un schedule SQL existente sigue mostrando
  // el segmento SQL aunque el registro esté caído.
  const sqlUnavailable = sqlSourcesError !== null || (!sqlSourcesLoading && sqlSources.length === 0);
  const sqlSegmentDisabled = sqlUnavailable && initial?.kind !== "sql";

  // A11y: foco al panel al abrir y devolución del foco al elemento previo al cerrar.
  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    return () => {
      previouslyFocused?.focus?.();
    };
  }, [open]);

  // A11y: Escape cierra el diálogo.
  useEffect(() => {
    if (!open) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  function toggleProject(id: string) {
    setSelectedProjectIds((prev) =>
      prev.includes(id) ? prev.filter((existing) => existing !== id) : [...prev, id],
    );
  }

  function selectAllProjects() {
    setSelectedProjectIds(projects.map((project) => project.id));
  }

  function clearProjects() {
    setSelectedProjectIds([]);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      if (kind === "sql") {
        // Payload SQL (Fase 4): NADA de module/target/projectIds/staggerSeconds
        // (el backend los ignora con kind sql; no se mandan). sourceId es
        // obligatorio: el select required ya lo bloquea, esta guarda es
        // defensiva con el mismo mensaje del backend.
        if (sourceId.length === 0) {
          throw new Error("Fuente SQL requerida para schedules SQL");
        }
        await onSubmit({
          name: values.name,
          cronExpression: values.cronExpression,
          timezone: values.timezone,
          enabled: values.enabled,
          kind: "sql",
          sourceId,
        });
        return;
      }

      // Appwrite: payload EXACTAMENTE el de hoy (sin kind ni sourceId). Los
      // campos multi-proyecto solo se mandan cuando aplican: con 0
      // seleccionados el payload es IDÉNTICO al legacy (sin projectIds ni
      // staggerSeconds); con target "target" los proyectos no aplican
      // (respaldan el origen, no el servicio destino).
      const payload: ScheduleFormValues = {
        name: values.name,
        cronExpression: values.cronExpression,
        timezone: values.timezone,
        module: values.module,
        target: values.target,
        enabled: values.enabled,
      };
      if (values.target === "source" && selectedProjectIds.length > 0) {
        payload.projectIds = [...selectedProjectIds];
        if (selectedProjectIds.length >= 2) {
          payload.staggerSeconds = staggerSeconds;
        }
      }
      await onSubmit(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error desconocido");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="schedule-form-title"
        aria-describedby="schedule-form-subtitle"
        className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-[2rem] border border-violet-300/30 bg-slate-950 p-6 shadow-2xl shadow-violet-900/30 outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <div className="grid size-10 place-items-center rounded-full bg-violet-400/20 text-lg">⏰</div>
          <div>
            <p id="schedule-form-title" className="text-sm font-semibold tracking-[0.24em] text-violet-200 uppercase">
              {mode === "create" ? "Nuevo schedule" : "Editar schedule"}
            </p>
            <p id="schedule-form-subtitle" className="text-xs text-slate-400">
              {kind === "sql"
                ? "Configura la programación y la fuente SQL a respaldar"
                : "Configura la programación y el módulo a respaldar"}
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-5">
          {/* Segmentado Tipo (Fase 4): Appwrite | SQL. Activo = violeta (acento
              de schedules). Sin fuentes SQL disponibles el segmento SQL queda
              deshabilitado con hint en vez de esconderse. */}
          <div>
            <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Tipo</p>
            <div
              role="group"
              aria-label="Tipo de schedule"
              className="mt-1.5 inline-flex rounded-full border border-white/10 bg-slate-950/70 p-1"
            >
              <button
                type="button"
                onClick={() => setKind("appwrite")}
                aria-pressed={kind === "appwrite"}
                className={`min-h-11 rounded-full border px-5 text-sm font-bold transition ${
                  kind === "appwrite"
                    ? "border-violet-300/40 bg-violet-400/20 text-violet-100"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                }`}
              >
                Appwrite
              </button>
              <button
                type="button"
                onClick={() => setKind("sql")}
                disabled={sqlSegmentDisabled}
                aria-pressed={kind === "sql"}
                className={`min-h-11 rounded-full border px-5 text-sm font-bold transition ${
                  kind === "sql"
                    ? "border-violet-300/40 bg-violet-400/20 text-violet-100"
                    : "border-transparent text-slate-400 hover:text-slate-200"
                } disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:text-slate-400`}
              >
                SQL
              </button>
            </div>
            {kind === "sql" ? (
              <p className="mt-2 max-w-xl text-[11px] leading-relaxed text-slate-500">
                El respaldo SQL exporta todas las bases de datos de la fuente. El cron usa el mismo engine de
                schedules (stagger/retención aplican por fuente).
              </p>
            ) : null}
            {sqlSegmentDisabled ? (
              <p className="mt-2 text-[11px] text-amber-200/80" role="status">
                Registro SQL no disponible
              </p>
            ) : null}
          </div>

          <label className="block">
            <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Nombre</span>
            <input
              type="text"
              required
              maxLength={100}
              value={values.name}
              onChange={(e) => setValues({ ...values, name: e.target.value })}
              placeholder="Backup nocturno"
              className="mt-1.5 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60"
            />
          </label>

          <div>
            <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Programación</p>
            <div className="mt-1.5">
              <ScheduleCronInput
                value={values.cronExpression}
                onChange={(cronExpression) => setValues({ ...values, cronExpression })}
              />
            </div>
          </div>

          <label className="block">
            <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Timezone (IANA)</span>
            <input
              list="tz-list"
              type="text"
              required
              value={values.timezone}
              onChange={(e) => setValues({ ...values, timezone: e.target.value })}
              placeholder="Europe/Madrid"
              className="mt-1.5 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60"
            />
            <datalist id="tz-list">
              {DEFAULT_TIMEZONES.map((tz) => (
                <option key={tz} value={tz} />
              ))}
            </datalist>
          </label>

          {kind === "appwrite" ? (
            <>
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="block">
                  <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Módulo</span>
                  <select
                    value={values.module}
                    onChange={(e) => setValues({ ...values, module: e.target.value as ScheduleFormValues["module"] })}
                    className="mt-1.5 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60"
                  >
                    {MODULES.map((m) => (
                      <option key={m.value} value={m.value}>
                        {m.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="block">
                  <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Target</span>
                  <select
                    value={values.target}
                    onChange={(e) => setValues({ ...values, target: e.target.value as ScheduleFormValues["target"] })}
                    className="mt-1.5 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60"
                  >
                    {TARGETS.map((t) => (
                      <option key={t.value} value={t.value}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                  <span className="mt-1 block text-[11px] text-slate-500">{TARGETS.find((t) => t.value === values.target)?.hint}</span>
                  <p className="mt-2 rounded-xl border border-white/10 bg-slate-950/50 p-2.5 text-[11px] leading-relaxed text-slate-400">
                    {TARGETS.find((t) => t.value === values.target)?.detail}
                  </p>
                </label>
              </div>

              {/* Sección Proyectos: solo con ≥1 proyecto registrado y target "source"
                  (los proyectos aplican al origen, no al servicio destino). Con el
                  registro caído o vacío el form queda idéntico al de antes. */}
              {projects.length >= 1 && values.target === "source" ? (
                <div className="rounded-2xl border border-white/10 bg-slate-950/40 p-4">
                  <ProjectPicker
                    projects={projects}
                    selected={selectedProjectIds}
                    onToggle={toggleProject}
                    onSelectAll={selectAllProjects}
                    onClear={clearProjects}
                    disabled={submitting}
                  />
                  <p className="mt-3 text-[11px] leading-relaxed text-slate-500">
                    Sin selección: el schedule respalda el proyecto default (env), como siempre. Elegí uno o más
                    proyectos para respaldarlos por separado.
                  </p>

                  {selectedProjectIds.length >= 2 ? (
                    <label className="mt-4 block">
                      <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">
                        Espaciado entre proyectos
                      </span>
                      <select
                        value={staggerSeconds}
                        onChange={(e) => setStaggerSeconds(Number(e.target.value))}
                        className="mt-1.5 min-h-11 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60"
                      >
                        {STAGGER_OPTIONS.map((seconds) => (
                          <option key={seconds} value={seconds}>
                            {seconds === 0 ? "Sin espera (0s)" : `${seconds}s`}
                          </option>
                        ))}
                      </select>
                      <p className="mt-1 text-[11px] leading-relaxed text-slate-500">
                        Los proyectos se respaldan uno por uno, con este intervalo entre cada uno, para no saturar
                        Appwrite.
                      </p>
                    </label>
                  ) : null}
                </div>
              ) : values.target === "source" && projectsError !== null ? (
                // Diagnóstico visible: si el registro no se pudo cargar (503 por
                // envs PROJECT_NN_* a medias, 401, etc.) el form avisa en vez de
                // esconder la sección en silencio.
                <div className="rounded-2xl border border-amber-300/30 bg-amber-300/10 p-4" role="status">
                  <p className="text-xs font-bold text-amber-100">No se pudo cargar el registro de proyectos</p>
                  <p className="mt-1 text-[11px] leading-relaxed text-amber-200/80">
                    {projectsError} El schedule usará el proyecto default (env). Revisá la pestaña Proyectos y las
                    variables PROJECT_NN_* en el servidor (cada bloque necesita sus 4 campos completos).
                  </p>
                </div>
              ) : null}
            </>
          ) : (
            /* Tipo SQL (Fase 4): sin módulo, target, proyectos ni stagger.
                Solo la fuente, obligatoria. Opciones "nombre (tipo)". */
            <label className="block">
              <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Fuente SQL</span>
              <select
                required
                value={sourceId}
                onChange={(e) => setSourceId(e.target.value)}
                disabled={submitting || sqlSourcesLoading}
                className="mt-1.5 min-h-11 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-white outline-none transition focus:border-violet-300/60 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <option value="" disabled>
                  {sqlSourcesLoading ? "Cargando fuentes…" : "Elegí una fuente…"}
                </option>
                {sqlSources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.name} ({source.type})
                  </option>
                ))}
                {/* Edición con una fuente ya borrada del registro: se conserva
                    el sourceId visible en vez de perderlo en silencio. */}
                {sourceId.length > 0 && !sqlSources.some((source) => source.id === sourceId) ? (
                  <option value={sourceId}>{sourceId}</option>
                ) : null}
              </select>
              {sqlSourcesError !== null ? (
                <p className="mt-1.5 text-[11px] leading-relaxed text-amber-200/80" role="status">
                  Registro SQL no disponible: {sqlSourcesError.message}
                </p>
              ) : null}
            </label>
          )}

          <label className="flex items-center gap-3">
            <input
              type="checkbox"
              checked={values.enabled}
              onChange={(e) => setValues({ ...values, enabled: e.target.checked })}
              className="size-5 rounded border-white/20 bg-slate-950 text-violet-500 focus:ring-violet-500"
            />
            <div>
              <p className="text-sm font-semibold text-white">Habilitado</p>
              <p className="text-[11px] text-slate-500">Si está desactivado, el schedule no se ejecutará automáticamente</p>
            </div>
          </label>

          {error !== null ? (
            <div className="rounded-2xl border border-red-300/30 bg-red-300/10 p-3 text-sm text-red-200">
              {error}
            </div>
          ) : null}

          <div className="flex flex-col gap-3 sm:flex-row">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 rounded-2xl border border-white/10 bg-white/5 px-5 py-3 text-sm font-bold text-white transition hover:bg-white/10"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={
                submitting ||
                values.name.trim().length === 0 ||
                (kind === "sql" && (sourceId.length === 0 || sqlSegmentDisabled))
              }
              className="flex-1 rounded-2xl border border-violet-300/40 bg-violet-400/20 px-5 py-3 text-sm font-bold text-violet-100 transition hover:bg-violet-400/30 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? "Guardando..." : mode === "create" ? "Crear schedule" : "Guardar cambios"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
