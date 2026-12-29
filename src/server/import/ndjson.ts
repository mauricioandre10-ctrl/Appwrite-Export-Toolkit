import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

/**
 * Itera las líneas no vacías de un archivo NDJSON sin cargarlo completo en memoria.
 *
 * Usa un stream de lectura con `readline`, por lo que el uso de memoria es
 * proporcional a la línea más larga y no al tamaño del archivo. Si el archivo
 * no existe, la primera iteración lanza el error de E/S (típicamente ENOENT);
 * el consumidor decide si lo ignora (archivo opcional) o lo reporta.
 *
 * @param filePath - Ruta absoluta del archivo NDJSON a leer.
 * @yields Cada línea no vacía del archivo, sin el salto de línea final.
 */
export async function* streamNdjsonLines(filePath: string): AsyncGenerator<string> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  const reader = createInterface({ input: stream, crlfDelay: Infinity });

  try {
    for await (const line of reader) {
      if (line.trim().length > 0) {
        yield line;
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }
}