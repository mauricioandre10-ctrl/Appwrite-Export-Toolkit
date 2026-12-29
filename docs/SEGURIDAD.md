# Modelo de Seguridad

> **Actualizado el 29/12/2026** tras la revisión integral (`REVISION-2026-12-29.md`) y las
> correcciones de la rama `29-12-2026`. Refleja el código real vigente.

## Gestión de sesiones

El token de sesión es un valor **opaco aleatorio**: `crypto.randomBytes(32)` en base64url
(43 caracteres). **No se deriva de las credenciales** — conocer la fórmula de antes
(`SHA-256(user:password)`) no permite computar sesiones.

```typescript
// src/server/auth/session-store.ts
const token = randomBytes(32).toString("base64url");
sessions.set(token, { user, expiresAt: Date.now() + ttlMs, ttlMs });
```

- **Store en memoria** (Map token → {user, expiresAt}), tope 10.000 con evicción.
- **Expiración deslizante de 8 h**: cada validación exitosa renueva el TTL.
- **Revocación real en logout**: `destroySession` elimina la entrada; el token deja de ser
  válido en cualquier cliente.
- **Reiniciar el proceso invalida todas las sesiones** (el usuario vuelve a iniciar
  sesión). Aceptable para el despliegue de una sola réplica (Dokploy); si se escala a
  varias réplicas, el store debe compartirse (p. ej. Redis) o persistirse.
- La cookie se emite con `httpOnly`, `sameSite: "lax"`, `secure` en producción (o
  `COOKIE_SECURE=1`) y `maxAge` 8 h (`page.tsx` loginAction).
- `isValidSessionToken` compara con `timingSafeEqual` vía el store; el login compara
  usuario y password con `safeEqual` (SHA-256 de ambos + `timingSafeEqual`).

## Protección contra fuerza bruta

- **Login**: 5 intentos fallidos por IP bloquean 15 minutos (`rate-limit.ts`).
- **La IP se toma de la ÚLTIMA entrada de `X-Forwarded-For`** (el hop que añade el proxy
  confiable), no de la primera — un cliente no puede spoofear el bucket enviando XFF
  propio. Con Traefik (Dokploy) se recomienda además:
  `--providers.docker.forwardedHeaders.trustedIPs=<rango-del-proxy>` para que el proxy
  sobreescriba/valide XFF en vez de añadirlo.
- Los mapas de rate limiting tienen **tope (~10k) con evicción** (expiradas primero, luego
  LRU) — sin crecimiento indefinido de memoria.
- **Endpoints sensibles** (export, import, schedules POST/PATCH/DELETE, run, download):
  rate limiting por sesión de 10 requests/minuto.
- El limiter es in-memory: se reinicia con el proceso. Suficiente para 1 réplica; con
  varias instancias haría falta un store compartido.

## Protección CSRF

Enfoque **stateless**: token `timestamp:HMAC-SHA256(sessionToken:timestamp)` firmado con
`APP_CSRF_SECRET` (**obligatorio, sin fallback débil** — lanza al arrancar sin él).

- Expiración: 1 hora.
- Ligado al token de sesión actual (un token CSRF no sirve para otra sesión).
- Comparación con `timingSafeEqual` + chequeo de longitud.
- Transporte: form (`csrf_token`), JSON body o header `x-csrf-token`; el token viaja al
  cliente en un `<meta name="csrf-token">`.
- Todos los mutadores (POST/PATCH/DELETE de API y server actions) lo validan. El login no
  lo requiere (primera submission).

## Path traversal y filesystem

Defensa en profundidad con `path.resolve` + chequeo de prefijo **con separador**
(`${root}${path.sep}`) en todos los puntos:

| Superficie | Validación |
|------------|------------|
| `backupId` (download/delete/validate/import) | `isSafeBackupId` (regex `^[A-Za-z0-9._-]+$`, rechaza `.`/`..`) + prefijo con separador en `resolveManagedBackupPath` |
| Rutas del export (`BackupWriter.resolvePath`, `resolveBackupRoot`) | Prefijo con separador + IDs de Appwrite (bucket/file/database/collection) validados con regex antes de interpolarse |
| `jobId` (routes de jobs) | Regex `^(export\|import)_[A-Za-z0-9_.:-]+$` antes de tocar disco |
| Blobs del import | Prefijo con separador + `lstat`/`realpath` **rechazan symlinks** + regex en bucket/file IDs + límite de tamaño (`IMPORT_MAX_BLOB_BYTES`, default 100 MB) |
| `blobPath` del validador | Contenido dentro del root; symlinks en cualquier ruta del backup = error |

## Import: validación previa obligatoria

`importBackup` ejecuta `validateBackup` **antes** de cualquier llamada a Appwrite y aborta
con `validationErrors` si el backup no pasa:

- Checksums **bidireccionales** disco↔manifest (`checksums: {}` es error).
- NDJSON inválido = error por archivo (con número de línea).
- Counts del manifest vs conteo real en disco.
- `moduleStatus.failed` = error.

El directorio del backup se trata como **input no confiable** (quien controla el volumen
controla el backup): nada de lo leído se usa en rutas, shell ni Appwrite sin validar
(Zod en estructuras, regex en IDs, contención de paths). Los mappings de IDs y las
contraseñas temporales del import se guardan **fuera** del directorio del backup.

## Headers de seguridad

Configurados en `next.config.ts` y aplicados a todas las rutas (`/(.*)`):

```text
X-Frame-Options: DENY
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
X-XSS-Protection: 1; mode=block
Strict-Transport-Security: max-age=63072000; includeSubDomains; preload
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Resource-Policy: same-origin
Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline';
  style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self';
  connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self';
  upgrade-insecure-requests
```

> `script-src 'unsafe-inline'` es la excepción conocida (los inline scripts de Next.js).
> Endurecerlo con nonces requiere `proxy.ts` (en Next 16 la convención de middleware se
> llama **proxy**) y quedó diferido a una iteración dedicada.

## Sanitización de errores

`sanitizeErrorMessage` (page.tsx) reemplaza por un mensaje genérico cualquier error que
contenga `/`, `\`, `ENOENT` o `EACCES` antes de reflejarlo en la UI; se trunca a 80 chars.
Las API routes devuelven errores estáticos (p. ej. `"Invalid module"`, `"Backup not
found"`) sin reflejar input del cliente ni internals.

## Redacción de datos sensibles

- **Logs pino** (global y de config): `redact` con `remove: true` sobre
  `APPWRITE_API_KEY` y `APPWRITE_TARGET_API_KEY` (raíz y un nivel de anidamiento).
- **Export de auth**: `omitSensitiveFields` redacta password/hash/credentials/token/secret/
  apiKey/privateKey/certificate/etc. con match case-insensitive y normalizado (`api_key` ≡
  `apiKey` ≡ `API-KEY`).
- **Warnings del manifest**: los fallos de descarga se truncan a 50 + contador agregado; no
  se persiste el body crudo de errores HTTP.

## Comparaciones timing-safe

| Uso | Archivo | Método |
|-----|---------|--------|
| Login (usuario/password) | `page.tsx` | `safeEqual` (SHA-256 + `timingSafeEqual`) |
| Token de sesión | `session.ts` / `session-store.ts` | existencia + expiración en store; comparación timing-safe |
| Token CSRF | `csrf.ts` | `timingSafeEqual` + chequeo de longitud |
| Liberación de lock de schedules | `lock.ts` | `timingSafeEqual` del token del lock |

Nunca se usa `===`/`==` para comparar secretos.

## Variables sensibles

Nunca deben commitearse: `APPWRITE_API_KEY`, `APPWRITE_TARGET_API_KEY`,
`APP_LOGIN_PASSWORD`, `APP_CSRF_SECRET`. El `.env` está en `.gitignore` (`.env*`, salvo
`.env.example` con placeholders). Verificado el 29/12/2026: cero secretos en el historial
de git.

## Dependencias

Política: `npm audit` contra el lockfile commiteado antes de cada release; **nunca**
`npm audit fix --force` (puede cruzar rangos declarados). Estado del 29/12/2026 tras la
ola de dependencias: **0 vulnerabilidades** (next 16.5.3, zod 4.6.7, tar 8.2.3,
vitest 4.1.12).

## Despliegue

- El volumen `/data` debe tratarse como sensible: contiene exports con datos de usuarios,
  documentos y archivos, además de `id-mappings/` y `.temp-passwords/` (pequeños y
  sensibles — borrar las contraseñas temporales tras entregarlas).
- En `NODE_ENV=production` no hay fallback silencioso a `os.tmpdir()` para jobs/schedules:
  un directorio no utilizable lanza error claro en vez de degradar en silencio.
- `GET /api/health` (único endpoint público) expone `{ ok, timestamp, scheduler: { registered, total } }`
  — útil para monitorizar que el programador de backups vive.
- Apagado ordenado: SIGTERM/SIGINT drenan los ticks en vuelo (tope 30 s) antes de exit.