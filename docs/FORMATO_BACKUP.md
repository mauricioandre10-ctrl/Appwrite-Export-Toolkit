# Formato de Backup

> **Actualizado el 29/12/2026** tras la revisión integral (`REVISION-2026-12-29.md`).
> Esta versión describe el formato **real** generado por el toolkit y consumido por su
> importador y validador. La versión anterior de este documento describía una estructura
> que nunca existió en el código.

## Estructura de directorios

```text
<BACKUP_OUTPUT_DIR>/<backupId>/
+-- manifest.json              # descriptor principal (incluye TODOS los checksums)
+-- project.json               # metadatos del origen (endpoint, projectId, backupId, versión)
+-- logs/
|   +-- export.log             # log JSONL del export (cubierto por checksums)
+-- auth/
|   +-- users.ndjson           # un usuario por línea (passwords/hashes redactados)
|   +-- teams.ndjson           # un team por línea
|   +-- memberships.ndjson     # {teamId, ...membresía} por línea
|   +-- targets.ndjson         # push targets ({userId, ...}); NO se importan (datos de dispositivo)
|   +-- meta.json              # contadores y warnings del módulo
+-- databases/
|   +-- schema.json            # databases + colecciones + atributos + índices
|   +-- meta.json
|   +-- db_<databaseId>/
|       +-- collection_<collectionId>.ndjson   # un documento por línea
+-- storage/
    +-- buckets.json           # metadata de buckets
    +-- meta.json              # contadores (buckets, files, downloadedFiles, failedDownloads) y warnings
    +-- bucket_<bucketId>/
        +-- files.ndjson       # un archivo por línea (incluye blobPath, blobSha256, blobBytes, downloadError)
        +-- blobs/
            +-- <fileId><ext>  # ext derivada del MIME type (.png, .jpg, .webp, …)
```

### Identificador de backup (`backupId`)

Formato: `{timestamp ISO 8601 con ":" reemplazadas por "-"}_{modulo}_{projectId}_{entropía}`

```text
2026-12-29T00-55-15Z_all_<projectId>_3f9a1b2c
```

La sufijo de entropía (contador base36 de 2 caracteres + 4 hex aleatorios) evita colisiones
entre exports concurrentes (mismo segundo, mismo proyecto y módulo). Los IDs viejos (sin
sufijo) siguen siendo válidos y listables: el catálogo no parsea el ID, solo lo usa como
nombre de directorio validado (`^[A-Za-z0-9._-]+$`, rechazando `.` y `..`).

## manifest.json

Campos reales (ver `src/server/types/backup.ts`):

| Campo | Tipo | Descripción |
|-------|------|-------------|
| `formatVersion` | string | Versión del formato (`"1.0.0"`, de `BACKUP_FORMAT_VERSION`) |
| `exportedAt` | string ISO 8601 | Inicio del export |
| `finishedAt` | string ISO 8601 | Sellado justo antes de persistir (la retención ordena por `finishedAt ?? exportedAt`) |
| `endpoint` | string | Endpoint Appwrite de origen |
| `projectId` | string | ID del proyecto exportado |
| `appwriteVersion` | string (opcional) | Versión detectada del servidor |
| `modules` | string[] | `"project"` + módulos exportados |
| `restoreOrder` | string[] | Los módulos exportados realmente (no hardcodeado) |
| `counts` | object | Recursos exportados por tipo (users, databases, collections, documents, buckets, files, …) |
| `warnings` | string[] | Advertencias; los fallos de descarga de storage se truncan a 50 + contador agregado |
| `checksums` | object | SHA-256 de **todos** los archivos del backup **excepto** `manifest.json` |
| `moduleStatus` | object | `complete` \| `partial` \| `failed` por módulo |

> **No existe** un archivo `checksums.sha256` suelto: los checksums viven dentro de
> `manifest.json`. El export calcula checksums de todo el disco (blobs incluidos) **antes**
> de escribir el manifest, y el manifest se excluye a sí mismo.

### Estado global del export

El resumen devuelto por `exportBackup` (y mostrado por el CLI) incluye
`status: "complete" | "partial" | "failed"`:

- `failed`: algún módulo falló → el CLI sale con código 1, el job se marca con error y el
  schedule registra el run como fallido.
- `partial`: algún módulo terminó con fallos parciales (p. ej. downloads de storage).
- `complete`: todo OK.

Un backup con módulos `failed` **no se poda automáticamente** por la retención (no cuenta
hacia el límite y se conserva como evidencia); se elimina manualmente con
`npm run cli -- delete <backupId> --confirm` o desde la UI.

## Formatos de archivo

### NDJSON (Newline Delimited JSON)

Un JSON válido por línea. Usado para volumes grandes (usuarios, documentos, archivos):

```text
{"$id":"user1","name":"Ana","email":"ana@ejemplo.com","status":"confirmed", …}
{"$id":"user2","name":"Luis","email":"luis@ejemplo.com","status":"enabled", …}
```

En `storage/*/files.ndjson` cada línea añade campos del export: `blobPath`
(ruta relativa del blob dentro del backup), `blobSha256`, `blobBytes` y `downloadError`
(`null` si la descarga fue correcta).

### JSON

- `manifest.json`, `project.json`, `buckets.json`, `schema.json`, `meta.json` — archivos
  pequeños leídos completos.
- Escrituras atómicas (`*.tmp` + `rename`) para `manifest.json` y jobs.

### meta.json (por módulo)

```json
{
  "exportedAt": "2026-12-29T00:55:43.279Z",
  "counts": { "buckets": 3, "files": 1357, "downloadedFiles": 1357, "failedDownloads": 0 },
  "warnings": ["…"]
}
```

## Qué NO vive dentro del backup

Desde las correcciones del 29/12/2026, el directorio del backup es **inmutable** tras el
export:

- **Mappings de IDs de importación**: ya NO se escribe `import-id-mappings.json` dentro del
  backup. Vive en `<BACKUP_OUTPUT_DIR>/id-mappings/<sha256(endpoint+projectId destino)>.json`
  (fuera del backup, keyeado por destino, validado con Zod al cargar).
  ⚠️ Backups antiguos que aún contengan `import-id-mappings.json** fallarán la validación
  pre-import (`checksum.missing_entry`): borra ese archivo del backup o usa la opción
  explícita `skipValidation` del orquestador de import.
- **Contraseñas temporales de restore**: se generan aleatorias (~190 bits) y se guardan
  **una sola vez** en `<BACKUP_OUTPUT_DIR>/.temp-passwords/<importJobId>.json` (permisos
  `0600`). Entrégalas al operador y bórralas; nunca se derivan de IDs públicos.
- **Módulos `functions/` y `messaging/`**: no se exportan ni se importan (código muerto
  eliminado el 29/12/2026 por decisión del proyecto: solo se respaldan auth, databases y
  storage).

## Validación e integridad

`validateBackup` (CLI: `npm run cli -- validate <ruta>`) comprueba:

- Checksums **bidireccionales**: todo archivo del disco debe estar en `manifest.checksums`
  y viceversa (`checksums: {}` es error, no OK).
- NDJSON: líneas inválidas = error por archivo (con número de línea).
- `blobPath` contenido dentro del root (con separador) + regex en IDs de
  database/collection/bucket/file.
- Symlinks en cualquier ruta del backup = error.
- Counts del manifest vs conteo real en disco (counts ausentes = warning fuerte).
- `moduleStatus.failed` = error; `partial` = warning.

El **import siempre valida antes de restaurar** (aborta con `validationErrors` y cero
llamadas a Appwrite si el backup no pasa).

## Retención

`pruneRetainedBackups` (al finalizar cada export):

- Conserva las N copias más recientes (`BACKUP_MAX_RETENTION`, default 5; `0` desactiva),
  ordenadas por `finishedAt ?? exportedAt`.
- **Nunca borra el backup actual** (`keep`).
- **No cuenta** backups con módulos `failed` ni sin manifest válido hacia el límite.
- Barré directorios huérfanos (sin manifest, p. ej. exports muertos a mitad) con
  mtime > 24 h.
- Los fallos de borrado no abortan el export.

## Protección contra path traversal

- `backupId` validado con `isSafeBackupId` (regex estricta, rechaza `.`/`..`) +
  `path.resolve` + chequeo de prefijo **con separador** (`${root}${path.sep}`) en
  `resolveBackupRoot`, `BackupWriter.resolvePath` y `resolveManagedBackupPath`.
- IDs de Appwrite (bucket/file/database/collection) validados con regex antes de
  interpolarse en rutas (export e import).
- Import: `realpath`/`lstat` rechazan symlinks; `blobPath` contenido; límite de tamaño por
  blob (`IMPORT_MAX_BLOB_BYTES`, default 100 MB).