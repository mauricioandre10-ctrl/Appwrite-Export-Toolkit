import { randomBytes, randomInt } from "node:crypto";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGIT = "0123456789";
const PASSWORD_LENGTH = 32;
const SAFE_JOB_ID = /^[A-Za-z0-9._-]+$/;

/** Entrada de contraseña temporal asociada a un usuario restaurado. */
export type TempPasswordEntry = {
  /** ID del usuario en el proyecto destino. */
  userId: string;
  /** Email del usuario (si se conoce), para que el operador pueda identificarlo. */
  email?: string;
  /** Contraseña temporal generada aleatoriamente. */
  password: string;
  /** Timestamp ISO 8601 de cuándo se generó. */
  createdAt: string;
};

/** Contenido del archivo JSON que persiste las contraseñas temporales de una importación. */
export type TempPasswordFile = {
  /** ID del job de importación asociado (o un identificador adhoc si no hay job). */
  jobId: string;
  /** Ruta del backup que se importó, como referencia para el operador. */
  backupRoot: string;
  /** Timestamp ISO 8601 de la primera contraseña generada. */
  createdAt: string;
  /** Contraseñas generadas, una por usuario creado. */
  entries: TempPasswordEntry[];
};

/**
 * Genera una contraseña temporal aleatoria de 32 caracteres.
 *
 * La entropía proviene íntegramente de {@link randomBytes}/{@link randomInt}
 * (nunca de IDs públicos del backup). Se garantiza la presencia de al menos
 * una mayúscula, una minúscula y un dígito, y luego se barajan todas las
 * posiciones para que los caracteres garantizados no queden en posiciones fijas.
 *
 * @returns Contraseña de 32 caracteres con mayúscula, minúscula y dígito garantizados.
 */
export function generateTempPassword(): string {
  const chars: string[] = [
    UPPER[randomInt(UPPER.length)]!,
    LOWER[randomInt(LOWER.length)]!,
    DIGIT[randomInt(DIGIT.length)]!,
    ...randomBytes(PASSWORD_LENGTH).toString("base64url").slice(0, PASSWORD_LENGTH - 3).split(""),
  ];

  // Fisher–Yates para no dejar los caracteres garantizados en posiciones fijas.
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }

  return chars.join("");
}

/**
 * Almacén de contraseñas temporales generadas durante una importación.
 *
 * Las contraseñas se persisten UNA SOLA VEZ por operación, fuera del
 * directorio del backup (en `<dirname(backupRoot)>/.temp-passwords/<jobId>.json`),
 * con permisos 0600. El backup puede ser manipulado por quien controla el
 * volumen, por lo que nunca se escriben secretos dentro de él ni se derivan
 * de identificadores públicos.
 *
 * El archivo se reescribe (de forma atómica: `*.tmp` + rename) tras cada
 * contraseña registrada, de modo que un fallo a mitad de la importación no
 * pierde las contraseñas ya generadas.
 */
export class TempPasswordStore {
  readonly filePath: string;

  private readonly directory: string;
  private readonly jobId: string;
  private readonly backupRoot: string;
  private readonly entries: TempPasswordEntry[] = [];

  /**
   * @param backupRoot - Ruta absoluta del backup que se importa.
   * @param jobId - ID del job de importación (opcional). Si no se provee o no
   *   es seguro como nombre de archivo, se genera un identificador adhoc.
   */
  constructor(backupRoot: string, jobId?: string) {
    this.backupRoot = path.resolve(backupRoot);
    this.jobId =
      jobId !== undefined && SAFE_JOB_ID.test(jobId)
        ? jobId
        : `adhoc_${Date.now()}_${randomBytes(4).toString("hex")}`;
    this.directory = path.join(path.dirname(this.backupRoot), ".temp-passwords");
    this.filePath = path.join(this.directory, `${this.jobId}.json`);
  }

  /** Cantidad de contraseñas registradas hasta el momento. */
  get entryCount(): number {
    return this.entries.length;
  }

  /**
   * Registra la contraseña temporal de un usuario y persiste el archivo.
   *
   * @param userId - ID del usuario destino.
   * @param email - Email del usuario (opcional), para identificarlo en el archivo.
   * @param password - Contraseña temporal generada con {@link generateTempPassword}.
   */
  async record(userId: string, email: string | undefined, password: string): Promise<void> {
    const entry: TempPasswordEntry = { userId, password, createdAt: new Date().toISOString() };
    if (email !== undefined) {
      entry.email = email;
    }
    this.entries.push(entry);
    await this.persist();
  }

  private async persist(): Promise<void> {
    const payload: TempPasswordFile = {
      jobId: this.jobId,
      backupRoot: this.backupRoot,
      createdAt: this.entries[0]?.createdAt ?? new Date().toISOString(),
      entries: [...this.entries],
    };

    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, this.filePath);
    // rename no cambia los permisos si el destino ya existía: se fuerzan 0600.
    await chmod(this.filePath, 0o600);
  }
}