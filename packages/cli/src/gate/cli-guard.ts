import { classify, textOf } from './protected-read.js';
import { scanShell, type Simple, type Word } from './shell-scan.js';

/**
 * El agente sólo corre con el CLI de sdlc los subcomandos de la lista de permitidos. El CLI publicado antes de
 * este cambio no pide TTY ni mira la sesión de agente en `init`, `uninstall` ni `bypass`: la regla tiene que
 * estar en el harness y no puede ser una lista de prohibidos (una variable o un flag previo la esquiva).
 *
 * Una invocación del CLI es un comando simple (tras `env`, `timeout`, `sudo`…) que es `sdlc`/`sdlc.mjs`/`cli.mjs`, o un
 * lanzador (`npx`, `pnpm dlx`, `yarn dlx`, `bunx`, `npm exec`, `node <ruta>`…) con `@nigav/sdlc` o esos nombres entre
 * sus palabras. El subcomando es la primera palabra que no es una opción después del CLI: `--server X init` o
 * `-C dir init` no la dejan pasar porque `X` o `dir` no son un subcomando permitido.
 *
 * Además hay una regla de texto (`textRule`) para lo que la lista de permitidos no ve. Si el comando entero menciona el
 * CLI (`sdlc`, `@nigav/`, `cli.mjs`, `cli.ts`, `gate.mjs`, `gate-hook.mjs`):
 * 1. Cada comando de la línea tiene que ser de un conjunto conocido (`knownCommand`): lectura segura (protected-read),
 *    texto libre (`git commit -m`, `gh --body`), consumidor seguro de un pipe (grep, head, tail, wc, sort sin
 *    `--compress-program`, jq, tee…), package script (`pnpm|npm|yarn test|run|build|lint|typecheck`, `exec` sólo con
 *    vitest, jest, tsc, eslint, prettier, biome, playwright), invocación literal permitida del CLI, o navegación
 *    inocua (`cd`, `true`, `:`, `echo`). Con cualquier otro comando (`sh`, una función, un archivo que se ejecuta, un
 *    compuesto con comandos raros) cuenta el texto de TODOS los comandos, lecturas seguras incluidas.
 * 2. Si algo que recibe entrada de otro comando (el que sigue a `|`, `<`, `<<<`, heredoc, o todos si hay `| {`, `>(`,
 *    `<(`, `coproc`) no es un consumidor seguro, se niega sin buscar el verbo: lo que recibe es código y el verbo se
 *    puede fragmentar con sintaxis de shell. Lo mismo con `sh -c`/`eval` cuyo cuerpo menciona el CLI y tiene `\`, `$`,
 *    comillas vacías o `%s`.
 * 3. Si en el texto contado hay una palabra suelta `uninstall`, `init`, `bypass` o `--git-hook`, se niega.
 * 3b. Antes de todo, y sin mirar posiciones ni envoltorios (`cliThenVerb`): en un mismo comando simple, una palabra que puede
 *    ser el CLI o que no se resuelve (`$X`, `$(…)`, una llave, un glob) seguida de una palabra que puede ser exactamente
 *    un verbo prohibido. Cada palabra tiene un conjunto acotado de lecturas (`readingsInfo`: minúsculas, `{a,b}` y `{a..e}`
 *    abiertas hasta punto fijo, valores por defecto de `${X:-v}`, variables quitadas, llaves sueltas quitadas). Si algo no se
 *    resuelve con certeza (rango que no abre, tope de lecturas o de largo, glob) la palabra queda `unknown` y, si no es una
 *    ruta, un archivo ni una opción, cuenta como verbo posible. Igualdad exacta: `init.ts` o `install` no cuentan.
 * 4. Una palabra dinámica (variable, `$(…)`, backticks) en el mismo comando que el CLI, que no sea la opción de un
 *    subcomando de sólo lectura (`doctor`, `gate status|report|repros`), también se niega.
 *
 * Residuo aceptado (el gate es una baranda, no un sandbox; va al runbook): (0) otros intérpretes con una llamada a `system`
 * o con backticks (awk, perl, python3, ruby, osascript) y `git -c alias.x='!…' x`; (1) un ataque en dos pasos sin mencionar el
 * CLI en el mismo comando (copiar el binario en un comando y ejecutarlo con otro nombre en otro); (2) el verbo
 * fragmentado dentro de un intérprete (`node -e "'unin'+'stall'"`, `python3 -c`, `perl -e`), o dentro de un argumento de
 * una lectura segura cuando la línea sólo tiene comandos conocidos; (3) código arbitrario que edita `.git` o el harness
 * sin nombrar el CLI; (4) lo que ejecutan las herramientas de la lista blanca por su configuración (`--config` o plugins
 * de vitest, jest, eslint, prettier…); (5) los filtros y `textconv` de git; (6) `rev` y `tr` (rot13) que arman el comando sin mencionar el CLI; escrituras que no se reconocen sin el verbo
 * en la línea (`curl -o`, `wget -O`, `tar`, `unzip`, `git checkout -- package.json`, `git apply`, `sed w`, `node -e writeFileSync`)
 * seguidas de un package script, y comandos de otros pasos (`./x.sh`, `make`, `builtin source`, `sh -c 'sdlc "$@"'` con
 * argumentos de xargs o find); (7) la herramienta Write o Edit (no pasa por este guard) seguida de un package script; los
 * scripts del repo que ya llaman al CLI; un glob o una ruta dinámica que arma el nombre (`sd[l]c`); `base64`/`xxd` que
 * arman el comando sin mencionar el CLI en la línea. La mitigación de fondo es que, tras el
 * rollout, el CLI publicado exija TTY y niegue estos subcomandos en sesión de agente (esta versión lo hace): un CLI
 * publicado antes no.
 */

const CLI_NAME = /(^|\/)(?:sdlc|sdlc\.mjs|cli\.mjs)$/i;
const CLI_PACKAGE = /^(?:@nigav\/sdlc|sdlc)(?:@[^/\s]*)?$/i;
const RUNNERS = new Set(['node', 'nodejs', 'deno', 'tsx', 'bun']);
const WRAPPERS = new Set(['env', 'timeout', 'sudo', 'nohup', 'nice', 'command', 'exec', 'time', 'doas', 'stdbuf', 'setsid', 'caffeinate']);
export const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
/** Opciones de los envoltorios que llevan un valor aparte. */
const WRAPPER_VALUE_OPTS = new Set(['-u', '-g', '-n', '-s', '-k', '-C', '-p', '-h', '--user', '--group', '--signal']);

/** Subcomandos de sólo lectura (o que no tocan el gate del repo) que el agente sí puede correr. */
// `agent` no está: un agente no lanza otro agente por el CLI (`agent run … -- <comando>` corre cualquier cosa).
const ALLOWED = new Set(['version', '--version', 'doctor', 'eval', 'catalog', 'login', 'help', '--help', '-h']);
const ALLOWED_SECOND = new Map<string, ReadonlySet<string>>([
  ['gate', new Set(['status', 'repros', 'report'])],
  ['server', new Set(['doctor'])],
]);

export interface CliDenial {
  reason: string;
  next: string;
}

const NEXT =
  'el agente sólo corre `sdlc doctor`, `sdlc gate status|repros|report`, `sdlc eval`, `sdlc catalog`, `sdlc login`, `sdlc server doctor` y `--version`; ' +
  '`init`, `uninstall`, `bypass` y el resto los corre una persona desde una terminal fuera de la sesión del agente';

const base = (w: Word) => w.text.split('/').pop() ?? w.text;

/** Saca los envoltorios (`env A=1`, `timeout 5`, `sudo -u x`…) del principio. */
function unwrap(words: Word[]): Word[] {
  let i = 0;
  while (i < words.length) {
    const name = base(words[i]!);
    if (!WRAPPERS.has(name)) break;
    i++;
    while (i < words.length) {
      const t = words[i]!.text;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
      else if (t.startsWith('-')) i += WRAPPER_VALUE_OPTS.has(t) ? 2 : 1;
      else if (/^\d+(?:\.\d+)?[smhd]?$/.test(t)) i++;
      else break;
    }
  }
  return words.slice(i);
}

/** Lanzadores de paquetes: el paquete puede ir por nombre. Con `pnpm`, `yarn`, `npm` y `bun` sólo tras `dlx`, `exec` o `x`. */
const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);
const PM_RUNNERS = new Set(['pnpm', 'yarn', 'npm', 'bun', 'corepack', 'volta']);
const PM_EXEC = new Set(['dlx', 'exec', 'x']);
const ANY_POSITION = /^@nigav\/sdlc(?:@[^/\s]*)?$/i;

/** Variables que la línea arma con un valor dinámico o con `+=`: una variable así puede ser el CLI o el verbo. */
let taintedVars: ReadonlySet<string> = new Set();
/** Todas las variables que la línea asigna. */
let assignedVars: ReadonlySet<string> = new Set();
/** Los valores (texto) que la línea le asigna a cada variable. */
let assignedValues: ReadonlyMap<string, readonly string[]> = new Map();

/**
 * Nombres de las variables que la palabra usa (`$X`, `${X}`, `${(f)X}`, `${#X}`). Recorre a mano, y no con una expresión
 * regular, para que el costo sea lineal: con muchos `$(` sin cerrar, la expresión buscaba el `)` hasta el final desde cada uno.
 */
export function variableRefs(text: string): string[] {
  const refs: string[] = [];
  const flags = /[=~^#+@]*/y;
  const name = /[A-Za-z_][A-Za-z0-9_]*/y;
  // El próximo `)` y el fin de la última tanda de signos se recuerdan: varios `$` pueden compartirlos.
  let close = -1;
  let run = { from: 0, to: -1 };
  for (let at = text.indexOf('$'); at !== -1; at = text.indexOf('$', at + 1)) {
    let i = at + 1;
    if (text[i] === '{') i++;
    if (text[i] === '(') {
      if (close !== Infinity && close <= i) {
        const next = text.indexOf(')', i + 1);
        close = next === -1 ? Infinity : next;
      }
      if (close === Infinity) continue;
      i = close + 1;
    }
    if (i < run.from || i > run.to) {
      flags.lastIndex = i;
      flags.exec(text);
      run = { from: i, to: flags.lastIndex };
    }
    name.lastIndex = run.to;
    const found = name.exec(text);
    if (!found) continue;
    refs.push(found[0]);
    // Lo ya leído no vuelve a contar: se sigue después del nombre.
    at = name.lastIndex - 1;
  }
  return refs;
}

/**
 * ¿Una palabra dinámica en posición de comando puede ser el CLI? Si nombra el CLI (`$(which sdlc)`) sí. Si usa una variable que
 * la misma línea asigna, sólo si algún valor asignado nombra el CLI; con una variable que la línea no asigna (`$X init`) no se
 * sabe y cuenta. Lo que se arma al ejecutar sin nombrar el CLI (`BIN=$(which node); $BIN x.js`) es residuo y no cuenta.
 */
function couldBeCliWord(text: string): boolean {
  if (/sdlc|cli\.mjs|@nigav\//i.test(text)) return true;
  const refs = variableRefs(text);
  if (refs.length === 0) return true;
  return refs.some((r) => {
    const values = assignedValues.get(r);
    return values === undefined || values.some((v) => /sdlc|cli\.mjs|@nigav\//i.test(v));
  });
}

/** ¿La palabra se arma con una variable que la misma línea asigna? */
const referencesAssigned = (text: string): boolean => variableRefs(text).some((r) => assignedVars.has(r));

/** Una palabra con forma de CLI que cuenta como armador: tiene letras propias o se arma con una variable asignada en la línea. */
const qualifiesAsCli = (w: Word): boolean => possibleCli(w) && ((/[sdlc]/i.test(pureLiteral(w.text)) && !pureLiteral(w.text).startsWith('.') && 'sdlc'.includes(pureLiteral(w.text).toLowerCase()) && pureLiteral(w.text).length >= 2) || referencesAssigned(w.text) || /[$`]/.test(w.text) && /`|\$\(/.test(w.text) && taintedVars.size > 0);

/**
 * ¿Esta palabra puede ser el CLI sin que se vea en el texto? Una palabra dinámica que no es una variable sola (`${X}dlc`,
 * `$(printf s)$(printf dlc)`) o que no se resuelve del todo (`sd[l]c`) y cuyas letras literales caben en el nombre del CLI.
 * Una variable sola (`$EDITOR`) no cuenta.
 */
function possibleCli(w: Word): boolean {
  const expands = /[$`]/.test(w.text);
  if (!expands && !readingsInfo(w.text).unknown) return false;
  if (w.bareVariable) {
    // Una variable sola no es el CLI, salvo que la línea la haya armado (`X=$(…)`, `X+=c`).
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(w.text)?.[1];
    return name !== undefined && taintedVars.has(name);
  }
  const literal = w.text
    .replace(/\$\([^()]*\)|`[^`]*`|(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?|\$[@*#?$!0-9-]/g, '')
    .replace(/[*?[\]{}(),!]/g, '')
    .toLowerCase();
  // Sin variable ni sustitución, una palabra que sólo es glob (`[`, `[[`, `*`) no es el CLI.
  if (!expands && literal.length === 0) return false;
  return literal.length <= 12 && /^[sdlcmjsi.]*$/.test(literal);
}

/** Índice de la palabra que es el CLI dentro de un comando ya sin envoltorios, o -1 si el comando no lo invoca. */
function cliIndex(words: Word[]): number {
  const first = words[0];
  if (!first) return -1;
  if (CLI_NAME.test(first.text) || possibleCli(first)) return 0;
  const runner = base(first);
  let from = 1;
  let byName = PACKAGE_RUNNERS.has(runner);
  if (PM_RUNNERS.has(runner)) {
    const verb = words.findIndex((w, k) => k > 0 && !w.text.startsWith('-'));
    if (verb === -1 || !PM_EXEC.has(words[verb]!.text)) return -1;
    from = verb + 1;
    byName = true;
  } else if (!byName && !RUNNERS.has(runner)) {
    // Cualquier otro prefijo (`arch -arm64`, `ionice`, `flock`, `$NPX`…): `@nigav/sdlc` en cualquier posición es el CLI.
    return words.findIndex((w, k) => k > 0 && ANY_POSITION.test(w.text));
  }
  for (let i = from; i < words.length; i++) {
    const t = words[i]!.text;
    if (CLI_NAME.test(t)) return i;
    if (byName && CLI_PACKAGE.test(t)) return i;
    if (byName && t.startsWith('--package=') && /sdlc/.test(t)) {
      // `npx --package=@nigav/sdlc sdlc <sub>`: el CLI es la siguiente palabra que no es opción.
      const j = words.findIndex((w, k) => k > i && !w.text.startsWith('-'));
      return j === -1 ? words.length - 1 : j;
    }
  }
  return -1;
}

function check(words: Word[]): CliDenial | undefined {
  const args = unwrap(words);
  const at = cliIndex(args);
  if (at === -1) return undefined;
  const rest = args.slice(at + 1);
  const sub = rest.find((w) => !w.text.startsWith('-') || w.dynamic);
  // Una palabra que sólo PUEDE ser el CLI (`$X`, `$(which node)`, `${a%q}`) cuenta como el CLI únicamente si la sigue un verbo
  // protegido escrito: nunca por un subcomando desconocido (`$ADB devices`, `$G build`, `$KC get pods`).
  const viaDynamic = !CLI_NAME.test(args[at]!.text) && !CLI_PACKAGE.test(args[at]!.text) && !ANY_POSITION.test(args[at]!.text) && possibleCli(args[at]!);
  if (viaDynamic) {
    const written = rest.find((w) => readings(w.text).some(isVerbReading));
    if (!written || !couldBeCliWord(args[at]!.text)) return undefined;
    return { reason: 'la palabra del comando puede ser el CLI de sdlc y le sigue init, uninstall, bypass o --git-hook', next: NEXT };
  }
  // Sin subcomando: uso o versión. Las opciones solas (`--help`, `--version`) no hacen nada en el gate.
  if (!sub) return undefined;
  const shown = sub.text.length > 40 ? `${sub.text.slice(0, 37)}...` : sub.text;
  if (sub.dynamic) {
    return { reason: `el subcomando del CLI de sdlc no se puede resolver a un literal (${shown})`, next: NEXT };
  }
  const subLower = sub.text.toLowerCase();
  if (ALLOWED.has(subLower)) return undefined;
  // `--help` y `--version` solos tras el subcomando imprimen y salen (cli.ts no los atiende con más argumentos): no son un verbo protegido. Con `init`, `uninstall` o `bypass` se sigue negando.
  if (!readings(sub.text).some(isVerbReading) && rest.slice(rest.indexOf(sub) + 1).length === 1 && ['--help', '-h', '--version'].includes(rest[rest.indexOf(sub) + 1]!.text)) return undefined;
  const second = ALLOWED_SECOND.get(subLower);
  if (second) {
    const after = rest.slice(rest.indexOf(sub) + 1).find((w) => !w.text.startsWith('-') || w.dynamic);
    if (after && !after.dynamic && second.has(after.text.toLowerCase())) return undefined;
    if (!after) return { reason: `\`sdlc ${sub.text}\` sin un subcomando de sólo lectura no se puede correr desde el agente`, next: NEXT };
  }
  return { reason: `\`sdlc ${shown}\` no se puede correr desde el agente`, next: NEXT };
}

/** Lo que nombra al CLI en un texto ya sin comillas. `sdlc-mcp` (el nombre del repo) no cuenta. */
const CLI_MENTION = /(?<![A-Za-z0-9_-])sdlc(?![A-Za-z0-9_-])|@nigav\/|(?<![A-Za-z0-9_-])cli\.(?:mjs|ts)(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])gate(?:-hook)?\.mjs(?![A-Za-z0-9_-])/gi;

/** Lo que antecede a un valor de opción que suele llevar un usuario, una base o un nombre (`psql -U sdlc -d sdlc`). */
const VALUE_OPTION_BEFORE = /(?:^|\s)(?:-[UudD]|--(?:name|user|username|dbname|database|project))\s+$/;
/** Subcomandos del gestor de paquetes que nombran un paquete sin ejecutarlo (`npm view @nigav/sdlc`, `npm add @nigav/sdlc`). */
const PACKAGE_NAMED_BEFORE = /(?:^|[\s;&|(])(?:view|info|show|add|remove|rm|update|up|ls|list|outdated|publish|pack|dist-tag|deprecate|uninstall|install|i)\s+(?:-\S+\s+)*$/;

/**
 * ¿Esta aparición nombra al CLI como algo que se puede ejecutar? Dejan de contar las que son parte de otra cosa: el ámbito
 * `@sdlc/core`, la carpeta `~/.sdlc/`, un host o archivo (`sdlc.example.com`, `sdlc.config.yaml`), un
 * `usuario:clave@host` o una imagen (`sdlc:local`), el valor de `-U`/`-d`/`--name`, `X=sdlc`, y el paquete `@nigav/sdlc`
 * cuando lo nombra `npm view`, `add` o `install` (con `--filter` sí cuenta: corre los scripts del paquete). Mira sólo unos caracteres a cada lado: el costo es lineal.
 */
function executableMention(text: string, at: number, hit: string): boolean {
  const before = text.slice(Math.max(0, at - 60), at);
  const after = text[at + hit.length] ?? '';
  if (/^sdlc$/i.test(hit)) {
    // El `sdlc` de `@nigav/sdlc` es el paquete: lo decide la misma regla que para `@nigav/`.
    if (/@nigav\/$/i.test(text.slice(Math.max(0, at - 7), at))) return !PACKAGE_NAMED_BEFORE.test(text.slice(Math.max(0, at - 67), at - 7));
    const prev = text[at - 1] ?? '';
    if (prev === '@' || prev === '.' || prev === '=') return false;
    if (after === ':' && /^:[A-Za-z0-9]/.test(text.slice(at + hit.length, at + hit.length + 2))) return false;
    if (after === '.' && !/^\.mjs(?![A-Za-z0-9_-])/i.test(text.slice(at + hit.length, at + hit.length + 6))) return false;
    if (VALUE_OPTION_BEFORE.test(before)) return false;
    return true;
  }
  if (hit.toLowerCase() === '@nigav/') {
    return !PACKAGE_NAMED_BEFORE.test(before);
  }
  return true;
}

function mentionsIn(text: string): boolean {
  for (const m of text.matchAll(CLI_MENTION)) if (executableMention(text, m.index!, m[0])) return true;
  return false;
}

/**
 * Resuelve los escapes que un `printf`, `echo -e`, `$'…'` o un JSON dejan en el texto (`\n \t \r \\ \" \' \xNN \NNN`)
 * y saca las comillas: `'#!/bin/sh\nsdlc uninstall\n'` pasa a tener `sdlc` y `uninstall` como palabras sueltas.
 */
const safeChar = (n: number): string => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');

export function decodeEscapes(text: string): string {
  return text
    .replace(/\\U([0-9a-fA-F]{1,8})/g, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/\\u([0-9a-fA-F]{1,4})/g, (_, h: string) => safeChar(parseInt(h, 16)))
    .replace(/\\0([0-7]{1,3})/g, (_, o: string) => safeChar(parseInt(o, 8)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)))
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '\r')
    .replace(/\\(["'\\])/g, '$1')
    .replace(/\$'/g, "'")
    .replace(/["']/g, '');
}

/**
 * Resuelve el valor por defecto de una expansión `${NOMBRE<op>palabra}` (op `:-`, `-`, `:=`, `=`, `:+`, `+`, `:?`, `?`),
 * con flags de zsh `(…)`, `= ~ ^ # ! + @`, nombre vacío, anidado o especial y subíndice. Si no es de esa forma la deja igual.
 * Las clases excluyen los paréntesis y las llaves: no hay retroceso que crezca con la entrada.
 */
const DEFAULT_FORM = /^(?:\([^(){}]*\))*[=~^#!+@]*(?:[A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?$!-]|\$\{[^{}]*\})?(?:\[[^\]{}]*\])?:?[-=+?]([\s\S]*)$/;

/**
 * `${X:-sdlc}` pasa a `sdlc`. Una sola pasada con una pila: cada `}` cierra la expansión abierta más adentro, así que
 * los niveles de anidado no tienen tope y el costo es lineal.
 */
function expandDefaults(text: string): string {
  const stack: string[] = [];
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '$' && text[i + 1] === '{') {
      stack.push(buf);
      buf = '';
      i++;
    } else if (c === '}' && stack.length > 0) {
      const m = DEFAULT_FORM.exec(buf);
      buf = stack.pop()! + (m ? m[1]! : `\${${buf}}`);
    } else {
      buf += c;
    }
  }
  while (stack.length > 0) buf = `${stack.pop()!}\${${buf}`;
  return buf;
}

/** Las expansiones `${…}` quitadas del todo: `${X}install` pasa a `install`. */
const stripExpansions = (text: string): string => text.replace(/\$\{[^{}]*\}/g, '');

/** Las lecturas del texto sobre las que se busca el CLI y el verbo: crudo, con escapes resueltos y con las expansiones resueltas. */
export function textViews(text: string): string[] {
  const decoded = decodeEscapes(text);
  return [text, decoded, expandDefaults(text), expandDefaults(decoded), stripExpansions(text), stripExpansions(decoded)];
}

const mentionsCli = (text: string): boolean => textViews(text).some(mentionsIn);
const VERB_TOKENS = new Set(['uninstall', 'init', 'bypass']);

const isVerbReading = (r: string): boolean => VERB_TOKENS.has(r) || r.startsWith('--git-hook');
const isCliReading = (r: string): boolean => CLI_NAME.test(r) || CLI_PACKAGE.test(r);

// ---------------------------------------------------------------------------------------------------------------------
// Lecturas de una palabra. Una sola función lineal que dice qué puede ser una palabra una vez que el shell la resuelve:
// minúsculas, con cada `{a,b}` abierta en sus alternativas, con el valor por defecto de las `${X:-v}` y con las variables
// quitadas. El conjunto tiene tope (no crece con la entrada). Las comillas y las barras ya las sacó el lector.
// ---------------------------------------------------------------------------------------------------------------------

const MAX_READINGS = 32;

const MAX_BRACE_WORD = 512;

/** `{a..e}` o `{1..9}` abierto con tope; `undefined` si no se puede abrir con certeza (paso, rango grande, mezcla). */
function openRange(body: string): string[] | undefined {
  const m = /^([A-Za-z]|\d{1,3})\.\.([A-Za-z]|\d{1,3})$/.exec(body);
  if (!m) return undefined;
  const isNum = /^\d/.test(m[1]!);
  if (isNum !== /^\d/.test(m[2]!)) return undefined;
  const from = isNum ? Number(m[1]) : m[1]!.charCodeAt(0);
  const to = isNum ? Number(m[2]) : m[2]!.charCodeAt(0);
  if (Math.abs(to - from) >= MAX_READINGS) return undefined;
  const step = from <= to ? 1 : -1;
  const out: string[] = [];
  for (let v = from; ; v += step) {
    out.push(isNum ? String(v) : String.fromCharCode(v));
    if (v === to) break;
  }
  return out;
}

/**
 * Abre cada `{a,b}` y `{a..b}` (no las `${…}`) hasta que no quede ninguna, sin repetidos y con tope de lecturas y de largo.
 * `unknown`: algo no se pudo resolver con certeza (rango que no abre, tope alcanzado, palabra demasiado larga).
 */
function braceExpand(text: string): { list: string[]; unknown: boolean } {
  if (text.length > MAX_BRACE_WORD) return { list: [text], unknown: text.includes('{') };
  let results = [text];
  let unknown = false;
  for (let pass = 0; pass < 64; pass++) {
    const next = new Set<string>();
    let changed = false;
    for (const s of results) {
      let expanded = false;
      let open = s.indexOf('{');
      while (open !== -1 && !expanded) {
        let j = open + 1;
        while (j < s.length && s[j] !== '{' && s[j] !== '}') j++;
        if (s[j] === '}' && (open === 0 || s[open - 1] !== '$')) {
          const body = s.slice(open + 1, j);
          let alts: string[] | undefined;
          if (body.includes(',')) alts = body.split(',');
          else if (body.includes('..')) {
            alts = openRange(body);
            if (!alts) unknown = true;
          }
          if (alts) {
            for (const a of alts) next.add(s.slice(0, open) + a + s.slice(j + 1));
            expanded = changed = true;
          }
        }
        open = s.indexOf('{', open + 1);
      }
      if (!expanded) next.add(s);
    }
    if (next.size > MAX_READINGS) {
      unknown = true;
      results = [...next].slice(0, MAX_READINGS);
      break;
    }
    results = [...next];
    if (!changed) break;
    if (pass === 63) unknown = true;
  }
  return { list: results, unknown };
}

/** Las variables quitadas del todo (`sd$Xlc` → `sdlc`, `${X}install` → `install`). */
const stripVars = (s: string): string => s.replace(/\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[@*#?$!0-9-]/g, '');

/**
 * Qué puede ser la palabra (minúsculas, sin repetidos, a lo sumo `MAX_READINGS`), y si algo no se pudo resolver con
 * certeza (`unknown`: rango que no abre, tope alcanzado, glob, `${` sin cerrar).
 */
export function readingsInfo(text: string): { list: string[]; unknown: boolean } {
  const out = new Set<string>();
  let unknown = false;
  const add = (s: string): void => {
    if (out.size < MAX_READINGS) out.add(s.toLowerCase());
    else unknown = true;
  };
  const expanded = braceExpand(text);
  if (expanded.unknown) unknown = true;
  for (const b of expanded.list) {
    const d = expandDefaults(b);
    add(b);
    add(d);
    add(stripVars(b));
    add(stripVars(d));
    // Llaves que no abren (`{i}nit`): el shell las deja, pero se lee también sin ellas.
    add(stripVars(d).replace(/[{}]/g, ''));
    add(stripVars(d).replace(/\(#[^()\n]*\)/g, ''));
    if (/[*?[]/.test(b) || /\$\{/.test(stripVars(b))) unknown = true;
    // Un `(` en la palabra es un grupo de glob (`(i)nit`, `(#i)INIT`) y un `$(`/backtick arma texto que no se conoce.
    // Letras pegadas a una sustitución (`$(printf in)it`, `s$(…)dlc`): el resultado puede armar un verbo.
    if ((b.includes('$(') || b.includes('`')) && /[A-Za-z]/.test(b.replace(/\$\([^()]*\)|`[^`]*`/g, ''))) unknown = true;
    if (/[()`]/.test(b)) {
      if (/(?:^|[^$<>={])\(/.test(b)) unknown = true;
      add(stripVars(d).replace(/[()`]/g, ''));
    }
  }
  return { list: [...out], unknown };
}

export const readings = (text: string): string[] => readingsInfo(text).list;

const isDynamicWord = (w: Word): boolean => w.dynamic || w.text.includes('$') || w.text.includes('`');

/** Lo que el shell resuelve en ejecución (glob, variable, sustitución) pasa a ser este comodín. */
const WILDCARD = '\u0000';
const NEGATION = '\u0001';

/** Reemplaza `$(…)`, `$((…))` y `` `…` `` (paréntesis apareados) por un comodín; lo sin cerrar llega hasta el final. */
function wildcardSubstitutions(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '$' && text[i + 1] === '(') {
      let depth = 1;
      i += 2;
      for (; i < text.length && depth > 0; i++) {
        if (text[i] === '(') depth++;
        else if (text[i] === ')') depth--;
      }
      i--;
      out += WILDCARD;
    } else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      i = end === -1 ? text.length : end;
      out += WILDCARD;
    } else out += c;
  }
  return out;
}

/** Opciones cuyo valor es un nombre, no un comando. */
const VALUE_OPTION_WORDS = new Set(['-U', '-u', '-d', '-D', '--name', '--user', '--username', '--dbname', '--database', '--project']);

const VERB_SAMPLES = ['init', 'uninstall', 'bypass', '--git-hook', '--git-hook=off'];

/**
 * ¿La palabra, que no se resolvió con certeza, puede acabar siendo EXACTAMENTE un verbo protegido? Se arma una expresión
 * con lo literal de la palabra y un comodín por cada glob, variable o sustitución, y se prueba contra los verbos: así
 * `select count(*) from t` o `Hecha (PR #645)` no cuentan, y `i?it`, `$(printf un)install` o `(i)nit` sí.
 */
export function couldBeVerb(text: string): boolean {
  const { list } = braceExpand(text);
  for (const b of list.length > 0 ? list : [text]) {
    let t = wildcardSubstitutions(expandDefaults(b.toLowerCase()));
    t = t.replace(/\$\{[^{}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|\$[@*#?$!0-9-]/g, WILDCARD).replace(/\$\{[\s\S]*$/, WILDCARD);
    // Flags `(#i)` de zsh, y los prefijos de grupo de ksh: `@(a|b)`, `?(…)`, `*(…)`, `+(…)` son un grupo; `!(…)` es cualquier cosa.
    t = t.replace(/\(#[^()]*\)/g, '').replace(/[@?*+]\(/g, '(').replace(/!\(/g, `${NEGATION}(`);
    // Paréntesis que abren y cierran: sólo ésos son un grupo de glob; los demás son literales.
    const close = new Map<number, number>();
    const stack: number[] = [];
    for (let i = 0; i < t.length; i++) {
      if (t[i] === '(') stack.push(i);
      else if (t[i] === ')' && stack.length > 0) close.set(stack.pop()!, i);
    }
    const closers = new Set(close.values());
    let re = '';
    let groups = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t[i]!;
      if (c === NEGATION && t[i + 1] === '(' && close.has(i + 1)) {
        re += '.*';
        i = close.get(i + 1)!;
      } else if (c === '(' && close.has(i)) {
        re += '(?:';
        groups++;
      } else if (c === ')' && groups > 0 && closers.has(i)) {
        re += ')';
        groups--;
      } else if (c === '|' && groups > 0) re += '|';
      else if (c === WILDCARD || c === '*') re += '.*';
      else if (c === '?') re += '.';
      else if (c === '[') {
        const end = t.indexOf(']', i + 2);
        if (end === -1) re += '\\[';
        else {
          let cls = t.slice(i + 1, end);
          if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
          re += `[${cls.replace(/[\\\]]/g, '\\$&')}]`;
          i = end;
        }
      } else if (c === '{' || c === '}') re += '.?';
      else re += c.replace(/[.+^$|()\\\]]/g, '\\$&');
    }
    re = re.replace(/(?:\.\*)+/g, '.*');
    // Con tantos caracteres propios no cabe en ningún verbo (el más largo tiene 14); con tantos comodines el retroceso no se acota, así que se cuenta como posible.
    if ((re.match(/\\.|[^.*?\\]/g)?.length ?? 0) > 40) continue;
    if ((re.match(/\.\*/g)?.length ?? 0) > 12) return true;
    try {
      const r = new RegExp(`^${re}$`, 'is');
      if (VERB_SAMPLES.some((v) => r.test(v))) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/** Opciones de xargs y parallel que toman el valor en la palabra siguiente. */
const FEED_VALUE_OPTS_POS = new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-a', '-E', '-j', '-S', '-N', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--jobs', '--max-lines', '--max-chars', '--replace', '--eof']);
/** Palabras tras las cuales viene un programa: lo que ejecutan o lo que sigue sin opciones. */
const PROGRAM_AFTER = new Set(['-exec', '-execdir', '-ok', '-okdir', 'exec', 'coproc', 'nohup', 'noglob', 'nocorrect', 'builtin', 'command', 'time', 'env', 'sudo', 'doas', '-', 'repeat', 'then', 'do', 'else', 'if', 'while', 'until', '!', '{', '(']);

/**
 * Posiciones donde puede empezar un programa dentro de un comando simple: el principio, lo que sigue a los envoltorios
 * (`env A=1`, `timeout 5`, `sudo -u x`), a los prefijos del shell, a `xargs`/`parallel` con sus opciones, a `find -exec` y a
 * las palabras de `PROGRAM_AFTER`. Una palabra dinámica FUERA de esas posiciones es un argumento (el valor de `-U $USER`,
 * `--comment "…"`), no el CLI.
 */
export function commandPositions(words: Word[]): Set<number> {
  const pos = new Set<number>([0]);
  const off = words.length - unwrap(words).length;
  pos.add(off);
  for (let i = 0; i < words.length; i++) {
    const b = base(words[i]!);
    if (PROGRAM_AFTER.has(b) || WRAPPERS.has(b) || SHELL_PREFIXES.has(b)) {
      let j = i + 1;
      // opciones y asignaciones del envoltorio
      while (j < words.length && (/^-/.test(words[j]!.text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]!.text) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[j]!.text))) j++;
      pos.add(j);
      pos.add(i + 1);
    }
    if (b === 'xargs' || b === 'parallel') {
      let j = i + 1;
      while (j < words.length && words[j]!.text.startsWith('-') && words[j]!.text !== '--') j += FEED_VALUE_OPTS_POS.has(words[j]!.text) ? 2 : 1;
      if (words[j]?.text === '--') j++;
      pos.add(j);
    }
  }
  return pos;
}

/**
 * La regla, sin mirar posiciones ni envoltorios: en un mismo comando simple, si una palabra puede ser el CLI (o se arma
 * con algo que no se conoce: `$X`, `$(…)`, una llave, un glob) y una palabra POSTERIOR puede ser exactamente `init`,
 * `uninstall`, `bypass` o `--git-hook…`, se niega. Igualdad exacta de palabra: `init.ts` o `install` no cuentan.
 * `skip`: posiciones de texto libre (el mensaje de `git commit -m`). `dynamicCounts: false` sólo mira el nombre del CLI.
 */
export function cliThenVerb(words: Word[], skip?: ReadonlySet<number>, dynamicCounts = true): boolean {
  // Un programa de datos (`echo`, `cp`, `grep`…) no ejecuta sus argumentos: lo dinámico que le siguen no es el CLI.
  if (dynamicCounts && benignProgram(words) !== -1) dynamicCounts = false;
  let armed = false;
  // Una palabra con forma de CLI después de lo que `unwrap` no abre (`noglob`, `-`, `builtin exec`, `repeat 1`,
  // `find -exec`…) seguida de una palabra dinámica que puede ser el verbo.
  let handled = -1;
  if (dynamicCounts) {
    const un = unwrap(words);
    const at = cliIndex(un);
    if (at !== -1) handled = words.length - un.length + at; // esa la resuelve `check()`
  }
  let shaped = false;
  const positions = commandPositions(words);
  for (let i = 0; i < words.length; i++) {
    if (skip?.has(i)) continue;
    const w = words[i]!;
    const info = readingsInfo(w.text);
    // El valor de `-U`, `-d`, `--name`… (`psql -U sdlc -d sdlc`) es un nombre de usuario o de base, no el CLI.
    const isValue = i > 0 && VALUE_OPTION_WORDS.has(words[i - 1]!.text);
    const rs = isValue ? info.list.filter((r) => !isCliReading(r)) : info.list;
    if (armed && (rs.some(isVerbReading) || (info.unknown && couldBeVerb(w.text)))) return true;
    if (shaped && isDynamicWord(w) && couldBeVerb(w.text) && /^[uninstalbypgho-]+$/i.test(pureLiteral(w.text))) return true;
    if (!armed && ((dynamicCounts && isDynamicWord(w) && positions.has(i) && (/[$`]/.test(w.text) || possibleCli(w)) && couldBeCliWord(w.text)) || rs.some(isCliReading))) armed = true;
    if (!shaped && dynamicCounts && i !== handled && (rs.some(isCliReading) || (!isValue && qualifiesAsCli(w)))) shaped = true;
  }
  return false;
}

/** Lo que queda de la palabra sin variables ni sustituciones. */
const pureLiteral = (text: string): string =>
  text.replace(/\$\([^()]*\)|`[^`]*`|(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?|\$[@*#?$!0-9-]/g, '').replace(/[*?[\]{}(),!]/g, '');

/** Palabras sueltas de un texto cualquiera (sin pasar por el lector), para la regla de arriba y para `hasVerb`. */
export function wordsOfText(text: string): Word[] {
  return text
    .split(/[\s;&|<>()]+/)
    .filter((t) => t.length > 0)
    .map((t) => {
      const clean = t.replace(/["'\\]/g, '');
      return { text: clean, dynamic: clean.includes('$') || clean.includes('`'), bareVariable: false, opaque: false };
    });
}

const hasVerb = (text: string): boolean =>
  [text, decodeEscapes(text), text.replace(/\\/g, '')].some((v) =>
    [/[\s'"`;,()&|<>=]+/, /[\s'"`;()&|<>=]+/].some((sep) => v.split(sep).some((t) => t.length > 0 && readings(t).some(isVerbReading))),
  );

/**
 * Consumidores seguros de un pipe: no ejecutan lo que leen. La lista es de permitidos (un ejecutor de stdin nuevo
 * —otro shell, `awk system()`, `sed e`, `busybox sh`, `python3.12 -`— queda fuera sin tener que nombrarlo).
 */
const SAFE_CONSUMERS = new Set([
  'grep', 'egrep', 'fgrep', 'rg', 'head', 'tail', 'wc', 'sort', 'uniq', 'cut', 'tr', 'cat', 'jq', 'column', 'nl', 'diff', 'comm', 'tee',
]);

/** Herramientas de desarrollo que `pnpm exec` puede correr sin que ejecuten su stdin. */
const DEV_TOOLS = new Set(['vitest', 'jest', 'tsc', 'eslint', 'prettier', 'biome', 'playwright']);

/** `pnpm [--filter X] test|run|build|lint|typecheck|exec <programa literal que no es shell ni intérprete>`: ignora su stdin. */
function packageScriptOnly(args: Word[]): boolean {
  const rest: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    if (w.text === '--filter' || w.text === '-F' || w.text === '-C' || w.text === '--dir') i++;
    else if (!w.text.startsWith('-')) rest.push(w);
  }
  const sub = rest[0];
  if (!sub || sub.dynamic || !['test', 'run', 'build', 'lint', 'typecheck', 'exec'].includes(sub.text)) return false;
  if (sub.text !== 'exec') return true;
  const prog = rest[1];
  if (!prog || prog.dynamic) return false;
  // Lista blanca: cualquier otro programa (awk, sed, find, busybox, ssh, vim, sqlite3…) puede ejecutar lo que lee.
  return DEV_TOOLS.has(prog.text);
}

function safeConsumer(c: Simple): boolean {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return true;
  // Que un consumidor escriba un archivo (`tee f`, `> f`, `sort -o f`) no lo hace inseguro por sí: para ejecutarlo la línea
  // necesita otro comando (`sh f`, `./f`) y ése no está en la lista blanca (`knownCommand`).
  if (['pnpm', 'npm', 'yarn'].includes(base(first))) return packageScriptOnly(words.slice(1));
  const name = base(first);
  const args = words.slice(1);
  // `sed -n 1,60p`: sólo imprime o borra rangos de líneas (sin `-i`, `-f`, `e`, `w`, `r`): no ejecuta lo que lee.
  if (name === 'sed') {
    const opts = args.filter((w) => w.text.startsWith('-') && w.text !== '-');
    const scripts = args.filter((w) => !w.text.startsWith('-') && !w.dynamic);
    const lineScript = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?[pPdq];?)+$/;
    return opts.every((w) => /^-[nEsr]+$/.test(w.text) && !w.text.includes('s') ) && scripts.length >= 1 && lineScript.test(scripts[0]!.text);
  }
  if (!SAFE_CONSUMERS.has(name)) return false;
  if (args.some((w) => /^--pre(=|$)/.test(w.text))) return false;
  // `sort --compress-program=sh` y sus abreviaturas getopt (`--co`, `--compress=…`).
  if (args.some((w) => w.text.startsWith('--co') && '--compress-program'.startsWith(w.text.split('=')[0]!))) return false;
  return true;
}

/** Navegación y comandos inocuos que no ejecutan ni escriben nada. */
const HARMLESS = new Set(['cd', 'pushd', 'popd', 'true', ':', 'false', 'echo']);

/** ¿El comando está en la lista blanca de la línea? Todo lo demás cuenta como desconocido. */
function knownCommand(k: { c: Simple; cls: { kind: string } }): boolean {
  if (k.cls.kind !== 'other') return true;
  const c = k.c;
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return c.redirects.every((r) => !r.writes);
  if (HARMLESS.has(base(first))) return !c.redirects.some((r) => r.writes);
  if (cliIndex(words) !== -1 && check(c.words) === undefined && !c.redirects.some((r) => r.writes)) return true;
  return safeConsumer(c);
}

/**
 * Comandos que reciben entrada de otro: los que siguen a un `|`, los que leen con `<`, `<<` o `<<<`, y, si la línea
 * agrupa o abre procesos de formas que no se siguen (`| { …; }`, `| ( … )`, `>(…)`, `<(…)`, `coproc`, `exec <`), todos.
 */
function receivers(command: string, commands: Array<{ c: Simple; cls: { kind: string } }>): Simple[] {
  const opaque = /\|&?\s*[({]|>\(|<\(|\bcoproc\b|\bexec\s+<|\bexec\s+\d*</.test(command);
  return commands
    .filter((k) => k.cls.kind === 'other')
    .map((k) => k.c)
    .filter(
      (c) =>
        opaque ||
        c.piped === true ||
        c.heredocs.length > 0 ||
        c.redirects.some((r) => r.op === '<' || r.op === '<<' || r.op === '<<-' || r.op === '<<<' || r.op === '<>'),
    );
}

/** ¿Alguien que recibe entrada de otro comando de la línea no es un consumidor seguro conocido? */
/** El CLI y un verbo protegido pegados (sólo comillas, comas, corchetes, espacios o `+` entre ambos), en cualquiera de las lecturas del texto. */
const ADJACENT_PAIR = /(?:(?<![A-Za-z0-9_-])sdlc|@nigav\/sdlc(?:@[^\s'"`,;)\]]*)?|(?<![A-Za-z0-9_-])cli\.(?:mjs|ts)|(?<![A-Za-z0-9_-])gate(?:-hook)?\.mjs)(?:[\s'"`,;()[\]+\\]|\.mjs)*(?:uninstall|init|bypass|--git-hook)(?![A-Za-z0-9_-])/i;
const adjacentPair = (text: string): boolean => textViews(text).some((t) => ADJACENT_PAIR.test(t));

function feedsUnsafeConsumer(command: string, commands: Array<{ c: Simple; cls: { kind: string } }>): boolean {
  // Un intérprete de otro lenguaje (`python3 -`, `node -`) que lee código no es un shell: su texto se mira con la regla de
  // pares pegados (`textRule`), no se niega por recibirlo.
  const interpreter = (c: Simple): boolean => CODE_INTERPRETERS.test(base(unwrap(c.words)[0] ?? { text: '', dynamic: false, bareVariable: false, opaque: false }));
  return receivers(command, commands).some((c) => !safeConsumer(c) && !interpreter(c));
}

/** `sh -c`, `eval` y similares cuyo cuerpo menciona el CLI y usa sintaxis que fragmenta palabras. */
function fragmentedBody(command: string, commands: Array<{ c: Simple; cls: { kind: string } }>): boolean {
  if (!/\\|\$|""|''|%s/.test(command)) return false;
  return commands.some((k) => {
    if (k.cls.kind !== 'other') return false;
    const words = unwrap(k.c.words);
    const first = words[0];
    if (!first) return false;
    const name = base(first);
    const runsCode = name === 'eval' || (SHELLS.has(name) && words.some((w) => /^-[a-zA-Z]*c$/.test(w.text)));
    return runsCode && mentionsCli(textOf(k.c, { kind: 'other' }));
  });
}

/** Invocación literal de un subcomando de sólo lectura del CLI: sus opciones no llevan otro comando. */
function readOnlyLiteral(c: Simple): boolean {
  const args = unwrap(c.words);
  const at = cliIndex(args);
  if (at === -1 || check(c.words) !== undefined) return false;
  const rest = args.slice(at + 1);
  const sub = rest.find((w) => !w.text.startsWith('-'));
  return sub !== undefined && (sub.text.toLowerCase() === 'doctor' || sub.text.toLowerCase() === 'gate');
}

const CODE_INTERPRETERS = /^(?:awk|gawk|mawk|nawk|perl|ruby|python[\d.]*|node|nodejs|deno|bun|php|lua|tclsh|osascript)$/;

/** ¿El comando escribe un archivo (que otro comando de la línea puede ejecutar o leer como configuración)? */
/** Archivos de documentación o datos: ningún package script, `.npmrc` ni intérprete los ejecuta. */
const DOC_FILE = /\.(?:md|mdx|txt|log|csv|svg|png|jpe?g|gif|pdf)$/i;

function writesFile(c: Simple, docs = false): boolean {
  const toFile = c.redirects.some((r) => r.writes && r.target !== undefined && r.target.text !== '/dev/null' && (docs || !(!r.target.dynamic && DOC_FILE.test(r.target.text))));
  if (toFile) return true;
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return false;
  const name = base(first);
  const args = words.slice(1);
  // `uniq ENTRADA SALIDA`: el segundo operando es un archivo que se escribe.
  if (name === 'uniq' && args.filter((w) => !w.text.startsWith('-') || w.text === '-').length >= 2) return true;
  // `node dist/cli.mjs --version`: una invocación literal permitida del CLI no es código en línea que escriba nada.
  if (cliIndex(words) !== -1 && check(c.words) === undefined) return false;
  // Un intérprete con código en línea o un programa awk puede escribir lo que quiera (`print > "package.json"`, `open(…,"w")`).
  if (CODE_INTERPRETERS.test(name)) return true;
  if (name === 'tee') return args.some((w) => !w.text.startsWith('-') && !w.text.startsWith('>(') && w.text !== '/dev/null');
  if (name === 'sort') return args.some((w) => /^-[a-zA-Z]*o/.test(w.text) || (w.text.startsWith('--o') && '--output'.startsWith(w.text.split('=')[0]!)));
  if (name === 'sed' || name === 'perl' || name === 'ruby') {
    if (!args.some((w) => /^-[a-zA-Z]*i/.test(w.text) || w.text.startsWith('--in-place'))) return false;
    // `sed -i 's/a/b/' README.md`: si todos los archivos son documentación, no escribe nada que se ejecute.
    const operands = args.filter((w) => !w.text.startsWith('-') && w.text !== '');
    const files = name === 'sed' ? operands.slice(1) : operands;
    return docs || !(files.length > 0 && files.every((w) => !w.dynamic && DOC_FILE.test(w.text)));
  }
  if (name === 'dd') return args.some((w) => w.text.startsWith('of='));
  return ['cp', 'mv', 'ln', 'install', 'truncate', 'touch', 'rsync', 'chmod'].includes(name);
}

/** Package scripts, `exec`, `npx` y `dlx`: ejecutan lo que dice `package.json`, `node_modules/.bin` o `.npmrc`. */
function runsPackage(c: Simple): boolean {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return false;
  const name = base(first);
  // Ejecutar un archivo: `./x`, `sh x.sh`, `python3 x.py`, `chmod +x` (que sólo tiene sentido para ejecutarlo después).
  if (/^\.{1,2}\//.test(first.text) || name === 'chmod') return true;
  if ((SHELLS.has(name) || CODE_INTERPRETERS.test(name)) && words.slice(1).some((w) => !w.text.startsWith('-'))) return true;
  if (['npx', 'pnpx', 'bunx'].includes(name)) return true;
  if (!['pnpm', 'npm', 'yarn', 'bun'].includes(name)) return false;
  return words.slice(1).some((w) => !w.text.startsWith('-') && ['test', 'run', 'build', 'lint', 'typecheck', 'exec', 'dlx', 'x', 'start', 'install', 'i', 'ci', 'rebuild'].includes(w.text));
}

const PM_SUBCOMMANDS = new Set(['test', 'run', 'build', 'lint', 'typecheck', 'start', 'install', 'i', 'ci', 'rebuild', 'add', 'remove', 'rm', 'update', 'up', 'publish', 'pack', 'init', 'link', 'unlink', 'list', 'ls', 'outdated', 'audit', 'config', 'cache', 'store', 'prune', 'dedupe', 'help', 'view', 'info', 'why', 'whoami', 'login', 'logout', 'version', 'pkg', 'set', 'get', 'deploy', 'fetch', 'create', 'dev', 'preview', 'watch']);
const OPTIONS_WITH_VALUE = new Set(['--filter', '-F', '-C', '--dir', '--prefix', '--workspace', '-w', '--cwd', '--package', '-p', '-c']);
const FILE_INTERPRETERS = new RegExp(`${CODE_INTERPRETERS.source.slice(0, -2)}|tsx|ts-node|zx|esbuild-register)$`);

/** Quita lo que antecede al programa real: `corepack`, `volta run`, `npx`/`pnpm exec`/`pnpm x`/`yarn dlx`/`bunx`, `pnpm <binario>`. */
function launched(words: Word[]): Word[] {
  let w = words;
  for (let guard = 0; guard < 6 && w.length > 0; guard++) {
    const name = base(w[0]!);
    if (name === 'corepack') { w = w.slice(1); continue; }
    if (name === 'volta' && w[1]?.text === 'run') { w = w.slice(2); continue; }
    if (['npx', 'pnpx', 'bunx'].includes(name)) {
      let i = 1;
      while (i < w.length && w[i]!.text.startsWith('-') && w[i]!.text !== '--') i += OPTIONS_WITH_VALUE.has(w[i]!.text) ? 2 : 1;
      w = w.slice(i);
      if (w[0]?.text === '--') w = w.slice(1);
      continue;
    }
    if (['pnpm', 'npm', 'yarn', 'bun'].includes(name)) {
      let i = 1;
      while (i < w.length && w[i]!.text.startsWith('-') && w[i]!.text !== '--') i += OPTIONS_WITH_VALUE.has(w[i]!.text) ? 2 : 1;
      const sub = w[i];
      if (!sub) return w;
      if (['exec', 'dlx', 'x'].includes(sub.text)) {
        w = w.slice(i + 1);
        while (w.length > 0 && w[0]!.text.startsWith('-') && w[0]!.text !== '--') w = w.slice(OPTIONS_WITH_VALUE.has(w[0]!.text) ? 2 : 1);
        if (w[0]?.text === '--') w = w.slice(1);
        continue;
      }
      if (name === 'bun' && !PM_SUBCOMMANDS.has(sub.text)) return w; // `bun archivo` lo ejecuta
      if (!PM_SUBCOMMANDS.has(sub.text) && !sub.text.startsWith('-')) { w = w.slice(i); continue; }
      return w;
    }
    return w;
  }
  return w;
}

/** Un destino se compara por su nombre de archivo en minúsculas: `n.md`, `./n.md`, `/tmp/n.md`, `~/N.MD` y `x/../n.md` son el mismo. */
const normPath = (t: string): string => (t.split('/').pop() ?? t).toLowerCase();

/** Los destinos que escribe la línea: redirecciones y operandos de los comandos que escriben archivos. */
function writeTargets(commands: Array<{ c: Simple }>): Set<string> {
  const out = new Set<string>();
  for (const k of commands) {
    if (!writesFile(k.c, true)) continue;
    for (const r of k.c.redirects) if (r.writes && r.target) out.add(normPath(r.target.text));
    const ws = unwrap(k.c.words);
    if (ws[0] && (FILE_INTERPRETERS.test(base(ws[0])) || SHELLS.has(base(ws[0])))) continue; // sus operandos son scripts, no salidas
    for (const w of ws.slice(1)) if (!w.text.startsWith('-')) out.add(normPath(w.text));
  }
  return out;
}

/**
 * ¿El comando ejecuta un archivo que escribe la misma línea o que no se puede resolver (`./x`, `sh x`, `python3 x`, `source x`,
 * `. x`, también tras `npx`, `pnpm exec`, `yarn dlx`, `corepack`…)? Cuenta un archivo de documentación. `chmod` no ejecuta.
 */
function runsFile(c: Simple, targets: Set<string>): boolean {
  const words = launched(unwrap(c.words));
  const first = words[0];
  if (!first) return false;
  const name = base(first);
  const hits = (w: Word): boolean => w.dynamic || targets.has(normPath(w.text));
  // Un nombre con `/` (`./x`, `/tmp/x`, `~/x`) o escrito en la línea (con `PATH=.:$PATH`) se ejecuta tal cual.
  if ((first.text.includes('/') || targets.has(normPath(first.text))) && hits(first)) return true;
  if (name === 'source' || first.text === '.') return words.slice(1).some((w) => !w.text.startsWith('-') && hits(w));
  return (SHELLS.has(name) || FILE_INTERPRETERS.test(name)) && words.slice(1).some((w) => !w.text.startsWith('-') && hits(w));
}

/**
 * Una escritura a archivo junto a algo que ejecuta scripts del repo o el CLI (que no sea una lectura literal). Un archivo de
 * documentación (`.md`, `.txt`…) sólo vale frente a un package script: si un shell, un intérprete, `source` o `./x` lo recibe,
 * la escritura cuenta.
 */
function writeThenRun(commands: Array<{ c: Simple; cls: { kind: string } }>): boolean {
  const writers = commands.filter((k) => writesFile(k.c));
  const allWriters = commands.filter((k) => writesFile(k.c, true));
  if (allWriters.length === 0) return false;
  const targets = writeTargets(commands);
  return commands.some((k) => {
    if (runsFile(k.c, targets) && !allWriters.every((w) => w.c === k.c)) return true;
    const onlySelf = writers.every((w) => w.c === k.c);
    if (writers.length > 0 && runsPackage(k.c) && !onlySelf) return true;
    const words = unwrap(k.c.words);
    const isCli = cliIndex(words) !== -1;
    return writers.length > 0 && isCli && !readOnlyLiteral(k.c) && !onlySelf;
  });
}

/**
 * Un comando que sólo imprime o escribe texto (`echo`, `printf`, `cat`, `tee` con sus heredocs, `sed -i 's/a/b/'`): ese texto no
 * se ejecuta por sí. Que otro comando de la línea lo ejecute (`| sh`, `sh -c`, `eval`, `sh archivo`, `./archivo`) lo niegan sus
 * propias reglas antes de mirar el verbo (receptor no seguro, ejecución opaca, escribir y correr).
 */
function inertWriter(c: Simple): boolean {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first || first.dynamic || /[$`]/.test(first.text)) return false;
  const name = base(first);
  if (['echo', 'printf', 'cat', 'tee'].includes(name)) return true;
  if (name === 'sed') {
    const args = words.slice(1);
    const inPlace = args.some((w) => /^-[A-Za-z]*i/.test(w.text) || w.text.startsWith('--in-place'));
    const scripts = args.filter((w) => !w.text.startsWith('-') && /^s(.).*\1.*\1[gIiMmp0-9]*$/s.test(w.text));
    // Sin el flag `e` (ejecuta el resultado) ni `w` (escribe donde quiere): sólo reemplaza texto.
    return inPlace && scripts.length >= 1 && scripts.every((w) => !/^s(.).*\1.*\1[A-Za-z0-9]*[ew]/s.test(w.text));
  }
  return false;
}

/** La regla de texto: ver el comentario de arriba. */
function textRule(command: string): CliDenial | undefined {
  const scan = scanShell(command);
  const unquoted = command.replace(/["'\\]/g, '');
  const decoded = scan.commands.map((c) => textOf(c, { kind: 'other' })).join('\n');
  // Si el lector entiende la línea entera, el texto libre (`git commit -m`, `gh --body`, su heredoc) no cuenta: nombra el CLI
  // sin correrlo. Sus sustituciones `$(…)` sí: son comandos aparte del lector. Si no la entiende, cuenta todo el texto.
  const readable = scan.errors.length === 0 && scan.loopVars.length === 0;
  const whole = readable
    ? scan.commands.map((c) => textOf(c, classify(c))).join('\n')
    : `${command}\n${unquoted}\n${decoded}\n${decodeEscapes(command)}`;
  if (!mentionsCli(whole)) return undefined;
  // Los comandos que no son lecturas seguras ni texto libre cuentan enteros, también las invocaciones permitidas del CLI:
  // sus argumentos pueden llevar otro comando (`eval --server-cmd "…"`).
  const all = scan.commands.map((c) => ({ c, cls: classify(c) }));
  const cands = all.filter((k) => k.cls.kind === 'other');
  // Escribir un archivo y correr un package script o el CLI en la misma línea: el script puede ser lo que se escribió
  // (`jq … > package.json && pnpm test`). Se niega sin buscar el verbo, que se puede fragmentar.
  if (writeThenRun(all)) {
    return {
      reason: 'el comando menciona el CLI de sdlc, escribe un archivo y corre un package script o el CLI: lo escrito puede ser lo que se ejecuta',
      next: NEXT,
    };
  }
  const unreadable = scan.errors.length > 0 || scan.loopVars.length > 0;
  if (cands.length === 0 && !unreadable) return undefined;
  // Si la línea alimenta (pipe, `<(…)`, here-string, heredoc) a algún comando que no es un consumidor seguro conocido, la salida de
  // una lectura segura de la misma línea puede ser el verbo: el texto de TODOS los comandos cuenta (menos el texto libre).
  const readsStdin = feedsUnsafeConsumer(command, all);
  // Lista blanca a nivel de línea: si hay un comando que no es de un conjunto conocido (`sh`, una función, un archivo que se
  // ejecuta, un compuesto con comandos raros), la salida de una lectura segura puede llegar a él por un camino que no se sigue.
  const hasUnknown = all.some((k) => !knownCommand(k));
  if (opaqueExecution(all)) {
    return { reason: 'el comando menciona el CLI de sdlc y ejecuta un archivo o un texto que no se ve (eval, source, sh <archivo>)', next: NEXT };
  }
  // Lo que recibe un consumidor no seguro es código: el verbo se puede armar con sintaxis de shell (`un\\install`,
  // `$(echo un)install`, `%s`). Si además la línea menciona el CLI, se niega sin buscar el verbo.
  if (!unreadable && ((readsStdin && mentionsCli(whole)) || fragmentedBody(command, all))) {
    return {
      reason: 'el comando menciona el CLI de sdlc y le pasa texto a un shell o intérprete: no se puede leer qué ejecuta',
      next: NEXT,
    };
  }
  // El código de un intérprete (`python3 - <<'EOF'`, `node -e`, `perl -e`) es de otro lenguaje, y un script que edita documentos
  // nombra los comandos en prosa (`sdlc server init`). Sólo cuenta si el CLI y el verbo van pegados, como los dejaría
  // `os.system('sdlc uninstall')` o `['sdlc','init']`. El resto del código que llama al CLI es el residuo (0).
  // Con un pipe o una sustitución de proceso en la línea, lo que imprime un `echo` puede llegar a un intérprete: cuenta.
  const wTargets = writeTargets(all);
  const anyPiped = all.some((k) => runsFile(k.c, wTargets)) || all.some((k) => k.c.piped === true && !safeConsumer(k.c)) || /\|&?\s*[({]|>\(|<\(|<<</.test(command);
  const isInterpreter = (c: Simple): boolean => CODE_INTERPRETERS.test(base(unwrap(c.words)[0] ?? { text: '', dynamic: false, bareVariable: false, opaque: false }));
  const text = unreadable
    ? whole
    : (readsStdin || hasUnknown ? all : cands)
        .map((k) => {
          const t = textOf(k.c, k.cls);
          if (!anyPiped && inertWriter(k.c)) return '';
          return isInterpreter(k.c) && !adjacentPair(t) ? '' : t;
        })
        .join('\n');
  if (hasVerb(text)) {
    return {
      reason: 'el comando menciona el CLI de sdlc junto con init, uninstall, bypass o --git-hook: no se puede leer qué hace',
      next: NEXT,
    };
  }
  // Una palabra dinámica cuenta si está en el mismo comando simple que el CLI (o si el nombre del comando es dinámico), y
  // no es el valor de una opción de un subcomando de sólo lectura (`gate status|report|repros`, `doctor`).
  const dynamic = cands.some((k) => {
    if (!(k.c.words.some((w) => w.dynamic) || k.c.assigns.some((a) => a.value.dynamic))) return false;
    if (readOnlyLiteral(k.c)) return false;
    // Un programa de datos o un intérprete escrito tal cual (`cat >> f <<EOF`, `python3 - <<EOF`) no ejecuta sus palabras como
    // comandos: una variable ahí no arma el subcomando del CLI.
    const prog = unwrap(k.c.words)[0];
    if (prog && !prog.dynamic && (benignProgram(unwrap(k.c.words)) !== -1 || CODE_INTERPRETERS.test(base(prog)))) return false;
    return mentionsCli(textOf(k.c, { kind: 'other' })) || Boolean(k.c.words[0]?.dynamic);
  });
  if (dynamic) {
    return {
      reason: 'el comando menciona el CLI de sdlc y arma palabras con variables o sustituciones: no se puede leer qué subcomando corre',
      next: NEXT,
    };
  }
  return undefined;
}

/**
 * `xargs`, `parallel` y `find -exec` con el CLI como comando: sus argumentos vienen de stdin o de un archivo y no se
 * pueden leer. Sólo pasa si lleva un subcomando literal permitido (`xargs sdlc doctor`).
 */

/** Programas que sólo leen o mueven datos: no ejecutan ninguno de sus argumentos. */
const DATA_PROGRAMS = new Set(['echo', 'printf', 'cp', 'mv', 'rm', 'ls', 'cat', 'grep', 'head', 'tail', 'wc', 'chmod', 'mkdir', 'touch', 'ln', 'diff', 'sort', 'basename', 'dirname', 'stat', 'du', 'tr', 'cut']);
/** Prefijos del shell que no cambian qué programa corre (el siguiente literal es el programa). */
const SHELL_PREFIXES = new Set(['noglob', 'nocorrect', 'builtin', 'command', 'time']);

/** Índice del programa si es un programa de datos literal (tras prefijos sin opciones); -1 si no. */
function benignProgram(words: Word[]): number {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w.dynamic || /[$`]/.test(w.text)) return -1;
    if (SHELL_PREFIXES.has(w.text)) continue;
    return DATA_PROGRAMS.has(w.text) ? i : -1;
  }
  return -1;
}

/** Opciones de xargs y parallel que toman el valor en la palabra siguiente. */
const FEED_VALUE_OPTS = new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-a', '-E', '-j', '-S', '-N', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--jobs', '--max-lines', '--max-chars', '--replace', '--eof']);

function fedCli(words: Word[]): CliDenial | undefined {
  const first = words[0];
  if (!first) return undefined;
  const name = base(first);
  let args: Word[] | undefined;
  if (name === 'xargs' || name === 'parallel') args = words.slice(1);
  else if (name === 'find') {
    const k = words.findIndex((w) => ['-exec', '-execdir', '-ok', '-okdir'].includes(w.text));
    if (k !== -1) args = words.slice(k + 1);
  }
  if (!args) return undefined;
  // El programa que alimentan: la primera palabra que no es opción de xargs/parallel (o la que sigue a `-exec`).
  let prog = 0;
  if (name !== 'find') {
    while (prog < args.length && args[prog]!.text.startsWith('-') && args[prog]!.text !== '--') prog += FEED_VALUE_OPTS.has(args[prog]!.text) ? 2 : 1;
    if (args[prog]?.text === '--') prog++;
  }
  // Si el programa es de datos (`cp`, `grep`…), lo que sigue son argumentos comunes: sólo cuenta el CLI escrito tal cual.
  const dataProgram = benignProgram(args.slice(prog)) !== -1;
  if (name === 'parallel') {
    // `parallel 'sd{}c init' ::: l`: la plantilla se rellena con lo que viene después de `:::`.
    const sep = args.findIndex((w) => w.text === ':::');
    const tpl = args[prog];
    if (sep !== -1 && tpl && /\{[^{}]*\}/.test(tpl.text)) {
      for (const v of args.slice(sep + 1, sep + 9)) {
        const d = cliDenial(tpl.text.replace(/\{[^{}]*\}/g, () => v.text), 1);
        if (d) return { reason: `\`parallel\` ejecuta el CLI de sdlc con una plantilla que se arma con argumentos`, next: NEXT };
      }
    }
  }
  // Dónde puede empezar la invocación del CLI: el primer nombre del CLI o del paquete, y el lanzador (`npx`, `node`, `pnpm`…)
  // más cercano antes de él. Unos pocos candidatos y cada uno se lee una vez (probar cada posición sería cuadrático).
  const k = args.findIndex(
    (w) =>
      CLI_NAME.test(w.text) ||
      CLI_PACKAGE.test(w.text) ||
      ANY_POSITION.test(w.text) ||
      (w.text.startsWith('--package=') && /sdlc/i.test(w.text)) ||
      (!dataProgram && qualifiesAsCli(w)),
  );
  if (k === -1) return undefined;
  let runner = -1;
  for (let j = k - 1; j >= 0; j--) {
    const b = base(args[j]!);
    if (PACKAGE_RUNNERS.has(b) || PM_RUNNERS.has(b) || RUNNERS.has(b)) {
      runner = j;
      break;
    }
  }
  for (const j of new Set([0, runner, k].filter((x) => x >= 0))) {
    const rest = args.slice(j);
    const at = cliIndex(rest);
    if (at === -1) continue;
    const sub = rest.slice(at + 1).find((w) => !w.text.startsWith('-') || w.dynamic);
    if (!sub || sub.dynamic || check(rest) !== undefined) {
      return { reason: `\`${name}\` ejecuta el CLI de sdlc con argumentos que no se pueden leer (vienen de stdin o de un archivo)`, next: NEXT };
    }
    return undefined;
  }
  return undefined;
}

/** `eval`, `source`, `.` y `sh <archivo>`: ejecutan texto que no se ve. */
function opaqueExecution(commands: Array<{ c: Simple; cls: { kind: string } }>): boolean {
  return commands.some((k) => {
    const words = unwrap(k.c.words);
    const first = words[0];
    if (!first) return false;
    const name = base(first);
    if (name === 'source' || first.text === '.') return true;
    if (name === 'eval') return words.slice(1).some((w) => w.dynamic);
    if (SHELLS.has(name)) {
      if (words.some((w) => /^-[a-zA-Z]*c$/.test(w.text))) return false;
      return words.slice(1).some((w) => !w.text.startsWith('-'));
    }
    return false;
  });
}

const EVAL_WORDS = /\b(?:eval|alias|trap|sched|source|bindkey|zle|fc|emulate)\b|\bprint\s+-z\b|\(e:|\(\+|functions\[|=\(|<\(|>\(|\(\)|(?:^|[\s;&|])\.\s|\b(?:sh|bash|zsh|dash|ksh)\s+-\w*c\b|\bprompt_?(?:subst|bang)\b|\bset\s+-o\s+prompt|\bprint\s+-[a-zA-Z]*[Pv]\b|\b(?:PS[1-4]|PROMPT[2-4]?|RPROMPT|RPS1)\+?=|\$\{\(%/i;

/**
 * Saca los cuerpos de los heredocs con delimitador citado (`<<'EOF'`, `<<"EOF"`, `<<\EOF`), que son texto. Un solo recorrido:
 * si el delimitador no aparece, el cuerpo llega hasta el final (como en el shell).
 */
export function stripQuotedHeredocs(command: string): string {
  let out = '';
  let from = 0;
  let at = command.indexOf('<<');
  while (at !== -1) {
    const m = /^<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\(\w+))/.exec(command.slice(at, at + 200));
    if (!m) {
      at = command.indexOf('<<', at + 2);
      continue;
    }
    const delim = m[1] ?? m[2] ?? m[3] ?? '';
    const lineEnd = command.indexOf('\n', at + m[0].length);
    if (lineEnd === -1) break;
    let pos = lineEnd + 1;
    let end = command.length;
    let after = command.length;
    for (;;) {
      let nl = command.indexOf('\n', pos);
      if (nl === -1) nl = command.length;
      if (command.slice(pos, nl).trim() === delim) {
        end = pos;
        after = nl;
        break;
      }
      if (nl >= command.length) break;
      pos = nl + 1;
    }
    out += command.slice(from, lineEnd + 1);
    from = after;
    at = command.indexOf('<<', Math.max(after, at + 2));
    if (end === command.length) break;
  }
  return out + command.slice(from);
}

/**
 * ¿Hay una expansión de parámetro de zsh que evalúa texto (`${(e)…}`, `${(Le)…}`, `${(%e)…}`) o una `(Q)` anidada dentro de
 * otra expansión? Se mira fuera de las comillas simples y de los heredocs con delimitador citado. El gate no modela esas
 * expansiones: se niegan (un agente legítimo no las usa).
 */
export function hasEvaluatedExpansion(command: string): boolean {
  if (!command.includes('${(')) return false;
  const text = stripQuotedHeredocs(command);
  const open: boolean[] = []; // por cada `${` abierta, ¿es de primer nivel?
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '\\') {
      i++;
    } else if (c === "'" && !inDouble) {
      const end = text.indexOf("'", i + 1);
      if (end === -1) break;
      i = end;
    } else if (c === '"') {
      inDouble = !inDouble;
    } else if (c === '$' && text[i + 1] === '{') {
      const nested = open.length > 0;
      open.push(nested);
      i++;
      if (text[i + 1] === '(') {
        const close = text.indexOf(')', i + 2);
        const flags = close === -1 ? text.slice(i + 2, i + 42) : text.slice(i + 2, close);
        if (flags.includes('e') || (nested && flags.includes('Q'))) return true;
      }
    } else if (c === '}' && open.length > 0) {
      open.pop();
    }
  }
  return false;
}

/** Programas cuyo `-c` no evalúa un argumento como código de shell. */
const HARMLESS_DASH_C = new Set([
  'git', 'gh', 'pnpm', 'npm', 'npx', 'yarn', 'node', 'nodejs', 'deno', 'bun', 'tsx', 'python', 'python3', 'psql', 'mysql', 'sqlite3',
  'grep', 'egrep', 'fgrep', 'rg', 'wc', 'head', 'tail', 'cut', 'uniq', 'sort', 'tar', 'cp', 'curl', 'ls', 'docker', 'make',
]);

/** Cualquier `<nombre> -c` (o `-xc`) de un programa que no es de los inofensivos: el argumento siguiente puede ser código. */
function hasDashC(command: string): boolean {
  const re = /(?<![\w./-])([\w./-]+)\s+-[A-Za-z]*c(?![\w-])/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const name = m[1]!.split('/').pop()!.toLowerCase();
    if (!HARMLESS_DASH_C.has(name)) return true;
  }
  return false;
}

/** Contenidos de cada `$(…)` de un literal (apareamiento de paréntesis lineal). */
function substitutionBodies(text: string): string[] {
  const out: string[] = [];
  let at = text.indexOf('$(');
  while (at !== -1) {
    let depth = 1;
    let i = at + 2;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')') depth--;
    }
    if (depth !== 0) {
      out.push(text.slice(at + 2));
      break;
    }
    out.push(text.slice(at + 2, i - 1));
    at = text.indexOf('$(', i);
  }
  return out;
}

/**
 * ¿La línea tiene algo que evalúa texto como código? Palabras que lo hacen, `()` de una definición de función y los flags
 * `e` de `${(…)X}` de zsh (se mira una ventana corta de cada `${(`, así el costo no crece con la entrada).
 */
function hasEvalSurface(command: string): boolean {
  if (EVAL_WORDS.test(command)) return true;
  if (hasDashC(command)) return true;
  let at = command.indexOf('${(');
  while (at !== -1) {
    const flags = command.slice(at + 3, at + 3 + 40).split(')')[0]!;
    if (flags.includes('e')) return true;
    at = command.indexOf('${(', at + 3);
  }
  return false;
}

/** Primer problema de una invocación del CLI en el comando, o `undefined`. `depth` acota los `sh -c` anidados. */
let memo: Map<string, CliDenial | undefined> | undefined;
/**
 * Presupuesto de bytes que se pueden releer por llamada (un múltiplo del largo de la entrada con un piso): pasado el tope
 * se NIEGA, sin saltear ni mirar sólo lo ya leído (nada legítimo anida tanto).
 */
let rereadBudget = 0;
const REREAD_FLOOR = 32 * 1024;
const REREAD_FACTOR = 6;
const REREAD_CALL_COST = 256;

/**
 * Lo que `env -S` hace con la cadena antes de ejecutarla: `\_` es un espacio, `\t \n \v \f \r` también separan, `\\ \# \$ \" \'`
 * son el carácter, `\c` corta (acá se lee como separador, para ver también lo que sigue). Un escape que no se conoce, o una
 * barra al final, queda como una expansión que no se resuelve (`$u`); `#` también separa, por si abre un comentario.
 */
export function envSplitDecode(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '#') {
      out += ' ';
      continue;
    }
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const n = text[++i];
    if (n === undefined) out += '$u';
    else if ('_tnvfrc'.includes(n)) out += ' ';
    else if ('\\#$"\''.includes(n)) out += n === '\\' ? '' : n;
    else out += '$u';
  }
  return out;
}

/**
 * Primer problema de una invocación del CLI en el comando. Las relecturas (eval, sh -c, literales, sustituciones) pasan
 * por una memoria de texto y profundidad dentro de una misma llamada: el mismo texto no se analiza dos veces, así que
 * las anidaciones que se repiten no multiplican el costo.
 */
export function cliDenial(command: string, depth = 0): CliDenial | undefined {
  if (depth === 0) {
    memo = new Map();
    rereadBudget = Math.max(REREAD_FLOOR, REREAD_FACTOR * command.length);
    try {
      return cliDenialOnce(command, 0);
    } finally {
      memo = undefined;
    }
  }
  const key = `${depth}\0${command}`;
  if (memo?.has(key)) return memo.get(key);
  rereadBudget -= command.length + REREAD_CALL_COST;
  if (rereadBudget < 0) {
    return { reason: 'el comando anida demasiadas relecturas (eval, sh -c, sustituciones) para que el gate lo analice', next: NEXT };
  }
  const r = cliDenialOnce(command, depth);
  memo?.set(key, r);
  return r;
}

/** Reemplaza `$X`, `${X}` y `${X:-d}` por el valor de las variables que la línea asigna siempre al mismo literal. */
function fillLiteralVars(command: string, assigns: readonly { name: string; value: Word; append?: boolean }[]): string | undefined {
  const values = new Map<string, Set<string>>();
  const unknown = new Set<string>();
  for (const a of assigns) {
    if (a.append || a.value.dynamic || !/^[A-Za-z0-9_.@\/-]*$/.test(a.value.text)) unknown.add(a.name);
    else (values.get(a.name) ?? values.set(a.name, new Set()).get(a.name)!).add(a.value.text);
  }
  const fill = new Map<string, string>();
  for (const [name, vs] of values) if (!unknown.has(name) && vs.size === 1) fill.set(name, [...vs][0]!);
  if (fill.size === 0) return undefined;
  let changed = false;
  const out = command.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?-[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, braced: string | undefined, bare: string | undefined) => {
    const v = fill.get(braced ?? bare ?? '');
    if (v === undefined) return m;
    changed = true;
    return v;
  });
  return changed ? out : undefined;
}

function cliDenialOnce(command: string, depth: number): CliDenial | undefined {
  const saved = taintedVars;
  const names = new Set<string>();
  const pre = scanShell(command);
  for (const c of pre.commands) {
    for (const a of c.assigns) if (a.append || a.value.dynamic || a.value.text.includes('$') || a.value.text.includes('`')) names.add(a.name);
  }
  const savedAssigned = assignedVars;
  taintedVars = names;
  assignedVars = new Set(pre.commands.flatMap((c) => c.assigns.map((a) => a.name)));
  const values = new Map<string, string[]>();
  for (const c of pre.commands) for (const a of c.assigns) (values.get(a.name) ?? values.set(a.name, []).get(a.name)!).push(a.value.text);
  const savedValues = assignedValues;
  assignedValues = values;
  try {
    const d = cliDenialBody(command, depth);
    if (d) return d;
    // Las variables que la misma línea asigna a un literal se leen con su valor: `X=sdlc; V=in; W=it; command ${X} $V$W`.
    const filled = fillLiteralVars(command, pre.commands.flatMap((c) => c.assigns));
    return filled === undefined ? undefined : cliDenialBody(filled, depth);
  } finally {
    taintedVars = saved;
    assignedVars = savedAssigned;
    assignedValues = savedValues;
  }
}

function cliDenialBody(command: string, depth: number): CliDenial | undefined {
  const scan = scanShell(command);
  const mentions = mentionsCli(command);
  if (scan.errors.length > 0 && mentions) {
    return { reason: 'el comando menciona el CLI de sdlc y no se puede leer entero (comillas o paréntesis sin cerrar)', next: NEXT };
  }
  // Si la línea tiene una superficie de evaluación (eval, `${(e)X}`, alias, trap, funciones, `sh -c`, `source`…), cualquier
  // string de la línea puede acabar ejecutándose: los literales (palabras y valores de asignaciones) se leen como código,
  // uno por uno y todos juntos (`a=sdlc b='in\\it'; eval $a $b`). Sin superficie no se leen (los mensajes de commit y de PR
  // que nombran los comandos siguen pasando).
  if (depth === 0 && hasEvaluatedExpansion(command)) {
    return { reason: 'el gate no analiza las expansiones evaluadas de zsh (`${(e)…}` o `(Q)` anidada): escribí el comando sin ellas', next: NEXT };
  }
  // Los literales de la línea. `codeLits` deja afuera el texto con espacios de una lectura segura o del texto libre
  // (`git commit -m "…"`, `gh --body "…"`): no se ejecuta. Las sustituciones `$(…)` de ese texto sí se leen (van en `lits`).
  const lits: string[] = [];
  const codeLits: string[] = [];
  const evalLits: string[] = [];
  for (const c of scan.commands) {
    const cls = classify(c);
    for (const a of c.assigns) {
      lits.push(a.value.text);
      codeLits.push(a.value.text);
    }
    const un = unwrap(c.words);
    const printsOnly = benignProgram(un) !== -1 && ['echo', 'printf', 'cat'].includes(base(un[0]!));
    const interp = CODE_INTERPRETERS.test(base(un[0] ?? { text: '', dynamic: false, bareVariable: false, opaque: false }));
    c.words.forEach((w, i) => {
      lits.push(w.text);
      // El texto con espacios de `echo`, `printf` y `cat` tampoco es código: lo que imprimen sólo se ejecuta si va a un shell.
      const isText = cls.kind === 'safe' || (cls.kind === 'free' && cls.values.has(i)) || (i > 0 && printsOnly);
      if (!isText || !/\s/.test(w.text)) codeLits.push(w.text);
      // El programa de un intérprete (`node -e '…eval(…)…'`) no es shell: la superficie de evaluación de la línea no lo vuelve código.
      if (!(isText && /\s/.test(w.text)) && !(interp && i > 0 && /\s/.test(w.text))) evalLits.push(w.text);
    });
  }
  if (depth === 0) {
    // Un string que guarda `$(…)` sólo existe para que alguien lo ejecute después: el contenido se lee siempre como código.
    // Si además nombra el CLI, se relee entero como código ajeno (`git -c alias.x='!sdlc $(printf in)it' x`,
    // `python3 -c 'os.system("sdlc $(printf in)it")'`); con backticks sólo si la línea tiene un `-c`, `alias` o `config`.
    const foreignCode = /(?:^|\s)-[A-Za-z]*c(?:\s|$)|\balias\b|\bconfig\b/.test(command);
    for (const t of lits) {
      const subst = t.includes('$(');
      if (!subst && !(foreignCode && t.includes('`'))) continue;
      const plain = stripQuotedHeredocs(t);
      if (subst) {
        for (const body of substitutionBodies(plain)) {
          const d = cliDenial(body, 1);
          if (d) return d;
        }
      }
      if (mentionsCli(plain) && codeLits.includes(t)) {
        const code = plain.replace(/=!/g, ' ').replace(/^\s*!/, '').replace(/(^|[\s;&|("'`])!(?=\S)/g, '$1');
        const words = code
          .split(/[\s;&|<>"']+/)
          .filter((x) => x.length > 0)
          .map((x) => ({ text: x, dynamic: x.includes('$') || x.includes('`'), bareVariable: false, opaque: false }));
        if (cliThenVerb(words, undefined, false) || cliDenial(code, 1)) {
          return { reason: 'un string con una sustitución se puede correr como código y nombra el CLI de sdlc con un verbo que no se resuelve', next: NEXT };
        }
      }
    }
  }
  if (depth === 0 && hasEvalSurface(command)) {
    for (const t of evalLits) {
      if (!/[\s$`]/.test(t)) continue;
      const d = cliDenial(t, 1);
      if (d) return d;
    }
    // Unir los literales de comandos distintos en uno solo (`a=sdlc b=init; eval $a $b`) arma el CLI en tiempo de ejecución con
    // variables: es residuo aceptado y daba falsos positivos con cualquier línea que tuviera una superficie de evaluación.
  }
  for (const c of scan.commands) {
    const words = unwrap(c.words);
    const first = words[0];
    // Regla de palabras, sin posiciones ni lista de envoltorios: una palabra que puede ser el CLI (o que no se resuelve) y,
    // después, una palabra que puede ser exactamente un verbo prohibido, en el mismo comando simple.
    const cls0 = classify(c);
    if (cls0.kind !== 'safe' && cliThenVerb(c.words, cls0.kind === 'free' ? cls0.values : undefined)) {
      return { reason: 'el comando nombra el CLI de sdlc (o algo que no se resuelve) seguido de init, uninstall, bypass o --git-hook', next: NEXT };
    }
    // `env -S 'cadena'`: el shell parte la cadena y la ejecuta, como un `sh -c`.
    if (depth < 4) {
      const envAt = c.words.findIndex((w) => base(w) === 'env');
      if (envAt !== -1) {
        const j = c.words.findIndex((w, k2) => k2 > envAt && (/^-[A-Za-z]*S/.test(w.text) || w.text.startsWith('--split-string')));
        if (j !== -1) {
          const w = c.words[j]!;
          const attached = w.text.startsWith('--split-string=') ? w.text.slice(15) : /^-[A-Za-z]*S.+/.test(w.text) ? w.text.replace(/^-[A-Za-z]*S/, '') : undefined;
          const code = attached ?? c.words[j + 1]?.text;
          if (code) {
            const d = cliDenial(envSplitDecode(code), depth + 1) ?? cliDenial(code, depth + 1);
            if (d) return d;
          }
        }
      }
    }
    if (first && SHELLS.has(base(first)) && depth < 4) {
      const k = words.findIndex((w) => w.text === '-c' || /^-[a-z]*c$/.test(w.text));
      const body = k === -1 ? undefined : words[k + 1];
      if (body) {
        if (body.dynamic && mentions) return { reason: 'un `sh -c` con un script dinámico menciona el CLI de sdlc', next: NEXT };
        const d = cliDenial(body.text, depth + 1);
        if (d) return d;
      }
    }
    if (first && (first.text === 'eval' || first.text === 'xargs') && depth < 4) {
      const d = cliDenial(words.slice(1).map((w) => w.text).join(' '), depth + 1);
      if (d) return d;
    }
    // Texto que el shell ejecuta como código se lee como código: el valor de un alias, el cuerpo de `trap` y los
    // argumentos de `sched`. Un alias cuyo valor es el CLI se niega directo (el agente no define alias del CLI).
    if (first && depth < 4) {
      const name = base(first);
      const code: string[] = [];
      if (name === 'alias') {
        for (const w of words.slice(1)) {
          const eq = w.text.indexOf('=');
          if (w.text.startsWith('-') || eq === -1) continue;
          const value = w.text.slice(eq + 1);
          code.push(value);
          if (scanShell(value).commands.some((k) => k.words.some((x) => readings(x.text).some(isCliReading)))) {
            return { reason: 'el comando define un alias que apunta al CLI de sdlc', next: NEXT };
          }
        }
      } else if (name === 'trap') {
        const body = words.slice(1).find((w) => !w.text.startsWith('-'));
        if (body) code.push(body.text);
      } else if (name === 'sched') {
        code.push(words.slice(1).map((w) => w.text).join(' '));
      }
      for (const text of code) {
        const d = cliDenial(text, depth + 1);
        if (d) return d;
        if (scanShell(text).commands.some((k) => cliThenVerb(k.words))) {
          return { reason: 'un alias, trap o sched ejecuta el CLI de sdlc con init, uninstall, bypass o --git-hook', next: NEXT };
        }
      }
    }
    const lit = fedCli(words);
    if (lit) return lit;
    if (classify(c).kind !== 'other') continue;
    const d = check(c.words);
    if (d) return d;
  }
  return depth === 0 ? textRule(command) : undefined;
}
