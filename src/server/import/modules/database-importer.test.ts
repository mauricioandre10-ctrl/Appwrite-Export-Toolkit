import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppwriteException } from "node-appwrite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteServices } from "../../appwrite/client";
import { IdRemapper } from "../id-remapper";
import { importDatabases } from "./database-importer";

vi.hoisted(() => {
  process.env["LOG_LEVEL"] = "silent";
});

function createMockServices() {
  return {
    databases: {
      get: vi.fn().mockRejectedValue(new Error("not found")),
      create: vi.fn().mockResolvedValue({ $id: "db_dest" }),
      getCollection: vi.fn().mockRejectedValue(new Error("not found")),
      createCollection: vi.fn().mockResolvedValue({ $id: "coll_dest" }),
      getDocument: vi.fn().mockRejectedValue(new Error("not found")),
      createDocument: vi.fn().mockResolvedValue({ $id: "doc_dest" }),
      createStringAttribute: vi.fn().mockResolvedValue({}),
      createBooleanAttribute: vi.fn().mockResolvedValue({}),
      createEnumAttribute: vi.fn().mockResolvedValue({}),
      createIntegerAttribute: vi.fn().mockResolvedValue({}),
      createIndex: vi.fn().mockResolvedValue({}),
      getAttribute: vi.fn().mockResolvedValue({ status: "available" }),
    },
  } as unknown as AppwriteServices;
}

async function writeBackupFile(root: string, relative: string, content: string): Promise<void> {
  const full = path.join(root, relative);
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
}

describe("importDatabases", () => {
  let backupRoot: string;
  let services: AppwriteServices;
  let remapper: IdRemapper;

  beforeEach(async () => {
    vi.clearAllMocks();
    backupRoot = await mkdtemp(path.join(tmpdir(), "db-import-"));
    services = createMockServices();
    remapper = new IdRemapper();
  });

  afterEach(async () => {
    await rm(backupRoot, { recursive: true, force: true });
  });

  it("should read collection_<id>.ndjson (new format)", async () => {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [
              {
                collection: { $id: "profiles", name: "profiles", $permissions: ['read("users")'] },
                attributes: [{ key: "name", type: "string", size: 256, required: false }],
                indexes: [],
              },
            ],
          },
        ],
      }),
    );
    await writeBackupFile(
      backupRoot,
      "databases/db_test123/collection_profiles.ndjson",
      '{"$id":"doc1","name":"John"}\n{"$id":"doc2","name":"Jane"}\n',
    );

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as {
      databases: { create: ReturnType<typeof vi.fn>; createCollection: ReturnType<typeof vi.fn>; createDocument: ReturnType<typeof vi.fn> };
    };
    expect(mocks.databases.create).toHaveBeenCalledWith({ databaseId: "test123", name: "TestDB" });
    expect(mocks.databases.createCollection).toHaveBeenCalledWith({
      databaseId: "test123",
      collectionId: "profiles",
      name: "profiles",
      permissions: ['read("users")'],
    });
    expect(mocks.databases.createDocument).toHaveBeenCalledTimes(2);
    expect(result.created).toBeGreaterThanOrEqual(3);
    expect(result.errors).toHaveLength(0);
  });

  it("should read coll_<id>/documents.ndjson (old format)", async () => {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [{ collection: { $id: "profiles", name: "profiles", $permissions: [] }, attributes: [], indexes: [] }],
          },
        ],
      }),
    );
    await writeBackupFile(backupRoot, "databases/db_test123/coll_profiles/documents.ndjson", '{"$id":"doc1","name":"John"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { createDocument: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.createDocument).toHaveBeenCalledTimes(1);
    expect(result.created).toBeGreaterThanOrEqual(2);
    expect(result.errors).toHaveLength(0);
  });

  it("should use schema.json for DB name when no database.json exists", async () => {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({ databases: [{ database: { $id: "test123", name: "MyDatabase" }, collections: [] }] }),
    );
    await mkdir(path.join(backupRoot, "databases", "db_test123"), { recursive: true });

    await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { create: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.create).toHaveBeenCalledWith({ databaseId: "test123", name: "MyDatabase" });
  });

  it("should use DB ID as name fallback when no schema", async () => {
    await mkdir(path.join(backupRoot, "databases", "db_test123"), { recursive: true });

    await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { create: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.create).toHaveBeenCalledWith({ databaseId: "test123", name: "test123" });
  });

  it("restores the schema exactly once for all database directories (A9)", async () => {
    const schema = {
      databases: [
        {
          database: { $id: "db_a", name: "A" },
          collections: [{ collection: { $id: "coll_a", name: "coll_a" }, attributes: [{ key: "title", type: "string" }], indexes: [] }],
        },
        {
          database: { $id: "db_b", name: "B" },
          collections: [{ collection: { $id: "coll_b", name: "coll_b" }, attributes: [{ key: "title", type: "string" }], indexes: [] }],
        },
      ],
    };
    await writeBackupFile(backupRoot, "databases/schema.json", JSON.stringify(schema));
    await writeBackupFile(backupRoot, "databases/db_db_a/collection_coll_a.ndjson", '{"$id":"doc_a","title":"A"}\n');
    await writeBackupFile(backupRoot, "databases/db_db_b/collection_coll_b.ndjson", '{"$id":"doc_b","title":"B"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as {
      databases: { createStringAttribute: ReturnType<typeof vi.fn>; createDocument: ReturnType<typeof vi.fn> };
    };
    // Con dos bases de datos y un atributo por colección: si restoreSchema se
    // ejecutara una vez por dir de DB habría 4 llamadas, no 2.
    expect(mocks.databases.createStringAttribute).toHaveBeenCalledTimes(2);
    expect(mocks.databases.createDocument).toHaveBeenCalledTimes(2);
    expect(result.errors).toHaveLength(0);
  });

  it("passes documentSecurity to createCollection (M5)", async () => {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [
              {
                collection: { $id: "secure", name: "secure", $permissions: [], documentSecurity: true },
                attributes: [],
                indexes: [],
              },
            ],
          },
        ],
      }),
    );
    await writeBackupFile(backupRoot, "databases/db_test123/collection_secure.ndjson", "");

    await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { createCollection: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.createCollection).toHaveBeenCalledWith(
      expect.objectContaining({ collectionId: "secure", documentSecurity: true }),
    );
  });

  it("restores document $permissions remapped through the IdRemapper (M5)", async () => {
    remapper.addMapping("user", "u_src", "u_dest");
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [{ collection: { $id: "coll1", name: "coll1" }, attributes: [], indexes: [] }],
          },
        ],
      }),
    );
    await writeBackupFile(
      backupRoot,
      "databases/db_test123/collection_coll1.ndjson",
      '{"$id":"doc1","name":"John","$permissions":["read(\\"user:u_src\\")","role:all"]}\n',
    );

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { createDocument: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        documentId: "doc1",
        data: { name: "John" },
        permissions: ['read("user:u_dest")', "role:all"],
      }),
    );
    expect(result.errors).toHaveLength(0);
  });

  it("treats document creation 409 as duplicate, not error (M4)", async () => {
    const mocks = services as unknown as { databases: { createDocument: ReturnType<typeof vi.fn> } };
    mocks.databases.createDocument.mockRejectedValue(new AppwriteException("Conflict", 409));

    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [{ collection: { $id: "coll1", name: "coll1" }, attributes: [], indexes: [] }],
          },
        ],
      }),
    );
    await writeBackupFile(backupRoot, "databases/db_test123/collection_coll1.ndjson", '{"$id":"doc1","name":"John"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    expect(result.status).toBe("complete");
    expect(result.errors).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });

  it("reports invalid document lines as errors instead of skipping silently", async () => {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [{ collection: { $id: "coll1", name: "coll1" }, attributes: [], indexes: [] }],
          },
        ],
      }),
    );
    await writeBackupFile(
      backupRoot,
      "databases/db_test123/collection_coll1.ndjson",
      '{"$id":"doc1","name":"John"}\n{invalid\n',
    );

    const result = await importDatabases(services, backupRoot, remapper);

    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("1 línea(s) NDJSON inválida(s)"))).toBe(true);
    expect(result.created).toBeGreaterThanOrEqual(2); // db + collection + doc válido
  });

  // ---- Regresión del incidente notifications/payments (schema.json con
  // min/max string + documentos con campos de sistema tipo $sequence) ----

  function mockDestinationAttributes(keys: string[]): void {
    const mocks = services as unknown as { databases: { listAttributes: ReturnType<typeof vi.fn> } };
    mocks.databases.listAttributes = vi
      .fn()
      .mockResolvedValue({ attributes: keys.map((key) => ({ key })), total: keys.length });
  }

  async function writeSingleCollectionBackup(documentLine: string): Promise<void> {
    await writeBackupFile(
      backupRoot,
      "databases/schema.json",
      JSON.stringify({
        databases: [
          {
            database: { $id: "test123", name: "TestDB" },
            collections: [{ collection: { $id: "coll1", name: "coll1" }, attributes: [], indexes: [] }],
          },
        ],
      }),
    );
    await writeBackupFile(backupRoot, "databases/db_test123/collection_coll1.ndjson", documentLine);
  }

  it("strips $ system fields ($sequence, $text) from documents before createDocument", async () => {
    mockDestinationAttributes(["name"]);
    await writeSingleCollectionBackup('{"$id":"doc1","name":"John","$sequence":5,"$text":"john"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { createDocument: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: "doc1", data: { name: "John" } }),
    );
    // Los campos $ de sistema no cuentan como "filtrados": se descartan siempre.
    expect(result.status).toBe("complete");
    expect(result.errors).toHaveLength(0);
  });

  it("filters unknown fields against destination attributes and reports them (partial)", async () => {
    mockDestinationAttributes(["name"]);
    await writeSingleCollectionBackup('{"$id":"doc1","name":"John","ghost":"boo"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    const mocks = services as unknown as { databases: { createDocument: ReturnType<typeof vi.fn> } };
    expect(mocks.databases.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: "doc1", data: { name: "John" } }),
    );
    expect(result.status).toBe("partial");
    expect(result.errors.some((error) => error.includes("1 campo(s) filtrados"))).toBe(true);
  });

  it("falls back to importing all fields when destination attributes cannot be listed", async () => {
    const mocks = services as unknown as {
      databases: { listAttributes: ReturnType<typeof vi.fn>; createDocument: ReturnType<typeof vi.fn> };
    };
    mocks.databases.listAttributes = vi.fn().mockRejectedValue(new Error("401 Unauthorized"));
    await writeSingleCollectionBackup('{"$id":"doc1","name":"John","ghost":"boo"}\n');

    const result = await importDatabases(services, backupRoot, remapper);

    expect(mocks.databases.createDocument).toHaveBeenCalledWith(
      expect.objectContaining({ documentId: "doc1", data: { name: "John", ghost: "boo" } }),
    );
    expect(result.status).toBe("complete");
  });
});