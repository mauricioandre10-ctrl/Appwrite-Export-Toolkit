# Plan de correcciones — 29/12/2026

Implementación de los hallazgos de `REVISION-2026-12-29.md`. Las correcciones se ejecutan por olas con subagentes sobre **conjuntos de archivos disjuntos** (sin solapamientos). Quality gate por lote: `npm run check` (lint + typecheck + tests) antes de cada commit (convención AGENTS.md). UI en español, comentarios solo si aportan, TypeScript strict sin `any`, Zod en bordes, pino con redacción, `timingSafeEqual` para secretos, `path.resolve` + prefijo con separador para operaciones de archivo.

## Ola 1 — Código (3 agentes en paralelo, archivos disjuntos)

### Agente FIX-A · Pipeline export + infra de backup + CLI
**Archivos:** `src/server/exporters/**`, `src/server/backup/**`, `src/server/backups/**`, `src/server/manifest/**`, `src/server/appwrite/**`, `src/server/utils/**`, `src/server/types/backup.ts`, `src/cli/index.ts` + sus tests. **NO toca:** `src/server/import/**`, `src/server/jobs/**`, `src/server/schedules/**`, `src/app/**`, `src/server/auth/**`.

| ID | Corrección |
|---|---|
| C1a | `BackupExportSummary` gana `status: "complete" \| "partial" \| "failed"` (cualquier módulo failed → `failed`; si no, algum partial → `partial`; si no → `complete`). El orquestador lo deriva de los results. |
| C1b | CLI `export`: `process.exitCode = 1` si `status === "failed"` (mismo patrón que `import`/`validate`). |
| C1c | `pruneRetainedBackups(dir, max, opts)`: **no contar** backups con `moduleStatus` con módulos failed ni sin manifest válido hacia la retención; **nunca borrar** el backup actual (`keep: backupId`); barrer directorios huérfanos (sin manifest) con mtime > 24h (A15). |
| A10 | `BackupWriter.resolvePath`: chequeo de prefijo con separador (`resolved !== root && !resolved.startsWith(root + path.sep)` → throw). |
| A10b | Validar `bucketId`/`fileId`/`databaseId`/`collectionId` con `/^[A-Za-z0-9._-]+$/` antes de interpolarlos en rutas (storage-exporter, database-exporter); ID inválido → warning + skip del elemento (no crash). |
| A11 | `createBackupId`: añadir entropía (counter por proceso + sufijo aleatorio corto) para evitar colisiones de exports concurrentes. |
| A13 | `listBackupSummaries`/`readManifest`: validar la forma del manifest (extraer `isManifest` del validator a un módulo compartido o replicar el chequeo) y skip con warning en vez de reventar. |
| A14 | `manifest-service`: añadir `finishedAt` (se escribe justo antes de persistir el manifest); la retención ordena por `finishedAt ?? exportedAt`. |
| M1 | `writeNdjsonStream`: gestionar el evento `error` del stream (`destroy` en error, no `end`; usar `pipeline`/`finished` de `node:stream/promises` o listener desde el inicio) — nunca colgar. |
| M2 | `writeJson` atómico: `*.tmp` + `fs.rename`. |
| M7 | `listAll`/`paginateRows`: al terminar, si `rowsAcumuladas < total` → warning explícito (el orquestador lo registra en manifest.warnings) o throw según caso de uso. |
| M8 | `retry.ts`: no reintentar 409; jitter (`delay * (0.5 + random/2)`); reintento solo de red/408/425/429/5xx. |
| M9 | `sanitize.ts`: set ampliado (`token`, `accessToken`, `refreshToken`, `secret`, `apiKey`, `api_key`, …) con match case-insensitive por clave normalizada o regex. |
| M10 | `http-download.ts`: `AbortSignal.timeout` (p. ej. 120s) en el fetch. |
| M13 | `auth-exporter`: streamear `targets` y `memberships` con `writeNdjsonStream` (no acumular en memoria). |
| M14 | `storage-exporter`: truncar warnings de downloads a N=50 + contador agregado; no persistir el body crudo del error HTTP. |
| B1/B2/B5/B7/B8/B10 | `resolveBackupRoot` con separador; `stringifyNdjson(undefined)` → throw/skip; `Number(sizeOriginal)` seguro; imports dinámicos redundantes en delete-catalog; dedup de `isSafeBackupId` (catalog la importa de paths); `restoreOrder` refleja los módulos exportados realmente. |
| Dead | Eliminar `functions-exporter.ts`, `messaging-exporter.ts`, `downloadFunctionDeployment` (decisión del usuario: no hacen falta). **Conservar** `Functions`/`Messaging` en `client.ts`/`AppwriteServices` (evitar acoplamiento con otros agentes en esta ola). |
| Tests | Actualizar `retention.test.ts`, `paths.test.ts`, `delete-catalog.test.ts`; añadir tests de `status` del summary, truncado de warnings, sanitize ampliado, resolvePath con separador. |

**Contrato de salida (lo consumen FIX-B/C):** `exportBackup()` retorna `BackupExportSummary` con `status`. `pruneRetainedBackups` solo lo llama el orquestador (mismo agente). API de `progress-store` (createJob/createJobId/updateJob/completeJob/getJob) **sin cambios de firma** (los consume el orquestador; FIX-C es dueño del archivo).

### Agente FIX-B · Pipeline import/restore + validator
**Archivos:** `src/server/import/**` **excepto `progress-store.ts`** (dueño FIX-C), `src/server/validators/**` + sus tests. **NO toca:** `progress-store.ts`, `src/server/exporters/**`, `src/app/**`.

| ID | Corrección |
|---|---|
| C2 | `auth-importer`: contraseña temporal **aleatoria** por usuario (`crypto.randomBytes(24).toString("base64url"` con mayús/min/nún para complejidad). Persistirla **una sola vez** fuera del directorio del backup (p. ej. `<BACKUP_OUTPUT_DIR>/.temp-passwords/<importJobId>.json`, permisos 0600) + warning en el result indicando al operador que la entregue y borre. Nunca derivar de IDs. |
| C3 | `storage-importer`: (a) prefix con separador `${backupRoot}${path.sep}`; (b) `lstat`/`realpath` — rechazar symlinks en blobs; (c) validar `bucket.$id` y `file.$id` con `/^[A-Za-z0-9._-]+$/` antes de `path.join`; (d) límite de tamaño de blob configurable (`stat` previo, default p. ej. 100MB) — no cargar blobs gigantes en memoria. |
| C4 | `import-orchestrator`: llamar `validateBackup(backupRoot)` al inicio; abortar si `!ok` con errores listados (opción `skipValidation` explícita solo vía CLI flag documentado). |
| C4b | `backup-validator`: checksums bidireccionales (todo archivo del disco debe estar en manifest.checksums y viceversa; `checksums:{}` = error); líneas NDJSON inválidas = error por archivo (no skip silencioso); containment de `blobPath` (debe resolver dentro del root con separador); expectativas derivadas del disco (manifest solo como dato auxiliar); `counts` ausentes = warning fuerte (no skip silencioso). |
| A6 | `id-remapper`: `import-id-mappings.json` se guarda/carga **fuera** del backup (`<jobsDir>/id-mappings/<sha256(endpoint+projectId destino)>.json` — jobsDir vía progress-store API existente); validar con Zod al cargar; si existe el archivo viejo dentro del backup, ignorarlo con info log (compat). Añadir tipo `"file"` a `IdMapping` (storage-importer mapea archivos como `"bucket"` hoy — bug 🟡13). |
| A7 | `auth-importer`: importar `teams.ndjson` → `memberships.ndjson` después de users (orden: teams, users, memberships; memberships remapean userId/teamId). Zod en líneas. `targets.ndjson` NO se importa (datos de dispositivo) — documentarlo en el result. |
| A8 | `parseImportSelection`: fail-closed — módulos desconocidos → `Error` (como export); deduplicar; fallback a todos solo para `"all"`/`undefined`. |
| A9 | `database-importer`: `restoreSchema` **una sola vez** (antes del bucle de dirs); `schema-restorer`: sondeo de atributos con backoff acotado (paralelo por colección si es seguro), saltar DBs sin mapping confirmado. |
| M4 | Detección de duplicados vía `error.code === 409` (AppwriteException) en vez de substring del mensaje, en los 4 importers. |
| M5 | `database-importer`: pasar `documentSecurity` a `createCollection`; restaurar `$permissions` de documentos remapeándolos (el remapper ya existe). |
| M6 | Importers: streaming/lectura por chunks donde sea razonable (NDJSON ya es línea a línea en algunos; blobs con límite de C3). |
| A3-consumidor | `import-orchestrator` no valida jobIds (los genera el servidor); la validación de `jobId` vive en `progress-store` (FIX-C). No tocar. |
| Dead | Eliminar `messaging-importer.ts`, `functions-importer.ts`, `remapText`, `schema-restorer-types.ts` (divergente) y tipos `IdMapping` muertos (`"topic"|"provider"|"function"` si quedan sin uso). |
| Logging | Usar el logger global (`@/server/utils/logger`) en vez de `pino()` local en `import-orchestrator`/`schema-restorer`. |
| Zod | Validar con esquemas Zod las estructuras leídas del backup (permisos como array de strings, campos críticos) — el backup es el borde más externo del sistema. |
| Tests | Tests de: password aleatoria (no determinista), traversal de blobPath/symlinks/bucket.$id, validateBackup integrado en el import (aborta con backup corrupto), parseImportSelection fail-closed, teams/memberships import, 409-detection. |

**Contrato de entrada:** `exportBackup` ya no lo consume; el import consume `progress-store` (API estable) y `validateBackup` (mismo agente). `AppwriteServices` no cambia en esta ola.

### Agente FIX-C · Jobs, schedules, auth web y API routes
**Archivos:** `src/server/jobs/**`, `src/server/schedules/**`, `src/server/auth/**`, `src/server/import/progress-store.ts` (único dueño), `src/app/api/**`, `src/app/page.tsx`, `src/components/**` (solo si estrictamente necesario), `src/instrumentation.ts` + sus tests. **NO toca:** `src/server/exporters/**`, `src/server/import/**` (salvo progress-store), `src/server/backup/**`, `src/server/backups/**`, `src/server/utils/**`, `src/cli/**`.

| ID | Corrección |
|---|---|
| A3 | `progress-store.jobFilePath`: validar `jobId` con `/^(export\|import)_[A-Za-z0-9_.:-]+$/` antes de `path.join`; lanzar Error si no valida. Validar también en las routes de jobs. |
| A1 | Sesión: token **aleatorio** (`crypto.randomBytes(32)`) + store server-side (`src/server/auth/session-store.ts`: Map token→{user, expiresAt}, sliding 8h, `destroySession` en logout). `isValidSessionToken` verifica existencia+expiración; logout revoca de verdad. Mantener firmas exportadas (`sessionCookieName`, `isValidSessionToken`, `getLoginConfig`, `safeEqual`) para no romper routes/page. Restart invalida sesiones (re-login) — aceptable y documentado. |
| A2 | Rate limit: usar la **última** entrada de `X-Forwarded-For` (hop añadido por el proxy confiable) en vez de la primera; tope al mapa de IPs (evicción de entradas expiradas + límite ~10k); mantener fallback documentado. Comentario indicando la config Traefik recomendada (`forwardedHeaders.trustedIPs`). |
| A4 | Separar crear/ejecutar de observar: `POST /api/export` y `POST /api/import` crean el job **y disparan la ejecución server-side** (fire-and-forget con el patrón del schedule-runner, pre-marmando `running`); `GET /api/jobs/{id}/stream` **solo observa** (pending → esperar a running o emitir error si no arranca en X s). Ajustar paneles UI solo si hace falta (el flujo POST→SSE se mantiene para el cliente). |
| A12 | `job-streamer`: try/catch en la ejecución → `completeJob(jobId, undefined, msg)` antes de relanzar (nunca zombies `running`). |
| C1-consumidor | En `job-streamer` y `schedule-runner`: si el summary del export trae `status === "failed"` → `completeJob` con error / run marcado `failed` (el campo lo produce FIX-A; contrato: `summary.status`). |
| A16 | `lock.ts`: heartbeat `utimesSync` periódico (cada 60s) mientras el lock está tomado; escribir token único dentro del lock dir; la liberación y la recuperación de stale solo operan si el token coincide (reducir TOCTOU). |
| A17 | `run/route.ts`: todo el preámbulo (createJob/updateJob/appendRun/setCurrentJob) dentro de try/catch con `releaseLock(id)` en el error. |
| A18 | `cleanupOldJobs`: llamarlo al final de cada tick/run (y NO borrar jobs `running` sin `finishedAt`, M12); `shutdown()` cableado a SIGTERM/SIGINT en `instrumentation.ts` con drain acotado (p. ej. 30s); bootstrap con `logger` (no console) + exponer `{ scheduler: { registered, total } }` en `/api/health`. |
| M1 | `withJobLock`: guardar la promesa encadenada en una variable y compararla por identidad (el delete sí se ejecuta). |
| M2b | `writeJob` atómico (`*.tmp` + rename). |
| M3 | `createJobId`: añadir `crypto.randomBytes(4).toString("hex")` (sin colisiones entre procesos/restarts). |
| M16 | SSE: heartbeat `:keep-alive` cada ~20s; el timeout de observación pasa a ser por inactividad (último cambio de percent) con tope amplio. |
| M17 | `getJob`: `jobProgressSchema.safeParse` → `undefined` si la forma es inválida. |
| M11 | No fallback a `os.tmpdir()` en `NODE_ENV=production` (lanzar error claro) en progress-store y schedules/storage; `accessSync` con `W_OK` donde aplique. |
| web-B1 | `download/route.ts`: handler `error` en el stream tar (log + destroy, sin crash) + verificar existencia del dir antes de residir la response. |
| web-B2 | Rate limiting por sesión también en `schedules` POST/PATCH/DELETE, `schedules/[id]/run` y `backups/[id]/download`. |
| web-B3 | Zod `z.enum(["all","auth","databases","storage"])` para `module` en `POST /api/export` e `POST /api/import` (400 si inválido; mensaje estático). |
| Dead | Eliminar `isLocked`, `listCurrentJobs`, `_debugList` (+ sus tests) y el campo persistido `nextRunAt` si queda sin uso (la UI recalcula en vivo). |
| Tests | Tests de: jobId validado, sesión aleatoria con expiración/revocación, IP última-entrada + tope, stream no ejecuta (pending → observe), zombie → completeJob con error, lock token+heartbeat, cleanup no borra running, withJobLock limpia, 400 por module inválido. |

## Ola 2 — Dependencias (secuencial, con verificación)

1. `zod` → ≥4.6.6, `tar` → último 7.x/8.x parcheado, `vitest` → último 4.x (dev). `npm audit fix` **sin** `--force`; revisar lockfile diff.
2. `next` 16.2.6 → **16.5.3**: leer `node_modules/next/dist/docs/` (breaking changes de Next 16; la convención de middleware ahora es **`proxy.ts`**). Build + `npm run check` completos. Si algo se rompe, revertir el bump de `next` y documentar.
3. Re-auditar: `npm audit` sin críticos/altas alcanzables (dev/quedantes documentados).

## Ola 3 — Documentación y cierre (orquestador)

1. Reescribir `FORMATO_BACKUP.md` con el formato real (verificado con backup real del 29/12).
2. Sincronizar `SEGURIDAD.md` con las correcciones (sesión nueva, rate limit, CSRF vigente, CSP real).
3. `README.md`/`DEPLOYMENT.md`: repasar claims (config Traefik XFF, health con scheduler, retención).
4. `npm run check` final + commit de docs. Push de la rama `29-12-2026`.

## Diferido (con justificación)

- **A5 CSP nonces** (`proxy.ts`): requiere rediseñar los inline scripts de Next; riesgo de romper la UI. Se aborda en iteración dedicada con pruebas en browser.
- **M18 multi-réplica**: el despliegue real es 1 réplica (Dokploy); los locks fs cubren el caso. Si se escala, añadir CAS + store compartido.
- **B6 concurrencia de downloads** (perf): 1357 archivos secuenciales tardan ~8s; el pool de 4-8 es optimización, no corrección. Diferido.
- **`client.ts` Functions/Messaging**: se conservan en esta ola para no acoplar agentes; limpieza en ola de docs.

## Verificación de cada lote

```bash
npm run check   # lint + typecheck + test — OBLIGATORIO antes de cada commit (AGENTS.md)
```

Commits atómicos por área (fix-a, fix-b, fix-c, deps, docs). Ningún deploy/producción se toca sin confirmación explícita del usuario.

---

## Estado de implementación (29/12/2026)

- **Ola 1 (código)** ✅ — implementada por 3 subagentes en paralelo (archivos disjuntos) +
  integración del orquestador. Commits: `828d0df` (fix-a export/backup/CLI), `83bfe9d`
  (fix-b import/validator), `ea31b1f` (fix-c jobs/schedules/web). Quality gate: **259/259
  tests**, lint y typecheck OK. Test flaky de `session-store` estabilizado con fake timers.
- **Ola 2 (dependencias)** ✅ — `zod` 4.6.7, `tar` 8.2.3 (fix de runtime en la route de
  download: tar 8 devuelve `ReadableStream` web → `Readable.fromWeb`), `vitest` 4.1.12,
  `next` 16.5.3. Commits: `be97327`, `e1ec4d0`. **`npm audit`: 0 vulnerabilidades** (antes
  24: 4 críticas, 8 altas). Build y tests OK. Nota: lockfile regenerado con
  `--legacy-peer-deps` (bug de arborist en npm 10.9.9 con el peer set de vitest 4.1.12).
  **Corrección posterior (hotfix Railpack)**: `npm ci` SÍ se veía afectado — el
  lockfile generado en modo legacy fallaba el sync-check de `npm ci` en modo normal
  (hoisting de `picomatch` 2.3.2 vs 4.0.7 para `fdir`), rompiendo el install de
  Railpack en Dokploy. Fix: `.npmrc` con `legacy-peer-deps=true` en la raíz (Railpack
  lo respeta porque `.dockerignore` no lo excluye). Verificado con clon limpio de la
  rama: `npm ci` ✅ + `npm run build` (Next 16, sin `.env`) ✅.
- **Ola 3 (docs)** ✅ — `FORMATO_BACKUP.md` reescrito con el formato real, `SEGURIDAD.md`
  sincronizado con el modelo vigente, `README.md`/`DEPLOYMENT.md`/`.env.example`
  actualizados, dead code final eliminado (`ndjson-writer.ts`).
- **Diferidos** (justificación en el cuerpo): CSP con nonces (vía `proxy.ts`, iteración
  dedicada), multi-réplica (el despliegue real es 1 réplica), concurrencia de downloads
  (optimización de performance, no corrección).
- **Pendiente de decisión del usuario**: merge/despliegue de esta rama en producción
  (Dokploy). Al desplegar: las sesiones existentes se invalidarán (re-login) y el formato
  de `backupId` añade un sufijo de entropía (los backups viejos siguen listables).

---

## Frontend: la UI refleja los nuevos estados (29/12/2026)

Tras la auditoría frontend completa (alcance aprobado por el usuario: todo 🔴+🟠+🔵),
la reforma se implementó con 3 frentes en paralelo (archivos disjuntos) + integración
del orquestador. El frente de schedules fue re-implementado directamente por el
orquestador (su subagente cerró sin editar).

- **Commit `e03a377` (dashboard + streamer)**: `StatusPill` y badge por backup
  distinguen completo/parcial/**FALLIDO** (los fallidos se conservan como evidencia y
  son identificables/borrables); `job-streamer` añade `&exportStatus=` (export) y
  `&jobId=` (import) al redirectUrl (+6 tests); `ImportResultAlert` lee el job con
  `getJob` y muestra `validationErrors[]`, errores de módulos y la **ruta** de las
  contraseñas temporales (`.temp-passwords/<jobId>.json`) con aviso de entregar y
  BORRAR el archivo — nunca renderiza secretos; login con mensajes para
  `rate-limited`/`expired`/`csrf_invalid`; restore order corregido
  (auth → databases → storage); métricas del dashboard con counts reales;
  `modal-shell.tsx` nuevo con a11y completa (role=dialog, aria-modal, focus trap,
  Escape, foco inicial en Cancelar, devolución de foco).
- **Commit `019c21c` (paneles + helper compartido)**: `api-error.ts`
  (`toFriendlyApiError`: 400/401/403/404/409/422/429/5xx en español accionable; el 401
  redirige una sola vez a `/?error=expired`); fuera los `HTTP ${status}: <body crudo>`;
  badges "✗ fallido / ⚠ parcial" en el select de import (derivados de `moduleStatus`)
  con los módulos afectados; fechas locales es-ES con guarda de NaN; labels de módulo en
  español; fix real: `es.onerror` leía `loading` desde un closure obsoleto (la alerta de
  conexión perdida nunca se mostraba) → `runningRef` + limpieza del EventSource al
  desmontar; `role="status"`/`aria-live` en progreso y `role="alert"` en errores.
- **Commit `8a1ecad` (schedules)**: banner de salud del scheduler (polling 60s a
  `/api/health`; `registered` ≠ schedules en disco o health caído → aviso visible de que
  los backups programados pueden no ejecutarse; pill verde "Programador activo" si sano,
  con guarda anti-carrera en la carga); errores amigables en los 6 puntos de fetch +
  polling; `window.confirm` → `DeleteScheduleDialog` accesible; `MODULE_LABELS` en
  español (también en el progreso en vivo); timezone por defecto = la del navegador
  (initializer lazy, sin mismatch de hidratación); a11y en `schedule-form-dialog` y
  `backup-warnings`; `LiveProgressReader` reconecta con backoff 1s→16s (máx 5 intentos)
  en vez de morir al primer parpaso de red; eliminado `progress-bar.tsx` (dead code,
  157 líneas sin imports).

Quality gate de integración: **265/265 tests** (32 archivos), lint, typecheck y
`next build` OK. Push a `origin/29-12-2026` (`68446dc..8a1ecad`).