"use client";

import { useState } from "react";

/** Filtro de proyecto: clave estable (projectId), label visible y cantidad de backups. */
export type ProjectFilterOption = {
  key: string;
  label: string;
  count: number;
};

type ProjectFilterBarProps = {
  /** Proyectos distintos del catálogo, en orden de aparición (el padre decide si renderiza). */
  projects: ProjectFilterOption[];
  /** Id del contenedor de filas del historial; cada fila lleva `data-project-key`. */
  listContainerId: string;
};

/**
 * Filtro por proyecto del historial de backups (Fase 1.5): chips "Todos" + uno
 * por proyecto distinto con su contador, con scroll horizontal en mobile
 * (mismo patrón que la AppBar).
 *
 * El filtrado oculta/muestra filas ya renderizadas en el servidor (atributo
 * `hidden`) y deshabilita los checkboxes de las filas ocultas, de modo que el
 * borrado múltiple sólo afecta a lo visible ("lo visible es lo que se
 * elimina"): los inputs disabled no viajan en el submit del form de lote.
 * Los formularios de descarga por fila no se ven afectados.
 */
export function ProjectFilterBar({ projects, listContainerId }: ProjectFilterBarProps) {
  const [active, setActive] = useState<string | null>(null);

  function applyFilter(key: string | null) {
    setActive(key);
    const container = document.getElementById(listContainerId);
    if (!container) {
      return;
    }
    container.querySelectorAll<HTMLElement>("[data-backup-row]").forEach((row) => {
      const hide = key !== null && row.dataset.projectKey !== key;
      row.hidden = hide;
      // Deshabilitar (no sólo ocultar) los checkboxes de las filas ocultas: un
      // input disabled NO se envía con el form de borrado en lote, así
      // "lo visible es lo que se elimina" y una selección previa de otro
      // proyecto no viaja oculta en el submit. Al volver a "Todos" se
      // re-habilitan y el checked se conserva.
      row.querySelectorAll<HTMLInputElement>('input[name="backupIds"]').forEach((checkbox) => {
        checkbox.disabled = hide;
      });
    });
    // BatchDeleteBar escucha "change" en el contenedor para refrescar el
    // contador; sin este evento el badge quedaría desincronizado tras filtrar.
    container.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function selectChip(key: string | null) {
    // Volver a elegir el chip activo regresa a "Todos".
    applyFilter(active === key ? null : key);
  }

  return (
    <div
      role="group"
      aria-label="Filtrar historial por proyecto"
      className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <button
        type="button"
        aria-pressed={active === null}
        onClick={() => selectChip(null)}
        className={chipClass(active === null)}
      >
        Todos
      </button>
      {projects.map((project) => (
        <button
          key={project.key}
          type="button"
          aria-pressed={active === project.key}
          onClick={() => selectChip(project.key)}
          className={chipClass(active === project.key)}
        >
          <span className="min-w-0 truncate">{project.label}</span>
          <span className="shrink-0 tabular-nums opacity-70">({project.count})</span>
        </button>
      ))}
    </div>
  );
}

/** Chip de filtro: pill ámbar activo / neutro inactivo, touch target >= 44px. */
function chipClass(active: boolean): string {
  return `inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-4 py-2 text-xs font-bold transition ${
    active
      ? "border-amber-300/60 bg-amber-300/15 text-amber-100"
      : "border-white/10 bg-slate-950/70 text-slate-300 hover:border-white/25"
  }`;
}