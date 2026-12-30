import type { BackupKind, BackupManifest } from "../types/backup";

/**
 * Crea un manifiesto inicial vacío con los metadatos básicos del backup.
 *
 * Inicializa los campos con valores por defecto:
 * - `modules`: array vacío (se llena durante el export de cada módulo).
 * - `counts`: objeto vacío (se puebla con el conteo de recursos por tipo).
 * - `restoreOrder`: `["auth", "databases", "storage"]` — orden recomendado por defecto;
 *   el orquestador lo sobrescribe con los módulos exportados realmente.
 * - `warnings`: array vacío (se acumulan advertencias durante el export).
 * - `checksums`: objeto vacío (se puebla con hashes SHA-256 de archivos exportados).
 * - `exportedAt`: timestamp ISO 8601 de la fecha/hora actual del servidor.
 *   `finishedAt` lo sella {@link finalizeManifest} justo antes de persistir.
 *
 * @param input - Datos del backup a exportar.
 * @param input.formatVersion - Versión del formato de export (ej: `"1.0.0"`).
 * @param input.endpoint - Endpoint del servidor Appwrite de origen.
 * @param input.projectId - ID del proyecto de Appwrite exportado.
 * @param input.appwriteVersion - Versión de Appwrite detectada en el servidor origen (opcional).
 * @param input.projectName - Nombre legible del proyecto (opcional; solo se incluye si viene).
 * @param input.kind - Tipo de backup (TRINITY Fase 3; opcional. Ausente = "appwrite"
 *   retrocompatible. Los backups SQL pasan `"sql"` y ajustan modules/restoreOrder
 *   después de crear el manifest).
 * @returns Objeto `BackupManifest` con los metadatos inicializados y listo para poblar.
 */
export function createInitialManifest(input: {
  formatVersion: string;
  endpoint: string;
  projectId: string;
  appwriteVersion?: string;
  projectName?: string;
  kind?: BackupKind;
}): BackupManifest {
  const manifest: BackupManifest = {
    formatVersion: input.formatVersion,
    exportedAt: new Date().toISOString(),
    endpoint: input.endpoint,
    projectId: input.projectId,
    modules: [],
    counts: {},
    restoreOrder: ["auth", "databases", "storage"],
    warnings: [],
    checksums: {},
  };

  if (input.appwriteVersion !== undefined) {
    manifest.appwriteVersion = input.appwriteVersion;
  }

  if (input.projectName !== undefined) {
    manifest.projectName = input.projectName;
  }

  if (input.kind !== undefined) {
    manifest.kind = input.kind;
  }

  return manifest;
}

/**
 * Sella un manifest como terminado: escribe `finishedAt` con el timestamp actual.
 *
 * Debe invocarse justo antes de persistir `manifest.json` (después de calcular
 * checksums). La retención ordena los backups por `finishedAt ?? exportedAt`, de
 * modo que un export largo no parezca más antiguo de lo que es y no sea podado
 * por error en favor de otro más nuevo.
 *
 * @param manifest - Manifest a sellar (se muta y se retorna para encadenar).
 * @returns El mismo manifest con `finishedAt` establecido.
 */
export function finalizeManifest(manifest: BackupManifest): BackupManifest {
  manifest.finishedAt = new Date().toISOString();
  return manifest;
}
