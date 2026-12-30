/**
 * Tests del registry de proyectos (TRINITY Fase 1): parseo perezoso de las
 * envs PROJECT_NN_*, fail-closed ante grupos incompletos o fuera de rango
 * (01..24), orden ascendente por NN, retrocompatibilidad del proyecto
 * default por env legacy, y garantía de que listProjectSummaries() NUNCA
 * expone la apiKey.
 *
 * Patrón hermético del repo (ver progress-store.test.ts / scheduler-engine.test.ts):
 * se guardan y borran las envs involucradas, y cada caso importa un módulo
 * fresco con vi.resetModules() + _resetProjectsCache().
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Registry = typeof import("./registry");

const NUMBERED_ENV_KEYS = ["00", "01", "02", "03", "24", "25"].flatMap((nn) =>
  ["NAME", "ENDPOINT", "ID", "API_KEY"].map((field) => `PROJECT_${nn}_${field}`),
);
const LEGACY_ENV_KEYS = ["APPWRITE_ENDPOINT", "APPWRITE_PROJECT_ID", "APPWRITE_API_KEY", "APPWRITE_PROJECT_NAME"];
const ALL_ENV_KEYS = [...NUMBERED_ENV_KEYS, ...LEGACY_ENV_KEYS];

describe("projects/registry", () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ALL_ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    vi.resetModules();
  });

  /** Importa el módulo fresco (sin caché de proyectos). */
  async function freshRegistry(): Promise<Registry> {
    vi.resetModules();
    return await import("./registry");
  }

  function setProject(nn: string, name: string): void {
    process.env[`PROJECT_${nn}_NAME`] = name;
    process.env[`PROJECT_${nn}_ENDPOINT`] = `https://${nn}.example.com/v1`;
    process.env[`PROJECT_${nn}_ID`] = `pid-${nn}`;
    process.env[`PROJECT_${nn}_API_KEY`] = `key-${nn}-secret`;
  }

  function setLegacy(): void {
    process.env.APPWRITE_ENDPOINT = "https://legacy.example.com/v1";
    process.env.APPWRITE_PROJECT_ID = "legacy-pid";
    process.env.APPWRITE_API_KEY = "legacy-key-secret";
  }

  /** Captura el ProjectConfigError lanzado por fn (o lanza un fallo de test). */
  async function captureConfigError(registry: Registry, fn: () => unknown): Promise<InstanceType<Registry["ProjectConfigError"]>> {
    let caught: unknown;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(registry.ProjectConfigError);
    return caught as InstanceType<Registry["ProjectConfigError"]>;
  }

  describe("getProjects", () => {
    it("parses multiple valid groups in ascending NN order", async () => {
      // Se setean en orden deliberadamente no ascendente.
      setProject("02", "otro-app");
      setProject("24", "veinticuatro");
      setProject("01", "neofit");

      const registry = await freshRegistry();
      const projects = registry.getProjects();

      expect(projects.map((project) => project.id)).toEqual(["01", "02", "24"]);
      expect(projects[0]).toMatchObject({ id: "01", name: "neofit", projectId: "pid-01" });
      expect(projects[2]?.name).toBe("veinticuatro");
    });

    it("throws ProjectConfigError when a group is missing NAME", async () => {
      setProject("01", "neofit");
      // Grupo 02 incompleto: sin NAME.
      process.env.PROJECT_02_ENDPOINT = "https://02.example.com/v1";
      process.env.PROJECT_02_ID = "pid-02";
      process.env.PROJECT_02_API_KEY = "key-02-secret";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getProjects());

      const joined = error.issues.join(" | ");
      expect(joined).toContain("PROJECT_02");
      expect(joined).toContain("NAME");
      // El resto de campos del grupo 02 no se reportan como faltantes.
      expect(joined).not.toContain("PROJECT_02: falta el campo obligatorio ENDPOINT");
    });

    it("throws ProjectConfigError listing every missing field of a group", async () => {
      // Grupo 03 solo con NAME: faltan ENDPOINT, ID y API_KEY.
      process.env.PROJECT_03_NAME = "incompleto";

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getProjects());

      for (const field of ["ENDPOINT", "ID", "API_KEY"]) {
        expect(error.issues.some((issue) => issue.includes("PROJECT_03") && issue.includes(field))).toBe(true);
      }
    });

    it("rejects project numbers outside 01..24 (fail-closed)", async () => {
      setProject("25", "fuera-de-rango");

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getProjects());
      expect(error.issues.some((issue) => issue.includes("PROJECT_25") && issue.includes("01") && issue.includes("24"))).toBe(true);
    });

    it("rejects NN 00 as out of range", async () => {
      setProject("00", "cero");

      const registry = await freshRegistry();
      await expect(() => registry.getProjects()).toThrowError(/PROJECT_00/);
    });

    it("returns an empty array when no project envs are set", async () => {
      const registry = await freshRegistry();
      expect(registry.getProjects()).toEqual([]);
      expect(registry.getProject("01")).toBeNull();
      expect(registry.listProjectSummaries()).toEqual([]);
    });

    it("includes the legacy default project alongside numbered ones", async () => {
      setLegacy();
      setProject("01", "neofit");

      const registry = await freshRegistry();
      const projects = registry.getProjects();

      expect(projects.map((project) => project.id)).toEqual(["default", "01"]);
      expect(projects[0]).toMatchObject({
        id: "default",
        name: "Default (env)",
        endpoint: "https://legacy.example.com/v1",
        projectId: "legacy-pid",
        apiKey: "legacy-key-secret",
      });
    });

    it("fails closed on a partial legacy configuration", async () => {
      process.env.APPWRITE_ENDPOINT = "https://legacy.example.com/v1";
      // Faltan APPWRITE_PROJECT_ID y APPWRITE_API_KEY.

      const registry = await freshRegistry();
      const error = await captureConfigError(registry, () => registry.getProjects());

      const joined = error.issues.join(" | ");
      expect(joined).toContain("APPWRITE_PROJECT_ID");
      expect(joined).toContain("APPWRITE_API_KEY");
    });

    it("caches the parse result until _resetProjectsCache is called", async () => {
      setProject("01", "neofit");

      const registry = await freshRegistry();
      expect(registry.getProjects()).toHaveLength(1);

      // Cambio de envs SIN reset: la caché sigue devolviendo lo parseado.
      setProject("02", "otro-app");
      expect(registry.getProjects()).toHaveLength(1);

      registry._resetProjectsCache();
      expect(registry.getProjects()).toHaveLength(2);
    });
  });

  describe("getProject", () => {
    it("returns the profile for known ids and null for unknown ones", async () => {
      setProject("01", "neofit");

      const registry = await freshRegistry();
      expect(registry.getProject("01")?.name).toBe("neofit");
      expect(registry.getProject("02")).toBeNull();
      expect(registry.getProject("")).toBeNull();
    });
  });

  describe("APPWRITE_PROJECT_NAME (nombre del proyecto default)", () => {
    it("overrides the legacy default name when set", async () => {
      setLegacy();
      process.env.APPWRITE_PROJECT_NAME = "neofit";

      const registry = await freshRegistry();
      expect(registry.getProjects()[0]?.name).toBe("neofit");
      expect(registry.listProjectSummaries()[0]?.name).toBe("neofit");
    });

    it("falls back to 'Default (env)' when the env is missing", async () => {
      setLegacy();

      const registry = await freshRegistry();
      expect(registry.getProjects()[0]?.name).toBe("Default (env)");
    });

    it("falls back to 'Default (env)' when the env is empty", async () => {
      setLegacy();
      process.env.APPWRITE_PROJECT_NAME = "";

      const registry = await freshRegistry();
      expect(registry.getProjects()[0]?.name).toBe("Default (env)");
    });

    it("does not break the fail-closed legacy rule when only the name is set", async () => {
      // APPWRITE_PROJECT_NAME sola no forma legacy: no crea proyecto ni valida nada.
      process.env.APPWRITE_PROJECT_NAME = "neofit";

      const registry = await freshRegistry();
      expect(registry.getProjects()).toEqual([]);
    });
  });

  describe("resolveProjectName", () => {
    it("returns the name for an exact endpoint+projectId match", async () => {
      setLegacy();
      setProject("01", "neofit");

      const registry = await freshRegistry();
      expect(registry.resolveProjectName("https://legacy.example.com/v1", "legacy-pid")).toBe("Default (env)");
      expect(registry.resolveProjectName("https://01.example.com/v1", "pid-01")).toBe("neofit");
    });

    it("returns null when the endpoint does not match", async () => {
      setProject("01", "neofit");

      const registry = await freshRegistry();
      expect(registry.resolveProjectName("https://otro.example.com/v1", "pid-01")).toBeNull();
    });

    it("returns null when the projectId does not match", async () => {
      setProject("01", "neofit");

      const registry = await freshRegistry();
      expect(registry.resolveProjectName("https://01.example.com/v1", "pid-otro")).toBeNull();
    });

    it("returns null when the registry is empty", async () => {
      const registry = await freshRegistry();
      expect(registry.resolveProjectName("https://legacy.example.com/v1", "legacy-pid")).toBeNull();
    });
  });

  describe("listProjectSummaries", () => {
    it("never exposes the apiKey property (only apiKeyLength)", async () => {
      setLegacy();
      setProject("01", "neofit");
      setProject("02", "otro-app");

      const registry = await freshRegistry();
      const summaries = registry.listProjectSummaries();

      expect(summaries).toHaveLength(3);
      for (const summary of summaries) {
        expect("apiKey" in summary).toBe(false);
        expect(summary.apiKeyLength).toBeGreaterThan(0);
        expect(JSON.stringify(summary)).not.toContain("secret");
      }
      expect(summaries.map((summary) => summary.id)).toEqual(["default", "01", "02"]);
      expect(summaries[0]?.isDefault).toBe(true);
      expect(summaries[1]?.isDefault).toBe(false);
      expect(summaries[2]?.isDefault).toBe(false);
      expect(summaries[1]).toMatchObject({ id: "01", name: "neofit", projectId: "pid-01" });
    });
  });
});