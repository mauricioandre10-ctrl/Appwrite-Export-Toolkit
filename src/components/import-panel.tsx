"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import { toFriendlyApiError } from "@/components/api-error";
import { getPhaseInfo } from "@/components/batch-progress";
import { openJobStream, type JobProgress } from "@/components/job-stream";
import type { BackupSummary } from "@/server/backups/catalog";

/** Labels consistentes con export-panel.tsx y schedule-form-dialog.tsx. */
const MODULE_LABELS: Record<string, string> = {
  all: "Todos los módulos",
  auth: "Solo Auth (usuarios)",
  databases: "Solo Bases de datos",
  storage: "Solo Storage",
};

const MODULES = ["all", "auth", "databases", "storage"];

/**
 * jobId del import en curso, persistido en localStorage: al recargar la página
 * (o cambiar de pestaña y volver) el panel se reconecta al job real en vez de
 * perder la visualización y sugerir que fue cancelado. El servidor es la fuente
 * de verdad: si el job ya no existe o terminó, la entrada se limpia.
 */
const ACTIVE_JOB_STORAGE_KEY = "importPanel.activeJobId";

function readActiveJobId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeActiveJobId(jobId: string): void {
  try {
    window.localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
  } catch {
    // localStorage bloqueado (private mode): la reconexión no está disponible,
    // pero el flujo actual sigue funcionando.
  }
}

function clearActiveJobId(): void {
  try {
    window.localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    // sin acción: nada que limpiar si no se pudo escribir.
  }
}

type BackupHealth = "complete" | "partial" | "failed";

/** Deriva el estado global de un backup a partir del estado de cada módulo exportado. */
function getBackupHealth(summary: BackupSummary): BackupHealth {
  const statuses = Object.values(summary.moduleStatus);
  if (statuses.some((status) => status === "failed")) {
    return "failed";
  }
  if (statuses.some((status) => status !== "complete")) {
    return "partial";
  }
  return "complete";
}

/** Nombres de los módulos afectados (fallidos o no completos) de un backup. */
function affectedModuleNames(summary: BackupSummary, health: BackupHealth): string[] {
  const shortLabels: Record<string, string> = { auth: "Auth", databases: "Bases de datos", storage: "Storage" };
  return Object.entries(summary.moduleStatus)
    .filter(([, status]) => (health === "failed" ? status === "failed" : status !== "complete"))
    .map(([moduleName]) => shortLabels[moduleName] ?? moduleName);
}

/** Formatea una fecha ISO en la hora local del navegador; devuelve "—" si es inválida. */
function formatDate(value: string): string {
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "—";
    }
    return new Intl.DateTimeFormat("es-ES", {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return "—";
  }
}

const numberFormatter = new Intl.NumberFormat("es-ES");

function formatCount(value: number | undefined): string {
  return value === undefined ? "0" : numberFormatter.format(value);
}

/** Nombre legible del proyecto; fallback a un projectId truncado. */
function projectLabel(summary: BackupSummary): string {
  if (summary.projectName !== undefined && summary.projectName.length > 0) {
    return summary.projectName;
  }
  const id = summary.projectId;
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function HealthBadge({ health }: { health: BackupHealth }) {
  if (health === "complete") {
    return (
      <span className="shrink-0 rounded-full border border-emerald-300/30 bg-emerald-300/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-emerald-200 uppercase">
        ✓ Completo
      </span>
    );
  }
  if (health === "partial") {
    return (
      <span className="shrink-0 rounded-full border border-amber-300/30 bg-amber-300/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-amber-200 uppercase">
        ⚠ Parcial
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded-full border border-red-300/30 bg-red-300/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-red-200 uppercase">
      ✗ Fallido
    </span>
  );
}

function ModuleIcon({ module: moduleName }: { module: string }) {
  const className = "size-5 shrink-0";
  const common = {
    xmlns: "http://www.w3.org/2000/svg",
    fill: "none",
    viewBox: "0 0 24 24",
    strokeWidth: 1.5,
    stroke: "currentColor",
    className,
    "aria-hidden": true,
  } as const;

  if (moduleName === "all") {
    return (
      <svg {...common}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
      </svg>
    );
  }
  if (moduleName === "auth") {
    return (
      <svg {...common}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
      </svg>
    );
  }
  if (moduleName === "databases") {
    return (
      <svg {...common}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 0v3.75m-16.5-3.75v3.75m16.5 0v3.75C20.25 16.153 16.556 18 12 18s-8.25-1.847-8.25-4.125v-3.75m16.5 0c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" />
    </svg>
  );
}

function BackupCount({ label, value }: { label: string; value: number | undefined }) {
  return (
    <div className="rounded-xl bg-white/[0.04] px-3 py-2">
      <dt className="text-[10px] font-semibold tracking-wider text-slate-500 uppercase">{label}</dt>
      <dd className="mt-0.5 text-sm font-bold tabular-nums text-white">{formatCount(value)}</dd>
    </div>
  );
}

/**
 * Panel de restauración: selección de backup en tarjetas, módulos con botones
 * (mismo patrón que export-panel) y progreso en vivo vía SSE compartido.
 */
export function ImportPanel({
  backups,
  configError,
}: {
  backups: BackupSummary[];
  configError: string | null;
}) {
  const router = useRouter();
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedBackup, setSelectedBackup] = useState("");
  const [selectedModule, setSelectedModule] = useState("all");
  const closeStreamRef = useRef<(() => void) | null>(null);

  // Los backups SQL se restauran desde su propia pestaña (sql-panel); aquí
  // solo se listan los de Appwrite para no ofrecer un import que no aplica.
  const restorable = backups.filter((backup) => backup.kind !== "sql");
  const sqlCount = backups.length - restorable.length;

  useEffect(() => {
    return () => {
      closeStreamRef.current?.();
      closeStreamRef.current = null;
    };
  }, []);

  /**
   * Se suscribe al stream SSE de un job y marca el modo "en curso". Única vía
   * de conexión: tanto para imports recién lanzados como para jobs activos
   * recuperados tras un refresh (reattach) o devueltos por un 409 del servidor.
   */
  function attachToJob(jobId: string, initialProgress?: JobProgress | null) {
    closeStreamRef.current?.();
    writeActiveJobId(jobId);
    setLoading(true);
    setProgress(initialProgress ?? null);
    setErrorMsg(null);

    closeStreamRef.current = openJobStream(jobId, {
      onProgress: (p) => {
        setProgress(p);
      },
      onComplete: (p) => {
        closeStreamRef.current = null;
        clearActiveJobId();
        setLoading(false);
        if (typeof p.redirectUrl === "string") {
          // Navegación client-side: el resultado detallado (ImportResultAlert)
          // se pinta debajo sin recarga completa de la página.
          router.push(p.redirectUrl);
        }
      },
      onError: (error) => {
        closeStreamRef.current = null;
        clearActiveJobId();
        setLoading(false);
        setErrorMsg(error);
      },
    });
  }

  // Reattach tras refresh: si hay un jobId guardado, se consulta su estado real
  // en el servidor. Si sigue vivo, se retoma la visualización; si terminó o ya
  // no existe, se limpia la entrada (sin errores ruidosos: el resultado detallado
  // vive en ImportResultAlert cuando se navega con sus parámetros).
  useEffect(() => {
    let cancelled = false;
    const savedJobId = readActiveJobId();
    if (savedJobId === null) return;

    void (async () => {
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(savedJobId)}`, {
          credentials: "same-origin",
        });
        if (!res.ok) {
          clearActiveJobId();
          return;
        }
        const job = (await res.json()) as { jobId: string; status: string; percent: number; phase: string; module: string };
        if (cancelled) return;
        if (job.status === "pending" || job.status === "running") {
          attachToJob(savedJobId, {
            jobId: job.jobId,
            percent: job.percent,
            phase: job.phase,
            module: job.module,
            status: job.status,
          });
        } else {
          clearActiveJobId();
        }
      } catch {
        clearActiveJobId();
      }
    })();

    return () => {
      cancelled = true;
    };
    // El reattach solo se intenta una vez por montaje del panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleImport(e: React.FormEvent) {
    e.preventDefault();
    if (configError !== null || loading || selectedBackup === "") return;

    setLoading(true);
    setProgress(null);
    setErrorMsg(null);

    try {
      const csrfMeta = document.querySelector('meta[name="csrf-token"]');
      const csrfToken = csrfMeta?.getAttribute("content") ?? "";

      const res = await fetch("/api/import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({ backupId: selectedBackup, module: selectedModule }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        // 409: ya hay un import en curso (otro tab/dispositivo o un job recuperado).
        // En vez de un error rojo, se reconecta al job activo y se le muestra su
        // progreso — exactamente lo que el usuario estaba buscando.
        if (res.status === 409) {
          const data = (await res.json().catch(() => null)) as { jobId?: string } | null;
          if (data?.jobId !== undefined && data.jobId !== "") {
            attachToJob(data.jobId);
            return;
          }
        }
        throw new Error(await toFriendlyApiError(res, "No se pudo iniciar la importación."));
      }

      const data = (await res.json()) as { jobId: string };
      attachToJob(data.jobId);
    } catch (err) {
      setLoading(false);
      setErrorMsg(err instanceof Error ? err.message : "Error desconocido.");
    }
  }

  const isFailed = errorMsg !== null;
  const isComplete = progress?.status === "completed";

  const selectedSummary = restorable.find((backup) => backup.backupId === selectedBackup);
  const selectedHealth = selectedSummary ? getBackupHealth(selectedSummary) : null;
  const affectedModules =
    selectedSummary !== undefined && selectedHealth !== null && selectedHealth !== "complete"
      ? affectedModuleNames(selectedSummary, selectedHealth)
      : [];

  return (
    <div className="rounded-[2rem] border border-white/10 bg-white/[0.07] p-6 shadow-2xl shadow-black/30 backdrop-blur-xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-sm font-semibold tracking-[0.24em] text-sky-200 uppercase">Restore</p>
          <h2 className="mt-3 text-2xl font-black text-white">Importar backup</h2>
        </div>
        {loading && (
          <div className="flex items-center gap-2 rounded-full border border-sky-300/30 bg-sky-300/10 px-3 py-1.5 text-xs font-bold text-sky-200">
            <div className="h-2 w-2 animate-pulse rounded-full bg-sky-400" />
            En curso
          </div>
        )}
        {isComplete && !loading && (
          <div className="flex items-center gap-2 rounded-full border border-emerald-300/30 bg-emerald-300/20 px-3 py-1.5 text-xs font-bold text-emerald-200">
            <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M2 6l3 3 5-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Listo
          </div>
        )}
      </div>

      <p className="mt-2 text-sm leading-6 text-slate-300">
        Elegí el backup y los módulos a restaurar. Orden automático: Auth → Bases de datos → Storage.
      </p>

      <form onSubmit={handleImport} className="mt-6">
        <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Backup a restaurar</p>

        {restorable.length === 0 ? (
          <div className="mt-3 rounded-2xl border border-dashed border-white/15 bg-slate-950/40 p-6 text-center">
            <p className="text-sm font-semibold text-white">No hay backups disponibles</p>
            <p className="mt-1 text-xs text-slate-400">Lanzá un export primero y volvé aquí para restaurarlo.</p>
            <Link
              href="/?tab=export"
              className="mt-4 inline-flex h-10 items-center gap-2 rounded-2xl border border-sky-300/40 bg-sky-300/10 px-4 text-xs font-bold text-sky-200 transition hover:bg-sky-300/20"
            >
              Ir a Export
              <span aria-hidden="true">→</span>
            </Link>
          </div>
        ) : (
          <div
            role="radiogroup"
            aria-label="Backups disponibles"
            className="mt-3 max-h-80 space-y-2 overflow-y-auto overscroll-contain pr-1"
          >
            {restorable.map((backup) => {
              const health = getBackupHealth(backup);
              const isSelected = selectedBackup === backup.backupId;
              return (
                <button
                  key={backup.backupId}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  onClick={() => setSelectedBackup(backup.backupId)}
                  disabled={loading}
                  className={`w-full rounded-2xl border p-3.5 text-left transition disabled:cursor-not-allowed disabled:opacity-50 ${
                    isSelected
                      ? "border-sky-300/60 bg-sky-300/10"
                      : "border-white/10 bg-slate-950/70 hover:border-sky-300/40 hover:bg-sky-300/5"
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-bold text-white">{projectLabel(backup)}</p>
                      <p className="mt-0.5 truncate text-[11px] text-slate-400">
                        {formatDate(backup.exportedAt)} · {backup.backupId}
                      </p>
                    </div>
                    <HealthBadge health={health} />
                  </div>
                  <p className="mt-2 text-[11px] tabular-nums text-slate-400">
                    {formatCount(backup.counts.users)} usuarios · {formatCount(backup.counts.documents)} documentos
                    {backup.counts.files !== undefined ? ` · ${formatCount(backup.counts.files)} archivos` : ""}
                    {backup.warnings > 0 ? <span className="text-amber-300/90"> · ⚠ {backup.warnings} avisos</span> : ""}
                  </p>
                </button>
              );
            })}
          </div>
        )}

        {sqlCount > 0 && (
          <p className="mt-2 text-[11px] text-slate-500">
            {sqlCount === 1 ? "1 backup SQL" : `${sqlCount} backups SQL`} se restauran desde la pestaña SQL.
          </p>
        )}

        {selectedSummary !== undefined && selectedHealth !== null && selectedHealth !== "complete" && (
          <p
            role="status"
            className={`mt-3 rounded-xl border px-3 py-2 text-xs ${
              selectedHealth === "failed"
                ? "border-red-300/30 bg-red-300/10 text-red-200"
                : "border-amber-300/30 bg-amber-300/10 text-amber-200"
            }`}
          >
            {selectedHealth === "failed"
              ? `✗ Este backup se exportó con módulos fallidos${affectedModules.length > 0 ? ` (${affectedModules.join(", ")})` : ""}. La restauración puede fallar o quedar incompleta.`
              : `⚠ Este backup es parcial${affectedModules.length > 0 ? ` (${affectedModules.join(", ")})` : ""}: algunos módulos pueden estar incompletos.`}
          </p>
        )}

        {selectedSummary !== undefined && (
          <div className="mt-3 rounded-2xl border border-white/10 bg-slate-950/50 p-4">
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <BackupCount label="Usuarios" value={selectedSummary.counts.users} />
              <BackupCount label="Documentos" value={selectedSummary.counts.documents} />
              <BackupCount label="Archivos" value={selectedSummary.counts.files} />
              <BackupCount label="Colecciones" value={selectedSummary.counts.collections} />
            </dl>
          </div>
        )}

        <p className="mt-5 text-xs font-semibold tracking-wider text-slate-400 uppercase">Módulos a restaurar</p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          {MODULES.map((moduleName) => {
            const isActive = selectedModule === moduleName;
            return (
              <button
                key={moduleName}
                type="button"
                data-module={moduleName}
                aria-pressed={isActive}
                onClick={() => setSelectedModule(moduleName)}
                disabled={loading}
                className={`h-16 w-full overflow-hidden rounded-2xl border px-3 text-sm font-bold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                  isActive
                    ? "border-sky-300/60 bg-sky-300/15 text-sky-200"
                    : "border-white/10 bg-slate-950/70 text-white hover:border-sky-300/50 hover:bg-sky-300/10"
                }`}
              >
                <span className="flex items-center justify-center gap-2">
                  <ModuleIcon module={moduleName} />
                  <span className="leading-tight">{MODULE_LABELS[moduleName] ?? moduleName}</span>
                </span>
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-[11px] text-slate-500">Los IDs se remapean automáticamente en el destino.</p>

        {(loading || progress) && !isFailed && (
          <div
            role="status"
            aria-live="polite"
            className="mt-5 rounded-2xl border border-sky-300/20 bg-gradient-to-br from-sky-300/[0.08] to-cyan-300/[0.04] p-4"
          >
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="text-xl">{getPhaseInfo(progress?.phase ?? "preparando").emoji}</span>
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-white">
                    {getPhaseInfo(progress?.phase ?? "preparando").label}
                    {progress?.module && progress.module !== "" && (
                      <span className="ml-1.5 text-slate-400">· {MODULE_LABELS[progress.module] ?? progress.module}</span>
                    )}
                  </p>
                  <p className="text-[11px] text-slate-500">{progress?.percent ?? 0}% completado</p>
                </div>
              </div>
              <p className="shrink-0 text-right text-2xl font-black tabular-nums text-sky-300">
                {progress?.percent ?? 0}
                <span className="text-sm text-sky-300/60">%</span>
              </p>
            </div>
            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-slate-900/60">
              <div
                className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-sky-400 via-cyan-300 to-sky-300 transition-all duration-700 ease-out"
                style={{ width: `${progress?.percent ?? 0}%` }}
              >
                <div className="absolute inset-0 animate-pulse bg-white/20" />
              </div>
            </div>
            {progress !== null && progress.percent > 0 && progress.percent < 100 && (
              <div className="mt-3 flex items-center gap-1.5 text-[11px] text-slate-500">
                <div className="h-1 w-1 animate-pulse rounded-full bg-sky-400" />
                <span>Espera unos segundos, no cierres esta pestaña</span>
              </div>
            )}
          </div>
        )}

        {isFailed && (
          <div role="alert" className="mt-4 flex items-start gap-3 rounded-2xl border border-red-300/30 bg-red-300/10 p-4">
            <div className="grid size-8 shrink-0 place-items-center rounded-full bg-red-400/20">
              <svg className="h-4 w-4 text-red-300" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </div>
            <div className="min-w-0">
              <p className="text-sm font-bold text-red-200">Import fallido</p>
              <p className="mt-0.5 text-xs break-words text-red-300/80">{errorMsg}</p>
            </div>
          </div>
        )}

        {/* CTA sticky en móvil (patrón export-panel); en escritorio es un botón en el flujo. */}
        <div className="sticky bottom-0 z-20 -mx-6 -mb-6 mt-6 rounded-b-[2rem] border-t border-white/10 bg-slate-950/85 px-6 pt-4 pb-[calc(1rem_+_env(safe-area-inset-bottom))] backdrop-blur-xl lg:static lg:mx-0 lg:mb-0 lg:rounded-none lg:border-0 lg:bg-transparent lg:px-0 lg:pt-0 lg:pb-0 lg:backdrop-blur-none">
          <button
            type="submit"
            disabled={configError !== null || loading || selectedBackup === ""}
            className="group relative h-14 w-full overflow-hidden rounded-2xl border border-white/10 bg-gradient-to-r from-sky-300/20 to-cyan-300/20 px-4 text-sm font-bold text-white transition hover:border-sky-300/60 hover:from-sky-300/30 hover:to-cyan-300/30 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <span className={`flex items-center justify-center gap-2 transition ${loading ? "opacity-0" : ""}`}>
              <span aria-hidden="true">📥</span>
              <span>Importar backup</span>
            </span>
            {loading && (
              <span className="absolute inset-0 flex items-center justify-center gap-2">
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-sky-300 border-t-transparent" aria-hidden="true" />
                <span className="text-sky-200">Importando...</span>
              </span>
            )}
          </button>
          <p className="mt-2 text-center text-[11px] text-slate-500">
            ⚠ Se escribirán datos en el proyecto Appwrite destino configurado en el servidor.
          </p>
        </div>
      </form>
    </div>
  );
}