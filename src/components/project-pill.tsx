/**
 * Pills de identidad compartidas. Sin directiva a propósito para poder
 * renderizarse en server y client components.
 */

/**
 * Pill de identidad de proyecto: nombre legible con acento ámbar
 * (proyectos = ámbar en el AppBar). La usan page.tsx (catálogo de backups)
 * y schedule-card.tsx (chip "N proyectos").
 */
export function ProjectPill({ name }: { name: string }) {
  return (
    <span
      title={name}
      className="inline-flex max-w-full min-w-0 items-center truncate rounded-full border border-amber-300/30 bg-amber-300/10 px-2.5 py-1 text-xs font-bold text-amber-200"
    >
      {name}
    </span>
  );
}

/**
 * Pill cian "SQL" (SQL = cian en el sistema de diseño): la usan page.tsx
 * (backups SQL del catálogo) y schedule-card.tsx (badge de schedules SQL,
 * Fase 4). Extraída de page.tsx para no duplicar el estilo.
 */
export function SqlKindPill() {
  return (
    <span className="inline-flex shrink-0 items-center rounded-full border border-cyan-300/30 bg-cyan-300/10 px-2.5 py-1 text-xs font-bold text-cyan-200">
      SQL
    </span>
  );
}