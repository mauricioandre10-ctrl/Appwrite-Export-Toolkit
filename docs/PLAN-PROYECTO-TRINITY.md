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

**`NAME` es obligatorio en cada grupo numerado:** todo `PROJECT_NN` y todo `SQL_NN` debe incluir su `NAME` (ej.: `neofit`, `migrapp`, `neo-mysql`). Es la **identidad visual** que se usa en toda la UI — chips de selección, progreso del batch, historial del cron, catálogo de import — porque elegir "proyecto 03" es incómodo y elegir "neofit" es obvio. Un grupo numerado incompleto (falta NAME, ENDPOINT, ID o KEY) es **error de config al arrancar** (fail-closed): un proyecto sin nombre no puede seleccionarse cómodamente, así que no existe.

## 4. Seguridad

- **Redacción pino extendida**: `*_API_KEY`, `*_PASSWORD` y afines nunca se loguean (solo `apiKeyLength`-style y NAME/host). Hay tests que verifican que ningún log contiene secretos.
- **La UI nunca devuelve secretos**: los paneles de Proyectos y SQL son de **solo lectura** (listar, probar conexión, usar). Cambiar una credencial = editar env + redeploy (tradeoff aceptado: control sobre comodidad).
- Las rutas nuevas heredan el patrón completo de las 8 actuales: **sesión + CSRF (`timingSafeEqual`) + rate limit + logs de rechazo** (`logApiRejection`).
- El import SQL valida con **Zod** antes de tocar la BD destino (el backup es entrada no confiable, mismo criterio que el validador de backups Appwrite).
- SQLite: nunca se lee el archivo vivo — snapshot con `VACUUM INTO` a un temporal y se lee la copia (evita locks/WAL corruptos).

## 5. Fases

Cada fase cierra con `npm run check` (lint + typecheck + tests) y `npm run build` verdes, y se deploya a producción antes de empezar la siguiente. **Toda fase incluye su UI** según la sección [9. Frontend](#9-frontend--trinity-ui); los criterios de aceptación de cada fase referencian los de UI de 9.9.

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

### Fase 1.5 — "Ajustes de campo": retención por proyecto + identidad legible
*Feedback de producción (2026-12-30, operador con 2 proyectos: neofit + migrapp). Dos dolores diarios que además son prerrequisito visual de la Fase 2.*

**Decisiones aprobadas por el operador:**
- Retención: `BACKUP_MAX_RETENTION` pasa a significar **N copias POR proyecto** (mismo N global; sin envs por proyecto).
- Nombre del proyecto default: env opcional **`APPWRITE_PROJECT_NAME`** (si falta → "Default (env)").

**Alcance:**
- `retention.ts`: agrupar elegibles por `projectId` (orden recencia intacto) y conservar N por grupo. Protecciones existentes sin cambios: `keep` (recién exportado), failed-excluido del cómpto, barrido de huérfanos >24h, límite 0 = sin poda de cantidad. Firma sin cambios.
- Manifest: campo **opcional `projectName`** (aditivo, patrón `finishedAt`): se escribe al export resolving vía registro (match endpoint+projectId) y se lee para backups viejos (resolución en catálogo). Validadores/shape: aceptan el campo opcional; manifests viejos siguen parseando.
- Registry: lee `APPWRITE_PROJECT_NAME` para el perfil default + `resolveProjectName(endpoint, projectId)`.
- Catálogo: `BackupSummary.projectName?` (manifest → registro → undefined; la UI decide el fallback).
- Descarga: `.tar.gz` con nombre amable `{proyecto}_{YYYY-MM-DD_HH-mm}.tar.gz` (sanitize ASCII, fallback al `{backupId}.tar.gz` actual). **El backupId en disco no cambia** (paths/validadores intactos).
- UI: pill del proyecto en card del último backup e historial (fallback: projectId truncado); **filtro por proyecto** con chips en el historial (oculto con ≤1 proyecto); aria-labels con nombre amable; copia de retención actualizada a "por proyecto".
- Tests: retención por proyecto (2 grupos, failed por grupo, keep cross-grupo, huérfanos, límite 0), nombre default por env, `resolveProjectName`, helper de filename.

**Criterios de aceptación:**
- [ ] Con 2 proyectos y límite N, cada proyecto conserva N copias: un export de neofit NUNCA borra backups de migrapp.
- [ ] Backups viejos (sin `projectName`) se muestran con nombre amable vía registro, o projectId truncado como último recurso.
- [ ] El `.tar.gz` baja como `neofit_2026-12-30_03-00.tar.gz` (o fallback si el nombre no resuelve).
- [ ] Caso de 1 proyecto: comportamiento IDÉNTICO al actual (mismo criterio que F1).

### Fase 2 — "Oak Ridge": cron multi-proyecto
*La producción en escala: programar los backups de todos los proyectos.*

**Caso que lo motiva (operador, 2026-12-30):** "neofit a las 3 de la mañana y migrapp a las 18" = dos schedules, cada uno con un solo proyecto en `projectIds`.

**Alcance:**
- Reutiliza el `project-picker` y la identidad (chips por nombre) de las Fases 1/1.5 — nada de selectores nuevos.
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

## 9. Frontend — TRINITY UI

El objetivo de UX es uno solo: **escoger cada proyecto cómodamente, por su nombre, sin salir del panel y con una sola mano en el celular.** Todo lo demás (batch, cron, import) se apoya en esa selección.

### 9.1 Navegación e arquitectura de la información

Hoy hay 3 tabs (Export · Schedules · Import). TRINITY los expande a 5, cada sección con su color de acento ya dentro del lenguaje visual actual:

| Tab | Color | Contenido |
|---|---|---|
| **Proyectos** | ámbar | Registro Appwrite de solo lectura + probar conexión |
| **Export** | esmeralda (hoy) | Selección de proyectos + módulos + progreso del batch |
| **Programados** | violeta (hoy) | Schedules Appwrite y SQL |
| **Import** | celeste (hoy) | Catálogo de backups + restore |
| **SQL** | cian (nuevo) | Fuentes SQL + backup/restore manual |

- **Desktop (`lg+`)**: la nav pill actual del AppBar alcanza para 5 tabs.
- **Mobile (`<lg`)**: barra de tabs con scroll horizontal (`overflow-x-auto`, scrollbar oculto), **sticky arriba** con `backdrop-blur` (estética existente) y `safe-area` para el notch.
- La selección de proyectos **viaja entre secciones**: lo que se tilda en Export se reutiliza como default en el form de schedule (evita re-elegir lo mismo dos veces).

### 9.2 Identidad de proyecto: el chip NAME

Cada proyecto/fuente SQL se representa siempre con el mismo componente: un **chip de identidad** = `NAME` + dot de estado (verde = última prueba ok, gris = nunca probada, rojo = falló). El chip es la pieza atómica de toda la UI: selección, progreso, historial, catálogo y tarjetas lo reutilizan. Nunca se muestra la key; como máximo `•••• (265 car.)` o el projectId truncado en monospace.

### 9.3 Escoger proyecto para el backup (panel Export)

Selección en **dos niveles dentro de una sola card**:

1. **Proyectos**: grilla de chips con checkbox (nombre grande, endpoint chico truncado, dot de estado) + acciones "Todos" / "Ninguno". Con un solo proyecto (default heredado) no hay selector: va automático, cero fricción para el caso de hoy.
2. **Módulos**: los botones existentes (all · auth · databases · storage).

- **Barra de acción**: desktop inline; **mobile sticky abajo** (`sticky bottom-0` + blur + safe-area): `⤓ Backupear 3 proyectos`.
- **Progreso del batch**: cabecera "2 de 6 completos" + **una fila por proyecto**: chip NAME → badge de estado (`en cola` · `corriendo` · `listo` · `falló`) → barra de progreso propia → duración. Filas colapsables; el estado `en cola` hace visible la protección de rate limit (concurrencia 2).
- Un proyecto que falla **no frena a los demás**: su fila queda roja con el motivo (del log de rechazo) y el batch termina con resumen "5 listos, 1 falló".

```
Wireframe mobile (Export, 390px):
┌────────────────────────────┐
│ ● TRINITY         [cerrar] │
│ ⟨Proyectos|Export|Prog|...⟩│ ← tabs sticky, scroll
│ ┌────────────────────────┐ │
│ │ Backupear              │ │
│ │ Proyectos (3/6) [Todos]│ │
│ │ [✓ neofit]  [✓ migrapp]│ │
│ │ [✓ api-2 ]  [ cms   ]  │ │
│ │ [ facturas] [ blog   ] │ │
│ │ Módulo: (todo)(auth)   │ │
│ │         (dbs)(storage) │ │
│ │ ─────────────────────  │ │
│ │ 2 de 6 completos       │ │
│ │ neofit  ██████░░ 62%   │ │
│ │ migrapp ● corriendo    │ │
│ │ api-2   ✓ listo 12.4s  │ │
│ │ cms     ⏳ en cola      │ │
│ └────────────────────────┘ │
│ ╔════════════════════════╗ │
│ ║  ⤓ Backupear 3 proyectos║ │ ← sticky bottom
│ ╚════════════════════════╝ │
└────────────────────────────┘
```

### 9.4 Programar cron protegiendo el rate limit

El form de schedule existente (`schedule-form-dialog`) se extiende, sin rehacerlo:

- **Tipo**: Appwrite | SQL (segmented control, 2 opciones).
- **Proyectos** (Appwrite): el mismo multi-select de chips de Export.
- **Espaciado entre proyectos (stagger)**: select `0s · 30s · 60s · 120s` (default **30s**) con helper en lenguaje claro: *"Los proyectos se respaldan uno por uno, con este intervalo entre cada uno, para no saturar Appwrite."*
- **Cron**: el input con preview humanizado que ya existe ("Todos los días a las 11:00, hora de Madrid").
- **Duración estimada**: "≈ N min, según la última ejecución" (calculada con los `durationMs` del historial).
- **Semáforo global**: si dos schedules disparan casi a la misma hora, comparten el tope de concurrencia 2 del backend; el panel muestra un aviso "Cola global: N exports activos" para que el operador entienda por qué algo está en cola.
- **429 de Appwrite**: retry automático con backoff; la fila muestra `reintentando (2/3)`.
- **Card con varios proyectos**: el historial se expande **por proyecto** (nombre + estado + fecha + duración), no un solo run global.

### 9.5 Escoger el backup a importar (panel Import)

Hoy es un `<select>` nativo con `backupId` crudos — se reemplaza por un **catálogo con filtros**:

- **Filtros**: chips por NAME de proyecto (scroll horizontal en mobile) + buscador de texto + orden (más recientes primero).
- **Cada backup es una card** (no una opción): chip del proyecto, fecha/humanizada ("hoy 13:55"), módulos incluidos, tamaño, badge de estado y checksum ✅/❌ (del validador existente).
- Al elegir → **sheet de detalle**: counts del manifest (usuarios · documentos · archivos), warnings, y botón "Restaurar".
- **Restore SQL**: destino = fuente registrada (default: la misma de origen) + política **skip/replace** (radio) + confirmación con el nombre del backup y la fuente en el texto ("Vas a restaurar *neofit 29-dic* en *neo-mysql*").
- Mobile: el detalle abre como **sheet completo a pantalla** (no modal centrado); en desktop puede ser modal.

### 9.6 Paneles Proyectos y SQL (solo lectura)

- Grilla de cards: **1 columna mobile · 2 en `md` · 3 en `xl`**.
- Card: NAME grande, endpoint chico truncado, projectId en monospace truncado, botón **Probar conexión** + badge (online / offline / nunca probada, con "hace X min").
- Nota visible en ambos paneles: *"Para cambiar credenciales, editá las variables de entorno y redeployá"* — el tradeoff elegido hecho interfaz, no sorpresa.
- El panel SQL agrega por fuente: "Backupear ahora" y "Ir a importar".

### 9.7 Reglas responsive (globales)

- **Mobile-first**: base = 1 columna; `sm:` (640px) = 2 columnas; `lg:` (1024px) = grid del dashboard como hoy. Referencia de prueba: **320px** (mínimo que ya se corrigió una vez en schedules) y **390px** (iPhone común).
- Touch targets ≥ 44px; chips con `flex-wrap` (patrón que ya existe desde c827b10).
- Modals desktop → **bottom sheets / pantallas completas** en mobile (form de schedule y detalle de import).
- Sticky: header de tabs arriba, barra de acción abajo; ambos con `backdrop-blur` y `safe-area-inset`.
- Sistema de diseño existente **sin cambios**: fondo `#071015`, cards `rounded-[1.75rem] border-white/10 bg-white/[0.06] backdrop-blur-xl`, acentos por sección.
- Scroll horizontal **solo** en la barra de tabs y los chips de filtro; nunca en el layout general.

### 9.8 Inventario de componentes

**Nuevos:**
- `project-picker.tsx` — grilla de chips + "Todos/Ninguno" (se reutiliza en Export y en el form de schedule).
- `batch-progress.tsx` — progreso padre + filas por proyecto.
- `identity-chip.tsx` — chip NAME + dot de estado (átomo compartido).
- `project-card.tsx` — card de registro (proyectos y fuentes SQL).
- `sql-panel.tsx` — panel completo de la sección SQL.
- `backup-catalog.tsx` — filtros + cards de backups (reemplaza el `<select>` del import).
- `tab-bar.tsx` — nav de 5 tabs con scroll mobile.
- `bottom-sheet.tsx` — sheet móvil reutilizable.

**Modificados:**
- `page.tsx` (1464 líneas): extraer secciones a componentes para no hincharlo más; sumar tabs nuevos.
- `export-panel.tsx` — project-picker + batch progress + sticky bar.
- `import-panel.tsx` — catálogo con filtros en lugar de select nativo.
- `schedule-form-dialog.tsx` — tipo Appwrite/SQL + proyectos + stagger + duración estimada.
- `schedule-card.tsx` — historial expandido por proyecto.

### 9.9 Criterios de aceptación de UI (por fase)

- **F1**: en 390px se pueden tildar 2+ proyectos por nombre sin scroll horizontal; el batch muestra fila por proyecto; la barra sticky es usable con un pulgar.
- **F2**: crear un schedule con 3 proyectos + stagger toma menos de 30 segundos; la card muestra historial por proyecto; el aviso "cola global" aparece si hay overlap.
- **F3**: el catálogo filtra por nombre de proyecto y busca por texto; el restore SQL pide política skip/replace + confirmación con nombres explícitos.
- **F4**: un cron SQL se crea y se ve disparándose en el panel; toda la UI nueva probada en 320px y 390px.

---

*TRINITY no se refiere a la destrucción. Se refiere a la primera cosa que se probó de verdad, antes de saber si funcionaría. La diferencia es que nosotros tenemos rollback: los backups siguen siendo los mismos archivos NDJSON de siempre, en la misma carpeta, con los mismos checksums. Solo que ahora hay más de uno, y algunos son de bases de datos.*
