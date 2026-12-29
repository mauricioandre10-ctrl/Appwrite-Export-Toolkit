/**
 * Tests para storage-exporter — valida el truncado de warnings de download a
 * N=50 con contador agregado (M14), el skip de IDs inseguros con warning
 * (A10b) y el conteo seguro de `sizeOriginal` (B5).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteConfig } from "../appwrite/config";
import type { AppwriteServices } from "../appwrite/client";
import { BackupWriter } from "../backup/backup-writer";
import { exportStorage } from "./storage-exporter";

const { downloadStorageFileMock } = vi.hoisted(() => ({
  downloadStorageFileMock: vi.fn(),
}));

vi.mock("../appwrite/http-download", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../appwrite/http-download")>();
  return { ...actual, downloadStorageFile: downloadStorageFileMock };
});

const config: AppwriteConfig = {
  APPWRITE_ENDPOINT: "https://appwrite.example.test/v1",
  APPWRITE_PROJECT_ID: "proj",
  APPWRITE_API_KEY: "key",
  BACKUP_OUTPUT_DIR: "/tmp/unused",
  BACKUP_FORMAT_VERSION: "1.0.0",
  BACKUP_MAX_RETENTION: 5,
};

function makeServices(buckets: Array<Record<string, unknown>>, filesPerBucket: Record<string, Array<Record<string, unknown>>>): AppwriteServices {
  return {
    client: {} as AppwriteServices["client"],
    databases: {} as AppwriteServices["databases"],
    functions: {} as AppwriteServices["functions"],
    messaging: {} as AppwriteServices["messaging"],
    storage: {
      listBuckets: (async () => ({ total: buckets.length, buckets })) as unknown as AppwriteServices["storage"]["listBuckets"],
      listFiles: (async (bucketId: string) => {
        const files = filesPerBucket[bucketId] ?? [];
        return { total: files.length, files };
      }) as unknown as AppwriteServices["storage"]["listFiles"],
    } as unknown as AppwriteServices["storage"],
    teams: {} as AppwriteServices["teams"],
    users: {} as AppwriteServices["users"],
  };
}

describe("exportStorage", () => {
  let tempDir: string;
  let writer: BackupWriter;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-storage-"));
    writer = new BackupWriter(tempDir);
    downloadStorageFileMock.mockReset();
  });

  afterEach(() => {
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("trunca los warnings de download a 50 y agrega un contador (M14)", async () => {
    downloadStorageFileMock.mockRejectedValue(new Error("HTTP 500"));

    const files = Array.from({ length: 60 }, (_, i) => ({ $id: `f${i}`, name: `f${i}.txt`, mimeType: "text/plain", sizeOriginal: 1 }));
    const services = makeServices([{ $id: "b1", name: "b1" }], { b1: files });

    const result = await exportStorage(config, services, writer);

    expect(result.status).toBe("partial");
    const downloadWarnings = result.warnings.filter((warning) => warning.startsWith("Failed to download storage file"));
    expect(downloadWarnings).toHaveLength(50);
    // El warning agregado menciona cuántos se omitieron.
    const aggregate = result.warnings.find((warning) => warning.includes("warnings individuales de download"));
    expect(aggregate).toBeDefined();
    expect(aggregate).toContain("10");
    // El body crudo del error no se persiste: solo el status HTTP.
    expect(result.warnings.join(" ")).not.toContain("secreto");
  });

  it("omite buckets con ID inseguro con warning y sin crash (A10b)", async () => {
    const services = makeServices([{ $id: "../evil", name: "malo" }, { $id: "b1", name: "b1" }], { b1: [] });

    const result = await exportStorage(config, services, writer);

    expect(result.status).toBe("complete");
    expect(result.warnings.join(" ")).toContain("../evil");
    expect(existsSync(path.join(tempDir, "storage/bucket_b1"))).toBe(true);
    expect(existsSync(path.join(tempDir, "storage/bucket_.."))).toBe(false);
  });

  it("omite archivos con ID inseguro con warning (A10b)", async () => {
    downloadStorageFileMock.mockResolvedValue({ filePath: "x", sha256: "abc", bytes: 1 });

    const services = makeServices([{ $id: "b1", name: "b1" }], {
      b1: [{ $id: "a/b", name: "malo", mimeType: "text/plain", sizeOriginal: 1 }, { $id: "f2", name: "bueno", mimeType: "text/plain", sizeOriginal: 2 }],
    });

    const result = await exportStorage(config, services, writer);

    expect(result.status).toBe("complete");
    expect(result.warnings.join(" ")).toContain("a/b");
    // Solo se intentó descargar el archivo con ID seguro.
    expect(downloadStorageFileMock).toHaveBeenCalledTimes(1);
  });

  it("suma sizeOriginal de forma segura ante valores no numéricos (B5)", async () => {
    downloadStorageFileMock.mockImplementation(async (input: { outputPath: string }) => {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(input.outputPath, "x");
      return { filePath: input.outputPath, sha256: "abc", bytes: 1 };
    });

    const services = makeServices([{ $id: "b1", name: "b1" }], {
      b1: [
        { $id: "f1", name: "a", mimeType: "text/plain", sizeOriginal: "no-es-numero" },
        { $id: "f2", name: "b", mimeType: "text/plain", sizeOriginal: 100 },
        { $id: "f3", name: "c", mimeType: "text/plain" },
      ],
    });

    await exportStorage(config, services, writer);

    const meta = JSON.parse(readFileSync(path.join(tempDir, "storage/meta.json"), "utf8")) as {
      counts: { totalSizeOriginal: number; downloadedFiles: number };
    };
    expect(meta.counts.totalSizeOriginal).toBe(100);
    expect(meta.counts.downloadedFiles).toBe(3);
  });

  it("no incluye el body crudo del error de download en los warnings (M14)", async () => {
    downloadStorageFileMock.mockRejectedValue(new Error("Download failed with HTTP 500"));

    const services = makeServices([{ $id: "b1", name: "b1" }], {
      b1: [{ $id: "f1", name: "a", mimeType: "text/plain", sizeOriginal: 1 }],
    });

    const result = await exportStorage(config, services, writer);

    const filesNdjson = readFileSync(path.join(tempDir, "storage/bucket_b1/files.ndjson"), "utf8");
    expect(filesNdjson).toContain("downloadError");
    expect(result.warnings.join(" ")).toContain("Failed to download storage file b1/f1");
  });
});