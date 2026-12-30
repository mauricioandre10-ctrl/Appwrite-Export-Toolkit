"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import type { BackupSummary } from "@/server/backups/catalog";
import { toFriendlyApiError } from "@/components/api-error";
import { BatchProgress, getPhaseInfo, type BatchRow } from "@/components/batch-progress";
import { ConnectionBadge, type ConnectionState } from "@/components/connection-status";
import { IdentityChip, type IdentityStatus } from "@/components/identity-chip";
import { openJobStream } from "@/components/job-stream";

/**
 * Contrato FIJO de Fase 3 (backend en paralelo): tipos locales tolerantes,
 * nunca `any`. El backend puede evolucionar sin romper este panel.
 */
type SqlSourceType = "mysql" | "postgres" | "sqlite";

type SqlSource = {
  id: string;
  name: string;
  type: SqlSourceType;
  host?: string;
  port?: number;
  databases?: string[];
  path?: string;
  passwordLength?: number;
};

type SourcesResponse = {
  sources: SqlSource[];
};

type RegistryError = {
  message: string;
  issues: string[];
};

/** Backup del catálogo con `kind` opcional (Fase 3): ausente = appwrite. */
type SqlBackup = BackupSummary & { kind?: "appwrite" | "sql" };

type BatchSummaryState = {
  done: number;
  failed: number;
};

type RestorePolicy = "skip" | "replace";

type RestoreResultView = {
  tone: "success" | "warning";
  title: string;
  detail: string | null;
};

const TYPE_META: Record<SqlSourceType, { label: string; className: string }> = {
  mysql: { label: "MySQL/MariaDB", className: "border-cyan-300/30 bg-cyan-300/10 text-cyan-200" },
  postgres: { label: "PostgreSQL", className: "border-sky-300/30 bg-sky-300/10 text-sky-200" },
  sqlite: { label: "SQLite", className: "border-amber-300/30 bg-amber-300/10 text-amber-200" },
};

const FALLBACK_TYPE_META = { label: "SQL", className: "border-white/10 bg-white/10 text-slate-300" };

const ACTION_BUTTON_CLASS =
  "inline-flex min-h-11 items-center rounded-full border border-white/10 bg-white/5 px-4 text-xs font-bold text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50";

/** Token CSRF del meta tag (mismo patrón que export-panel/projects-panel). */
function getCsrfToken(): string {
  return document.querySelector('meta[name="csrf-token"]')?.getAttribute("content") ?? "";
}

/** Endpoint visible de una fuente: host:puerto, ruta SQLite o texto neutro. */
function sourceEndpoint(source: SqlSource): string {
  if (typeof source.path === "string" && source.path.length > 0) {
    return source.path;
  }
  if (typeof source.host === "string" && source.host.length > 0) {
    return typeof source.port === "number" ? `${source.host}:${source.port}` : source.host;
  }
  return "sin servidor configurado";
}

/** Cantidad de bases de datos de una fuente, o "todas" si no está acotada. */
function databasesLabel(source: SqlSource): string {
  const count = source.databases?.length;
  return count !== undefined && count > 0 ? String(count) : "todas";
}

/** Estado de identidad para el chip de selección (mismo vocabulario que el registro Appwrite). */
function toIdentityStatus(connection: ConnectionState | undefined): IdentityStatus {
  if (connection === undefined || connection.kind === "unknown") return "unknown";
  if (connection.kind === "testing") return "testing";
  return connection.kind === "online" ? "ok" : "failed";
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Narrowing defensivo del resultado de un restore SQL desde `unknown`:
 * los conteos pueden venir en la raíz del objeto del job (GET
 * /api/jobs/{jobId}) o anidados en su `result`. `errors` puede ser número o
 * arreglo de errores. Sin coincidencias devuelve null (banner genérico).
 */
function readRestoreCounts(data: unknown): { created: number; skipped: number; errors: number } | null {
  const candidates: unknown[] = [data];
  if (typeof data === "object" && data !== null) {
    candidates.push((data as { result?: unknown }).result);
  }
  for (const candidate of candidates) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const record = candidate as { created?: unknown; skipped?: unknown; errors?: unknown };
    const created = readNumber(record.created);
    const skipped = readNumber(record.skipped);
    const errorsRaw = record.errors;
    const errors = readNumber(errorsRaw) ?? (Array.isArray(errorsRaw) ? errorsRaw.length : undefined);
    if (created !== undefined || skipped !== undefined || errors !== undefined) {
      return { created: created ?? 0, skipped: skipped ?? 0, errors: errors ?? 0 };
    }
  }
  return null;
}

/**
 * Lee el resultado de un job terminado desde GET /api/jobs/{jobId}: el evento
 * SSE `complete` solo trae redirectUrl, y los conteos del restore SQL viven
 * en `job.result` (completeJob lo persistió antes de emitir el evento).
 */
async function fetchRestoreCounts(
  jobId: string,
): Promise<{ created: number; skipped: number; errors: number } | null> {
  try {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
      credentials: "same-origin",
      cache: "no-store",
    });
    if (!res.ok) {
      return null;
    }
    const job: unknown = await res.json();
    return readRestoreCounts(job);
  } catch {
    return null;
  }
}

function SourceCard({
  source,
  connection,
  busy,
  onTest,
  onBackup,
}: {
  source: SqlSource;
  connection: ConnectionState;
  busy: boolean;
  onTest: (source: SqlSource) => void;
  onBackup: (source: SqlSource) => void;
}) {
  const isTesting = connection.kind === "testing";
  const typeMeta = TYPE_META[source.type] ?? { ...FALLBACK_TYPE_META, label: source.type };

  return (
    <article className="flex flex-col rounded-[2rem] border border-white/10 bg-white/[0.07] p-6 shadow-2xl shadow-black/30 backdrop-blur-xl">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 truncate text-xl font-black text-white" title={source.name}>
          {source.name}
        </h3>
        <span
          className={`shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-bold tracking-wide uppercase ${typeMeta.className}`}
        >
          {typeMeta.label}
        </span>
      </div>

      <dl className="mt-3 space-y-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <dt className="shrink-0 text-slate-500">{source.path !== undefined ? "Archivo" : "Servidor"}</dt>
          <dd className="min-w-0 truncate font-mono text-slate-400" title={sourceEndpoint(source)}>
            {sourceEndpoint(source)}
          </dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="shrink-0 text-slate-500">Bases de datos</dt>
          <dd className="text-slate-400">{databasesLabel(source)}</dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="shrink-0 text-slate-500">Password</dt>
          <dd className="text-slate-400">
            {source.passwordLength !== undefined ? `•••• (${source.passwordLength} car.)` : "—"}
          </dd>
        </div>
      </dl>

      <div className="mt-5 flex flex-col gap-3 border-t border-white/10 pt-4">
        <ConnectionBadge connection={connection} />
        <button
          type="button"
          onClick={() => onTest(source)}
          disabled={isTesting}
          className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl border border-cyan-300/40 bg-cyan-300/15 px-4 text-sm font-bold text-cyan-100 transition hover:bg-cyan-300/25 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isTesting ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-cyan-300 border-t-transparent" aria-hidden="true" />
              Probando…
            </>
          ) : (
            "Probar conexión"
          )}
        </button>
        <button
          type="button"
          onClick={() => onBackup(source)}
          disabled={busy}
          className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl border border-white/10 bg-slate-950/70 px-4 text-sm font-bold text-white transition hover:border-cyan-300/50 hover:bg-cyan-300/10 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <span aria-hidden="true">⤓</span> Backupear ahora
        </button>
      </div>
    </article>
  );
}

function SkeletonCard() {
  return (
    <div className="animate-pulse rounded-[2rem] border border-white/10 bg-white/[0.05] p-6">
      <div className="h-6 w-2/3 rounded-full bg-white/10" />
      <div className="mt-4 h-3 w-full rounded-full bg-white/10" />
      <div className="mt-2 h-3 w-1/2 rounded-full bg-white/10" />
      <div className="mt-6 h-11 w-full rounded-2xl bg-white/10" />
    </div>
  );
}

/**
 * Panel "Bases de datos SQL" (Fase 3 Hanford): registro de fuentes SQL_NN_*
 * (solo lectura, patrón projects-panel), backup individual o batch con
 * progreso SSE, y restore de backups SQL del catálogo con política
 * skip/replace y confirmación explícita.
 */
export function SqlPanel({ backups }: { backups: BackupSummary[] }) {
  const router = useRouter();
  const [sources, setSources] = useState<SqlSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [registryError, setRegistryError] = useState<RegistryError | null>(null);
  const [connections, setConnections] = useState<Record<string, ConnectionState>>({});

  // null = el usuario todavía no tocó la selección: valen "todas las fuentes".
  const [selectedOverride, setSelectedOverride] = useState<string[] | null>(null);
  const selectedIds = selectedOverride ?? sources.map((source) => source.id);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchRows, setBatchRows] = useState<BatchRow[] | null>(null);
  const [batchSummary, setBatchSummary] = useState<BatchSummaryState | null>(null);
  const [batchError, setBatchError] = useState<string | null>(null);

  // Restore
  const [selectedBackupId, setSelectedBackupId] = useState<string | null>(null);
  const [targetOverride, setTargetOverride] = useState<string | null>(null);
  const [policy, setPolicy] = useState<RestorePolicy>("skip");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreProgress, setRestoreProgress] = useState<{ percent: number; phase: string } | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResultView | null>(null);

  const batchClosesRef = useRef<Array<() => void>>([]);
  const batchRowsRef = useRef<BatchRow[]>([]);
  const restoreCloseRef = useRef<(() => void) | null>(null);
  const cancelRestoreRef = useRef<HTMLButtonElement>(null);

  // Cast defensivo: `kind` puede aún no existir en el tipo del server
  // (backend en paralelo); el narrowing tolera backups sin el campo.
  const sqlBackups = (backups as SqlBackup[]).filter((backup) => backup.kind === "sql");
  const busy = batchRunning || restoring;
  const selectedSet = new Set(selectedIds);

  // Cierre total de streams al desmontar (batch + restore).
  useEffect(() => {
    return () => {
      for (const close of batchClosesRef.current) close();
      batchClosesRef.current = [];
      restoreCloseRef.current?.();
    };
  }, []);

  const loadSources = useCallback(async () => {
    setLoading(true);
    setRegistryError(null);
    try {
      const res = await fetch("/api/sql-sources", { credentials: "same-origin", cache: "no-store" });

      if (res.status === 503) {
        let message = "El registro SQL no está disponible.";
        let issues: string[] = [];
        try {
          const body = (await res.json()) as { error?: unknown; issues?: unknown };
          if (typeof body.error === "string") message = body.error;
          if (Array.isArray(body.issues)) {
            issues = body.issues.filter((issue): issue is string => typeof issue === "string");
          }
        } catch {
          // Body ilegible: se conserva el mensaje por defecto.
        }
        setRegistryError({ message, issues });
        return;
      }

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo cargar el registro SQL."));
      }

      const data = (await res.json()) as SourcesResponse;
      setSources(Array.isArray(data.sources) ? data.sources : []);
    } catch (err) {
      setRegistryError({
        message: err instanceof Error ? err.message : "No se pudo cargar el registro SQL.",
        issues: [],
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSources();
  }, [loadSources]);

  async function testConnection(source: SqlSource) {
    setConnections((prev) => ({ ...prev, [source.id]: { kind: "testing" } }));
    try {
      const res = await fetch("/api/sql-sources/test", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": getCsrfToken(),
        },
        body: JSON.stringify({ id: source.id }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo probar la conexión."));
      }

      const data = (await res.json()) as { ok: boolean; latencyMs?: number; error?: string };
      setConnections((prev) => ({
        ...prev,
        [source.id]: data.ok
          ? { kind: "online", testedAt: Date.now(), latencyMs: data.latencyMs }
          : { kind: "offline", testedAt: Date.now(), error: data.error ?? "La conexión falló." },
      }));
    } catch (err) {
      setConnections((prev) => ({
        ...prev,
        [source.id]: {
          kind: "offline",
          testedAt: Date.now(),
          error: err instanceof Error ? err.message : "No se pudo probar la conexión.",
        },
      }));
    }
  }

  function closeAllBatchStreams() {
    for (const close of batchClosesRef.current) close();
    batchClosesRef.current = [];
  }

  /** Actualiza una fila del batch; al terminalizar todos los hijos, resume y refresca el catálogo. */
  function applyBatchUpdate(jobId: string, patch: Partial<BatchRow>) {
    const next = batchRowsRef.current.map((row) => (row.jobId === jobId ? { ...row, ...patch } : row));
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

  /** Backup de una o N fuentes: POST /api/sql-export + un EventSource por hijo. */
  async function startSqlExport(sourceIds: string[]) {
    if (busy || sourceIds.length === 0) return;

    closeAllBatchStreams();

    setBatchRunning(true);
    setBatchSummary(null);
    setBatchRows(null);
    batchRowsRef.current = [];
    setBatchError(null);

    try {
      const res = await fetch("/api/sql-export", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": getCsrfToken(),
        },
        body: JSON.stringify({ sourceIds }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo iniciar el backup SQL."));
      }

      const data = (await res.json()) as {
        batchJobId: string;
        jobs: Array<{ jobId: string; sourceId: string; name: string }>;
      };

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
      setBatchError(err instanceof Error ? err.message : "Error desconocido.");
    }
  }

  function toggleSource(id: string) {
    setSelectedOverride((prev) => {
      const current = prev ?? sources.map((source) => source.id);
      return current.includes(id) ? current.filter((existing) => existing !== id) : [...current, id];
    });
  }

  // ---- Restore ----

  const activeBackup =
    sqlBackups.find((backup) => backup.backupId === selectedBackupId) ?? sqlBackups[0];

  // Destino default: la fuente cuyo nombre coincide con el projectName del
  // backup (los backups SQL llegan con projectName = nombre de la fuente);
  // fallback: primera fuente registrada.
  const defaultTargetSource =
    sources.find((source) =>
      typeof activeBackup?.projectName === "string" ? source.name === activeBackup.projectName : false,
    ) ?? sources[0];
  const targetSource = sources.find((source) => source.id === targetOverride) ?? defaultTargetSource;

  function selectBackup(id: string) {
    setSelectedBackupId(id);
    // Al cambiar de backup, el destino vuelve al default (fuente de origen).
    setTargetOverride(null);
  }

  function closeRestoreConfirm() {
    setConfirmOpen(false);
  }

  // Escape cierra la confirmación y el foco inicial va al botón seguro.
  useEffect(() => {
    if (!confirmOpen) return;
    cancelRestoreRef.current?.focus();
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setConfirmOpen(false);
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [confirmOpen]);

  async function runRestore() {
    if (activeBackup === undefined || targetSource === undefined || busy) return;

    setConfirmOpen(false);
    setRestoring(true);
    setRestoreResult(null);
    setRestoreProgress(null);
    restoreCloseRef.current?.();

    try {
      const res = await fetch("/api/sql-import", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": getCsrfToken(),
        },
        body: JSON.stringify({
          backupId: activeBackup.backupId,
          targetSourceId: targetSource.id,
          policy,
        }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo iniciar la restauración."));
      }

      const data = (await res.json()) as { jobId: string };

      restoreCloseRef.current = openJobStream(data.jobId, {
        onProgress: (p) => {
          setRestoreProgress({ percent: p.percent, phase: p.phase });
        },
        onComplete: () => {
          restoreCloseRef.current = null;
          setRestoring(false);
          setRestoreProgress(null);
          // El evento SSE `complete` solo trae redirectUrl: los conteos viven
          // en el archivo del job (`result`), persistido antes de emitir.
          void fetchRestoreCounts(data.jobId).then((counts) => {
            setRestoreResult(
              counts !== null
                ? {
                    tone: counts.errors > 0 ? "warning" : "success",
                    title: "Restauración completada",
                    detail: `${counts.created} creados · ${counts.skipped} omitidos · ${counts.errors} errores`,
                  }
                : { tone: "success", title: "Restauración completada", detail: null },
            );
            router.refresh();
          });
        },
        onError: (error) => {
          restoreCloseRef.current = null;
          setRestoring(false);
          setRestoreProgress(null);
          setRestoreResult({ tone: "warning", title: "Restauración fallida", detail: error });
          router.refresh();
        },
      });
    } catch (err) {
      setRestoring(false);
      setRestoreProgress(null);
      setRestoreResult({
        tone: "warning",
        title: "Restauración fallida",
        detail: err instanceof Error ? err.message : "Error desconocido.",
      });
    }
  }

  const ctaLabel =
    selectedIds.length === 1 ? "Backupear fuente" : `Backupear ${selectedIds.length} fuentes`;

  const restorePhaseInfo = restoreProgress !== null ? getPhaseInfo(restoreProgress.phase) : null;

  return (
    <section className="py-6">
      <div className="rounded-[2rem] border border-white/10 bg-slate-950/50 p-6 shadow-2xl shadow-black/20">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-semibold tracking-[0.24em] text-cyan-200 uppercase">Bases de datos SQL</p>
            <h1 className="mt-3 text-4xl font-black tracking-tight text-white sm:text-5xl">SQL</h1>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-300 sm:text-base">
              Fuentes MySQL/MariaDB, PostgreSQL y SQLite registradas por variables de entorno. Probá su
              conexión, backupealas y restaurá sus backups con política skip/replace.
            </p>
          </div>
          {!loading && registryError === null && sources.length > 0 ? (
            <span className="self-start rounded-full bg-white/10 px-3 py-1 text-xs text-slate-300">
              {sources.length} {sources.length === 1 ? "fuente" : "fuentes"}
            </span>
          ) : null}
        </div>
      </div>

      {loading ? (
        <div className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3" aria-busy="true">
          <SkeletonCard />
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : registryError !== null ? (
        <div className="mt-6 rounded-2xl border border-amber-300/30 bg-amber-300/10 p-4" role="alert">
          <p className="text-sm font-bold text-amber-100">Registro SQL no disponible</p>
          <p className="mt-1 text-xs leading-5 text-amber-200/80">{registryError.message}</p>
          {registryError.issues.length > 0 ? (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-xs leading-5 text-amber-200/80">
              {registryError.issues.map((issue, index) => (
                <li key={index} className="break-all">
                  {issue}
                </li>
              ))}
            </ul>
          ) : null}
          <button
            type="button"
            onClick={() => void loadSources()}
            className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-2xl border border-amber-300/40 bg-amber-300/15 px-5 text-sm font-bold text-amber-100 transition hover:bg-amber-300/25"
          >
            Reintentar
          </button>
        </div>
      ) : sources.length === 0 ? (
        <div className="mt-6 rounded-[2rem] border border-dashed border-white/15 bg-white/[0.03] p-12 text-center">
          <div className="mx-auto grid size-16 place-items-center rounded-full bg-cyan-300/10 text-3xl">🗄️</div>
          <h2 className="mt-4 text-2xl font-black text-white">Sin fuentes SQL registradas</h2>
          <p className="mt-2 text-sm leading-6 text-slate-400">
            Definí variables <code className="rounded bg-slate-800/60 px-1.5 py-0.5 font-mono text-xs">SQL_NN_*</code>{" "}
            en el entorno del servidor para registrar fuentes MySQL/MariaDB, PostgreSQL o SQLite.
          </p>
        </div>
      ) : (
        <>
          <div className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
            {sources.map((source) => (
              <SourceCard
                key={source.id}
                source={source}
                connection={connections[source.id] ?? { kind: "unknown" }}
                busy={busy}
                onTest={(target) => void testConnection(target)}
                onBackup={(target) => void startSqlExport([target.id])}
              />
            ))}
          </div>

          <div className="relative mt-6 rounded-[2rem] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Fuentes a backupear</p>
                <p className="mt-1 text-sm font-bold text-white">
                  {selectedIds.length} seleccionadas de {sources.length}
                </p>
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setSelectedOverride(sources.map((source) => source.id))}
                  disabled={busy}
                  className={ACTION_BUTTON_CLASS}
                >
                  Todos
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedOverride([])}
                  disabled={busy}
                  className={ACTION_BUTTON_CLASS}
                >
                  Ninguno
                </button>
              </div>
            </div>

            <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {sources.map((source) => {
                const isSelected = selectedSet.has(source.id);
                return (
                  <label
                    key={source.id}
                    title={`${source.name} — ${sourceEndpoint(source)}`}
                    className={`flex min-h-11 w-full items-center gap-2.5 rounded-full border px-3 py-1.5 transition ${
                      isSelected
                        ? "border-cyan-300/50 bg-cyan-300/10"
                        : "border-white/10 bg-slate-950/70 hover:border-white/25"
                    } ${busy ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
                  >
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSource(source.id)}
                      disabled={busy}
                      aria-label={`Seleccionar fuente ${source.name}`}
                      className="size-4 shrink-0 accent-cyan-300"
                    />
                    <IdentityChip
                      name={source.name}
                      status={toIdentityStatus(connections[source.id])}
                      selected={isSelected}
                      plain
                      className="flex-1"
                    />
                  </label>
                );
              })}
            </div>

            {batchRows !== null ? (
              <div className="mt-5">
                <BatchProgress rows={batchRows} />
              </div>
            ) : null}

            {batchSummary !== null ? (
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
                  El catálogo de backups se actualizó. Los backups SQL aparecen con la insignia SQL.
                </p>
              </div>
            ) : null}

            {batchError !== null ? (
              <div role="alert" className="mt-4 rounded-2xl border border-red-300/30 bg-red-300/10 p-4">
                <p className="text-sm font-bold text-red-200">Backup SQL fallido</p>
                <p className="mt-0.5 text-xs text-red-300/80">{batchError}</p>
              </div>
            ) : null}

            <div className="sticky bottom-0 z-20 -mx-6 -mb-6 mt-6 rounded-b-[2rem] border-t border-white/10 bg-slate-950/85 px-6 pt-4 pb-[calc(1rem_+_env(safe-area-inset-bottom))] backdrop-blur-xl lg:static lg:mx-0 lg:mb-0 lg:rounded-none lg:border-0 lg:bg-transparent lg:px-0 lg:pt-0 lg:pb-0 lg:backdrop-blur-none">
              <button
                type="button"
                onClick={() => void startSqlExport(selectedIds)}
                disabled={busy || selectedIds.length === 0}
                className="flex h-12 w-full items-center justify-center gap-2 rounded-2xl bg-cyan-300 px-4 text-sm font-black text-slate-950 transition hover:bg-cyan-200 disabled:cursor-not-allowed disabled:opacity-40"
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
              {selectedIds.length === 0 && !batchRunning ? (
                <p className="mt-2 text-center text-xs text-slate-400">Elegí al menos una fuente</p>
              ) : null}
            </div>
          </div>
        </>
      )}

      {/* ---- Restore ---- */}
      <div className="mt-6 rounded-[2rem] border border-white/10 bg-white/[0.06] p-6 backdrop-blur-xl">
        <p className="text-xs font-semibold tracking-[0.24em] text-cyan-200 uppercase">Restaurar backup SQL</p>
        <h2 className="mt-2 text-2xl font-black text-white">Restore</h2>

        {sqlBackups.length === 0 ? (
          <div className="mt-5 rounded-2xl border border-dashed border-white/15 bg-white/[0.03] p-8 text-center">
            <p className="text-sm leading-6 text-slate-400">
              Todavía no hay backups SQL en el catálogo. Lanzá un backup desde una fuente (botón
              <span className="font-bold text-slate-300"> ⤓ Backupear ahora</span> o el batch de arriba) y
              aparecerá acá para restaurarlo.
            </p>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <label className="block">
              <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Backup SQL</span>
              <select
                value={activeBackup?.backupId ?? ""}
                onChange={(event) => selectBackup(event.target.value)}
                disabled={busy}
                className="mt-2 min-h-11 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-sm text-white outline-none transition focus:border-cyan-300/60 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sqlBackups.map((backup) => (
                  <option key={backup.backupId} value={backup.backupId}>
                    {typeof backup.projectName === "string" && backup.projectName.length > 0
                      ? backup.projectName
                      : backup.backupId}{" "}
                    — {backup.backupId}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Fuente destino</span>
              <select
                value={targetSource?.id ?? ""}
                onChange={(event) => setTargetOverride(event.target.value)}
                disabled={busy || sources.length === 0}
                className="mt-2 min-h-11 w-full rounded-2xl border border-white/10 bg-slate-950/70 px-4 py-3 text-sm text-white outline-none transition focus:border-cyan-300/60 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {sources.length === 0 ? <option value="">Sin fuentes registradas</option> : null}
                {sources.map((source) => (
                  <option key={source.id} value={source.id}>
                    {source.name}
                  </option>
                ))}
              </select>
              {sources.length === 0 ? (
                <span className="mt-1.5 block text-xs text-amber-200/80">
                  Registrá una fuente SQL_NN_* para poder restaurar.
                </span>
              ) : null}
            </label>

            <fieldset disabled={busy} className="disabled:opacity-50">
              <legend className="text-xs font-semibold tracking-wider text-slate-400 uppercase">
                Política de conflicto
              </legend>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                <label
                  className={`flex min-h-11 cursor-pointer items-center gap-2.5 rounded-2xl border px-4 py-2 text-sm font-bold transition ${
                    policy === "skip"
                      ? "border-cyan-300/50 bg-cyan-300/10 text-white"
                      : "border-white/10 bg-slate-950/70 text-slate-300 hover:border-white/25"
                  }`}
                >
                  <input
                    type="radio"
                    name="sql-restore-policy"
                    checked={policy === "skip"}
                    onChange={() => setPolicy("skip")}
                    className="size-4 shrink-0 accent-cyan-300"
                  />
                  skip
                </label>
                <label
                  className={`flex min-h-11 cursor-pointer items-center gap-2.5 rounded-2xl border px-4 py-2 text-sm font-bold transition ${
                    policy === "replace"
                      ? "border-cyan-300/50 bg-cyan-300/10 text-white"
                      : "border-white/10 bg-slate-950/70 text-slate-300 hover:border-white/25"
                  }`}
                >
                  <input
                    type="radio"
                    name="sql-restore-policy"
                    checked={policy === "replace"}
                    onChange={() => setPolicy("replace")}
                    className="size-4 shrink-0 accent-cyan-300"
                  />
                  replace
                </label>
              </div>
              <p className="mt-2 text-xs leading-5 text-slate-500">
                skip: conserva lo existente; replace: pisa lo duplicado.
              </p>
            </fieldset>

            {restoring || restoreProgress !== null ? (
              <div role="status" aria-live="polite" className="rounded-2xl border border-cyan-300/20 bg-cyan-300/[0.06] p-4">
                <div className="flex items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-white">
                    {restorePhaseInfo !== null ? `${restorePhaseInfo.emoji} ${restorePhaseInfo.label}` : "Restaurando…"}
                  </p>
                  <p className="text-sm font-black tabular-nums text-cyan-300">{restoreProgress?.percent ?? 0}%</p>
                </div>
                <div className="relative mt-3 h-2 w-full overflow-hidden rounded-full bg-slate-900/60">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-cyan-400 to-cyan-300 transition-all duration-700 ease-out"
                    style={{ width: `${restoreProgress?.percent ?? 0}%` }}
                  >
                    <div className="absolute inset-0 animate-pulse bg-white/20" />
                  </div>
                </div>
              </div>
            ) : null}

            {restoreResult !== null ? (
              <div
                role="status"
                className={`rounded-2xl border p-4 ${
                  restoreResult.tone === "success"
                    ? "border-emerald-300/30 bg-emerald-300/10 text-emerald-100"
                    : "border-amber-300/30 bg-amber-300/10 text-amber-100"
                }`}
              >
                <p className="text-sm font-bold">{restoreResult.title}</p>
                {restoreResult.detail !== null ? (
                  <p className="mt-1 text-xs leading-5 opacity-85">{restoreResult.detail}</p>
                ) : null}
              </div>
            ) : null}

            <button
              type="button"
              onClick={() => setConfirmOpen(true)}
              disabled={busy || activeBackup === undefined || targetSource === undefined}
              className="flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-cyan-300 px-4 text-sm font-black text-slate-950 transition hover:bg-cyan-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {restoring ? (
                <>
                  <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-950 border-t-transparent" aria-hidden="true" />
                  Restaurando…
                </>
              ) : (
                "Restaurar"
              )}
            </button>
          </div>
        )}
      </div>

      <p className="mt-6 text-xs leading-5 text-slate-500">
        Para cambiar credenciales, editá las variables de entorno y redeployá.
      </p>

      {/* Confirmación explícita del restore (bottom sheet en mobile, modal en desktop). */}
      {confirmOpen && activeBackup !== undefined && targetSource !== undefined ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/70 backdrop-blur-sm sm:items-center"
          onClick={closeRestoreConfirm}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="sql-restore-confirm-title"
            onClick={(event) => event.stopPropagation()}
            className="w-full max-w-lg rounded-t-[2rem] border border-cyan-300/30 bg-slate-950 p-6 shadow-2xl shadow-black/50 sm:rounded-[2rem] sm:p-8"
          >
            <div className="flex items-center gap-3">
              <div className="grid size-10 place-items-center rounded-full bg-cyan-300/15 text-lg" aria-hidden="true">
                🗄️
              </div>
              <div>
                <h3 id="sql-restore-confirm-title" className="text-lg font-black text-white">
                  Confirmar restauración
                </h3>
                <p className="text-xs text-slate-400">Esta acción escribe en la base de datos destino</p>
              </div>
            </div>

            <p className="mt-5 text-sm leading-6 text-slate-200">
              Vas a restaurar <strong className="text-white">«{activeBackup.backupId}»</strong> en{" "}
              <strong className="text-white">«{targetSource.name}»</strong> con política{" "}
              <strong className="text-cyan-200">{policy}</strong>.
            </p>
            <p className="mt-2 text-xs leading-5 text-slate-500">
              {policy === "skip"
                ? "skip: se conservan los datos existentes; solo se insertan los que no duplican."
                : "replace: los datos duplicados de la base destino serán pisados."}
            </p>

            <div className="mt-6 flex flex-col gap-3 sm:flex-row">
              <button
                ref={cancelRestoreRef}
                type="button"
                onClick={closeRestoreConfirm}
                className="flex-1 rounded-2xl border border-white/10 bg-white/5 px-5 py-3 text-sm font-bold text-white transition hover:bg-white/10"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void runRestore()}
                className="flex-1 rounded-2xl bg-cyan-300 px-5 py-3 text-sm font-black text-slate-950 transition hover:bg-cyan-200"
              >
                Restaurar
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  );
}