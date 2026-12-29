"use client";

import { useCallback, useEffect, useState } from "react";

import { toFriendlyApiError } from "@/components/api-error";
import type { ProjectOption } from "@/components/project-picker";

type ConnectionState =
  | { kind: "unknown" }
  | { kind: "testing" }
  | { kind: "online"; testedAt: number; latencyMs: number | undefined }
  | { kind: "offline"; testedAt: number; error: string };

type ProjectsResponse = {
  projects: ProjectOption[];
};

type RegistryError = {
  message: string;
  issues: string[];
};

/** Tiempo relativo corto para el badge de conexión ("hace X min"). */
function formatSince(ms: number): string {
  const diff = Date.now() - ms;
  if (diff < 60_000) return "hace unos segundos";
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `hace ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `hace ${hours} h`;
  return `hace ${Math.floor(hours / 24)} d`;
}

function ConnectionBadge({ connection }: { connection: ConnectionState }) {
  if (connection.kind === "online") {
    return (
      <span
        className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-emerald-300/25 bg-emerald-300/10 px-3 py-1.5 text-[11px] font-bold text-emerald-200"
        title={connection.latencyMs !== undefined ? `Latencia: ${connection.latencyMs} ms` : undefined}
      >
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-300" aria-hidden="true" />
        <span className="truncate">
          En línea · {formatSince(connection.testedAt)}
        </span>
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

function ProjectCard({
  project,
  connection,
  onTest,
}: {
  project: ProjectOption;
  connection: ConnectionState;
  onTest: (project: ProjectOption) => void;
}) {
  const isTesting = connection.kind === "testing";

  return (
    <article className="flex flex-col rounded-[2rem] border border-white/10 bg-white/[0.07] p-6 shadow-2xl shadow-black/30 backdrop-blur-xl">
      <div className="flex items-start justify-between gap-3">
        <h3 className="min-w-0 truncate text-xl font-black text-white" title={project.name}>
          {project.name}
        </h3>
        {project.isDefault ? (
          <span className="shrink-0 rounded-full border border-amber-300/30 bg-amber-300/10 px-2.5 py-1 text-[10px] font-bold tracking-wide text-amber-200 uppercase">
            default
          </span>
        ) : null}
      </div>

      <dl className="mt-3 space-y-1.5 text-xs">
        <div className="flex min-w-0 items-center gap-2">
          <dt className="shrink-0 text-slate-500">Endpoint</dt>
          <dd className="min-w-0 truncate text-slate-400" title={project.endpoint}>
            {project.endpoint}
          </dd>
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <dt className="shrink-0 text-slate-500">Project ID</dt>
          <dd className="min-w-0 truncate font-mono text-slate-400" title={project.projectId}>
            {project.projectId}
          </dd>
        </div>
        <div className="flex items-center gap-2">
          <dt className="shrink-0 text-slate-500">API key</dt>
          <dd className="text-slate-400">•••• ({project.apiKeyLength} car.)</dd>
        </div>
      </dl>

      <div className="mt-5 flex flex-col gap-3 border-t border-white/10 pt-4">
        <ConnectionBadge connection={connection} />
        <button
          type="button"
          onClick={() => onTest(project)}
          disabled={isTesting}
          className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl border border-amber-300/40 bg-amber-300/15 px-4 text-sm font-bold text-amber-100 transition hover:bg-amber-300/25 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isTesting ? (
            <>
              <span className="h-4 w-4 animate-spin rounded-full border-2 border-amber-300 border-t-transparent" aria-hidden="true" />
              Probando…
            </>
          ) : (
            "Probar conexión"
          )}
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
 * Panel de solo lectura del registro de proyectos Appwrite (variables de
 * entorno PROJECT_NN_*): listar, probar conexión y contar con el registro para
 * el multi-select de Export. Cambiar credenciales = editar env + redeploy.
 */
export function ProjectsPanel() {
  const [projects, setProjects] = useState<ProjectOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [registryError, setRegistryError] = useState<RegistryError | null>(null);
  const [connections, setConnections] = useState<Record<string, ConnectionState>>({});

  const loadProjects = useCallback(async () => {
    setLoading(true);
    setRegistryError(null);
    try {
      const res = await fetch("/api/projects", { credentials: "same-origin", cache: "no-store" });

      if (res.status === 503) {
        let message = "El registro de proyectos no está disponible.";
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
        throw new Error(await toFriendlyApiError(res, "No se pudo cargar el registro de proyectos."));
      }

      const data = (await res.json()) as ProjectsResponse;
      setProjects(data.projects);
    } catch (err) {
      setRegistryError({
        message: err instanceof Error ? err.message : "No se pudo cargar el registro de proyectos.",
        issues: [],
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  async function testConnection(project: ProjectOption) {
    setConnections((prev) => ({ ...prev, [project.id]: { kind: "testing" } }));
    try {
      const csrfMeta = document.querySelector('meta[name="csrf-token"]');
      const csrfToken = csrfMeta?.getAttribute("content") ?? "";

      const res = await fetch("/api/projects/test", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-csrf-token": csrfToken,
        },
        body: JSON.stringify({ id: project.id }),
        credentials: "same-origin",
      });

      if (!res.ok) {
        throw new Error(await toFriendlyApiError(res, "No se pudo probar la conexión."));
      }

      const data = (await res.json()) as { ok: boolean; latencyMs?: number; error?: string };
      setConnections((prev) => ({
        ...prev,
        [project.id]: data.ok
          ? { kind: "online", testedAt: Date.now(), latencyMs: data.latencyMs }
          : { kind: "offline", testedAt: Date.now(), error: data.error ?? "La conexión falló." },
      }));
    } catch (err) {
      setConnections((prev) => ({
        ...prev,
        [project.id]: {
          kind: "offline",
          testedAt: Date.now(),
          error: err instanceof Error ? err.message : "No se pudo probar la conexión.",
        },
      }));
    }
  }

  return (
    <section className="py-6">
      <div className="rounded-[2rem] border border-white/10 bg-slate-950/50 p-6 shadow-2xl shadow-black/20">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
          <div>
            <p className="text-sm font-semibold tracking-[0.24em] text-amber-200 uppercase">Registro Appwrite</p>
            <h1 className="mt-3 text-4xl font-black tracking-tight text-white sm:text-5xl">Proyectos</h1>
            <p className="mt-3 max-w-2xl text-sm leading-6 text-slate-300 sm:text-base">
              Proyectos Appwrite registrados por variables de entorno. Probá su conexión y usalos para
              backups múltiples desde el panel de Export.
            </p>
          </div>
          {!loading && registryError === null && projects.length > 0 ? (
            <span className="self-start rounded-full bg-white/10 px-3 py-1 text-xs text-slate-300">
              {projects.length} {projects.length === 1 ? "proyecto" : "proyectos"}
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
          <p className="text-sm font-bold text-amber-100">Registro de proyectos no disponible</p>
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
            onClick={() => void loadProjects()}
            className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-2xl border border-amber-300/40 bg-amber-300/15 px-5 text-sm font-bold text-amber-100 transition hover:bg-amber-300/25"
          >
            Reintentar
          </button>
        </div>
      ) : projects.length === 0 ? (
        <div className="mt-6 rounded-[2rem] border border-dashed border-white/15 bg-white/[0.03] p-12 text-center">
          <div className="mx-auto grid size-16 place-items-center rounded-full bg-amber-300/10 text-3xl">📦</div>
          <h2 className="mt-4 text-2xl font-black text-white">Sin proyectos registrados</h2>
          <p className="mt-2 text-sm leading-6 text-slate-400">
            Definí variables{" "}
            <code className="rounded bg-slate-800/60 px-1.5 py-0.5 font-mono text-xs">PROJECT_NN_*</code> en el
            entorno del servidor para registrar proyectos. Mientras tanto, el export usa el proyecto default.
          </p>
        </div>
      ) : (
        <div className="mt-6 grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {projects.map((project) => (
            <ProjectCard
              key={project.id}
              project={project}
              connection={connections[project.id] ?? { kind: "unknown" }}
              onTest={(target) => void testConnection(target)}
            />
          ))}
        </div>
      )}

      <p className="mt-6 text-xs leading-5 text-slate-500">
        Para cambiar credenciales, editá las variables de entorno y redeployá.
      </p>
    </section>
  );
}