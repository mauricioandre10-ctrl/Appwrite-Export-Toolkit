/**
 * Tests para auth-exporter — valida el streaming de users+targets en una sola
 * pasada (M13), el streaming de memberships por equipo, la redacción de campos
 * sensibles y los contadores del meta.json.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AppwriteServices } from "../appwrite/client";
import { BackupWriter } from "../backup/backup-writer";
import { exportAuth } from "./auth-exporter";

function makeServices(): AppwriteServices {
  return {
    client: {} as AppwriteServices["client"],
    databases: {} as AppwriteServices["databases"],
    functions: {} as AppwriteServices["functions"],
    messaging: {} as AppwriteServices["messaging"],
    storage: {} as AppwriteServices["storage"],
    teams: {
      list: (async () => ({
        total: 1,
        teams: [{ $id: "team1", name: "Equipo 1" }],
      })) as unknown as AppwriteServices["teams"]["list"],
      listMemberships: (async (_teamId: string, queries: string[]) => {
        // Simula paginación: la primera página devuelve 2 membresías (< limit ⇒ fin).
        void queries;
        return {
          total: 2,
          memberships: [
            { $id: "m1", userId: "u1", teamId: "team1" },
            { $id: "m2", userId: "u2", teamId: "team1" },
          ],
        };
      }) as unknown as AppwriteServices["teams"]["listMemberships"],
    } as unknown as AppwriteServices["teams"],
    users: {
      list: (async () => ({
        total: 2,
        users: [
          {
            $id: "u1",
            name: "Ana",
            email: "ana@example.test",
            password: "secreto",
            targets: [{ $id: "t1", provider: "fcm", identifier: "tok-1" }],
          },
          {
            $id: "u2",
            name: "Bea",
            email: "bea@example.test",
            password: "secreto2",
          },
        ],
      })) as unknown as AppwriteServices["users"]["list"],
    } as unknown as AppwriteServices["users"],
  };
}

describe("exportAuth", () => {
  let tempDir: string;
  let writer: BackupWriter;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-auth-"));
    writer = new BackupWriter(tempDir);
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("escribe users, teams, memberships y targets en una sola pasada (M13)", async () => {
    const result = await exportAuth(makeServices(), writer);

    expect(result.module).toBe("auth");
    expect(result.status).toBe("complete");
    expect(result.counts).toEqual({ users: 2, teams: 1, memberships: 2 });

    const users = readFileSync(path.join(tempDir, "auth/users.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(users).toHaveLength(2);
    expect(users[0]!.$id).toBe("u1");
    // La contraseña se redacta.
    expect(users[0]!.password).toBe("[redacted]");

    const targets = readFileSync(path.join(tempDir, "auth/targets.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ userId: "u1", $id: "t1" });

    const memberships = readFileSync(path.join(tempDir, "auth/memberships.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(memberships).toHaveLength(2);
    expect(memberships[0]).toMatchObject({ teamId: "team1", $id: "m1" });

    const teams = readFileSync(path.join(tempDir, "auth/teams.ndjson"), "utf8").trim().split("\n");
    expect(teams).toHaveLength(1);

    const meta = JSON.parse(readFileSync(path.join(tempDir, "auth/meta.json"), "utf8")) as {
      counts: { users: number; teams: number; memberships: number; targets: number };
    };
    expect(meta.counts).toEqual({ users: 2, teams: 1, memberships: 2, targets: 1 });
  });

  it("no acumula targets de usuarios sin targets", async () => {
    const result = await exportAuth(makeServices(), writer);

    const targetsPath = path.join(tempDir, "auth/targets.ndjson");
    const content = readFileSync(targetsPath, "utf8");
    expect(content).not.toContain("u2");
    expect(result.warnings.join(" ")).toMatch(/targets/i);
  });
});