"use client";

import { IdentityChip, type IdentityStatus } from "@/components/identity-chip";

export type BatchRowStatus = "queued" | "running" | "done" | "failed";

export type BatchRow = {
  jobId: string;
  name: string;
  status: BatchRowStatus;
  percent: number;
  phase?: string;
  error?: string;
};

type PhaseInfo = {
  label: string;
  emoji: string;
};

const PHASE_LABELS: Record<string, PhaseInfo> = {
  preparando: { label: "Preparando", emoji: "⚙️" },
  initializing: { label: "Inicializando", emoji: "🚀" },
  exporting: { label: "Exportando", emoji: "📦" },
  checksums: { label: "Calculando checksums", emoji: "🔐" },
  loading: { label: "Cargando metadatos", emoji: "📥" },
  importing: { label: "Importando", emoji: "📥" },
  "validating backup": { label: "Validando backup", emoji: "🔍" },
  restoring: { label: "Restaurando", emoji: "🔄" },
  finalizing: { label: "Finalizando", emoji: "✨" },
};

/** Etiqueta humana para una fase de job; compartido con export-panel (legacy y batch). */
export function getPhaseInfo(phase: string): PhaseInfo {
  return PHASE_LABELS[phase] ?? { label: phase, emoji: "⏳" };
}

const CHIP_STATUS: Record<BatchRowStatus, IdentityStatus> = {
  queued: "unknown",
  running: "testing",
  done: "ok",
  failed: "failed",
};

function RowBadge({ row }: { row: BatchRow }) {
  if (row.status === "queued") {
    return (
      <span className="shrink-0 rounded-full bg-white/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-slate-400 uppercase">
        en cola
      </span>
    );
  }
  if (row.status === "running") {
    return (
      <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-emerald-300/30 bg-emerald-300/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-emerald-200 uppercase">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" aria-hidden="true" />
        corriendo
      </span>
    );
  }
  if (row.status === "done") {
    return (
      <span className="shrink-0 rounded-full bg-emerald-300/15 px-2.5 py-1 text-[10px] font-bold tracking-wide text-emerald-200 uppercase">
        ✓ listo
      </span>
    );
  }
  return (
    <span className="shrink-0 rounded-full bg-red-400/20 px-2.5 py-1 text-[10px] font-bold tracking-wide text-red-300 uppercase">
      ✗ falló
    </span>
  );
}

/**
 * Progreso del batch multi-proyecto: cabecera "N de M completos" + una fila
 * por hijo del batch (chip NAME → badge de estado → barra de progreso propia).
 * Un hijo fallido no tapa a los demás: su fila queda roja con el motivo.
 */
export function BatchProgress({ rows }: { rows: BatchRow[] }) {
  const doneCount = rows.filter((row) => row.status === "done").length;

  return (
    <div
      role="status"
      aria-live="polite"
      className="rounded-2xl border border-emerald-300/20 bg-gradient-to-br from-emerald-300/[0.08] to-cyan-300/[0.04] p-4"
    >
      <p className="text-sm font-bold text-white">
        {doneCount} de {rows.length} completos
      </p>

      <div className="mt-3 space-y-2">
        {rows.map((row) => {
          const clamped = Math.max(0, Math.min(100, row.percent));
          const shown = row.status === "done" ? 100 : clamped;
          const phaseInfo = row.status === "running" && row.phase !== undefined ? getPhaseInfo(row.phase) : null;

          return (
            <div key={row.jobId} className="rounded-2xl border border-white/10 bg-slate-950/50 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <IdentityChip name={row.name} status={CHIP_STATUS[row.status]} plain className="flex-1" />
                <RowBadge row={row} />
              </div>

              {row.status === "failed" ? (
                <p className="mt-2 truncate text-xs text-red-300/90" title={row.error}>
                  {row.error ?? "Error desconocido"}
                </p>
              ) : (
                <div className="mt-2 flex items-center gap-3">
                  <div className="relative h-2 w-full overflow-hidden rounded-full bg-slate-900/60">
                    <div
                      className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-emerald-400 via-cyan-300 to-emerald-300 transition-all duration-700 ease-out"
                      style={{ width: `${shown}%` }}
                    >
                      {row.status === "running" && <div className="absolute inset-0 animate-pulse bg-white/20" />}
                    </div>
                  </div>
                  <span className="w-10 shrink-0 text-right text-xs font-bold tabular-nums text-slate-300">
                    {shown}%
                  </span>
                </div>
              )}

              {phaseInfo !== null ? (
                <p className="mt-1.5 text-[11px] text-slate-500">
                  {phaseInfo.emoji} {phaseInfo.label}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}