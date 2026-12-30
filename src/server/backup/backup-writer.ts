import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";

import { stringifyJson, stringifyNdjson } from "../utils/json";

/**
 * Sink de escritura NDJSON sobre un archivo único.
 *
 * Encapsula el manejo de backpressure y de errores del stream: si el stream entra
 * en error (p. ej. disco lleno), el error se captura y se propaga en cada `append`
 * o en `close`, de modo que la promesa nunca queda colgada esperando un evento
 * `finish` que no llegará.
 */
export class NdjsonSink {
  private readonly stream: WriteStream;
  private streamError: Error | undefined;

  constructor(readonly filePath: string) {
    this.stream = createWriteStream(filePath, { encoding: "utf8" });
    // Listener permanente: captura el error del stream y evita uncaught exceptions
    // si el consumidor aún no llamó a `close`.
    this.stream.on("error", (error: Error) => {
      this.streamError ??= error;
    });
  }

  /** Serializa y escribe una fila. Rechaza si el stream ya está en error. */
  async append(row: unknown): Promise<void> {
    if (this.streamError !== undefined) {
      throw this.streamError;
    }
    if (!this.stream.write(stringifyNdjson(row))) {
      await waitForDrain(this.stream);
    }
  }

  /** Cierra el stream y espera su `finish`. Rechaza si hubo un error de I/O. */
  async close(): Promise<void> {
    this.stream.end();
    await finished(this.stream);
    if (this.streamError !== undefined) {
      throw this.streamError;
    }
  }

  /** Destruye el stream sin esperar flush (uso en rutas de error). */
  destroy(): void {
    this.stream.destroy();
  }

  /**
   * Destruye el stream y espera su cierre completo (el fd queda libre).
   *
   * Úsalo en rutas de error ANTES de borrar o reemplazar el archivo: sin esta
   * espera, el `open` pendiente del stream puede materializar el archivo
   * después de un `unlink` (carrera open-vs-unlink) y dejar un residuo vacío.
   *
   * Si el stream ya falló (open rechazado, p. ej. el destino es un directorio)
   * o ya estaba destruido, no hay fd pendiente que esperar y se resuelve
   * de inmediato — nunca se cuelga esperando un "close" que no va a llegar.
   */
  async destroyAndWait(): Promise<void> {
    if (this.streamError !== undefined || this.stream.destroyed) {
      this.stream.destroy();
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.stream.once("close", done);
      // Un error tardío (fd ya resuelto) también libera la espera: el unlink
      // posterior es seguro porque el open ya no está pendiente.
      this.stream.once("error", done);
      this.stream.destroy();
    });
  }
}

/**
 * Escritor de archivos para backups. Maneja la creación de directorios,
 * escritura de JSON, NDJSON y archivos binarios dentro del directorio raíz del backup.
 */
export class BackupWriter {
  constructor(private readonly rootDir: string) {}

  /**
   * Resuelve una ruta relativa contra el directorio raíz del backup,
   * validando que no haya intento de path traversal.
   *
   * El chequeo de contención usa el separador de ruta (`${root}${path.sep}`) para
   * evitar el falso positivo de prefijos: una ruta como `<root>HERMANA/x` empieza
   * por `<root>` pero no está dentro del directorio del backup.
   *
   * @param relativePath - Ruta relativa a resolver dentro del directorio del backup.
   * @returns La ruta absoluta resultante.
   * @throws {Error} Si la ruta resuelta escapa del directorio raíz del backup.
   */
  resolvePath(relativePath: string): string {
    const root = path.resolve(this.rootDir);
    const resolved = path.resolve(root, relativePath);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Path traversal attempt blocked: ${relativePath}`);
    }
    return resolved;
  }

  /**
   * Asegura que un directorio exista dentro del backup, creándolo si es necesario.
   *
   * @param relativeDir - Ruta relativa del directorio a crear (por defecto ".").
   * @returns La ruta absoluta del directorio creado o existente.
   */
  async ensureDir(relativeDir = "."): Promise<string> {
    const dir = this.resolvePath(relativeDir);
    await mkdir(dir, { recursive: true });
    return dir;
  }

  /**
   * Escribe un valor como archivo JSON dentro del directorio del backup de forma atómica:
   * escribe primero a `<archivo>.tmp` y luego hace `rename`, de modo que un lector
   * concurrente nunca observe un JSON a medio escribir.
   *
   * @param relativePath - Ruta relativa del archivo a escribir.
   * @param value - Valor a serializar como JSON.
   * @returns La ruta absoluta del archivo escrito.
   */
  async writeJson(relativePath: string, value: unknown): Promise<string> {
    const filePath = this.resolvePath(relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    await writeFile(tmpPath, stringifyJson(value), "utf8");
    await rename(tmpPath, filePath);
    return filePath;
  }

  /**
   * Escribe una lista de filas como archivo NDJSON (una línea por objeto).
   *
   * @param relativePath - Ruta relativa del archivo a escribir.
   * @param rows - Arreglo de filas a serializar en formato NDJSON.
   * @returns La ruta absoluta del archivo escrito.
   */
  async writeNdjson(relativePath: string, rows: readonly unknown[]): Promise<string> {
    const filePath = this.resolvePath(relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, rows.map((row) => stringifyNdjson(row)).join(""), "utf8");
    return filePath;
  }

  /**
   * Abre un stream NDJSON sobre un archivo del backup, respetando el path del writer.
   * Útil cuando se necesitan varios archivos NDJSON en una sola pasada de datos
   * (p. ej. usuarios y sus push targets). El consumidor es responsable de llamar
   * a {@link NdjsonSink.close} (o `destroy` en caso de error).
   *
   * @param relativePath - Ruta relativa del archivo a escribir.
   * @returns El sink abierto, con la ruta absoluta del archivo.
   */
  async openNdjsonSink(relativePath: string): Promise<NdjsonSink> {
    const filePath = this.resolvePath(relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    return new NdjsonSink(filePath);
  }

  /**
   * Escribe filas NDJSON de forma streaming, útil para datasets grandes.
   * La función callback recibe un emisor de filas que respeta el backpressure del stream.
   *
   * Si el stream entra en error o el callback lanza, el stream se destruye y el error
   * se propaga: la promesa nunca queda colgada.
   *
   * @param relativePath - Ruta relativa del archivo a escribir.
   * @param writeRows - Callback que recibe la función append para escribir filas.
   * @returns La ruta absoluta del archivo escrito.
   */
  async writeNdjsonStream(
    relativePath: string,
    writeRows: (append: (row: unknown) => Promise<void>) => Promise<void>,
  ): Promise<string> {
    const sink = await this.openNdjsonSink(relativePath);
    try {
      await writeRows((row) => sink.append(row));
      await sink.close();
    } catch (error) {
      // destroyAndWait: el fd queda libre antes de relanzar, para que el
      // llamador pueda borrar el archivo parcial sin carreras.
      await sink.destroyAndWait();
      throw error;
    }
    return sink.filePath;
  }

  /**
   * Escribe datos binarios como archivo dentro del directorio del backup.
   *
   * @param relativePath - Ruta relativa del archivo a escribir.
   * @param data - Buffer con los datos binarios a guardar.
   * @returns La ruta absoluta del archivo escrito.
   */
  async writeBinary(relativePath: string, data: ArrayBuffer): Promise<string> {
    const filePath = this.resolvePath(relativePath);
    await mkdir(path.dirname(filePath), { recursive: true });
    await writeFile(filePath, Buffer.from(data));
    return filePath;
  }
}

/** Espera el evento `drain` del stream, propagando cualquier `error` que llegue antes. */
function waitForDrain(stream: NodeJS.WritableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      stream.off("drain", onDrain);
      stream.off("error", onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    stream.once("drain", onDrain);
    stream.once("error", onError);
  });
}