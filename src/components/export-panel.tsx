"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { toFriendlyApiError } from "@/components/api-error";
import { BatchProgress, getPhaseInfo, type BatchRow } from "@/components/batch-progress";
import { ProjectPicker, type ProjectOption } from "@/components/project-picker";

type JobProgress = {
  jobId: string;
  percent: number;
  phase: string;
  module: string;
  status: string;
};

type JobCompleteData = {
  status?: string;
  redirectUrl?: string;
};

/** Labels consistentes con schedule-form-dialog.tsx para los módulos soportados. */
const MODULE_LABELS: Record<string, string> = {
  all: "Todos los módulos",
  auth: "Solo Auth (usuarios)",
  databases: "Solo Bases de datos",
  storage: "Solo Storage",
};

type BatchResponse = {
  batchJobId: string;
  jobs: Array<{ jobId: string; projectId: string; name: string }>;
};

type BatchSummaryState = {
  done: number;
  failed: number;
};

type JobStreamHandlers = {
  onProgress: (progress: JobProgress) => void;
  onComplete: (data: JobCompleteData) => void;
  onError: (error: string) => void;
};

/**
 * Suscribe un EventSource al stream SSE de un job y devuelve la función de
 * cierre. Wiring único (open/listeners/close/reconnect-timeout) compartido por
 * el flujo legacy (un job) y el batch (un stream por hijo).
 */
function openJobStream(jobId: string, handlers: JobStreamHandlers): () => void {
  const es = new EventSource(`/api/jobs/${jobId}/stream`);
  let settled = false;
  let lostTimer: ReturnType<typeof setTimeout> | null = null;

  function close() {
    settled = true;
    if (lostTimer !== null) clearTimeout(lostTimer);
    es.close();
  }

  es.addEventListener("progress", (e) => {
    handlers.onProgress(JSON.parse((e as MessageEvent).data) as JobProgress);
  });

  es.addEventListener("complete", (e) => {
    const data = JSON.parse((e as MessageEvent).data) as JobCompleteData;
    close();
    handlers.onComplete(data);
  });

  es.addEventListener("error-event", (e) => {
    const data = JSON.parse((e as MessageEvent).data) as { error?: string };
    close();
    handlers.onError(data.error ?? "Error desconocido");
  });

  es.onerror = () => {
    // EventSource auto-reconecta ante errores transitorios; recién tras una
    // espera se da el job por perdido, para no cortar uno que está por terminar.
    if (settled) return;
    lostTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      es.close();
      handlers.onError("Conexión perdida con el servidor");
    }, 5000);
  };

  return close;
}

/** Panel principal para lanzar exports de módulos con progreso en tiempo real vía SSE. */
export function ExportPanel({ configError }: { configError: string | null }) {
  const router = useRouter();
  const modules = ["all", "auth", "databases", "storage"];
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState<JobProgress | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [selectedModule, setSelectedModule] = useState<string>("all");
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchRows, setBatchRows] = useState<BatchRow[] | null>(null);
  const [batchSummary, setBatchSummary] = useState<BatchSummaryState | null>(null);

  const legacyCloseRef = useRef<(() => void) | null>(null);
  const batchClosesRef = useRef<Array<() => void>>([]);
  const batchRowsRef = useRef<BatchRow[]>([]);

  // El modo multi-proyecto (picker + batch) se activa SOLO con 2 o más
  // proyectos registrados: con el único default (env legacy, el caso de hoy)
  // el panel queda EXACTAMENTE como siempre — botones de módulo con disparo
  // directo y redirect al completar (plan 9.3, criterio de aceptación F1).
  const multiProject = projects.length >= 2;
  const busy = loading || batchRunning;

  // Registro de proyectos en SILENCIO: si falla o no hay proyectos, el panel
  // queda exactamente como hoy (export único del proyecto default por env).
  useEffect(() => {
    let cancelled = false;
    async function loadProjects() {
      try {
        const res = await fetch("/api/projects", { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) return;
        const data = (await res.json()) as { projects: ProjectOption[] };
        if (cancelled) return;
        setProjects(data.projects);
        setSelectedIds(data.projects.map((project) => project.id));
      } catch {
        // Silencioso: comportamiento legacy intacto.
      }
    }
    void loadProjects();
    return () => {
      cancelled = true;
    };
  }, []);

  // Cierre total de streams al desmontar (legacy + todos los hijos del batch).
  useEffect(() => {
    return () => {
      legacyCloseRef.current?.();
      for (const close of batchClosesRef.current) close();
      batchClosesRef.current = [];
    };
  }, []);

  function closeLegacyStream() {
    legacyCloseRef.current?.();
    legacyCloseRef.current = null;
  }

  function closeAllBatchStreams() {
    for (const close of batchClosesRef.current) close();
    batchClosesRef.current = [];
  }

  /** Flujo LEGACY: un solo export del proyecto default, con redirect al completar. */
  async function startExport(module: string) {
    if (configError !== null || loading) return;

    closeLegacyStream();

    setLoading(true);
    setSelectedModule(module);
    setProgress(null);
    setErrorMsg(null);

    try {
      const csrfMeta = document.querySelector('meta[name="csrf-token"]');
      const csrfToken = csrfMeta?.getAttribute("content") ?? "";

      const res = await fetch("/api/export", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({ module }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo iniciar el export."));
      }

      const data = (await res.json()) as { jobId: string };

      legacyCloseRef.current = openJobStream(data.jobId, {
        onProgress: (p) => {
          setProgress(p);
        },
        onComplete: (p) => {
          legacyCloseRef.current = null;
          setLoading(false);
          if (typeof p.redirectUrl === "string") {
            window.location.href = p.redirectUrl;
          }
        },
        onError: (error) => {
          legacyCloseRef.current = null;
          setLoading(false);
          setErrorMsg(error);
        },
      });
    } catch (err) {
      setLoading(false);
      setErrorMsg(err instanceof Error ? err.message : "Error desconocido.");
    }
  }

  /** Actualiza una fila del batch; al terminalizar todos los hijos, resume y refresca el catálogo. */
  function applyBatchUpdate(jobId: string, patch: Partial<BatchRow>) {
    const next = batchRowsRef.current.map((row) =>
      row.jobId === jobId ? { ...row, ...patch } : row,
    );
    batchRowsRef.current = next;
    setBatchRows(next);

    if (next.length > 0 && next.every((row) => row.status === "done" || row.status === "failed")) {
      const done = next.filter((row) => row.status === "done").length;
      setBatchSummary({ done, failed: next.length - done });
      setBatchRunning(false);
      closeAllBatchStreams();
      // Refresca los server components (catálogo de backups) sin perder el estado del panel.
      router.refresh();
    }
  }

  /** Flujo BATCH: un job hijo por proyecto, un EventSource por hijo, sin redirect. */
  async function startBatch(module: string) {
    if (configError !== null || busy || selectedIds.length === 0) return;

    closeLegacyStream();
    closeAllBatchStreams();

    setBatchRunning(true);
    setBatchSummary(null);
    setBatchRows(null);
    batchRowsRef.current = [];
    setErrorMsg(null);
    setProgress(null);

    try {
      const csrfMeta = document.querySelector('meta[name="csrf-token"]');
      const csrfToken = csrfMeta?.getAttribute("content") ?? "";

      const res = await fetch("/api/export/batch", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({ projectIds: selectedIds, module }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo iniciar el batch."));
      }

      const data = (await res.json()) as BatchResponse;

      const rows: BatchRow[] = data.jobs.map((job) => ({
        jobId: job.jobId,
        name: job.name,
        status: "queued",
        percent: 0,
      }));
      batchRowsRef.current = rows;
      setBatchRows(rows);

      for (const job of data.jobs) {
        const close = openJobStream(job.jobId, {
          onProgress: (p) => {
            // El status del evento distingue "pending" (en cola, esperando un
            // slot del semáforo de concurrencia) de "running" (export activo):
            // así la protección de rate limit es visible fila por fila.
            applyBatchUpdate(job.jobId, {
              status: p.status === "running" ? "running" : "queued",
              percent: p.percent,
              phase: p.phase,
            });
          },
          onComplete: () => {
            applyBatchUpdate(job.jobId, { status: "done", percent: 100 });
          },
          onError: (error) => {
            applyBatchUpdate(job.jobId, { status: "failed", error });
          },
        });
        batchClosesRef.current.push(close);
      }
    } catch (err) {
      setBatchRunning(false);
      setErrorMsg(err instanceof Error ? err.message : "Error desconocido.");
    }
  }

  function toggleProject(id: string) {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((existing) => existing !== id) : [...prev, id],
    );
  }

  function selectAllProjects() {
    setSelectedIds(projects.map((project) => project.id));
  }

  function clearProjects() {
    setSelectedIds([]);
  }

  const isFailed = errorMsg !== null;
  const isComplete = progress?.status === "completed";

  const ctaLabel =
    selectedIds.length === 0
      ? "Backupear proyectos"
      : selectedIds.length === 1
        ? "Backupear proyecto"
        : `Backupear ${selectedIds.length} proyectos`;

  return (
    <div className="rounded-[2rem] border border-white/10 bg-white/[0.07] p-6 shadow-2xl shadow-black/30 backdrop-blur-xl">
      <div className="flex items-center justify-between">
        <div>
          <p className="text-sm font-semibold tracking-[0.24em] text-emerald-200 uppercase">Acciones</p>
          <h2 className="mt-3 text-2xl font-black text-white">Nuevo export</h2>
        </div>
        {busy && (
          <div className="flex items-center gap-2 rounded-full border border-emerald-300/30 bg-emerald-300/10 px-3 py-1.5 text-xs font-bold text-emerald-200">
            <div className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
            En curso
          </div>
        )}
        {isComplete && !loading && (
          <div className="flex items-center gap-2 rounded-full border border-emerald-300/30 bg-emerald-300/20 px-3 py-1.5 text-xs font-bold text-emerald-200">
            <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none">
              <path d="M2 6l3 3 5-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            Listo
          </div>
        )}
      </div>

      <p className="mt-2 text-sm leading-6 text-slate-300">
        Cada accion escribe en <code className="rounded bg-slate-800/60 px-1.5 py-0.5 font-mono text-xs">BACKUP_OUTPUT_DIR</code> y genera manifest, checksums y logs.
      </p>

      {multiProject && (
        <div className="mt-6">
          <ProjectPicker
            projects={projects}
            selected={selectedIds}
            onToggle={toggleProject}
            onSelectAll={selectAllProjects}
            onClear={clearProjects}
            disabled={busy || configError !== null}
          />
        </div>
      )}

      {multiProject && (
        <p className="mt-6 text-xs font-semibold tracking-wider text-slate-400 uppercase">Módulo</p>
      )}

      <div className={`grid grid-cols-2 gap-3 ${multiProject ? "mt-3" : "mt-6"}`}>
        {modules.map((m) => {
          // Con proyectos registrados los botones eligen el módulo del batch;
          // sin proyectos conservan el disparo legacy de hoy.
          const isActive = multiProject
            ? selectedModule === m
            : loading && selectedModule === m;

          return (
            <button
              key={m}
              type="button"
              data-module={m}
              aria-pressed={multiProject ? selectedModule === m : undefined}
              onClick={() => {
                if (multiProject) {
                  setSelectedModule(m);
                } else {
                  void startExport(m);
                }
              }}
              disabled={configError !== null || busy}
              className={`group relative h-16 w-full overflow-hidden rounded-2xl border px-4 text-sm font-bold transition ${
                isActive
                  ? "border-emerald-300/60 bg-emerald-300/15 text-emerald-200"
                  : "border-white/10 bg-slate-950/70 text-white hover:border-emerald-300/50 hover:bg-emerald-300/10"
              } disabled:cursor-not-allowed disabled:opacity-50`}
            >
              <span className="flex items-center justify-center gap-2">
                {m === "all" && (
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="size-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
                  </svg>
                )}
                {m === "auth" && (
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="size-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M15.75 6a3.75 3.75 0 11-7.5 0 3.75 3.75 0 017.5 0zM4.501 20.118a7.5 7.5 0 0114.998 0A17.933 17.933 0 0112 21.75c-2.676 0-5.216-.584-7.499-1.632z" />
                  </svg>
                )}
                {m === "databases" && (
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="size-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 6.375c0 2.278-3.694 4.125-8.25 4.125S3.75 8.653 3.75 6.375m16.5 0c0-2.278-3.694-4.125-8.25-4.125S3.75 4.097 3.75 6.375m16.5 0v11.25c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125V6.375m16.5 0v3.75m-16.5-3.75v3.75m16.5 0v3.75C20.25 16.153 16.556 18 12 18s-8.25-1.847-8.25-4.125v-3.75m16.5 0c0 2.278-3.694 4.125-8.25 4.125s-8.25-1.847-8.25-4.125" />
                  </svg>
                )}
                {m === "storage" && (
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" strokeWidth={1.5} stroke="currentColor" className="size-5">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 12.75V12A2.25 2.25 0 014.5 9.75h15A2.25 2.25 0 0121.75 12v.75m-8.69-6.44l-2.12-2.12a1.5 1.5 0 00-1.061-.44H4.5A2.25 2.25 0 002.25 6v12a2.25 2.25 0 002.25 2.25h15A2.25 2.25 0 0021.75 18V9a2.25 2.25 0 00-2.25-2.25h-5.379a1.5 1.5 0 01-1.06-.44z" />
                  </svg>
                )}
                <span className="leading-tight">{MODULE_LABELS[m] ?? m}</span>
              </span>
              {!multiProject && isActive && (
                <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-emerald-400/50">
                  <div className="h-full origin-left animate-pulse bg-emerald-400" style={{ width: `${progress?.percent ?? 0}%` }} />
                </div>
              )}
            </button>
          );
        })}
      </div>

      {batchRows !== null && (
        <div className="mt-5">
          <BatchProgress rows={batchRows} />
        </div>
      )}

      {batchSummary !== null && (
        <div
          role="status"
          className={`mt-4 rounded-2xl border p-4 ${
            batchSummary.failed === 0
              ? "border-emerald-300/30 bg-emerald-300/10 text-emerald-100"
              : "border-amber-300/30 bg-amber-300/10 text-amber-100"
          }`}
        >
          <p className="text-sm font-bold">
            {batchSummary.done} listo{batchSummary.done === 1 ? "" : "s"} · {batchSummary.failed} fallido
            {batchSummary.failed === 1 ? "" : "s"}
          </p>
          <p className="mt-1 text-xs opacity-80">
            El catálogo de backups se actualizó. Revisá el historial para ver el resultado por proyecto.
          </p>
        </div>
      )}

      {(loading || progress) && !isFailed && (
        <div
          role="status"
          aria-live="polite"
          className="mt-5 rounded-2xl border border-emerald-300/20 bg-gradient-to-br from-emerald-300/[0.08] to-cyan-300/[0.04] p-4"
        >
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <span className="text-xl">{getPhaseInfo(progress?.phase ?? "preparando").emoji}</span>
              <div>
                <p className="text-sm font-semibold text-white">
                  {getPhaseInfo(progress?.phase ?? "preparando").label}
                  {progress?.module && (
                    <span className="ml-1.5 text-slate-400">· {MODULE_LABELS[progress.module] ?? progress.module}</span>
                  )}
                </p>
                <p className="text-[11px] text-slate-500">
                  {progress?.percent ?? 0}% completado
                </p>
              </div>
            </div>
            <div className="text-right">
              <p className="text-2xl font-black tabular-nums text-emerald-300">
                {progress?.percent ?? 0}
                <span className="text-sm text-emerald-300/60">%</span>
              </p>
            </div>
          </div>
          <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-slate-900/60">
            <div
              className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-emerald-400 via-cyan-300 to-emerald-300 transition-all duration-700 ease-out"
              style={{ width: `${progress?.percent ?? 0}%` }}
            >
              <div className="absolute inset-0 animate-pulse bg-white/20" />
            </div>
          </div>
          {progress && progress.percent > 0 && progress.percent < 100 && (
            <div className="mt-3 flex items-center gap-1.5 text-[11px] text-slate-500">
              <div className="h-1 w-1 animate-pulse rounded-full bg-emerald-400" />
              <span>Espera unos segundos, no cierres esta pestaña</span>
            </div>
          )}
        </div>
      )}

      {isFailed && (
        <div role="alert" className="mt-4 flex items-start gap-3 rounded-2xl border border-red-300/30 bg-red-300/10 p-4">
          <div className="grid size-8 shrink-0 place-items-center rounded-full bg-red-400/20">
            <svg className="h-4 w-4 text-red-300" viewBox="0 0 16 16" fill="none">
              <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          </div>
          <div>
            <p className="text-sm font-bold text-red-200">Export fallido</p>
            <p className="mt-0.5 text-xs text-red-300/80">{errorMsg}</p>
          </div>
        </div>
      )}

      {multiProject && (
        <div className="sticky bottom-0 z-20 -mx-6 -mb-6 mt-6 rounded-b-[2rem] border-t border-white/10 bg-slate-950/85 px-6 pt-4 pb-[calc(1rem_+_env(safe-area-inset-bottom))] backdrop-blur-xl lg:static lg:mx-0 lg:mb-0 lg:rounded-none lg:border-0 lg:bg-transparent lg:px-0 lg:pt-0 lg:pb-0 lg:backdrop-blur-none">
          <button
            type="button"
            onClick={() => void startBatch(selectedModule)}
            disabled={configError !== null || busy || selectedIds.length === 0}
            className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-emerald-300 px-4 text-sm font-black text-slate-950 transition hover:bg-emerald-200 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {batchRunning ? (
              <>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-950 border-t-transparent" aria-hidden="true" />
                Backupeando…
              </>
            ) : (
              <>
                <span aria-hidden="true">⤓</span>
                {ctaLabel}
              </>
            )}
          </button>
          {selectedIds.length === 0 && !batchRunning && (
            <p className="mt-2 text-center text-xs text-slate-400">Elegí al menos un proyecto</p>
          )}
        </div>
      )}
    </div>
  );
}