/**
 * Tests para http-download.ts — valida el timeout del fetch (M10), que el body
 * crudo del error HTTP no se persiste en el mensaje (M14) y que el dead code
 * `downloadFunctionDeployment` fue eliminado.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppwriteConfig } from "./config";
import * as httpDownload from "./http-download";

const config: AppwriteConfig = {
  APPWRITE_ENDPOINT: "https://appwrite.example.test/v1",
  APPWRITE_PROJECT_ID: "proj",
  APPWRITE_API_KEY: "key",
  BACKUP_OUTPUT_DIR: "/tmp/unused",
  BACKUP_FORMAT_VERSION: "1.0.0",
  BACKUP_MAX_RETENTION: 5,
};

function makeResponse(options: { ok: boolean; status: number; body?: string }): Response {
  return {
    ok: options.ok,
    status: options.status,
    body: options.ok ? new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(options.body ?? "")); controller.close(); } }) : null,
    text: async () => options.body ?? "",
  } as unknown as Response;
}

describe("downloadStorageFile", () => {
  let tempDir: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "aet-download-"));
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (existsSync(tempDir)) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("descarga el archivo y calcula sha256 y bytes", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: true, status: 200, body: "hola" }));
    const outputPath = path.join(tempDir, "blob.bin");

    const result = await httpDownload.downloadStorageFile({
      config,
      bucketId: "b1",
      fileId: "f1",
      outputPath,
    });

    expect(readFileSync(outputPath, "utf8")).toBe("hola");
    expect(result.bytes).toBe(4);
    expect(result.sha256).toBe(createHash("sha256").update("hola").digest("hex"));
    expect(result.filePath).toBe(outputPath);
  });

  it("pasa un AbortSignal.timeout al fetch (M10)", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: true, status: 200, body: "x" }));

    await httpDownload.downloadStorageFile({
      config,
      bucketId: "b1",
      fileId: "f1",
      outputPath: path.join(tempDir, "blob.bin"),
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("el error HTTP no incluye el body crudo (M14)", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: false, status: 403, body: "secreto-del-servidor" }));

    const error = await httpDownload
      .downloadStorageFile({
        config,
        bucketId: "b1",
        fileId: "f1",
        outputPath: path.join(tempDir, "blob.bin"),
      })
      .catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Download failed with HTTP 403");
    expect((error as Error).message).not.toContain("secreto-del-servidor");
    expect((error as { code?: number }).code).toBe(403);
  });

  it("no reintenta un 403 (no transitorio)", async () => {
    fetchMock.mockResolvedValue(makeResponse({ ok: false, status: 403, body: "" }));

    await expect(
      httpDownload.downloadStorageFile({
        config,
        bucketId: "b1",
        fileId: "f1",
        outputPath: path.join(tempDir, "blob.bin"),
      }),
    ).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("dead code", () => {
  it("downloadFunctionDeployment ya no existe", () => {
    expect("downloadFunctionDeployment" in httpDownload).toBe(false);
  });
});