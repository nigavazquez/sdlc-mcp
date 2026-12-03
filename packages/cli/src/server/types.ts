/** Lo que `init` y `credentials` comparten: el prompter y el acceso a docker. */

export interface ServerPrompter {
  ask(question: string, defaultValue?: string): Promise<string>;
  /** Entrada con eco apagado. */
  secret(question: string): Promise<string>;
  confirm(question: string): Promise<boolean>;
}

export interface Docker {
  /** `docker compose version --short`, o undefined si no hay docker/compose. */
  composeVersion(): Promise<string | undefined>;
  /** `docker compose <args>` con cwd en el directorio de la instancia. */
  compose(dir: string, args: string[]): Promise<{ code: number; output: string }>;
  /**
   * `docker volume inspect <nombre>`: true si existe, false si Docker responde que no,
   * undefined si no pudo consultar (Docker caído, o sin respuesta en ~5 s). Opcional: sin él, init no chequea.
   */
  volumeExists?(volume: string): Promise<boolean | undefined>;
  /**
   * `docker compose <args>` interactivo: stdin y stderr van a la terminal (ahí aparece
   * la URL de login) y stdout se captura (la credencial). `env` se suma al entorno.
   */
  composeAuth(dir: string, args: string[], env: Record<string, string>): Promise<{ code: number; stdout: string }>;
}

/** Lo que además usan `upgrade` y `rollback`: pull suelto y comandos con stdin/stdout binarios. */
export interface DockerOps extends Docker {
  /** `docker pull <imagen>`: no toca la instancia. */
  pull(image: string): Promise<{ code: number; output: string }>;
  /** `docker compose <args>` capturando stdout tal cual (el dump de la base). */
  composeCapture(dir: string, args: string[]): Promise<{ code: number; stdout: Buffer; stderr: string }>;
  /** `docker compose <args>` con `input` por stdin (la restauración). */
  composeInput(dir: string, args: string[], input: Buffer): Promise<{ code: number; output: string }>;
}
