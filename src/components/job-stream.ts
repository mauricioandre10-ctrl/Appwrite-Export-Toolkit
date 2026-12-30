/**
 * Suscripción SSE a los jobs del servidor (`/api/jobs/{jobId}/stream`).
 * Extraído de export-panel.tsx para compartirlo con sql-panel.tsx: wiring
 * único (open/listeners/close/reconnect-timeout) para el flujo legacy (un
 * job), el batch (un stream por hijo) y los jobs SQL (backup/restore).
 */

export type JobProgress = {
  jobId: string;
  percent: number;
  phase: string;
  module: string;
  status: string;
};

export type JobCompleteData = {
  status?: string;
  redirectUrl?: string;
};

export type JobStreamHandlers = {
  onProgress: (progress: JobProgress) => void;
  onComplete: (data: JobCompleteData) => void;
  onError: (error: string) => void;
};

/**
 * Suscribe un EventSource al stream SSE de un job y devuelve la función de
 * cierre. Wiring único (open/listeners/close/reconnect-timeout) compartido por
 * el flujo legacy (un job), el batch (un stream por hijo) y los jobs SQL.
 */
export function openJobStream(jobId: string, handlers: JobStreamHandlers): () => void {
  const es = new EventSource(`/api/jobs/${jobId}/stream`);
  let settled = false;
  let lostTimer: ReturnType<typeof setTimeout> | null = null;

  function close() {
    settled = true;
    if (lostTimer !== null) clearTimeout(lostTimer);
    es.close();
  }

  es.addEventListener("progress", (e) => {
    handlers.onProgress(JSON.parse((e as MessageEvent).data) as JobProgress);
  });

  es.addEventListener("complete", (e) => {
    const data = JSON.parse((e as MessageEvent).data) as JobCompleteData;
    close();
    handlers.onComplete(data);
  });

  es.addEventListener("error-event", (e) => {
    const data = JSON.parse((e as MessageEvent).data) as { error?: string };
    close();
    handlers.onError(data.error ?? "Error desconocido");
  });

  es.onerror = () => {
    // EventSource auto-reconecta ante errores transitorios; recién tras una
    // espera se da el job por perdido, para no cortar uno que está por terminar.
    if (settled) return;
    lostTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      es.close();
      handlers.onError("Conexión perdida con el servidor");
    }, 5000);
  };

  return close;
}