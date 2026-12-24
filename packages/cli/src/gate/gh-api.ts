import { SHELLS, commandPositions } from './cli-guard.js';
import { scanShell } from './shell-scan.js';

/**
 * `gh api` que escribe contenido o refs del repo remoto (RFC gate-observe-a-enforce, Cambio 9):
 * `gh api -X PUT repos/o/r/contents/f`, `-X PATCH …/git/refs/heads/main`, `-X POST …/git/refs`. Una escritura por la API
 * de GitHub no pasa por git: el hook de git no la ve y ningún `ref.allowed` la ampara. Se lee el comando simple
 * (método de `-X`, `-XPUT`, `--method`, o POST implícito con campos) y el endpoint; un método o un endpoint
 * que se calcula (`$M`, `$(…)`) se niega. Una lectura (`GET`) pasa.
 */

/** Endpoints que escriben contenido o refs; el resto de la API (PRs, issues, comentarios) no es asunto de este chequeo. */
const WRITE_ENDPOINT = /(?:^|\/)(?:contents|merges|git\/(?:refs|commits|trees|blobs|tags))(?:\/|$)|(?:^|\/)graphql$/i;
/** Lo que el shell o `gh` calculan dentro de un destino: `$R`, `${R}`, `$(…)`, backticks, `{owner}`, `*`, `[…]`. */
const DYNAMIC_PART = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?!-]|`[^`]*`|\{[^{}]*\}|\*|\[[^\]]*\]/g;
const TOKEN = '\u0000';
const FIELD_FLAGS = new Set(['-f', '-F', '--field', '--raw-field', '--input']);
const VALUE_FLAGS = new Set(['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview']);
const READ_METHODS = new Set(['GET', 'HEAD']);
/** Mutaciones de GraphQL que escriben contenido o refs. */
const GRAPHQL_WRITES = /createCommitOnBranch|createRef|updateRef|mergeBranch|createBranch|updateBranch/i;

/** Intérpretes cuyo `-c` lleva un programa de shell: se lee adentro. */
const MAX_DEPTH = 3;

/**
 * ¿El destino puede ser de contenido o refs? Se mira el camino (sin `?query`, cuyos globs y variables no cuentan). Un camino
 * todo calculado (`$URL`) puede ser cualquiera. Con partes calculadas se prueba que las partes literales sean compatibles con
 * algún destino de escritura, reemplazando cada parte por un tramo (`x`) o por `owner/repo` (que lleva barra).
 */
function endpointMayWrite(endpoint: string): boolean {
  const path = endpoint.split('?')[0]!.replace(/^\/+/, '');
  const marked = path.replace(DYNAMIC_PART, TOKEN);
  if (!marked.includes(TOKEN)) return WRITE_ENDPOINT.test(path);
  if (marked.replaceAll(TOKEN, '') === '') return true;
  return ['x', 'o/r'].some((fill) => WRITE_ENDPOINT.test(marked.replaceAll(TOKEN, fill)));
}

/** El motivo del deny si algún comando simple del texto es un `gh api` que escribe contenido o refs. */
export function ghApiWrite(command: string, depth = 0): string | undefined {
  if (!/\bgh\b/.test(command) || !/\bapi\b/.test(command)) return undefined;
  const read = scanShell(command);
  for (const simple of read.commands) {
    const words = simple.words;
    const base = (i: number) => (words[i]?.text ?? '').split('/').pop() ?? '';
    // Cada posición de comando: la primera, tras envoltorios (`timeout 10`, `nice`, `env A=1`, `sudo -u x`), tras `xargs`
    // o `find -exec`: la misma lectura que usa el guard del CLI.
    for (const pos of commandPositions(words)) {
      // scanShell saca `time` y deja sus opciones (`time -p gh …`) al principio: se salta lo que empieza con `-`.
      let at = pos;
      while (at < words.length && words[at]!.text.startsWith('-')) at++;
      if (base(at) !== 'gh') continue;
      const why = checkGhArgs(words.slice(at + 1).map((w) => w.text), command);
      if (why) return why;
    }
    // `sh -c '…'`, `bash -c`, `eval '…'`: se mira adentro cuando el texto es literal.
    if (depth < MAX_DEPTH) {
      for (let i = 0; i < words.length; i++) {
        const b = base(i);
        let code: string | undefined;
        if (SHELLS.has(b)) {
          const c = words.findIndex((w, k) => k > i && /^-[A-Za-z]*c$/.test(w.text));
          if (c >= 0) code = words[c + 1]?.text;
        } else if (b === 'eval') code = words.slice(i + 1).map((w) => w.text).join(' ');
        if (code) {
          const why = ghApiWrite(code, depth + 1);
          if (why) return why;
        }
      }
    }
  }
  return undefined;
}

/** Los argumentos de un `gh …` (sin `gh`): si es un `api` que puede escribir contenido o refs, el motivo. */
function checkGhArgs(args: string[], command: string): string | undefined {
  // `gh [opciones] api …`
  let a = 0;
  while (a < args.length && args[a]!.startsWith('-')) a += args[a] === '-R' || args[a] === '--repo' ? 2 : 1;
  if (args[a] !== 'api') return undefined;
  const rest = args.slice(a + 1);
  let method: string | undefined;
  let fields = false;
  let endpoint: string | undefined;
  let body = '';
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k]!;
    if (t === '-X' || t === '--method') method = rest[++k];
    else if (/^-X./.test(t)) method = t.slice(2);
    else if (t.startsWith('--method=')) method = t.slice('--method='.length);
    else if (FIELD_FLAGS.has(t)) {
      fields = true;
      body += ` ${rest[++k] ?? ''}`;
    } else if (/^(?:-f|-F).+/.test(t) || /^--(?:field|raw-field|input)=/.test(t)) {
      fields = true;
      body += ` ${t}`;
    } else if (VALUE_FLAGS.has(t)) k++;
    else if (!t.startsWith('-') && endpoint === undefined) endpoint = t;
  }
  // El método primero: GET por defecto, POST implícito con campos, explícito con -X/--method. Un GET nunca se niega.
  const calculated = method !== undefined && /[$`*{[]/.test(method);
  const verb = (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
  if (!calculated && READ_METHODS.has(verb)) return undefined;
  // Sin destino en el comando, lo trae otro (`xargs gh api -X PUT`): no se sabe adónde escribe.
  if (endpoint === undefined) return `gh api ${calculated ? 'con un método que se calcula' : verb} sin destino en el comando (llega por stdin): no se sabe si escribe contenido o refs`;
  const shown = calculated ? 'con un método que se calcula' : verb;
  if (!endpointMayWrite(endpoint)) return undefined;
  // GraphQL: sólo cuenta una mutación de commits o refs escrita en el comando; `-F query=@archivo` o `--input` no se leen (residuo).
  if (/graphql$/i.test(endpoint) && !GRAPHQL_WRITES.test(`${body} ${command}`)) return undefined;
  return `gh api ${shown} ${endpoint} puede escribir contenido o refs del repo por la API de GitHub: no pasa por el hook de git`;
}
