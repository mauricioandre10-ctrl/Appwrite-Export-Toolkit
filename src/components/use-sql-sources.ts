"use client";

import { useCallback, useEffect, useState } from "react";

import { toFriendlyApiError } from "@/components/api-error";

/**
 * Contrato FIJO de TRINITY (backend en paralelo): tipos locales tolerantes,
 * nunca `any`. El backend puede evolucionar sin romper a los consumidores.
 */
export type SqlSourceType = "mysql" | "postgres" | "sqlite";

export type SqlSource = {
  id: string;
  name: string;
  type: SqlSourceType;
  host?: string;
  port?: number;
  databases?: string[];
  path?: string;
  passwordLength?: number;
};

/** Error del registro SQL: mensaje amigable + issues detalladas (503 o fallo de red). */
export type SqlSourcesRegistryError = {
  message: string;
  issues: string[];
};

export type SqlSourcesState = {
  sources: SqlSource[];
  loading: boolean;
  error: SqlSourcesRegistryError | null;
  reload: () => Promise<void>;
};

type FetchResult =
  | { kind: "ok"; sources: SqlSource[] }
  | { kind: "registry"; error: SqlSourcesRegistryError };

/**
 * Fetch + normalización del registro (sin setState): 503 y fallos de red se
 * mapean a un `SqlSourcesRegistryError` con el mensaje amigable y las issues
 * del body. Compartido entre el efecto de montaje y el `reload` manual.
 */
async function fetchSqlSources(): Promise<FetchResult> {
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
      return { kind: "registry", error: { message, issues } };
    }

    if (!res.ok) {
      throw new Error(await toFriendlyApiError(res, "No se pudo cargar el registro SQL."));
    }

    const data = (await res.json()) as { sources: SqlSource[] };
    return { kind: "ok", sources: Array.isArray(data.sources) ? data.sources : [] };
  } catch (err) {
    return {
      kind: "registry",
      error: {
        message: err instanceof Error ? err.message : "No se pudo cargar el registro SQL.",
        issues: [],
      },
    };
  }
}

/**
 * Carga el registro de fuentes SQL desde /api/sql-sources una vez por montaje,
 * con `reload` para el botón "Reintentar". Compartido entre sql-panel.tsx y
 * schedule-form-dialog.tsx (Fase 4) para no duplicar el fetch. Ante 503 o
 * fallo de red, `sources` queda en `[]` y `error` trae el detalle: cada
 * consumidor decide su fallback (el form de schedules deshabilita el tipo SQL).
 * Estructura del efecto idéntica a use-projects.ts (loader declarado dentro,
 * setState recién después del await) por la regla react-hooks/set-state-in-effect.
 */
export function useSqlSources(): SqlSourcesState {
  const [sources, setSources] = useState<SqlSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<SqlSourcesRegistryError | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadSources() {
      const result = await fetchSqlSources();
      if (cancelled) return;
      if (result.kind === "registry") {
        setError(result.error);
      } else {
        setSources(result.sources);
        setError(null);
      }
      setLoading(false);
    }
    void loadSources();
    return () => {
      cancelled = true;
    };
  }, []);

  // Reintentos manuales (botón "Reintentar" de sql-panel): el setState
  // síncrono inicial está bien porque arranca de un evento del usuario.
  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    const result = await fetchSqlSources();
    if (result.kind === "registry") {
      setError(result.error);
    } else {
      setSources(result.sources);
      setError(null);
    }
    setLoading(false);
  }, []);

  return { sources, loading, error, reload };
}
