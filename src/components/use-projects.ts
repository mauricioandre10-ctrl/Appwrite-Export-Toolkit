"use client";

import { useEffect, useState } from "react";

import type { ProjectOption } from "@/components/project-picker";

/** Estado del registro de proyectos según GET /api/projects. */
export type ProjectsState = {
  projects: ProjectOption[];
  loading: boolean;
  error: string | null;
};

/**
 * Carga el registro de proyectos desde /api/projects una sola vez por montaje.
 * Fetch en SILENCIO: ante fallo o registro vacío, `projects` queda en `[]` y
 * cada consumidor decide su fallback legacy (export panel: proyecto default
 * por env; form de schedule: sección Proyectos oculta). Compartido entre
 * export-panel.tsx y schedule-form-dialog.tsx para no duplicar el fetch.
 */
export function useProjects(): ProjectsState {
  const [state, setState] = useState<ProjectsState>({ projects: [], loading: true, error: null });

  useEffect(() => {
    let cancelled = false;
    async function loadProjects() {
      try {
        const res = await fetch("/api/projects", { credentials: "same-origin", cache: "no-store" });
        if (!res.ok) {
          if (!cancelled) {
            setState({ projects: [], loading: false, error: `El registro respondió ${res.status}` });
          }
          return;
        }
        const data = (await res.json()) as { projects: ProjectOption[] };
        if (cancelled) return;
        setState({ projects: data.projects, loading: false, error: null });
      } catch {
        // Silencioso: el consumidor mantiene su comportamiento legacy.
        if (!cancelled) {
          setState({ projects: [], loading: false, error: "No se pudo cargar el registro de proyectos" });
        }
      }
    }
    void loadProjects();
    return () => {
      cancelled = true;
    };
  }, []);

  return state;
}