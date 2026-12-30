/**
 * Estado de conexión compartido entre los paneles de registro (proyectos
 * Appwrite y fuentes SQL): tipo, tiempo relativo y badge. Extraído de
 * projects-panel/sql-panel para eliminar la duplicación (los badges eran
 * idénticos en ambos paneles).
 */

export type ConnectionState =
  | { kind: "unknown" }
  | { kind: "testing" }
  | { kind: "online"; testedAt: number; latencyMs: number | undefined }
  | { kind: "offline"; testedAt: number; error: string };

/** Tiempo relativo corto para el badge de conexión ("hace X min"). */
export function formatSince(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "hace unos segundos";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return `hace ${Math.floor(hours / 24)} d`;
}

/** Pill de estado de conexión: online (esmeralda) / offline (rojo) / probando (cian pulsante) / nunca probado (gris). */
export function ConnectionBadge({ connection }: { connection: ConnectionState }) {
  if (connection.kind === "online") {
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-emerald-300/25 bg-emerald-300/10 px-3 py-1.5 text-[11px] font-bold text-emerald-200"
        title={connection.latencyMs !== undefined ? `Latencia: ${connection.latencyMs} ms` : undefined}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-300" aria-hidden="true" />
        <span className="truncate">En línea · {formatSince(connection.testedAt)}</span>
      </span>
    );
  }
  if (connection.kind === "offline") {
    return (
      <span
        className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-red-300/30 bg-red-400/10 px-3 py-1.5 text-[11px] font-bold text-red-300"
        title={connection.error}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-red-400" aria-hidden="true" />
        <span className="min-w-0 truncate">{connection.error}</span>
      </span>
    );
  }
  if (connection.kind === "testing") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-cyan-300/30 bg-cyan-300/10 px-3 py-1.5 text-[11px] font-bold text-cyan-200">
        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-cyan-300" aria-hidden="true" />
        Probando…
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-[11px] font-bold text-slate-400">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-slate-500" aria-hidden="true" />
      Nunca probado
    </span>
  );
}
