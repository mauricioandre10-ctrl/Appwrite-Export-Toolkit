/**
 * Tests para buildDownloadFilename — nombre amable de descarga (Fase 1.5):
 * formato `{proyecto}_{YYYY-MM-DD_HH-mm}.tar.gz`, sanitización del nombre,
 * fallbacks de fecha (exportedAt → timestamp del backupId → sólo nombre) y
 * fallback histórico `{backupId}.tar.gz` cuando no hay nombre utilizable.
 */
import { describe, expect, it } from "vitest";

import { buildDownloadFilename } from "./download-name";

describe("buildDownloadFilename", () => {
  it("arma el nombre amable con fecha del export", () => {
    const filename = buildDownloadFilename({
      projectName: "neofit",
      exportedAt: "2026-01-02T03:04:05.000Z",
      backupId: "2026-01-02T03-04-05Z_all_neofit_ab12",
    });

    expect(filename).toBe("neofit_2026-01-02_03-04.tar.gz");
  });

  it("sanitiza caracteres raros, espacios y acentos", () => {
    const filename = buildDownloadFilename({
      projectName: "Mi Proyecto ¡HOLA! 2026",
      exportedAt: "2026-06-07T08:09:10.000Z",
      backupId: "bkp_x",
    });

    expect(filename).toBe("mi-proyecto-hola-2026_2026-06-07_08-09.tar.gz");
  });

  it("colapsa guiones repetidos y los quita del inicio y del final", () => {
    const filename = buildDownloadFilename({
      projectName: "--neo--fit--",
      exportedAt: "2026-01-02T03:04:05.000Z",
      backupId: "bkp_x",
    });

    expect(filename).toBe("neo-fit_2026-01-02_03-04.tar.gz");
  });

  it("limita el nombre a 60 caracteres sin guión final colgante", () => {
    const filename = buildDownloadFilename({
      projectName: `${"a".repeat(58)}-bc-def`,
      exportedAt: "2026-01-02T03:04:05.000Z",
      backupId: "bkp_x",
    });

    const namePart = filename.replace(/_2026-01-02_03-04\.tar\.gz$/, "");
    expect(namePart.length).toBeLessThanOrEqual(60);
    expect(namePart.endsWith("-")).toBe(false);
  });

  it("con fecha inválida y backupId sin timestamp usa sólo el nombre sanitizado", () => {
    const filename = buildDownloadFilename({
      projectName: "neofit",
      exportedAt: "no-es-una-fecha",
      backupId: "bkp_manual",
    });

    expect(filename).toBe("neofit.tar.gz");
  });

  it("sin exportedAt usa el timestamp embebido en el backupId", () => {
    const filename = buildDownloadFilename({
      projectName: "neofit",
      backupId: "2026-03-04T05-06-07Z_auth_neofit_ab12",
    });

    expect(filename).toBe("neofit_2026-03-04_05-06.tar.gz");
  });

  it("sin nombre cae al fallback histórico {backupId}.tar.gz", () => {
    const backupId = "2026-01-02T03-04-05Z_all_neofit_ab12";

    expect(buildDownloadFilename({ backupId })).toBe(`${backupId}.tar.gz`);
    expect(buildDownloadFilename({ projectName: null, exportedAt: "2026-01-02T03:04:05.000Z", backupId })).toBe(`${backupId}.tar.gz`);
  });

  it("un nombre que sanitiza a vacío cae al fallback {backupId}.tar.gz", () => {
    const backupId = "2026-01-02T03-04-05Z_all_neofit_ab12";

    expect(buildDownloadFilename({ projectName: "   ", exportedAt: "2026-01-02T03:04:05.000Z", backupId })).toBe(`${backupId}.tar.gz`);
    expect(buildDownloadFilename({ projectName: "!!!", exportedAt: "2026-01-02T03:04:05.000Z", backupId })).toBe(`${backupId}.tar.gz`);
  });

  it("conserva puntos, guiones bajos y guiones del nombre original", () => {
    const filename = buildDownloadFilename({
      projectName: "proyecto.v2_final-rc",
      exportedAt: "2026-01-02T03:04:05.000Z",
      backupId: "bkp_x",
    });

    expect(filename).toBe("proyecto.v2_final-rc_2026-01-02_03-04.tar.gz");
  });
});
