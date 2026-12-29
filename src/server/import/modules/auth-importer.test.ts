import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppwriteException } from "node-appwrite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteServices } from "../../appwrite/client";
import { IdRemapper } from "../id-remapper";
import { TempPasswordStore } from "../temp-passwords";
import { importAuth } from "./auth-importer";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

async function writeBackupFile(root: string, relative: string, content: string): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

function ndjson(rows: unknown[]): string {
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function createMockServices() {
  return {
    users: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "u_created" }),
      list: vi.fn().mockResolvedValue({ users: [], total: 0 }),
      updateLabels: vi.fn().mockResolvedValue({}),
      updatePrefs: vi.fn().mockResolvedValue({}),
    },
    teams: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "t_created" }),
      createMembership: vi.fn().mockResolvedValue({ $id: "m_created" }),
    },
  } as unknown as AppwriteServices;
}

describe("importAuth", () => {
  let outputDir: string;
  let backupRoot: string;
  let services: AppwriteServices;
  let remapper: IdRemapper;

  beforeEach(async () => {
    vi.clearAllMocks();
    outputDir = await mkdtemp(path.join(tmpdir(), "auth-import-"));
    backupRoot = path.join(outputDir, "bkp_1");
    await mkdir(backupRoot, { recursive: true });
    services = createMockServices();
    remapper = new IdRemapper();
  });

  afterEach(async () => {
    await rm(outputDir, { recursive: true, force: true });
  });

  it("imports teams, users and memberships in that order, remapping membership references (A7)", async () => {
    const callOrder: string[] = [];
    const mocks = services as unknown as {
      users: { create: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
      teams: { create: ReturnType<typeof vi.fn>; createMembership: ReturnType<typeof vi.fn> };
    };
    mocks.teams.create.mockImplementation(() => {
      callOrder.push("team");
      return Promise.resolve({ $id: "t_dest" });
    });
    mocks.users.create.mockImplementation((params: { userId: string }) => {
      callOrder.push("user");
      return Promise.resolve({ $id: `dest_${params.userId}` });
    });
    mocks.teams.createMembership.mockImplementation(() => {
      callOrder.push("membership");
      return Promise.resolve({ $id: "m_1" });
    });

    await writeBackupFile(backupRoot, "auth/teams.ndjson", ndjson([{ $id: "t_src", name: "Equipo" }]));
    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u_src", email: "u@test.com", name: "Usuario" }]));
    await writeBackupFile(
      backupRoot,
      "auth/memberships.ndjson",
      ndjson([{ $id: "m_src", teamId: "t_src", userId: "u_src", roles: ["owner"] }]),
    );

    const result = await importAuth(services, backupRoot, remapper);

    expect(callOrder).toEqual(["team", "user", "membership"]);
    expect(result.created).toBe(3);
    expect(result.status).toBe("complete");
    expect(mocks.teams.createMembership).toHaveBeenCalledWith({ teamId: "t_dest", userId: "dest_u_src", roles: ["owner"] });
    expect(remapper.getDestination("team", "t_src")).toBe("t_dest");
    expect(remapper.getDestination("user", "u_src")).toBe("dest_u_src");
  });

  it("skips memberships whose user or team has no confirmed mapping", async () => {
    const mocks = services as unknown as { teams: { createMembership: ReturnType<typeof vi.fn> } };

    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u_src", email: "u@test.com" }]));
    await writeBackupFile(
      backupRoot,
      "auth/memberships.ndjson",
      ndjson([{ teamId: "t_ghost", userId: "u_ghost", roles: ["owner"] }]),
    );

    const result = await importAuth(services, backupRoot, remapper);

    expect(mocks.teams.createMembership).not.toHaveBeenCalled();
    expect(result.skipped).toBe(1);
    expect(result.warnings?.some((w) => w.includes("membresía"))).toBe(true);
  });

  it("generates random non-deterministic passwords and persists them outside the backup (C2)", async () => {
    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };

    await writeBackupFile(
      backupRoot,
      "auth/users.ndjson",
      ndjson([
        { $id: "u1", email: "u1@test.com", name: "Uno" },
        { $id: "u2", email: "u2@test.com", name: "Dos" },
      ]),
    );

    const store = new TempPasswordStore(backupRoot, "import_job_c2");
    const result = await importAuth(services, backupRoot, remapper, store);

    const passwords = mocks.users.create.mock.calls.map((call) => (call[0] as { password: string }).password);
    expect(passwords).toHaveLength(2);
    // Distintas entre usuarios y con las clases garantizadas.
    expect(passwords[0]).not.toBe(passwords[1]);
    for (const password of passwords) {
      expect(password).toHaveLength(32);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[0-9]/);
    }

    // El archivo vive fuera del backup, con permisos 0600.
    expect(store.filePath.startsWith(backupRoot)).toBe(false);
    const fileStats = await stat(store.filePath);
    expect(fileStats.mode & 0o777).toBe(0o600);

    const file = JSON.parse(await readFile(store.filePath, "utf8")) as {
      jobId: string;
      entries: Array<{ userId: string; email?: string; password: string }>;
    };
    expect(file.jobId).toBe("import_job_c2");
    expect(file.entries.map((entry) => entry.userId).sort()).toEqual(["u1", "u2"]);
    expect(file.entries.map((entry) => entry.password).sort()).toEqual([...passwords].sort());

    // El resultado avisa al operador.
    expect(result.warnings?.some((warning) => warning.includes(store.filePath))).toBe(true);
  });

  it("does not derive passwords from public ids: two runs produce different passwords", async () => {
    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };

    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u_same", email: "same@test.com" }]));

    await importAuth(services, backupRoot, new IdRemapper(), new TempPasswordStore(backupRoot, "import_run_1"));
    const firstRunPassword = (mocks.users.create.mock.calls[0]?.[0] as { password: string }).password;

    mocks.users.create.mockClear();

    await importAuth(services, backupRoot, new IdRemapper(), new TempPasswordStore(backupRoot, "import_run_2"));
    const secondRunPassword = (mocks.users.create.mock.calls[0]?.[0] as { password: string }).password;

    expect(firstRunPassword).not.toBe(secondRunPassword);
    // Ni contiene el id del usuario ni un hash derivable obvio de él.
    expect(firstRunPassword).not.toContain("u_same");
  });

  it("detects duplicates via error.code === 409 and maps the existing user by email (M4)", async () => {
    const mocks = services as unknown as {
      users: { create: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn> };
      teams: { create: ReturnType<typeof vi.fn> };
    };
    mocks.users.create.mockRejectedValue(new AppwriteException("Conflict", 409));
    mocks.users.list.mockResolvedValue({ users: [{ $id: "existing_u1" }], total: 1 });
    mocks.teams.create.mockRejectedValue(new AppwriteException("Conflict", 409));

    await writeBackupFile(backupRoot, "auth/teams.ndjson", ndjson([{ $id: "t_src", name: "Equipo" }]));
    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u1", email: "u1@test.com" }]));

    const result = await importAuth(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.errors).toHaveLength(0);
    expect(result.skipped).toBe(2);
    expect(remapper.getDestination("user", "u1")).toBe("existing_u1");
    expect(remapper.getDestination("team", "t_src")).toBe("t_src");
  });

  it("treats a generic create error as partial failure, not a duplicate", async () => {
    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };
    mocks.users.create.mockRejectedValue(new Error("boom"));

    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u1", email: "u1@test.com" }]));

    const result = await importAuth(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("boom"))).toBe(true);
  });

  it("reports invalid NDJSON lines as errors instead of skipping silently", async () => {
    await writeBackupFile(backupRoot, "auth/users.ndjson", '{"$id":"u1","email":"u1@test.com"}\n{invalid json\n');

    const result = await importAuth(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("1 línea(s) NDJSON inválida(s)"))).toBe(true);
    expect(result.created).toBe(1);
  });

  it("does not import targets.ndjson and documents it in the result (A7)", async () => {
    const mocks = services as unknown as { users: { create: ReturnType<typeof vi.fn> } };

    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u1", email: "u1@test.com" }]));
    await writeBackupFile(
      backupRoot,
      "auth/targets.ndjson",
      ndjson([{ userId: "u1", key: "push-id-1", providerId: "push" }]),
    );

    const result = await importAuth(services, backupRoot, remapper);

    expect(mocks.users.create).toHaveBeenCalledTimes(1);
    expect(result.created).toBe(1);
    expect(result.warnings?.some((warning) => warning.includes("targets.ndjson"))).toBe(true);
  });

  it("tolerates missing teams/memberships files (backup without them)", async () => {
    await writeBackupFile(backupRoot, "auth/users.ndjson", ndjson([{ $id: "u1", email: "u1@test.com" }]));

    const result = await importAuth(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.created).toBe(1);
    expect(result.errors).toHaveLength(0);
  });

  it("restores labels and prefs best-effort", async () => {
    const mocks = services as unknown as {
      users: { updateLabels: ReturnType<typeof vi.fn>; updatePrefs: ReturnType<typeof vi.fn> };
    };
    mocks.users.updateLabels.mockRejectedValue(new Error("nope"));

    await writeBackupFile(
      backupRoot,
      "auth/users.ndjson",
      ndjson([{ $id: "u1", email: "u1@test.com", labels: ["admin"], prefs: { theme: "dark" } }]),
    );

    const result = await importAuth(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(mocks.users.updateLabels).toHaveBeenCalledWith({ userId: "u_created", labels: ["admin"] });
    expect(mocks.users.updatePrefs).toHaveBeenCalledWith({ userId: "u_created", prefs: { theme: "dark" } });
  });
});