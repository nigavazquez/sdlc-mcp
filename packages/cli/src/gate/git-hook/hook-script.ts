import { spawnSync } from 'node:child_process';
import { DEFAULT_AGENTS } from './agent.js';
import { EXIT_DENY } from './ref-check.js';

/**
 * Texto del hook `reference-transaction` de git (historia #546). Lo instala `sdlc init` (H5); acá sólo
 * se genera. Es un sh corto: en `prepared` le pasa stdin a `sdlc gate ref-check --stdin` y traduce su
 * salida a lo que espera git (0 sigue, distinto de 0 aborta la transacción).
 *
 * - El CLI sale 0 (permite) o `EXIT_DENY` (niega). Cualquier otra salida es que se rompió o que no
 *   está: el sh decide con su propia detección de agente (`SDLC_AGENT` o ancestro en la lista).
 *   Agente: niega. Persona: permite, para no trabar a nadie con una instalación rota.
 * - Si había un `core.hooksPath` previo (husky, lefthook) se encadena su `reference-transaction`
 *   después del chequeo, en todos los estados, con el mismo stdin.
 */

export interface HookScriptOptions {
  /**
   * Cómo se invoca el CLI. Default `sdlc` (se resuelve por PATH). Para que un agente no pueda poner un
   * `sdlc` falso en el PATH, `sdlc init` escribe la ruta absoluta.
   */
  cli?: string;
  /**
   * Ruta absoluta de `gate-hook.mjs` (el bundle chico del hook: arranca ~25 ms antes que `sdlc`). Con
   * `entry` el hook corre `node <entry> --stdin`; sin él, `sdlc gate ref-check --stdin`. Mismo código.
   */
  entry?: string;
  /**
   * Ruta absoluta de `node` (con `entry`). `sdlc init` escribe `process.execPath`: un `node` en el PATH lo
   * puede reemplazar un agente por uno que salga 0. Sin la opción se busca `node` en el PATH.
   */
  node?: string;
  /** Binarios que cuentan como agente (`process.gate.agents`); minúsculas, números y guiones. */
  agents?: readonly string[];
  /** Directorio del `core.hooksPath` anterior, cuyo `reference-transaction` se ejecuta después. */
  previousHooksDir?: string;
  /** Shebang con `-p` (default). `false` sólo si el `/bin/sh` de la máquina no lo acepta (`shAcceptsPrivileged`). */
  privileged?: boolean;
}

/**
 * Con `-p` bash (que es `/bin/sh` en macOS y Fedora) no toma del entorno opciones, funciones ni archivos de inicio, así
 * que el sh del hook decide igual con cualquier entorno. Va en el shebang: adentro del script ya sería tarde.
 */
export const PRIVILEGED_SHEBANG = '#!/bin/sh -p';
/** Para un `/bin/sh` que no acepta `-p` (el ash de busybox): ése tampoco toma nada de eso del entorno. */
export const PLAIN_SHEBANG = '#!/bin/sh';

/** ¿El `/bin/sh` de esta máquina acepta `-p`? Ante la duda (no se pudo lanzar) sí: el shebang simple es la excepción. */
export function shAcceptsPrivileged(): boolean {
  const r = spawnSync('/bin/sh', ['-p', '-c', ':'], { env: {}, stdio: 'ignore', timeout: 5000 });
  return r.status === null || r.status === 0;
}

/**
 * Las únicas variables que el hook le pasa a node (y node a los `git` que lanza). El resto del entorno lo arma quien
 * corre git: node lee de ahí por dónde sale a la red, en qué certificados confía y qué código carga, y cada versión
 * agrega variables. Si el código del hook empieza a leer otra, va acá (lo exige git-hook-env-list.test.ts).
 */
export const HOOK_ENV: readonly string[] = [
  'HOME', // credenciales (`~/.config/sdlc`) y config global de git (`safe.directory`)
  'XDG_CONFIG_HOME', // lo mismo, si la persona lo movió
  'PATH', // el `git` que lanza el hook y el `node` del shebang de `sdlc`
  'SDLC_AGENT', // marca de sesión de agente
  // Con éstas el hook NIEGA (repo, árbol o namespace redirigido) o reconoce un push recibido.
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
  // Qué config usa git y de quién acepta el repo (`safe.directory`): sin ellas los git del hook pueden rechazar uno
  // que el de afuera aceptó.
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'SUDO_UID',
];

/**
 * `env` del sistema (ruta absoluta: el PATH lo arma quien corre git) con el entorno vacío más `HOOK_ENV`. En sh POSIX
 * `${V+"V=$V"}` es una sola palabra con el valor exacto, o ninguna si la variable no está definida; no lanza procesos.
 */
export const CLEAN_NODE_ENV = `/usr/bin/env -i ${HOOK_ENV.map((v) => `\${${v}+"${v}=$${v}"}`).join(' ')}`;

const AGENT_NAME = /^[a-z0-9-]+$/;

/** Entre comillas simples para sh. */
export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Marca de los hooks cuyo bundle lee el modo de `<git dir común>/sdlc/mode`. El harness sólo confía en un hook con
 * esta marca: uno anterior (que lee `git_hook` de la config) puede dejar pasar un commit que el harness ya no lee.
 */
export const HOOK_MODE_MARK = '# sdlc gate: modo en sdlc/mode (v2)';

export function referenceTransactionHook(opts: HookScriptOptions = {}): string {
  const agents = opts.agents ?? DEFAULT_AGENTS;
  for (const a of agents) {
    if (!AGENT_NAME.test(a)) throw new Error(`agente inválido para el hook: ${JSON.stringify(a)}`);
  }
  const cli = shQuote(opts.cli ?? 'sdlc');
  const entry = opts.entry ? shQuote(opts.entry) : undefined;
  const node = shQuote(opts.node ?? 'node');
  // Node corre sólo con `HOOK_ENV`, con `entry` y con `cli`: el resto del entorno de quien lanzó git no puede cambiar
  // qué decide el hook ni a quién le pregunta (RFC gate-observe-a-enforce, cambio 9).
  const run = `${CLEAN_NODE_ENV} ${entry ? `${node} ${entry} --stdin` : `${cli} gate ref-check --stdin`}`;
  const present = entry
    ? `[ -f ${entry} ] && command -v ${node} >/dev/null 2>&1`
    : `command -v ${cli} >/dev/null 2>&1`;
  const prev = opts.previousHooksDir ? shQuote(opts.previousHooksDir) : undefined;
  const pattern = agents.length ? agents.join('|') : '-';

  return `${opts.privileged === false ? PLAIN_SHEBANG : PRIVILEGED_SHEBANG}
# sdlc gate: hook reference-transaction. Lo escribe \`sdlc init\`; no se edita a mano.
${HOOK_MODE_MARK}
state=$1
# Las utilidades del sistema ganan sobre un PATH que armó quien corre git (ps, tr, mktemp, cat).
PATH=/usr/bin:/bin:$PATH
${
  prev
    ? `prev=${prev}
tmp=$(mktemp) || exit 1
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chain() {
  if [ -x "$prev/reference-transaction" ]; then "$prev/reference-transaction" "$state" < "$tmp"; return $?; fi
  return 0
}
[ "$state" = prepared ] || { chain; exit $?; }`
    : `[ "$state" = prepared ] || exit 0
chain() { return 0; }`
}

is_agent() {
  [ -n "\${SDLC_AGENT:-}" ] && return 0
  pid=$$
  n=0
  while [ "$n" -lt 32 ] && [ "\${pid:-0}" -gt 1 ]; do
    line=$(ps -o ppid=,comm= -p "$pid" 2>/dev/null) || return 1
    set -- $line
    [ $# -ge 2 ] || return 1
    pid=$1
    shift
    comm="$*"
    name=$(printf '%s' "\${comm##*/}" | tr 'A-Z' 'a-z')
    case "$name" in ${pattern}) return 0;; esac
    n=$((n + 1))
  done
  return 1
}

broken() {
  if is_agent; then
    echo "sdlc: el hook de git no pudo correr el CLI ($1): en una sesión de agente se niega." >&2
    echo 'Próximo paso: verificá que sdlc esté instalado (corré sdlc doctor) o pedile a una persona que lo arregle desde su terminal.' >&2
    exit 1
  fi
  chain
  exit $?
}

${present} || broken "no está instalado o no está en el PATH"
${prev ? `${run} < "$tmp"` : run}
rc=$?
case $rc in
  0) chain; exit $? ;;
  ${EXIT_DENY}) exit 1 ;;
esac
broken "salió con $rc"
`;
}
