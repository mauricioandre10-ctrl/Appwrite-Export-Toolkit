/**
 * Módulos disponibles para exportar/importar en un backup.
 * `sql` (TRINITY Fase 3) identifica los backups de bases de datos SQL; el
 * resto corresponden al backup de Appwrite.
 */
export type BackupModule = "project" | "auth" | "databases" | "storage" | "sql";

/**
 * Conteo de recursos exportados por tipo.
 * Cada campo representa la cantidad de elementos exportados de esa categoría.
 */
export type BackupCounts = {
  users?: number;
  teams?: number;
  memberships?: number;
  databases?: number;
  collections?: number;
  documents?: number;
  buckets?: number;
  files?: number;
  functions?: number;
  providers?: number;
  topics?: number;
  messages?: number;
  /** TRINITY Fase 3 (backups SQL): cantidad de tablas exportadas. */
  tables?: number;
  /** TRINITY Fase 3 (backups SQL): cantidad total de filas exportadas. */
  rows?: number;
};

/**
 * Tipo de backup que describe un manifest (TRINITY Fase 3).
 * `appwrite` es el histórico; `sql` corresponde a los backups de bases de
 * datos SQL. Campo OPCIONAL y aditivo: ausente = "appwrite" (retrocompatible,
 * mismo patrón que `finishedAt`).
 */
export type BackupKind = "appwrite" | "sql";

/**
 * Manifiesto que describe un backup completo (Appwrite o SQL).
 * Contiene metadatos del export, conteos de recursos, orden de restauración y checksums de integridad.
 */
export type BackupManifest = {
  /** Versión del formato de export. */
  formatVersion: string;
  /** Timestamp ISO 8601 de cuándo se inició el export. */
  exportedAt: string;
  /** Timestamp ISO 8601 de cuándo terminó el export (justo antes de persistir el manifest). */
  finishedAt?: string;
  /** Versión de Appwrite de origen (si se pudo determinar). */
  appwriteVersion?: string;
  /**
   * Tipo de backup (TRINITY Fase 3). Ausente en backups creados antes de la
   * Fase 3; los consumidores deben tratarlo como opcional ("appwrite" si falta).
   */
  kind?: BackupKind;
  /** Endpoint del servidor Appwrite del que se exportó (o `mysql://host:port`, `postgres://host:port`, `sqlite:<path>` en backups SQL). */
  endpoint: string;
  /** ID del proyecto de Appwrite exportado (o id de la fuente SQL en backups kind=sql). */
  projectId: string;
  /**
   * Nombre legible del proyecto de Appwrite exportado (resuelto vía el registro
   * de proyectos). Campo opcional y aditivo: ausente en backups creados antes
   * de la Fase 1.5 TRINITY; los consumidores deben tratarlo como opcional.
   */
  projectName?: string;
  /** Módulos que fueron exportados en este backup. */
  modules: BackupModule[];
  /** Conteo de recursos exportados por tipo. */
  counts: BackupCounts;
  /** Orden recomendado para restaurar los módulos durante el import. */
  restoreOrder: BackupModule[];
  /** Advertencias encontradas durante el proceso de export. */
  warnings: string[];
  /** Checksums SHA-256 de los archivos exportados, indexados por nombre. */
  checksums: Record<string, string>;
  /** Estado de cada módulo exportado (completo, parcial o fallido). */
  moduleStatus?: Record<string, "complete" | "partial" | "failed">;
};
