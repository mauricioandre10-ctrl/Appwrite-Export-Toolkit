# Proyecto TRINITY

> **Plan de expansión: backups multi-proyecto Appwrite + sección SQL**
>
> Fecha: 2026-12-29 · Estado: **PLAN APROBADO — pendiente de implementación** · Rama: `plan-proyecto-trinity`
>
> *Como en 1943, cuando un programa secreto necesitaba un nombre que nadie repetirá en voz alta: TRINITY. Cada fase lleva el nombre de un sitio del Proyecto Manhattan — Los Álamos (el diseño), Oak Ridge (la producción en escala), Hanford (el material peligroso) y Trinity (la prueba de fuego). La metáfora es el pretexto; el trabajo es real: que los backups de 5–6 proyectos Appwrite y de las bases de datos SQL se puedan crear, programar y restaurar desde una sola herramienta.*

---

## 1. Misión

El Appwrite Export Toolkit hoy protege **un solo proyecto Appwrite** (configurado por variables de entorno). TRINITY expande la herramienta en dos frentes:

1. **Multi-proyecto Appwrite**: registrar y respaldar 5–6 proyectos a la vez, con cron propio.
2. **Sección SQL**: respaldar **y restaurar** bases de datos MySQL/MariaDB, PostgreSQL y SQLite, con formato consistente con los backups actuales (NDJSON + checksums SHA-256 + manifest).

Principio rector: **nada se rompe**. La config actual por env sigue funcionando como "proyecto default" y el schedule existente ("neofit diario") queda intacto.

## 2. Decisiones de diseño (cerradas con el operador, 2026-12-29)

| Tema | Decisión | Racional |
|---|---|---|
| Secretos (API keys, passwords BD) | **Variables de entorno numeradas** (`PROJECT_01_*`, `SQL_01_*`) | "Tedioso pero controlable": sin cifrado propio, sin master key, sin secretos en disco. Cambiar una credencial = editar env + redeploy. Lo más simple es lo más seguro. |
| Motores SQL | MySQL/MariaDB + PostgreSQL + SQLite | Cobertura completa pedida. |
| Formato SQL | **NDJSON en la app** (drivers puros JS: `mysql2`, `pg`, `node:sqlite`) | Reutiliza BackupWriter + checksums + manifest + validador existentes; permite restore dentro de la app; sin binarios extra (funciona igual bajo Railpack que bajo Dockerfile). |
| Restore SQL | **Sí, desde el inicio** (import dentro de la app) | Un backup que no se puede restaurar es media solución. |
| Alcance del cron | **Fases separadas** (Appwrite multi primero, SQL después) | Entregas rápidas y verificables en producción. |
| Backups en disco | **Sin cifrar** (igual que hoy) | La decisión de envs aplica solo a credenciales; los archivos de backup no cambian de formato. |

## 3. Diseño de variables de entorno

Mismo patrón que ya existe (`APPWRITE_ENDPOINT`, `BACKUP_OUTPUT_DIR`…): agrupado, numerado y validado con Zod al arrancar.

```bash
# ── Proyecto 1 ─────────────────────────
PROJECT_01_NAME=neofit
PROJECT_01_ENDPOINT=https://backen.tecnovacenter.com/v1
PROJECT_01_ID=6a1ed3b5000a02fc2cfc
PROJECT_01_API_KEY=opo65...

# ── Proyecto 2 ─────────────────────────
PROJECT_02_NAME=otro-app
PROJECT_02_ENDPOINT=...
PROJECT_02_ID=...
PROJECT_02_API_KEY=...
# ...hasta PROJECT_24 (tope razonable; validación Zod estricta)

# ── Fuentes SQL ────────────────────────
SQL_01_NAME=neofit-mysql
SQL_01_TYPE=mysql            # mysql | postgres | sqlite
SQL_01_HOST=10.0.0.5
SQL_01_PORT=3306
SQL_01_USER=backup_user
SQL_01_PASSWORD=...
SQL_01_DATABASES=neofit      # opcional; vacío = todas (salvo las del sistema)

SQL_02_TYPE=postgres
SQL_02_HOST=...
SQL_02_PORT=5432
SQL_02_USER=...
SQL_02_PASSWORD=...
SQL_02_DATABASES=appdb

SQL_03_TYPE=sqlite
SQL_03_PATH=/data/dbs/mi.sqlite   # archivo dentro del volumen montado
```

**Retrocompatibilidad:** `APPWRITE_ENDPOINT` / `APPWRITE_PROJECT_ID` / `APPWRITE_API_KEY` siguen funcionando como "proyecto default". Sin `PROJECT_NN` ni `SQL_NN`, la app se comporta exactamente igual que hoy.

## 4. Seguridad

- **Redacción pino extendida**: `*_API_KEY`, `*_PASSWORD` y afines nunca se loguean (solo `apiKeyLength`-style y NAME/host). Hay tests que verifican que ningún log contiene secretos.
- **La UI nunca devuelve secretos**: los paneles de Proyectos y SQL son de **solo lectura** (listar, probar conexión, usar). Cambiar una credencial = editar env + redeploy (tradeoff aceptado: control sobre comodidad).
- Las rutas nuevas heredan el patrón completo de las 8 actuales: **sesión + CSRF (`timingSafeEqual`) + rate limit + logs de rechazo** (`logApiRejection`).
- El import SQL valida con **Zod** antes de tocar la BD destino (el backup es entrada no confiable, mismo criterio que el validador de backups Appwrite).
- SQLite: nunca se lee el archivo vivo — snapshot con `VACUUM INTO` a un temporal y se lee la copia (evita locks/WAL corruptos).

## 5. Fases

Cada fase cierra con `npm run check` (lint + typecheck + tests) y `npm run build` verdes, y se deploya a producción antes de empezar la siguiente.

### Fase 1 — "Los Álamos": multi-proyecto Appwrite (export manual)
*El sitio donde se diseñó todo. Acá se diseña el esqueleto multi-proyecto.*

**Alcance:**
- Parser de envs numeradas `PROJECT_NN_*` → registro en memoria (Zod, orden numérico, tope 24, grupos incompletos = error de config con mensaje claro).
- `GET /api/projects`: lista (name, endpoint, projectId — sin keys).
- `POST /api/projects/test`: prueba conexión contra Appwrite; devuelve ok/fallo sin exponer la key.
- `POST /api/export/batch`: acepta `projectIds[]`; crea un job padre + un job hijo por proyecto; orquesta con **concurrencia 2** (env `EXPORT_CONCURRENCY`, máx 4) para no reventar rate limits de Appwrite. Cada proyecto genera su propio backup (el `backupId` ya incluye el `projectId`).
- UI: panel nuevo **"Proyectos"** (lista + probar conexión + checkboxes) y multi-selección en el panel de export. Botón "Backup de los N".

**Criterios de aceptación:**
- [ ] Con 2+ `PROJECT_NN` configuradas, el batch genera N backups independientes, todos `status: complete`.
- [ ] Sin `PROJECT_NN`, el export manual de hoy funciona idéntico (proyecto default por env).
- [ ] Ningún log ni respuesta de API contiene keys (test de redacción).
- [ ] Rutas nuevas pasan sesión+CSRF+rate limit (test de rechazo 401/403/429).

### Fase 2 — "Oak Ridge": cron multi-proyecto
*La producción en escala: programar los backups de todos los proyectos.*

**Alcance:**
- `scheduleSchema` gana `projectIds[]` **opcional** (vacío = default de siempre → el schedule "neofit diario" no se toca).
- El runner ejecuta los N exports **secuenciales** por tick (evita picos contra Appwrite), con historial por proyecto dentro del schedule.
- UI: el form de schedule permite elegir varios proyectos; la card muestra estado por proyecto.

**Criterios de aceptación:**
- [ ] Un schedule con 3 `projectIds` dispara 3 exports secuenciales y el historial muestra los 3 resultados.
- [ ] Schedules existentes (sin `projectIds`) siguen funcionando sin migración.
- [ ] El watcher multi-instancia (engine-state.json) sigue reportando correcto con schedules multi-proyecto.

### Fase 3 — "Hanford": SQL export + restore (3 motores)
*El material peligroso: tocar producción de verdad (las BDs) requiere máximo cuidado.*

**Alcance:**
- Parser `SQL_NN_*` (mismo patrón que proyectos).
- **Interfaz común `SqlExporter`** con 3 implementaciones:
  - *MySQL/MariaDB* (`mysql2`): esquema vía `SHOW CREATE TABLE`; filas en **streaming** → `sql/<db>/<tabla>.ndjson`.
  - *PostgreSQL* (`pg`): esquema vía `information_schema`/`pg_get_*`; filas con **cursores** server-side.
  - *SQLite* (`node:sqlite`, nativo de Node 22; fallback `better-sqlite3` si la versión lo exigiera): snapshot `VACUUM INTO` → lectura de la copia.
  - Todos escriben con el **BackupWriter actual** (NDJSON + checksums + manifest). El manifest gana un campo opcional `kind: "appwrite" | "sql"` (ausente = appwrite → retrocompatible, mismo patrón que `finishedAt`).
- **`sql-importer` (restore)**: crea BD/tablas si faltan; inserta por lotes; política de conflicto **skip** (default) o **replace**; validación Zod previa. Destino: cualquier fuente registrada.
- UI: panel **"Bases de datos SQL"** (fuentes registradas, ejecutar backup, restaurar con confirmación + elección de política de conflicto).
- Orden interno de implementación: **MySQL → PostgreSQL → SQLite** (SQLite cierra el esqueleto común y es el más barato de testear de punta a punta).

**Criterios de aceptación:**
- [ ] Export de una BD MySQL real (tabla grande incluida) completa con checksums válidos y memoria acotada (streaming).
- [ ] Round-trip real de ida y vuelta con SQLite en tests (archivo temporal, cero mocks).
- [ ] Restore con política skip no duplica ni pisa datos existentes; replace sí (cubierto por tests).
- [ ] El validador rechaza un backup SQL corrupto antes de tocar el destino (fail-closed, como el de Appwrite).

### Fase 4 — "Trinity": cron SQL
*La prueba de fuego: el primer disparo programado completo.*

**Alcance:**
- Tipo de schedule `sql` con la fuente seleccionada; reusa engine/watcher/health multi-instancia ya construido.
- UI: creación de schedules SQL desde el panel de schedules.

**Criterios de aceptación:**
- [ ] Un cron SQL dispara, exporta y registra historial sin intervención.
- [ ] El health (`/api/health`) reporta los crons SQL activos correctamente (misma lógica de engine-state).

## 6. Riesgos y mitigaciones

| Riesgo | Mitigación |
|---|---|
| Rate limits de Appwrite con 5–6 proyectos | Concurrencia 2 en batch; cron **secuencial** por tick |
| Tablas MySQL gigantes en memoria | Streaming tabla por tabla (`mysql2` streams); checksums y progreso por tabla |
| Dialectos distintos (MySQL vs Postgres) | Interfaz común `SqlExporter`; cada dialecto aislado y testeable por separado |
| SQLite con archivo vivo (locks/WAL) | Snapshot `VACUUM INTO`; nunca leer el archivo en uso |
| Restore pisando datos de producción | Política **skip** por defecto + confirmación en UI + validación previa fail-closed |
| Secretos filtrados en logs/respuestas | Redacción pino extendida + tests que lo verifican + UI de solo lectura |
| Regresión del flujo actual (un proyecto) | Retrocompatibilidad por diseño (proyecto default por env); tests de regresión en cada fase |

## 7. Fuera de alcance (por ahora)

- Cifrado de backups en disco (los archivos quedan como hoy).
- UI de edición de credenciales (todo por env + redeploy, decisión deliberada).
- Sincronización/replicación continua (es backup programado, no streaming).
- Motores adicionales (MongoDB, Redis, etc.): la interfaz `SqlExporter`/`BackupKind` deja la puerta abierta.

## 8. Puerta de calidad (cada fase, sin excepción)

```bash
npm run check   # lint + typecheck + tests — los 3 en verde
npm run build   # build de producción exitoso
```

Commits en español, autoría consistente, push a la rama de la fase. Nada se considera terminado sin deploy verificado en producción y logs limpios (el mismo criterio que salvó este proyecto en diciembre: **si no se puede ver en la consola, no está funcionando**).

---

*TRINITY no se refiere a la destrucción. Se refiere a la primera cosa que se probó de verdad, antes de saber si funcionaría. La diferencia es que nosotros tenemos rollback: los backups siguen siendo los mismos archivos NDJSON de siempre, en la misma carpeta, con los mismos checksums. Solo que ahora hay más de uno, y algunos son de bases de datos.*
