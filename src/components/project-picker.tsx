"use client";

import { IdentityChip, type IdentityStatus } from "@/components/identity-chip";

/** Tipo local del contrato GET /api/projects (el registro nunca expone keys). */
export type ProjectOption = {
  id: string;
  name: string;
  endpoint: string;
  projectId: string;
  apiKeyLength: number;
  isDefault: boolean;
};

type ProjectPickerProps = {
  projects: ProjectOption[];
  selected: string[];
  onToggle: (id: string) => void;
  onSelectAll: () => void;
  onClear: () => void;
  disabled?: boolean;
  /** Estado de conexión opcional por proyecto (por defecto "nunca probado"). */
  statusById?: Record<string, IdentityStatus>;
};

const ACTION_BUTTON_CLASS =
  "inline-flex min-h-11 items-center rounded-full border border-white/10 bg-white/5 px-4 text-xs font-bold text-slate-200 transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50";

/**
 * Selector multi-proyecto: grilla responsive de chips con checkbox + acciones
 * "Todos"/"Ninguno" + contador de selección. Pieza atómica reutilizable
 * (Export hoy; form de schedule en fases siguientes).
 */
export function ProjectPicker({
  projects,
  selected,
  onToggle,
  onSelectAll,
  onClear,
  disabled = false,
  statusById,
}: ProjectPickerProps) {
  const selectedSet = new Set(selected);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-semibold tracking-wider text-slate-400 uppercase">Proyectos</p>
          <p className="mt-1 text-sm font-bold text-white">
            {selected.length} seleccionados de {projects.length}
          </p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={onSelectAll} disabled={disabled} className={ACTION_BUTTON_CLASS}>
            Todos
          </button>
          <button type="button" onClick={onClear} disabled={disabled} className={ACTION_BUTTON_CLASS}>
            Ninguno
          </button>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {projects.map((project) => {
          const isSelected = selectedSet.has(project.id);
          const status = statusById?.[project.id] ?? "unknown";

          return (
            <label
              key={project.id}
              title={`${project.name} — ${project.endpoint}`}
              className={`flex min-h-11 w-full items-center gap-2.5 rounded-full border px-3 py-1.5 transition ${
                isSelected
                  ? "border-emerald-300/50 bg-emerald-300/10"
                  : "border-white/10 bg-slate-950/70 hover:border-white/25"
              } ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
            >
              <input
                type="checkbox"
                checked={isSelected}
                onChange={() => onToggle(project.id)}
                disabled={disabled}
                aria-label={`Seleccionar proyecto ${project.name}`}
                className="size-4 shrink-0 accent-emerald-300"
              />
              <IdentityChip name={project.name} status={status} selected={isSelected} plain className="flex-1" />
            </label>
          );
        })}
      </div>
    </div>
  );
}