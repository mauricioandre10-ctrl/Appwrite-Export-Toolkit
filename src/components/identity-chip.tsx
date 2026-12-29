/** Estados de identidad/conexión que puede representar el chip. */
export type IdentityStatus = "ok" | "unknown" | "failed" | "testing";

const DOT_CLASS: Record<IdentityStatus, string> = {
  ok: "bg-emerald-400",
  unknown: "bg-slate-500",
  failed: "bg-red-400",
  testing: "animate-pulse bg-cyan-300",
};

const STATUS_LABEL: Record<IdentityStatus, string> = {
  ok: "Conexión OK",
  unknown: "Nunca probado",
  failed: "Conexión fallida",
  testing: "Probando conexión",
};

type IdentityChipProps = {
  name: string;
  status: IdentityStatus;
  selected?: boolean;
  onClick?: () => void;
  asButton?: boolean;
  /** Renders solo dot + nombre, sin chrome de pill (para anidar en botones/labels). */
  plain?: boolean;
  className?: string;
};

/**
 * Chip de identidad (átomo compartido TRINITY): NAME + dot de estado
 * (verde = última prueba ok, gris = nunca probada, rojo = falló, cian pulsante
 * = probando). Nunca se muestra la key. Touch target >= 44px en modo pill.
 */
export function IdentityChip({
  name,
  status,
  selected = false,
  onClick,
  asButton = false,
  plain = false,
  className = "",
}: IdentityChipProps) {
  const content = (
    <>
      <span className={`size-2 shrink-0 rounded-full ${DOT_CLASS[status]}`} aria-hidden="true" />
      <span className="min-w-0 truncate">{name}</span>
    </>
  );

  if (plain) {
    return (
      <span
        className={`inline-flex min-w-0 items-center gap-2 text-sm font-bold ${
          selected ? "text-emerald-100" : "text-slate-200"
        } ${className}`}
      >
        {content}
      </span>
    );
  }

  const pillClass = `inline-flex min-h-11 max-w-full items-center gap-2 rounded-full border px-4 py-2 text-sm font-bold transition ${
    selected
      ? "border-emerald-300/60 bg-emerald-300/15 text-emerald-100"
      : "border-white/10 bg-slate-950/70 text-slate-200"
  } ${className}`;

  if (asButton) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-pressed={selected}
        title={STATUS_LABEL[status]}
        className={`${pillClass} hover:border-white/25`}
      >
        {content}
      </button>
    );
  }

  return (
    <span className={pillClass} title={STATUS_LABEL[status]}>
      {content}
    </span>
  );
}