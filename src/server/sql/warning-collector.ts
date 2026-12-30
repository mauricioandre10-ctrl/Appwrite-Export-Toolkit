/**
 * Recolector de warnings del export SQL con truncado (TRINITY Fase 3).
 *
 * Mismo patrón que MAX_DOWNLOAD_WARNINGS del storage exporter: se persisten
 * hasta {@link MAX_SQL_WARNINGS} warnings individuales; las restantes se
 * agregan en un único warning con contador. Evita que una tabla gigante con
 * errores parciales infle el manifest sin límite.
 */

/** Máximo de warnings individuales persistidos; el resto se agrega en un contador. */
export const MAX_SQL_WARNINGS = 50;

export class SqlWarningCollector {
  private recorded = 0;
  private suppressed = 0;

  readonly warnings: string[] = [];

  /** Registra un warning (o lo cuenta como suprimido si ya se alcanzó el tope). */
  add(message: string): void {
    if (this.recorded < MAX_SQL_WARNINGS) {
      this.recorded += 1;
      this.warnings.push(message);
      return;
    }
    this.suppressed += 1;
  }

  /**
   * Agrega el warning final de supresión (si hubo warnings truncados).
   * Debe invocarse una sola vez, al final del export.
   */
  finalize(): void {
    if (this.suppressed > 0) {
      this.warnings.push(
        `Se omitieron ${this.suppressed} warnings individuales del export SQL (límite de ${MAX_SQL_WARNINGS}).`,
      );
    }
  }
}