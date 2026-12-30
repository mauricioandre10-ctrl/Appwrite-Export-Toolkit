/**
 * Pill de identidad de proyecto: nombre legible con acento ámbar
 * (proyectos = ámbar en el AppBar). Pieza atómica compartida: la usan
 * page.tsx (catálogo de backups, server component) y schedule-card.tsx
 * (chip "N proyectos", client component). Sin directiva a propósito para
 * poder renderizarse en ambos contextos.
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