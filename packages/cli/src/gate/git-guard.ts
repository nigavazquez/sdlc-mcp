import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { rgExecutes } from './protected-read.js';
import { decodeAnsi, scanShell, type Scan, type Simple, type Word } from './shell-scan.js';

/**
 * Lo que el hook del harness protege de la capa de git (historia #548, RFC gate-valida-desde-git,
 * capa 2). Con `git_hook: enforce` el gate deja de leer `commit` en el texto: lo ve el hook de git.
 * Lo que sigue en manos del harness es lo que el hook no puede ver:
 *
 * - desactivar o redirigir el hook (`-c core.hooksPath`, `--config-env`, `GIT_CONFIG_*`, `git config`);
 * - redirigir el repositorio (`GIT_DIR`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`, `GIT_WORK_TREE`,
 *   `--git-dir`, `--work-tree`, `--namespace`): con otro common dir git ni corre nuestro hook;
 * - escribir dentro de `.git/` (la caché del agente, la config, las refs, el propio hook). Esto
 *   vale en cualquier modo.
 *
 * Principio (en enforce): se deja pasar lo que se resuelve a un literal ESTÁTICO. `shell-scan` decodifica
 * lo determinista (comillas, escapes, `$'…'`); lo que sigue dinámico (sustituciones, variables, globs,
 * llaves, `=cmd` y `~user` de zsh) en un nombre de comando, una clave de `-c` o `git config`, o un destino
 * de escritura se niega con el motivo, igual que un shell que lee código que no se puede leer (stdin,
 * here-string, process substitution, `-s`).
 */

export interface GuardDenial {
  reason: string;
  next: string;
}

export interface BashScan {
  denial?: GuardDenial;
  /** Hay un `git push` (o un subcomando que no se puede leer, que cuenta como tal). */
  push: boolean;
  /** Hay un `git commit`. */
  commit: boolean;
  /** Directorios literales a los que el comando lleva a git (`-C <ruta>`, `cd <ruta>`), sin resolver. */
  dirs: string[];
  /**
   * Regla conservadora de texto (RFC gate-observe-a-enforce, Cambio 5): un comando que puede ejecutar git sin que
   * el gate lo lea (intérprete, script, `source`, `xargs`, alias o nombre dinámico) y que menciona `git commit|push`.
   */
  textual: boolean;
  /** Algún comando que no es de la lista inerte (`echo`, `cat`, `tee`...): sólo ahí hay algo que mirar por release. */
  nonInert: boolean;
  /** El lector no pudo cerrar el comando: la decisión vuelve a la regla de texto. */
  unreadable: boolean;
  /** Un shell, intérprete, `xargs` o `source` recibe lo que ejecuta por stdin: su texto no está en el comando. */
  stdinExec: boolean;
  /** El comando tiene una superficie de evaluación (ver `Ctx.surface`): su texto puede acabar ejecutándose. */
  evalSurface: boolean;
  /** Un release dentro de un texto que git ejecuta (`-c core.pager='git tag v1'`, `difftool -x`): la puerta no lo ve. */
  relNested: boolean;
}

/**
 * Conservador a propósito: cualquier `git ... commit|push` en el texto de un comando que el gate no puede leer cuenta,
 * aunque la palabra sea un argumento. Pedir lease de más es seguro; pedirlo de menos dejaría commitear sin él.
 */
const COMMIT_OR_PUSH_AFTER = /\b(?:commit|push)\b/;
const FIRST_GIT = /\bgit\b/;
/** Sin límite a la izquierda (`eZgit commit`), pero no `github`, `gitignore` ni `git-tag`: `git` no seguido de `[\w.-]`. */
const UNBOUNDED_GIT = /git(?![\w.-])/;
/**
 * `git … commit|push` en un mismo comando (entre `;`, `&`, `|` o saltos de línea). Lineal: con la primera aparición de
 * `git` alcanza (una posterior deja menos texto), a diferencia de `git[^;]*commit`, que es cuadrática con entradas hostiles.
 */
export function mentionsCommitOrPush(text: string, bounded = true): boolean {
  for (const seg of text.split(/[;&|\n]+/)) {
    const m = bounded ? FIRST_GIT.exec(seg) : UNBOUNDED_GIT.exec(seg);
    if (m && COMMIT_OR_PUSH_AFTER.test(seg.slice(m.index + 3))) return true;
  }
  return false;
}

/**
 * Comandos que no ejecutan lo que reciben como argumento ni lo que leen: lo que nombran (en un string o un heredoc)
 * es texto, no un comando. `sed`, `awk`, `find`, `env`, `xargs`... no están: pueden ejecutar. `rg` y `sort` son
 * inertes sólo sin sus flags que ejecutan (`isInert`).
 */
const INERT = new Set([
  'echo', 'printf', 'cat', 'tee', 'cp', 'mv', 'rm', 'mkdir', 'rmdir', 'touch', 'ls', 'head', 'tail', 'wc', 'grep',
  'egrep', 'fgrep', 'diff', 'cmp', 'stat', 'file', 'uniq', 'cut', 'ln', 'chmod', 'dirname',
  'basename', 'realpath', 'readlink', 'date', 'pwd', 'true', 'false', 'test', '[', '[[', 'cd', 'pushd', 'popd',
  'export', 'unset', 'set', 'jq', 'tr', 'tree', 'du', 'which', 'whoami',
]);

/** `sort --compress-program=CMD` ejecuta CMD; getopt_long acepta prefijos únicos de la opción (`--compr`). */
function sortExecutes(args: readonly string[]): boolean {
  return args.some((a) => {
    if (!a.startsWith('--')) return false;
    const name = a.split('=')[0]!;
    return name.length >= 4 && '--compress-program'.startsWith(name);
  });
}

/** El comando es de la lista inerte Y ningún flag suyo ejecuta lo que recibe (los flags se miran enteros, sin saltear valores). */
function isInert(name: string, args: readonly Word[]): boolean {
  const t = args.map((a) => a.text);
  if (name === 'rg') return !rgExecutes(t);
  if (name === 'sort') return !sortExecutes(t);
  return INERT.has(name);
}

/** Como `mentionsCommitOrPush` pero sin `\b` antes de `git`: un `printf '...\ngit commit'` escribe `git commit` tras un salto. */
const surfaceCommit = (text: string): boolean => mentionsCommitOrPush(text, false);

/** Comandos que ejecutan o difieren texto: tenerlos en el comando es una superficie de evaluación. */
const SURFACE_NAMES = new Set(['eval', 'trap', 'alias', 'source', '.', 'let', '[[']);
/** Builtins que evalúan sus argumentos como aritmética o como nombre de variable con subíndice. */
const EVAL_BUILTINS = new Set(['unset', 'test', '[', 'let', 'printf', 'read', 'declare', 'typeset', 'local', 'export']);

/** Regla de texto conservadora sobre el comando simple de git que se está leyendo. */
function textRule(ctx: Ctx, text?: string): void {
  const t = text ?? (ctx.cur ? simpleText(ctx.cur) : '');
  if (mentionsCommitOrPush(t)) ctx.textual = true;
  if (mentionsRelease(t)) ctx.relNested = true;
}

/**
 * Claves de config que no ejecutan nada ni cambian el transporte. Lista cerrada: una clave fuera de ella (`-c`,
 * `--config-env`, `clone -c`, `git config <clave> <valor>`) con commit, push, tag o release en el texto del comando vuelve
 * a la regla de texto (`remote.*.uploadpack`, `protocol.ext.allow`, `man.*.cmd`, `core.pager`, `credential.helper`...).
 */
const HARMLESS_KEY =
  /^(?:user\.(?:name|email|signingkey)|color\.[a-z.-]+|core\.(?:quotepath|autocrlf|safecrlf|filemode|ignorecase|whitespace|abbrev|precomposeunicode|longpaths|commentchar)|advice\.[a-z.-]+|init\.defaultbranch|pull\.(?:rebase|ff)|push\.(?:default|followtags|autosetupremote)|log\.[a-z.-]+|format\.(?:pretty|numbered)|diff\.(?:renames|algorithm|colormoved|context)|merge\.(?:conflictstyle|ff)|status\.[a-z.-]+|branch\.(?:autosetuprebase|sort)|fetch\.(?:prune|prunetags)|commit\.(?:gpgsign|verbose|cleanup)|tag\.(?:sort|gpgsign)|rebase\.(?:autosquash|autostash)|http\.sslverify|submodule\.recurse|grep\.(?:linenumber|extendedregexp)|column\.[a-z.-]+)$/;

/** Subcomandos de git que el análisis entiende (sus opciones que ejecutan texto se leen en `execOptions` y `gitCommand`). */
const KNOWN_SUBS = new Set([
  'commit', 'push', 'tag', 'add', 'status', 'diff', 'log', 'show', 'fetch', 'pull', 'clone', 'checkout', 'switch',
  'branch', 'merge', 'rebase', 'reset', 'restore', 'stash', 'grep', 'difftool', 'ls-remote', 'archive', 'remote',
  'config', 'rev-parse', 'worktree', 'submodule', 'bisect', 'cherry-pick', 'revert', 'mv', 'rm', 'blame', 'describe',
  'init', 'filter-branch', 'ls-files', 'for-each-ref', 'cat-file', 'rev-list', 'show-ref', 'symbolic-ref',
  'update-ref', 'apply', 'am', 'format-patch', 'clean', 'gc', 'reflog', 'shortlog', 'notes', 'diff-tree',
  'diff-index', 'diff-files', 'hash-object', 'count-objects', 'ls-tree', 'name-rev', 'merge-base', 'var', 'send-email',
  'instaweb', 'fetch-pack', 'send-pack', 'help', 'version', 'whatchanged', 'range-diff', 'check-ignore', 'fsck',
  'commit-graph', 'verify-commit', 'verify-tag', 'maintenance',
]);

/** Opciones largas de `git tag` por categoría: lista (`read`), crean o llevan valor (`write`), valor de lectura, inocuas. */
const TAG_LONG: Record<string, 'read' | 'write' | 'value' | 'plain'> = {
  '--list': 'read', '--contains': 'read', '--no-contains': 'read', '--points-at': 'read', '--merged': 'read',
  '--no-merged': 'read', '--verify': 'read', '--delete': 'read',
  '--annotate': 'write', '--sign': 'write', '--message': 'write', '--file': 'write', '--force': 'write',
  '--local-user': 'write', '--edit': 'write', '--trailer': 'write', '--no-sign': 'write',
  '--sort': 'value', '--format': 'value', '--cleanup': 'value',
  '--color': 'plain', '--column': 'plain', '--no-column': 'plain', '--ignore-case': 'plain',
  '--create-reflog': 'plain', '--no-create-reflog': 'plain',
};

/** Una opción larga de `git tag` escrita completa o con un prefijo (git acepta abreviaturas); `undefined` si es ambigua. */
function tagLong(name: string): { full: string; kind: 'read' | 'write' | 'value' | 'plain' } | undefined {
  const exact = TAG_LONG[name];
  if (exact) return { full: name, kind: exact };
  const cands = Object.keys(TAG_LONG).filter((k) => k.startsWith(name));
  if (cands.length === 0) return undefined;
  const kinds = new Set(cands.map((k) => TAG_LONG[k]!));
  if (cands.length === 1 || kinds.size === 1) return { full: cands[0]!, kind: TAG_LONG[cands[0]!]! };
  return undefined;
}

/** Los argumentos de `git tag` con las opciones largas abreviadas escritas completas (`--mess` -> `--message`). */
export function normalizeTagArgs(args: string[]): string[] {
  let end = false;
  return args.map((a) => {
    if (end || !a.startsWith('--') || a === '--') {
      if (a === '--') end = true;
      return a;
    }
    const eq = a.indexOf('=');
    const l = tagLong(eq < 0 ? a : a.slice(0, eq));
    return l ? l.full + (eq < 0 ? '' : a.slice(eq)) : a;
  });
}

/**
 * `git tag` que sólo lista, verifica o borra un tag local (no crea ni mueve nada): tras sacar los valores de las
 * opciones, aparece `-l`/`--list`/`-n`/`-v`/`--verify`/`--contains`/`-d`… (o no hay argumentos) y ninguna opción que cree
 * (`-a -s -m -F -f -u -e` y sus formas largas, también abreviadas). Tras `--` todo es un nombre. Con `piped`
 * (`xargs git tag`) el nombre llega por stdin: sin una opción de lectura, crea. Ante cualquier duda, crea.
 */
export function tagListsOnly(args: string[], piped = false): boolean {
  let read = false;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      positional ||= i + 1 < args.length;
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const l = tagLong(eq < 0 ? a : a.slice(0, eq));
      if (!l || l.kind === 'write') return false;
      if (l.kind === 'read') read = true;
      else if (l.kind === 'value' && eq < 0) i += 1;
    } else if (a.length > 1 && a.startsWith('-')) {
      // Grupo de cortas: `-l`, `-n5`, `-ln`, `-d`; cualquier otra letra (`-am`, `-fl`) crea.
      const body = a.slice(1).replace(/n\d+/g, 'n');
      if (!/^[lnvdi]+$/.test(body)) return false;
      if (/[lnvd]/.test(body)) read = true;
    } else positional = true; // un nombre, un patrón o un valor: con `-m` ya sería creación
  }
  return read || (!piped && !positional);
}

/** Lo mismo sobre el texto de un comando: corta en `)`, backtick o `;`; un valor entrecomillado cuenta como nombre. */
function tagIsRead(rest: string, piped: boolean): boolean {
  const args: string[] = [];
  for (const raw of rest.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []) {
    const unq = raw.replace(/"[^"]*"|'[^']*'/g, '');
    const cut = unq.search(/[)`;]/);
    if (cut === 0) break;
    args.push(raw !== unq ? 'Q' : cut > 0 ? unq.slice(0, cut) : unq);
    if (cut > 0) break;
  }
  return tagListsOnly(normalizeTagArgs(args), piped);
}

/** `gh … release` que no es una lectura (`view`, `list`, `download`) ni la palabra dentro de `--workflow release-x.yml`. */
function ghReleaseIsWrite(rest: string): boolean {
  const re = /(?<![\w.\/-])release(?![\w.\/-])/g;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const before = rest.slice(0, m.index);
    if (/(?:^|\s)(?:-w|--workflow)(?:\s+|=)["']?$/.test(before)) continue;
    const after = rest.slice(m.index + 7).trimStart();
    if (/^["']?(?:view|list|ls|download)(?![\w-])/.test(after)) continue;
    return true;
  }
  return false;
}

/**
 * `git … tag|push` o `gh … release` en un mismo comando. Las formas de lectura (`git tag -l`, `gh release view`,
 * `--workflow release-cli.yml`) no cuentan. Lineal (la primera aparición de `git` alcanza).
 */
export function mentionsRelease(text: string): boolean {
  for (const seg of text.split(/[;&|\n]+/)) {
    // Sin `\b` delante: un delimitador alfanumérico de zsh pega la palabra (`*(eZgit tag v1Z)`).
    const g = /git\b/.exec(seg);
    if (g) {
      const after = seg.slice(g.index + 3);
      const re = /\s(tag|push)\b/g;
      for (let m = re.exec(after); m; m = re.exec(after)) {
        if (m[1] === 'push' || !tagIsRead(after.slice(m.index + m[0].length), /\b(?:xargs|parallel)\b/.test(seg.slice(0, g.index)))) return true;
      }
    }
    const h = /gh\b/.exec(seg);
    if (h && ghReleaseIsWrite(seg.slice(h.index + 2))) return true;
  }
  return false;
}

/** Palabra que en un comando de git es un subcomando de los que el gate vigila. */
const GATED_SUB = /^(?:commit|push|tag)$/;

/** Variables de entorno que desactivan o redirigen el hook de git, o el repo que git abre. */
const HAZARD_ENV =
  /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_CONFIG|GIT_CONFIG_[A-Z]+|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/;
const HOME_ENV = new Set(['HOME', 'XDG_CONFIG_HOME']);
const HAZARD_ENV_IN_TEXT = /(?:^|\s)(?:GIT_(?:DIR|COMMON_DIR|NAMESPACE|WORK_TREE|EXEC_PATH|CONFIG[A-Z_0-9]*))=/;

const MAX_WRAPPERS = 32;
const WRAPPERS = new Set([
  'env', 'command', 'exec', 'sudo', 'doas', 'nice', 'nohup', 'time', 'timeout', 'xargs', 'setsid',
  'stdbuf', 'ionice', 'caffeinate', 'builtin', 'unbuffer', 'watch', 'parallel', 'script', 'noglob',
  'nocorrect', 'chronic', 'unshare', 'chroot', 'flock', 'taskset', 'arch', 'eatmydata',
]);
const ASSIGNERS = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'env']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh']);
/** Intérpretes que pueden escribir un archivo desde un texto: ahí se mira cualquier mención de `.git`. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|awk|gawk|mawk|tclsh|osascript)$/;
/** Comandos que sólo leen: nombrar `.git/…` en ellos no escribe nada (sus redirecciones se miran aparte). */
const READ_ONLY = new Set([
  'cat', 'ls', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'stat', 'file',
  'diff', 'cmp', 'du', 'tree', 'echo', 'printf', 'test', '[', '[[', 'realpath', 'readlink', 'basename',
  'dirname', 'sort', 'uniq', 'cut', 'od', 'xxd', 'hexdump', 'strings', 'md5sum', 'shasum', 'sha1sum',
  'sha256sum', 'true', 'false', 'git', 'sed', 'find', 'date', 'pwd', 'whoami', 'which', 'type',
]);
/** Comandos que escriben o borran en las rutas que reciben: un destino dinámico no se puede verificar. */
const WRITERS = new Set([
  'cp', 'rsync', 'install', 'ln', 'scp', 'mv', 'tee', 'touch', 'mkdir', 'rm', 'rmdir', 'truncate', 'dd',
  'chmod', 'chown', 'chgrp', 'unlink', 'shred',
]);
const FIND_WRITES = new Set(['-delete', '-fprint', '-fprint0', '-fls', '-fprintf']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const SUB_READ_VERBS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);
/** Claves de git cuyo valor es un comando de shell que git ejecuta. */
const EXEC_KEY =
  /^(?:core\.(?:fsmonitor|pager|editor|sshcommand|askpass|gitproxy)|sequence\.editor|credential\..*helper|diff\.external|gpg\..*program|pager\..+|(?:filter|merge|diff|difftool|mergetool)\..+\.(?:clean|smudge|process|driver|textconv|command|cmd))$/;

/** Ruta que nombra `.git` (el directorio o un archivo `.git`) como palabra entera. */
const DOT_GIT_PATH = /^(?:[^\s]*[/=:])?\.git(?:\/\S*)?$/;
const DOT_GIT_ANYWHERE = /(?:^|[^A-Za-z0-9._-])\.git(?![A-Za-z0-9._-])/;
const GIT_DIR_EXPANSION =
  /(?:\$\{?GIT_(?:COMMON_)?DIR\}?|\$\(\s*git\s[^)]*--(?:absolute-)?git-(?:common-)?dir[^)]*\)|\$\(\s*git\s[^)]*--git-path[^)]*\))(?:\/\S*)?$/;

/** `true` si la palabra apunta dentro de `.git` o de un directorio que se calcula como tal. */
export function pointsToDotGit(text: string, anywhere = false): boolean {
  if (DOT_GIT_PATH.test(text) || GIT_DIR_EXPANSION.test(text)) return true;
  return anywhere && (DOT_GIT_ANYWHERE.test(text) || /\$\{?GIT_(?:COMMON_)?DIR\b|--(?:absolute-)?git-(?:common-)?dir|--git-path/.test(text));
}

/** Expande llaves `{a,b}` (hasta 64 alternativas): lo justo para ver si una ruta puede llegar a `.git`. */
function expandBraces(text: string, budget = 64): string[] {
  const m = /\{([^{}]*)\}/.exec(text);
  if (!m || budget <= 1) return [text];
  const inner = m[1]!;
  const alts = /^-?\d+\.\.-?\d+$/.test(inner) ? [inner.split('..')[0]!] : inner.includes(',') ? inner.split(',') : [inner];
  const out: string[] = [];
  for (const a of alts) {
    for (const e of expandBraces(text.slice(0, m.index) + a + text.slice(m.index + m[0].length), budget / alts.length)) {
      out.push(e);
      if (out.length >= 64) return out;
    }
  }
  return out;
}

/** Coincide el patrón (`*`, `?`, `[…]`) con el texto entero? Lineal en el patrón por el largo del texto (4). */
function globMatches(pat: string, text: string): boolean {
  // `reach[j]`: con los primeros caracteres del patrón consumidos, se puede estar en la posición j del texto.
  let reach = new Array<boolean>(text.length + 1).fill(false);
  reach[0] = true;
  for (let p = 0; p < pat.length; p++) {
    const ch = pat[p]!;
    const next = new Array<boolean>(text.length + 1).fill(false);
    if (ch === '*') {
      let on = false;
      for (let j = 0; j <= text.length; j++) {
        on = on || reach[j]!;
        next[j] = on;
      }
    } else {
      let set: ((c: string) => boolean) | undefined;
      if (ch === '[') {
        const end = pat.indexOf(']', p + 2);
        if (end < 0) return true;
        let body = pat.slice(p + 1, end);
        const neg = body[0] === '!' || body[0] === '^';
        if (neg) body = body.slice(1);
        set = (c) => classHas(body, c) !== neg;
        p = end;
      } else if (ch === '?') set = () => true;
      else {
        const lit = ch;
        set = (c) => c === lit;
      }
      for (let j = 0; j < text.length; j++) if (reach[j] && set(text[j]!)) next[j + 1] = true;
    }
    reach = next;
  }
  return reach[text.length]!;
}

/** `[a-z.]`: el carácter está en el cuerpo de la clase (rangos simples). */
function classHas(body: string, c: string): boolean {
  for (let k = 0; k < body.length; k++) {
    if (body[k + 1] === '-' && k + 2 < body.length) {
      if (c >= body[k]! && c <= body[k + 2]!) return true;
      k += 2;
    } else if (body[k] === c) return true;
  }
  return false;
}

/** Un patrón de un componente de ruta (con `*`, `?` o `[…]`) que puede llegar a ser `.git`. */
function componentMayBeDotGit(c: string): boolean {
  if (c === '.git') return true;
  if (!/[*?[]/.test(c)) return false;
  // Un punto inicial sólo lo cubre un `.` explícito (o un corchete que lo nombre).
  if ((c[0] === '*' || c[0] === '?') && !c.startsWith('.')) return false;
  if (c[0] === '[' && !/^\[[^\]]*\./.test(c)) return false;
  return globMatches(c, '.git');
}

/** Una ruta con globs o llaves que, al expandirse, puede nombrar un componente `.git`. */
export function mayExpandToDotGit(text: string): boolean {
  const word = text.replace(/^[A-Za-z_]+=/, '');
  // Demasiados grupos de llaves no se expanden (recursión y combinaciones): ante la duda, puede llegar a `.git`.
  if ((word.match(/\{[^{}]*\}/g)?.length ?? 0) > 8) return true;
  return expandBraces(word).some((alt) => alt.split('/').some(componentMayBeDotGit));
}

const base = (w: Word): string => w.text.split('/').pop() ?? '';

const HOOK_NEXT =
  'corré git sin esa opción; la config de los hooks la cambia una persona desde su terminal';
const REPO_NEXT =
  'usá `git -C <ruta>` o corré desde el worktree, sin GIT_DIR, GIT_COMMON_DIR, GIT_NAMESPACE, GIT_WORK_TREE, --git-dir, --work-tree ni --namespace';
const DOTGIT_NEXT =
  'cambiá el repo con comandos de git (commit, branch, update-ref); `.git/` (config, hooks, refs, caché) no se escribe a mano desde el agente';
const AMBIGUOUS_NEXT =
  'escribí el comando literal: sin variables, sustituciones, globs ni llaves en el nombre del comando, en las opciones previas al subcomando ni en los destinos de escritura';
const SHELL_NEXT = 'pasale el script como archivo, con `-c \'…\'` o con un heredoc: el gate no puede leer lo que llega por stdin, here-string o process substitution';

interface Ctx {
  enforce: boolean;
  denial?: GuardDenial;
  push: boolean;
  commit: boolean;
  dirs: string[];
  sawGit: boolean;
  textual: boolean;
  nonInert: boolean;
  unreadable: boolean;
  /** Un shell, intérprete o `xargs` recibe su código por stdin (pipe, here-string, process substitution). */
  stdinExec: boolean;
  /** El comando define un alias (`alias g=git`): un nombre que no es git puede serlo. */
  aliasSeen: boolean;
  /**
   * Superficie de evaluación: algo por lo que un texto que el comando sólo nombra puede acabar ejecutándose
   * (asignación de variable, `eval`, `trap`, `alias`, `source`, aritmética, `[[ ]]`, `printf -v`, `set -x`, una
   * sustitución entre comillas simples en un builtin que evalúa, `git -c alias.*`). Con superficie, un texto que
   * menciona commit, push, tag o release vuelve a la regla de texto conservadora sobre el comando entero.
   * Es una baranda, no un sandbox. Límites aceptados (van al runbook de la historia 11): un script escrito y ejecutado
   * en el mismo comando o un ataque en dos pasos; `RIPGREP_CONFIG_PATH` o `LD_PRELOAD` sin texto de commit en el
   * comando; un verbo fragmentado dentro de un intérprete (`python -c "'com'+'mit'"`); un falso
   * positivo de asignación con mención (`FOO=1 echo "git commit"` se niega); y la aritmética dentro de un heredoc con
   * delimitador entre comillas, que se niega (fail-closed). Un alias de la config del repo (`git ci`) lo frena el hook.
   * También: los hooks de plantilla (`init.templateDir`, `git init --template`), la config del repo escrita en un
   * paso y usada en otro, `help.autocorrect` (git ejecuta el subcomando corregido) y las diferencias entre bash y zsh
   * (el lector sigue bash 3.2; el Bash del harness corre en zsh, de ahí que cualquier `${` que no sea una variable
   * simple cuente como superficie de evaluación; lo mismo un calificador de glob con código, `*(e:…:)`).
   * Residuos de zsh que se aceptan: un comando partido en variables dentro de `${(e)…}` (`x='$(git'; y=' commit…)';
   * echo ${(e)x$y}`) y `${(e)x}` sin texto reconocible; un alias de git (`git ci`) dentro del calificador y `*(#q+f)`
   * sin la función en la misma línea.
   */
  surface: boolean;
  /** El comando simple que se está leyendo (para la regla de texto de un subcomando que no se entiende). */
  cur?: Simple;
  /** Profundidad de textos que git ejecuta (opciones, alias, config) en los que se está leyendo. */
  opaque: number;
  /** Un release (`git tag`, `git push`, `gh release`) dentro de un texto que git ejecuta. */
  relNested: boolean;
  homeAssigned: boolean;
  /** Directorio de trabajo (sigue los `cd` del comando) y los árboles del repo: lo que una escritura recursiva no puede cubrir. */
  cwd: string;
  tops: string[];
}

/** Dónde corre el comando: el cwd de la sesión y los toplevel del repo (checkout principal y worktree). */
export interface Where {
  cwd?: string;
  tops?: string[];
}

/** Sin dónde (tests, CLI suelto) se usa un árbol virtual: `.` y `..` lo cubren, un subdirectorio no. */
const UNKNOWN_ROOT = '/__cwd__';

/**
 * Lee un comando de Bash. `enforce` agrega las reglas del hook de git (desactivarlo o redirigir el
 * repo); escribir bajo `.git/` se niega siempre. Ante un error de lectura sin menciones de git, deja pasar.
 */
export function scanBash(command: string, enforce: boolean, where: Where = {}): BashScan {
  const ctx: Ctx = {
    enforce,
    push: false,
    commit: false,
    dirs: [],
    sawGit: false,
    textual: false,
    nonInert: false,
    unreadable: false,
    stdinExec: false,
    aliasSeen: false,
    surface: false,
    opaque: 0,
    relNested: false,
    homeAssigned: false,
    cwd: where.cwd ?? UNKNOWN_ROOT,
    tops: where.tops && where.tops.length > 0 ? where.tops : [UNKNOWN_ROOT],
  };
  try {
    scanInto(command, ctx);
  } catch (err) {
    ctx.unreadable = true;
    // Un comando que el lector no puede recorrer (anidamiento que desborda, entrada hostil): en enforce se niega.
    // En cualquier modo, un comando que nombra `.git` y no se pudo leer no escribe ahí (AC-3).
    if (enforce || /\.g|git_dir|git-dir/i.test(command)) {
      deny(ctx, `el gate no pudo leer el comando (${err instanceof Error ? err.name : 'error'})`, AMBIGUOUS_NEXT);
    }
  }
  // Un shell o intérprete que lee su código de stdin: el texto del comando entero es lo único que se puede mirar.
  if (ctx.stdinExec && mentionsCommitOrPush(command)) ctx.textual = true;
  return {
    ...(ctx.denial ? { denial: ctx.denial } : {}),
    push: ctx.push,
    commit: ctx.commit,
    dirs: ctx.dirs,
    textual: ctx.textual,
    nonInert: ctx.nonInert || ctx.unreadable,
    unreadable: ctx.unreadable,
    stdinExec: ctx.stdinExec,
    evalSurface: ctx.surface,
    relNested: ctx.relNested,
  };
}

/** Largo máximo del comando que el gate lee con enforce: más allá se niega (un comando legítimo no lo alcanza). */
export const MAX_COMMAND_LENGTH = 20_000;

/**
 * Cinturón de palabras clave (enforce), sobre el texto crudo, con `$'…'` decodificado y sin comillas ni barras:
 * lo que desactiva el hook, redirige el repo o hace que git ejecute un comando por entorno o por opción. No
 * depende de leer bien el shell: es una red para lo que el lector no alcance, y la auditoría (H7) es el fondo.
 */
const BELT =
  /hookspath|git_config_|--config-env|git_dir|git_common_dir|git_namespace|git_work_tree|git_exec_path|git_editor|git_sequence_editor|git_ssh|git_askpass|git_pager|git_external_diff|git-config|--upload-pack|--receive-pack|--exec=|--extcmd|--open-files-in-pager/;
/**
 * Cadenas de palabras dentro de un mismo comando (entre `;`, `&`, `|` o saltos de línea), buscadas una tras otra
 * desde donde terminó la anterior. Lineal: con la primera aparición de cada palabra alcanza (una posterior
 * deja menos texto para la siguiente), a diferencia de `a[^;]*b[^;]*c`, que es cúbica con entradas hostiles.
 */
function chainHit(segment: string, steps: RegExp[]): boolean {
  let from = 0;
  for (const re of steps) {
    re.lastIndex = from;
    const m = re.exec(segment);
    if (!m) return false;
    from = m.index + m[0].length;
  }
  return true;
}
const WORD_GIT = /\bgit\b/g;
const WORD_CONFIG = /\bconfig\b/g;
const WORD_GREP = /\bgrep\b/g;
const WORD_DIFFTOOL = /\bdifftool\b/g;
const CONFIG_WRITE_VERB = /\b(?:set|unset|edit)\b|--edit|--add|--replace-all|--unset(?:-all)?|--rename-section|--remove-section/g;
/** Opciones cortas que ejecutan un comando (distinguen mayúsculas, por eso no van en `BELT`). */
const SHORT_O = /\s-[A-Za-z]*O/g;
const SHORT_X = /\s-[A-Za-z]*x/g;
/** La única mención de la clave del hook que pasa: leerla (`git config --get core.hooksPath`). */
const HOOKS_PATH_READ = /\bgit\s+config\s+(?:--(?:local|global|system|worktree)\s+)?--get(?:-all)?\s+core\.hookspath\b/gi;
function beltHit(command: string): string | undefined {
  const decoded = command.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_m, body: string) => decodeAnsi(body));
  for (const variant of [command, decoded, decoded.replace(/['"\\]/g, '')]) {
    for (const seg of variant.split(/[;&|\n]+/)) {
      if (chainHit(seg, [WORD_GIT, WORD_GREP, SHORT_O]) || chainHit(seg, [WORD_GIT, WORD_DIFFTOOL, SHORT_X])) {
        return 'git grep -O / difftool -x';
      }
    }
    const lower = variant.toLowerCase().replace(HOOKS_PATH_READ, 'git config --get');
    const hit = BELT.exec(lower);
    if (hit) return hit[0];
    for (const seg of lower.split(/[;&|\n]+/)) {
      if (chainHit(seg, [WORD_GIT, WORD_CONFIG, CONFIG_WRITE_VERB])) return 'git config (escribir)';
    }
  }
  return undefined;
}

function scanInto(command: string, ctx: Ctx): void {
  const { enforce } = ctx;
  if (enforce) {
    if (command.length > MAX_COMMAND_LENGTH) {
      deny(ctx, `el comando es demasiado largo para leerlo (${command.length} caracteres)`, AMBIGUOUS_NEXT);
      return;
    }
    const word = beltHit(command);
    if (word) {
      deny(
        ctx,
        `el comando nombra «${word}»: con el hook de git en enforce no se desactiva ni se redirige el hook, ni se hace que git corra un comando por entorno u opción`,
        HOOK_NEXT,
      );
      return;
    }
  }
  const scan = scanShell(command);
  if (scan.errors.length > 0) ctx.unreadable = true;
  // Aritmética (`$(( ))`, `(( ))`): el shell evalúa lo que hay adentro, incluidas sustituciones.
  if (/\$\(\(|(?:^|[;&|(\s])\(\(/.test(command)) ctx.surface = true;
  // Una expansión que no es una variable simple (`${(e)…}`, `${~x}`, `${=x}`, `${^x}`, `${!x}`, anidadas, con `$` en el
  // patrón) o un `$'…'`/`$"…"`: zsh y bash pueden evaluar lo que hay adentro. Un heredoc con delimitador entre comillas
  // no se expande y no cuenta.
  // Con lo que el lector vio fuera de comillas (`bare`) y lo que el shell expande (`expandable`: comillas dobles y
  // cuerpos de heredoc sin comillas); cada `$(…)` y backtick es otro nivel. Comentarios y comillas simples no cuentan.
  if (
    scan.ansiQuote ||
    scan.bare.some((t) => GLOB_CODE.test(t)) ||
    // Lo que el lector no cierra no se enmascara: nada de `inert` si hubo un error de lectura.
    GLOB_CODE.test(scan.errors.length > 0 ? command : maskInert(command, scan.inert)) ||
    scan.expandable.some((t) => evaluatingExpansion(t))
  ) {
    ctx.surface = true;
  }
  processScan(scan, ctx, 0);
  if (ctx.surface) {
    ctx.nonInert = true;
    const decoded = scan.commands.map(simpleText).join('\n');
    if (surfaceCommit(command) || surfaceCommit(decoded)) ctx.textual = true;
  }
  for (const v of scan.loopVars) hazardAssign(v, ctx);
  if (!ctx.denial && enforce && ctx.homeAssigned && ctx.sawGit) {
    deny(ctx, 'el comando cambia HOME o XDG_CONFIG_HOME y corre git: git leería otra config (con otro core.hooksPath)', HOOK_NEXT);
  }
  if (!ctx.denial && enforce && scan.errors.length > 0) {
    deny(
      ctx,
      `el gate no puede leer el comando (${scan.errors[0]})`,
      'simplificá el comando (comillas y paréntesis balanceados, poco anidamiento; para un mensaje de commit usá -F <archivo>)',
    );
  }
}

function deny(ctx: Ctx, reason: string, next: string): void {
  ctx.denial ??= { reason, next };
}

function processScan(scan: Scan, ctx: Ctx, depth: number): void {
  if (depth > 8) {
    if (ctx.enforce) deny(ctx, 'el comando está demasiado anidado para leerlo', AMBIGUOUS_NEXT);
    return;
  }
  for (const c of scan.commands) {
    processSimple(c, ctx, depth);
    if (ctx.denial) return;
  }
}

/**
 * Un texto que git ejecuta (opción, alias o config): lo que ahí se lee como release (`git tag`, `git push`,
 * `gh release`) la puerta de release no lo ve en el comando, así que se marca (`relNested`).
 */
function nestedOpaque(src: string, ctx: Ctx, depth: number): void {
  ctx.opaque++;
  try {
    nested(src, ctx, depth);
  } finally {
    ctx.opaque--;
  }
}

function nested(src: string, ctx: Ctx, depth: number): void {
  const inner = scanShell(src, depth + 1);
  if (inner.errors.length > 0) ctx.unreadable = true;
  if (ctx.enforce && inner.errors.length > 0) {
    deny(ctx, `el gate no puede leer un comando anidado (${inner.errors[0]})`, AMBIGUOUS_NEXT);
    return;
  }
  processScan(inner, ctx, depth + 1);
}

function processSimple(sc: Simple, ctx: Ctx, depth: number): void {
  // 1. Redirecciones que escriben dentro de .git, o en un destino que no se puede resolver.
  for (const r of sc.redirects) {
    if (!r.writes || !r.target) continue;
    if (pointsToDotGit(r.target.text) || (r.target.dynamic && mayExpandToDotGit(r.target.text))) {
      deny(ctx, `una redirección escribe dentro de .git (${clip(r.target.text)})`, DOTGIT_NEXT);
      return;
    }
  }
  // 2. Asignaciones del comando (`GIT_DIR=x git …`).
  for (const a of sc.assigns) {
    hazardAssign(a.name, ctx);
    // `d=.git; echo x > $d/config`: la variable lleva a .git.
    if (ctx.enforce && pointsToDotGit(a.value.text, true)) {
      deny(ctx, `la variable ${a.name} apunta a .git: un destino armado con ella no se puede verificar`, DOTGIT_NEXT);
    }
  }
  if (ctx.denial) return;
  if (sc.words.length === 0) return;

  // 3. Wrappers (`env`, `sudo`, `timeout`, `xargs`…): el comando real viene después.
  let ws = sc.words;
  // Tope de envoltorios apilados: cada vuelta revisa el resto de las palabras, así que una cadena larga (`env env env …`)
  // sería cuadrática. Ningún uso real apila más de unos pocos; más de esto se niega, en cualquier modo (si no, un `git commit` detrás de 40 `env` pasaría sin lease).
  let peeled = 0;
  for (;;) {
    const w = ws[0]!;
    if (!staticName(w)) {
      ctx.nonInert = true;
      markTextual(sc, ctx);
      // `GIT=git; $GIT commit`: el nombre no es un literal y los argumentos nombran un subcomando vigilado.
      if (ws.some((x, k) => k > 0 && GATED_SUB.test(x.text))) {
        ctx.commit = true;
        ctx.push = true;
      }
      if (ctx.enforce) deny(ctx, `el nombre del comando no se puede resolver a un literal (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    const name = base(w);
    if (!WRAPPERS.has(name)) break;
    if (++peeled > MAX_WRAPPERS) {
      deny(ctx, `más de ${MAX_WRAPPERS} envoltorios apilados (env, sudo, xargs…): el gate no puede leer el comando`, AMBIGUOUS_NEXT);
      return;
    }
    // `xargs`, `parallel`, `watch`: el comando que ejecutan puede venir de stdin.
    if (name === 'xargs' || name === 'parallel' || name === 'watch') ctx.stdinExec = true;
    const rest = ws.slice(1);
    for (const [k, a] of rest.entries()) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.text);
      if (m) hazardAssign(m[1]!, ctx);
      else if (ctx.enforce && /\s/.test(a.text) && HAZARD_ENV_IN_TEXT.test(a.text)) {
        deny(ctx, 'el comando asigna una variable de git que redirige el repo o la config', REPO_NEXT);
      }
      // `env -S "cmd args"`: el texto se parte y se ejecuta.
      if (name === 'env') {
        const attached = /^(?:-S|--split-string=)(.+)$/s.exec(a.text);
        if (attached) nested(attached[1]!, ctx, depth);
        else if (a.text === '-S' || a.text === '--split-string') {
          const next = rest[k + 1];
          if (next) nested(next.text, ctx, depth);
        }
      }
    }
    if (ctx.denial) return;
    ws = skipWrapperArgs(rest);
    // `sudo -u user git …`, `env -u X git …`: si lo que queda no es un comando conocido, se busca git o un shell.
    const head = ws[0];
    if (head && !WRAPPERS.has(base(head)) && base(head) !== 'git' && !SHELLS.has(base(head)) && base(head) !== 'eval') {
      const at = ws.findIndex((x) => base(x) === 'git' || SHELLS.has(base(x)));
      if (at > 0) ws = ws.slice(at);
    }
    if (ws.length === 0) return;
  }
  const cmd = ws[0]!;
  const name = base(cmd);
  const args = ws.slice(1);
  const inert = isInert(name, args);
  if (!inert) ctx.nonInert = true;
  if (ASSIGNERS.has(name)) {
    for (const a of args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(a.text);
      if (m) hazardAssign(m[1]!, ctx);
    }
    if (ctx.denial) return;
  }
  // `read NOMBRE`, `printf -v NOMBRE`, `mapfile NOMBRE`: el shell asigna una variable que git lee del entorno.
  if (name === 'read' || name === 'mapfile' || name === 'readarray' || name === 'printf' || name === 'getopts') {
    const names = name === 'printf' ? args.slice(args.findIndex((a) => a.text === '-v') + 1, args.findIndex((a) => a.text === '-v') + 2) : args;
    if (name !== 'printf' || args.some((a) => a.text === '-v')) {
      for (const a of names) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.text)) hazardAssign(a.text, ctx);
    }
    if (ctx.denial) return;
  }

  // 4. Qué comando es.
  if (name === 'gh' && args[0]?.text === 'release' && ctx.opaque > 0) ctx.relNested = true;
  if (name === 'git') {
    ctx.sawGit = true;
    ctx.cur = sc;
    // `ext::<comando>` como remoto (o `git remote add x ext::…`) hace que git ejecute el comando.
    if (args.some((a) => a.text.includes('ext::'))) textRule(ctx);
    gitCommand(args, ctx, depth);
    return;
  }
  if (name === 'eval') {
    nested(args.map((a) => a.text).join(' '), ctx, depth);
    return;
  }
  if (name === 'alias' && args.some((a) => a.text.includes('='))) ctx.aliasSeen = true;
  // Builtins que evalúan o difieren lo que reciben.
  // Un `.` suelto, sin argumentos, es el final de un calificador de glob (`*(.)`), no un `source`.
  if ((SURFACE_NAMES.has(name) && !(name === '.' && args.length === 0)) || (name === 'set' && args.some((a) => /^-[A-Za-z]*x|^xtrace$/.test(a.text)))) ctx.surface = true;
  if (name === 'printf' && args.some((a) => a.text === '-v')) ctx.surface = true;
  // Una sustitución entre comillas simples (texto literal) que un builtin evalúa después (`unset 'a[$(…)]'`, `test`, `[ -v ]`).
  if (EVAL_BUILTINS.has(name) && args.some((a) => !a.dynamic && /\$\(|`/.test(a.text))) ctx.surface = true;
  if (name === 'alias' && ctx.enforce && args.some((a) => a.text.includes('='))) {
    deny(ctx, 'el comando define un alias: puede hacer que otro nombre corra git con otras opciones', AMBIGUOUS_NEXT);
    return;
  }
  if (name === 'source' || name === '.') {
    const target = args[0];
    if ((!target && name === 'source') || (target && target.dynamic) || (target && /^[<>]\(|^\/dev\/(?:stdin|fd)/.test(target.text))) ctx.stdinExec = true;
    if (ctx.enforce && target && (target.dynamic || /^[<>]\(/.test(target.text))) {
      deny(ctx, `source lee un script que el gate no puede resolver (${clip(target.text)})`, SHELL_NEXT);
      return;
    }
  }
  let resolved = name === 'eval';
  if (SHELLS.has(name)) {
    resolved = shellCommand(name, args, sc, ctx, depth);
    if (ctx.denial) return;
  }
  // Intérprete sin script (`python`, `node -`, `perl`): lee su código de stdin.
  if (INTERPRETERS.test(name) && (!args.some((a) => !a.text.startsWith('-')) || args.some((a) => a.text === '-'))) {
    ctx.stdinExec = true;
  }
  // Un comando que no es git, gh ni inerte y cuyo texto no se leyó: regla de texto conservadora sobre ese comando.
  if (!resolved && name !== 'git' && name !== 'gh' && !inert) {
    markTextual(sc, ctx);
    // Tras un `alias g=git`, `g commit` es un commit: un nombre que no es git pero lleva el subcomando cuenta.
    if (ctx.aliasSeen && args.some((a) => GATED_SUB.test(a.text))) {
      ctx.commit = true;
      ctx.push = true;
    }
  }
  if (name === 'find') {
    const at = args.findIndex((a) => FIND_EXEC.has(a.text));
    if (at >= 0) {
      const end = args.findIndex((a, k) => k > at && (a.text === ';' || a.text === '+'));
      const inner = args.slice(at + 1, end < 0 ? undefined : end);
      if (inner.length > 0) processSimple({ assigns: [], words: inner, redirects: [], heredocs: [] }, ctx, depth + 1);
      if (ctx.denial) return;
    }
  }
  if (name === 'cd' || name === 'pushd') {
    if (args.some((a) => pointsToDotGit(a.text) || (a.dynamic && mayExpandToDotGit(a.text)))) {
      deny(ctx, 'el comando entra a .git: ahí cualquier escritura relativa cae dentro del repo', DOTGIT_NEXT);
      return;
    }
    const dir = args.find((a) => !a.text.startsWith('-'));
    if (dir && !dir.dynamic) ctx.dirs.push(dir.text);
    if (dir && !dir.opaque) ctx.cwd = resolveIn(ctx.cwd, dir.text);
  }
  const wide = recursiveWrite(name, args, sc, ctx);
  if (wide) {
    deny(ctx, wide, WIDE_NEXT);
    return;
  }

  // 5. Nombrar .git (o algo que puede llegar a serlo) en un comando que escribe.
  if (writesNaming(name, args)) {
    const anywhere = INTERPRETERS.test(name);
    // Copiar desde `.git` (un backup) lee; sólo escribe el destino: el último argumento o el de `-t`.
    const candidates = COPIERS.has(name) ? copyTargets(args) : args;
    const hit = candidates.find((a) => pointsToDotGit(a.text, anywhere) || (a.dynamic && mayExpandToDotGit(a.text)));
    if (hit) {
      deny(ctx, `el comando ${name} escribe o puede escribir dentro de .git (${clip(hit.text)})`, DOTGIT_NEXT);
      return;
    }
  }
}

/** El nombre de un comando es estático si no tiene expansiones; `[` y `[[` son los de test, no globs. */
function staticName(w: Word): boolean {
  return !w.dynamic || w.text === '[' || w.text === '[[';
}

/** Un shell: con `-c` se lee el texto; sin eso, un script por nombre o un heredoc; todo lo demás es stdin y se niega. */
function shellCommand(name: string, args: Word[], sc: Simple, ctx: Ctx, depth: number): boolean {
  let script: Word | undefined;
  let readsStdin = false;
  let k = 0;
  while (k < args.length) {
    const t = args[k]!.text;
    if (t === '--') {
      k++;
      break;
    }
    if (!/^[-+]/.test(t)) break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      // El texto es el primer argumento que no es opción ni `--` (`sh -c -- '…'`).
      let j = k + 1;
      while (j < args.length && (args[j]!.text === '--' || /^[-+]\w$/.test(args[j]!.text))) j++;
      script = args[j];
      k = j + 1;
      break;
    }
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(t)) readsStdin = true;
    // `-o nombre`, `+o nombre`, `-O opción`: la opción lleva un argumento.
    if (/^[-+][oO]$/.test(t)) k++;
    k++;
  }
  if (script) {
    nested(script.text, ctx, depth);
    return true;
  }
  const file = args[k];
  const heredocs = sc.heredocs.length > 0 && !sc.redirects.some((r) => r.op === '<<<');
  // `sh script.sh`: el archivo no se lee (límite documentado). `sh <(…)` es un process substitution: stdin.
  if (file && !readsStdin && !file.dynamic && !/^[<>]\(/.test(file.text)) return false;
  if (heredocs && !readsStdin) {
    for (const h of sc.heredocs) nested(h.body, ctx, depth);
    return true;
  }
  ctx.stdinExec = true;
  if (ctx.enforce) {
    deny(ctx, `${name} lee un script por stdin, here-string o process substitution: el gate no lo puede leer`, SHELL_NEXT);
  }
  return false;
}

/** Texto de un comando simple: palabras, asignaciones, redirecciones y cuerpos de heredoc. */
function simpleText(sc: Simple): string {
  return [
    ...sc.assigns.map((a) => a.value.text),
    sc.words.map((w) => w.text).join(' '),
    ...sc.redirects.flatMap((r) => (r.target ? [r.target.text] : [])),
    ...sc.heredocs.map((h) => h.body),
  ].join('\n');
}

/** Regla de texto sobre un comando que el gate no puede leer (puede ejecutar git). */
function markTextual(sc: Simple, ctx: Ctx): void {
  if (mentionsCommitOrPush(simpleText(sc))) ctx.textual = true;
}

/** `true` si el comando, nombrando `.git`, no es de los que sólo leen. */
function writesNaming(name: string, args: Word[]): boolean {
  if (!READ_ONLY.has(name)) return true;
  if (name === 'sed') return args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a.text));
  if (name === 'find') return args.some((a) => FIND_WRITES.has(a.text) || FIND_EXEC.has(a.text));
  // Comandos de lectura con una salida a archivo: `sort -o f`, `tree -o f`, `xxd -r in out`, `uniq in out`.
  if (name === 'sort') return args.some((a) => /^-[A-Za-z]*o|^--o/.test(a.text));
  if (name === 'tree') return args.some((a) => /^-[A-Za-z]*o/.test(a.text));
  if (name === 'xxd') return shortFlags(args).includes('r') || hasLong(args, '-revert') || positionals(args).length >= 2;
  if (name === 'uniq') return positionals(args).length >= 2;
  return false;
}

const WIDE_NEXT =
  'operá sobre un subdirectorio concreto (no el toplevel, un ancestro ni `.git`); lo que cambie refs o hooks pasa por comandos de git';

/** Resuelve una ruta contra un directorio (con `~`); se queda con el realpath si existe. */
function resolveIn(cwd: string, p: string): string {
  const expanded = p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
  const abs = resolve(isAbsolute(expanded) ? '/' : cwd, expanded);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** La ruta es el toplevel, un ancestro de él o algo con un componente `.git`: una operación recursiva ahí toca `.git`. */
function coversTree(w: Word, ctx: Ctx): boolean {
  const t = w.text;
  if (/^\$\{?PWD\}?(?:\/\.?)?$|^"?\$\(\s*(?:pwd|git\s+rev-parse\s+--show-(?:toplevel|cdup))\s*\)"?(?:\/\.?)?$/.test(t)) return true;
  if (pointsToDotGit(t) || (w.dynamic && mayExpandToDotGit(t))) return true;
  if (w.opaque) return false;
  const abs = resolveIn(ctx.cwd, t);
  if (abs.split('/').includes('.git')) return true;
  return ctx.tops.some((top) => top === abs || top.startsWith(abs === '/' ? '/' : `${abs}/`));
}

const shortFlags = (args: Word[]): string =>
  args
    .filter((a) => /^-[^-]/.test(a.text))
    .map((a) => a.text.slice(1))
    .join('');
const hasLong = (args: Word[], ...names: string[]): boolean => args.some((a) => names.includes(a.text.split('=')[0]!));
const positionals = (args: Word[]): Word[] => args.filter((a) => !a.text.startsWith('-'));
const here = (ctx: Ctx): Word => ({ text: ctx.cwd, dynamic: false, opaque: false, bareVariable: false });

/**
 * Operaciones que escriben o borran de forma recursiva o por búsqueda: si el destino (o la raíz de la búsqueda) es el
 * toplevel, un ancestro o algo con `.git`, tocan `.git` (el hook, la config, las refs). Devuelve el motivo.
 */
function recursiveWrite(name: string, args: Word[], sc: Simple, ctx: Ctx): string | undefined {
  if (!ctx.enforce) return undefined;
  const flags = shortFlags(args);
  const dest = (words: Word[]): Word | undefined => words.find((w) => coversTree(w, ctx));
  const say = (what: string, w: Word) => `${what} sobre ${clip(w.text)} (el toplevel, un ancestro o algo con .git): puede pisar o borrar .git`;
  switch (name) {
    case 'rm':
    case 'unlink':
    case 'rmdir':
      if (/[rR]/.test(flags) || hasLong(args, '--recursive')) {
        const hit = dest(positionals(args));
        if (hit) return say(`rm recursivo`, hit);
      }
      return undefined;
    case 'cp':
    case 'rsync':
    case 'scp':
      if (/[raR]/.test(flags) || hasLong(args, '--recursive', '--archive')) {
        const hit = dest(copyTargets(args));
        if (hit) return say(`${name} recursivo`, hit);
      }
      return undefined;
    case 'ditto': {
      const hit = dest(positionals(args).slice(-1));
      return hit ? say('ditto', hit) : undefined;
    }
    case 'chmod':
    case 'chown':
    case 'chgrp':
      if (/R/.test(flags) || hasLong(args, '--recursive')) {
        const hit = dest(positionals(args));
        if (hit) return say(`${name} -R`, hit);
      }
      return undefined;
    case 'tar':
    case 'bsdtar':
    case 'gtar': {
      const old = args[0] && /^[A-Za-z]+$/.test(args[0].text) ? args[0].text : '';
      if (!/x/.test(flags + old) && !hasLong(args, '--extract', '--get')) return undefined;
      const to: Word[] = [];
      args.forEach((a, k) => {
        if (a.text === '-C' || a.text === '--directory') to.push(args[k + 1] ?? here(ctx));
        else if (a.text.startsWith('--directory=')) to.push({ ...a, text: a.text.slice('--directory='.length) });
        else if (/^-C.+/.test(a.text)) to.push({ ...a, text: a.text.slice(2) });
      });
      const hit = dest(to.length > 0 ? to : [here(ctx)]);
      return hit ? say('tar -x', hit) : undefined;
    }
    case 'unzip': {
      const at = args.findIndex((a) => a.text === '-d');
      const hit = dest([args[at + 1] && at >= 0 ? args[at + 1]! : here(ctx)]);
      return hit ? say('unzip', hit) : undefined;
    }
    case 'cpio':
    case 'pax': {
      if (name === 'cpio' ? !/i/.test(flags) && !hasLong(args, '--extract') : !/r/.test(flags)) return undefined;
      const hit = dest([here(ctx)]);
      return hit ? say(name, hit) : undefined;
    }
    case 'find': {
      // Raíces: lo que va antes de la primera expresión (`-name`, `(`, `!`); sin raíces, el directorio actual.
      const roots: Word[] = [];
      for (const a of args) {
        if (/^(?:-[A-Za-z]|\(|!|,)/.test(a.text) && !/^-[HLP]$/.test(a.text)) break;
        if (!/^-[HLP]$/.test(a.text)) roots.push(a);
      }
      const hit = dest(roots.length > 0 ? roots : [here(ctx)]);
      if (!hit) return undefined;
      if (args.some((a) => a.text === '-delete')) return say('find -delete', hit);
      const at = args.findIndex((a) => FIND_EXEC.has(a.text));
      if (at >= 0) {
        const inner = args.slice(at + 1);
        const end = inner.findIndex((a) => a.text === ';' || a.text === '+');
        const cmd = (end < 0 ? inner : inner.slice(0, end))[0];
        const n = cmd ? base(cmd) : '';
        if (WRITERS.has(n) || SHELLS.has(n) || n === 'sed' || n === 'perl' || n === 'xargs') return say(`find -exec ${n}`, hit);
      }
      return undefined;
    }
    default:
      void sc;
      return undefined;
  }
}

const COPIERS = new Set(['cp', 'rsync', 'install', 'ln', 'scp']);

/** Lo que un `cp`, `rsync`… escribe: el último argumento posicional y el valor de `-t`/`--target-directory`. */
function copyTargets(args: Word[]): Word[] {
  const out: Word[] = [];
  const positional = args.filter((a) => !a.text.startsWith('-'));
  const last = positional.at(-1);
  if (last) out.push(last);
  args.forEach((a, k) => {
    if (a.text === '-t' || a.text === '--target-directory') {
      const v = args[k + 1];
      if (v) out.push(v);
    } else if (a.text.startsWith('--target-directory=')) {
      out.push({ ...a, text: a.text.slice('--target-directory='.length) });
    }
  });
  return out;
}

/**
 * Quita del texto los cuerpos de heredoc con delimitador entre comillas (no se expanden), por posición: el lector
 * (`shell-scan`) da el rango exacto de cada uno, también los de dentro de `$(…)`. Sin rango (backticks) no se quita.
 */
export function stripHeredocBodies(text: string, scan: Scan = scanShell(text)): string {
  const ranges: Array<[number, number]> = [];
  for (const c of scan.commands) {
    for (const h of c.heredocs) {
      if (h.quoted && h.start >= 0 && h.end > h.start) ranges.push([h.start, h.end]);
    }
  }
  ranges.sort((a, b) => b[0] - a[0]);
  let out = text;
  let limit = text.length;
  for (const [a, b] of ranges) {
    if (b > limit) continue;
    out = out.slice(0, a) + out.slice(b);
    limit = a;
  }
  return out;
}

/**
 * Un calificador de glob de zsh con código: `*(e:'cmd':)`, `*(eZcmdZ)`, `*(e'cmd')`, `*(e#cmd#)`, `*(e[cmd])`, `*(+func)`,
 * también `(#q e…)`, `(#qe:…:)`, `(#qNe:…:)`. En cualquier posición del grupo que cierra una palabra: una `e` seguida de
 * cualquier carácter que no sea `)` (zsh acepta hasta una letra o un dígito como delimitador) o un `+` seguido de un
 * nombre (`L+10` es un tamaño: un dígito no cuenta). Los calificadores sin código (`.`, `.N`, `om[1]`, `On[1,3]`,
 * `#q.`, `/`, `@`) no tienen una `e`. El carácter previo al `(` es cualquier no-espacio salvo `$` suelto (sería `$(`) y `<`
 * (sería `<(`, sustitución de proceso); un parámetro especial de un carácter (`$$`, `$#`, `$?`, `$!`, `$-`, `$_`, `$*`, `$@`,
 * `$0`..`$9`) sí puede ir pegado al calificador (`r$$(eZ…Z)`): `>` cuenta siempre (`<->(…)`, `<1-9>(…)`, `*<->(…)`; un `>(e…` de sustitución
 * de proceso con mención de commit es un falso positivo aceptable), también `)`, `}`, `]`, `|`, `&`, `;` y `(`. Una sola definición: se usa sobre el texto sin comillas de cada nivel y sobre el
 * texto crudo con los tramos inertes enmascarados (sin máscara si el lector no cerró algo). Con la mención de commit,
 * push, tag o release (sin límite de palabra a la izquierda: `eZgit`) es superficie evaluable.
 */
const GLOB_CODE = /(?:(?:[^\s$<]|\$[$#?!\-_*@0-9])\((?:#q\s*)?|\(#q\s*)[^()\s]*?(?:e[^)]|\+[A-Za-z_])/;

/**
 * El texto con los tramos inertes (que dio el lector) reemplazados por un relleno que no es espacio, del mismo largo:
 * `(e.g.` en una comilla simple, un heredoc citado o el texto de unas comillas dobles no es un calificador de glob. Lo que
 * hay dentro de `$(…)` y backticks en comillas dobles no está en la lista (se ejecuta).
 */
function maskInert(text: string, ranges: Array<[number, number]>): string {
  if (ranges.length === 0) return text;
  const cut = new Uint8Array(text.length);
  for (const [a, b] of ranges) cut.fill(1, Math.max(0, a), Math.min(text.length, b));
  let out = '';
  for (let i = 0; i < text.length; i++) out += cut[i] ? 'x' : text[i];
  return out;
}

/** `${NOMBRE}` y `${NOMBRE:-palabra}` con una palabra literal: las únicas expansiones `${` que no evalúan nada. */
const SIMPLE_EXPANSION = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-[^$`'"\\{}()]*)?\}/;

/** `$~x`, `$=x`, `$^x` (zsh): el valor se trata como glob, se parte o se expande en llaves; un calificador ejecuta. */
const ZSH_FLAGGED_PARAM = /\$[~=^][A-Za-z_{]/;

function evaluatingExpansion(text: string): boolean {
  if (ZSH_FLAGGED_PARAM.test(text)) return true;
  let i = text.indexOf('${');
  while (i >= 0) {
    if (!SIMPLE_EXPANSION.test(text.slice(i, i + 200))) return true;
    i = text.indexOf('${', i + 2);
  }
  return false;
}

/** Variables que cambian qué ejecuta otro comando o qué lee: asignarlas saca al comando de la lista inerte. */
const EXEC_ENV = /^(?:RIPGREP_CONFIG_PATH|PATH|BASH_ENV|ENV|ZDOTDIR|GIT_[A-Z0-9_]+)$/;

function hazardAssign(name: string, ctx: Ctx): void {
  ctx.surface = true;
  if (EXEC_ENV.test(name)) ctx.nonInert = true;
  if (!ctx.enforce) return;
  if (HOME_ENV.has(name)) ctx.homeAssigned = true;
  else if (HAZARD_ENV.test(name)) {
    const hooks = /^GIT_CONFIG/.test(name);
    deny(
      ctx,
      hooks
        ? `el comando define ${name}: puede desactivar el hook de git (core.hooksPath)`
        : `el comando define ${name}: redirige el repositorio de git`,
      hooks ? HOOK_NEXT : REPO_NEXT,
    );
  }
}

/** Salta las opciones de un wrapper (`-n`, `-u user` queda para la búsqueda posterior), asignaciones y duraciones. */
function skipWrapperArgs(rest: Word[]): Word[] {
  let k = 0;
  while (k < rest.length) {
    const t = rest[k]!.text;
    if (t.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\d+(?:\.\d+)?[smhd]?$/.test(t)) k++;
    else break;
  }
  return rest.slice(k);
}

const HOOK_KEY = (key: string): boolean =>
  key === 'core.hookspath' || key === 'include.path' || key.startsWith('includeif.') || key === 'core.worktree';

function gitCommand(args: Word[], ctx: Ctx, depth: number): void {
  let i = 0;
  while (i < args.length && args[i]!.text.startsWith('-')) {
    const w = args[i]!;
    const t = w.text;
    const flag = t.split('=')[0]!;
    if (t === '-C') {
      const dir = args[i + 1];
      if (dir && !dir.dynamic) ctx.dirs.push(dir.text);
      i += 2;
    } else if (t === '-c') {
      configPair(args[i + 1], ctx, depth);
      i += 2;
    } else if (flag === '--config-env') {
      const value = t.includes('=') ? t.slice(t.indexOf('=') + 1) : args[i + 1]?.text;
      configPair(value === undefined ? undefined : { text: value, dynamic: w.dynamic, opaque: w.opaque, bareVariable: false }, ctx, depth, true);
      i += t.includes('=') ? 1 : 2;
    } else if (ctx.enforce && /^-c./.test(t)) {
      deny(ctx, `git se corre con una opción -c pegada a su valor (${clip(t)}): el gate no la lee`, AMBIGUOUS_NEXT);
      return;
    } else if (ctx.enforce && ['--git-dir', '--work-tree', '--namespace', '--bare', '--exec-path', '--super-prefix'].includes(flag)) {
      deny(ctx, `git se corre con ${flag}: redirige el repositorio`, REPO_NEXT);
      return;
    } else if (ctx.enforce && w.dynamic) {
      deny(ctx, `una opción de git antes del subcomando no se puede leer (${clip(t)})`, AMBIGUOUS_NEXT);
      return;
    } else if (['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path'].includes(t) && args[i + 1]) {
      // Con el valor suelto (`--git-dir x <subcomando>`): el valor no es el subcomando.
      i += 2;
    } else {
      i++;
    }
    if (ctx.denial) return;
  }
  const sub = args[i];
  if (!sub) return;
  const rest = args.slice(i + 1);
  if (sub.dynamic) {
    // No se sabe qué subcomando es: cuenta como push (pide lease) y como commit.
    ctx.push = true;
    ctx.commit = true;
    if (ctx.enforce) deny(ctx, `el subcomando de git no se puede resolver a un literal (${clip(sub.text)})`, AMBIGUOUS_NEXT);
    return;
  }
  // Límite documentado: un alias definido en la config del repo (`git ci`, con `alias.ci=commit`) no se resuelve
  // acá (el lector no lee la config); lo frena el hook de git (reference-transaction), no el harness.
  execOptions(sub.text, rest, ctx, depth);
  // Lista cerrada: un subcomando que el análisis no entiende (`fetch-pack`, `for-each-repo`, `daemon`, uno inventado o
  // un alias) puede ejecutar el texto que recibe. Si el comando menciona commit, push, tag o gh release, vale la regla
  // de texto conservadora y la puerta de release.
  if (!KNOWN_SUBS.has(sub.text)) textRule(ctx);
  switch (sub.text) {
    case 'push':
      if (ctx.opaque > 0) ctx.relNested = true;
      ctx.push = true;
      break;
    case 'commit':
      ctx.commit = true;
      break;
    case 'tag':
      if (ctx.opaque > 0) ctx.relNested = true;
      break;
    case 'config':
      configCommand(rest, ctx, depth);
      break;
    case 'remote':
      remoteCommand(rest, ctx);
      break;
    case 'init':
      if (ctx.enforce && rest.some((a) => a.text.split('=')[0] === '--separate-git-dir')) {
        deny(ctx, 'git init --separate-git-dir mueve el .git del repo: redirige el repositorio', REPO_NEXT);
      }
      break;
    case 'submodule':
      if (rest[0]?.text === 'foreach') nestedOpaque(rest.slice(1).filter((a) => !a.text.startsWith('-')).map((a) => a.text).join(' '), ctx, depth);
      break;
    case 'bisect':
      if (rest[0]?.text === 'run' && rest.length > 1) {
        processSimple({ assigns: [], words: rest.slice(1), redirects: [], heredocs: [] }, ctx, depth + 1);
      }
      break;
    case 'filter-branch':
      for (const [k, a] of rest.entries()) {
        if (/^--[a-z-]+-filter$/.test(a.text) && rest[k + 1]) nestedOpaque(rest[k + 1]!.text, ctx, depth);
        else if (/^--[a-z-]+-filter=/.test(a.text)) nestedOpaque(a.text.slice(a.text.indexOf('=') + 1), ctx, depth);
      }
      break;
    default:
  }
}

/**
 * Opciones de git cuyo valor corre en un shell. `long`: git acepta prefijos únicos de las opciones largas (`--extc`,
 * `--upload-p`); acá cuenta cualquier prefijo de 3 o más caracteres (conservador). `short`: suelta (`-x cmd`), pegada
 * (`-xcmd`) o en grupo (`-yx cmd`). `attachedOnly`: el valor es opcional y sólo va pegado (`grep -O`, `--open-files-in-pager=`).
 */
interface ExecOpt {
  long: string[];
  short?: string;
  attachedOnly?: boolean;
  /** El valor es una config de git (`clave=valor`), no un comando de shell (`clone -c`). */
  config?: boolean;
}

const REMOTE_EXEC: ExecOpt[] = [{ long: ['--upload-pack', '--receive-pack', '--exec'] }];
const EXEC_OPTIONS: Record<string, ExecOpt[]> = {
  rebase: [{ long: ['--exec'], short: 'x' }],
  difftool: [{ long: ['--extcmd'], short: 'x' }],
  grep: [{ long: ['--open-files-in-pager'], short: 'O', attachedOnly: true }],
  fetch: REMOTE_EXEC,
  pull: REMOTE_EXEC,
  'ls-remote': REMOTE_EXEC,
  push: REMOTE_EXEC,
  'fetch-pack': REMOTE_EXEC,
  'send-pack': REMOTE_EXEC,
  clone: [{ long: ['--upload-pack'], short: 'u' }, { long: ['--config'], short: 'c', config: true }],
  archive: [{ long: ['--exec'] }],
  'send-email': [{ long: ['--sendmail-cmd', '--to-cmd', '--cc-cmd', '--bcc-cmd', '--header-cmd', '--smtp-server-option'] }],
  instaweb: [{ long: ['--httpd', '--browser'], short: 'b' }, { long: [], short: 'd' }],
};

/** Opciones cortas con valor de cada subcomando (en un grupo, lo que sigue es su valor). */
const SHORT_VALUE: Record<string, string> = {
  difftool: 'tO',
  rebase: 'sXCSx',
  grep: 'efABCm',
  instaweb: 'lpm',
  clone: 'bojc',
};

function execOptions(sub: string, rest: Word[], ctx: Ctx, depth: number): void {
  const specs = EXEC_OPTIONS[sub];
  if (!specs) return;
  for (const [k, a] of rest.entries()) {
    const t = a.text;
    if (t === '--') break;
    if (t.startsWith('--')) {
      const eq = t.indexOf('=');
      const name = eq < 0 ? t : t.slice(0, eq);
      if (name.length < 3) continue;
      const sp = specs.find((x) => x.long.some((l) => l.startsWith(name)));
      if (!sp) continue;
      if (eq >= 0) value(t.slice(eq + 1), sp, ctx, depth);
      else if (!sp.attachedOnly && rest[k + 1]) value(rest[k + 1]!.text, sp, ctx, depth);
    } else if (/^-[A-Za-z]/.test(t)) {
      for (const sp of specs) {
        if (!sp.short) continue;
        // Las cortas en grupo se recorren hasta una opción con valor: lo que sigue es su valor (`difftool -tx` es `-t x`).
        const valued = SHORT_VALUE[sub] ?? '';
        let at = -1;
        for (let c = 1; c < t.length; c++) {
          if (t[c] === sp.short) {
            at = c;
            break;
          }
          if (valued.includes(t[c]!)) break;
        }
        if (at < 0) continue;
        const attached = t.slice(at + 1);
        if (attached) value(attached, sp, ctx, depth);
        else if (!sp.attachedOnly && rest[k + 1]) value(rest[k + 1]!.text, sp, ctx, depth);
      }
    }
  }
}

/** El valor de la opción: una config de git (`clone -c`) o un comando de shell. */
function value(v: string, sp: ExecOpt, ctx: Ctx, depth: number): void {
  if (sp.config) configPair({ text: v, dynamic: false, opaque: false, bareVariable: false }, ctx, depth);
  else nestedOpaque(v, ctx, depth);
}

/** `-c clave=valor` o `--config-env=clave=VAR`. */
function configPair(w: Word | undefined, ctx: Ctx, depth: number, fromEnv = false): void {
  if (!w) return;
  const eq = w.text.indexOf('=');
  const rawKey = eq < 0 ? w.text : w.text.slice(0, eq);
  const key = rawKey.trim().toLowerCase();
  const value = eq < 0 ? '' : w.text.slice(eq + 1);
  if (ctx.enforce) {
    // La clave tiene que ser un literal: una expansión, un glob o una llave en ella no se resuelve.
    if (/[$`*?[{~]/.test(rawKey) || (w.dynamic && eq < 0)) {
      deny(ctx, `una clave de git -c no se puede resolver a un literal (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    if (HOOK_KEY(key) || key.includes('hookspath')) {
      deny(ctx, `git se corre con -c ${key}: desactiva o redirige el hook de git`, HOOK_NEXT);
      return;
    }
  }
  // El par entero `clave=valor`: con `url.<base>.insteadOf` el comando va en la clave. Sólo el par, no el comando
  // (`-c remote.o.push=refs/tags/x push` con `git push` en el comando no es un release).
  if (!HARMLESS_KEY.test(key)) textRule(ctx, w.text);
  // Un alias de git, o un valor `!cmd`, es texto que git ejecuta después.
  if (key.startsWith('alias.') || value.trimStart().startsWith('!')) ctx.surface = true;
  if (fromEnv) return;
  if (key.startsWith('alias.')) {
    const v = value.trim();
    if (v.startsWith('!')) nestedOpaque(v.slice(1), ctx, depth);
    else if (/^tag\b/.test(v)) ctx.relNested = true;
    else if (/^push\b/.test(v)) ctx.push = true;
    else if (/^commit\b/.test(v)) ctx.commit = true;
  } else if (EXEC_KEY.test(key)) {
    nestedOpaque(value.replace(/^!/, ''), ctx, depth);
  }
}

const REMOTE_NEXT =
  'el remote lo fija `sdlc init` (identidad del repo): si cambió de verdad, lo corrige una persona desde su terminal';

/** `git remote set-url|add|rename`: cambia el origin que el hook compara con la identidad fijada por init. */
function remoteCommand(args: Word[], ctx: Ctx): void {
  if (!ctx.enforce) return;
  const verb = args.find((a) => !a.text.startsWith('-'));
  if (!verb) return;
  if (verb.dynamic || ['set-url', 'add', 'rename', 'remove', 'rm'].includes(verb.text)) {
    deny(ctx, `git remote ${clip(verb.text)} cambia o quita el remote del repo (repo_mismatch en el hook de git)`, REMOTE_NEXT);
  }
}

/** Opciones de `git config` que llevan un argumento propio (no es la clave). */
const CONFIG_FLAGS_WITH_ARG = new Set(['--file', '-f', '--blob', '--type', '-t', '--default', '--comment']);

/** `git config`: leer pasa; escribir una clave que cambia hooks, o un alias de shell, o un comando, se niega. */
function configCommand(args: Word[], ctx: Ctx, depth: number): void {
  if (!args.some((t) => SUB_READ_VERBS.has(t.text))) {
    // Escribir una clave fuera de la lista inofensiva (`remote.o.uploadpack`...): regla de texto sobre el comando.
    const flagsWithArg = new Set(['--file', '-f', '--blob', '--type', '-t', '--default', '--comment']);
    const pos: string[] = [];
    for (let k = 0; k < args.length; k++) {
      const t = args[k]!.text;
      if (flagsWithArg.has(t)) k++;
      else if (!t.startsWith('-')) pos.push(t);
    }
    if (pos[0] === 'set' || pos[0] === 'unset') pos.shift();
    const key = pos[0]?.toLowerCase();
    if (key && !['get', 'list', 'edit'].includes(key) && !HARMLESS_KEY.test(key)) textRule(ctx, pos.join(' '));
  }
  if (!ctx.enforce) return;
  if (args.some((t) => SUB_READ_VERBS.has(t.text))) return;
  const positional: Word[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    const t = a.text;
    if (t === '-e' || t === '--edit' || t === '--remove-section' || t === '--rename-section') {
      deny(ctx, `git config ${t} puede quitar o cambiar core.hooksPath`, HOOK_NEXT);
      return;
    }
    if (CONFIG_FLAGS_WITH_ARG.has(t)) {
      k++;
      continue;
    }
    if (!t.startsWith('-')) positional.push(a);
  }
  // git >= 2.46: `git config set|unset|edit|get|list …` (el subcomando no es la clave).
  const verb = positional[0]?.text;
  if (verb === 'get' || verb === 'list') return;
  if (verb === 'edit' || verb === 'rename-section' || verb === 'remove-section') {
    deny(ctx, `git config ${verb} puede quitar o cambiar core.hooksPath`, HOOK_NEXT);
    return;
  }
  if (verb === 'set' || verb === 'unset') positional.shift();
  const keyWord = positional[0];
  if (!keyWord) return;
  const key = keyWord.text.toLowerCase();
  if (/[$`*?[{~]/.test(keyWord.text) || keyWord.dynamic) {
    deny(ctx, `git config con una clave que no se puede resolver a un literal (${clip(keyWord.text)})`, AMBIGUOUS_NEXT);
    return;
  }
  if (HOOK_KEY(key) || key.includes('hookspath')) {
    deny(ctx, `git config ${clip(keyWord.text)} cambia el hook de git o la config que se incluye`, HOOK_NEXT);
    return;
  }
  if (/^remote\..+\.(?:push)?url$/.test(key) || /^url\..+\.(?:push)?insteadof$/.test(key)) {
    deny(ctx, `git config ${clip(keyWord.text)} cambia el remote del repo (repo_mismatch en el hook de git)`, REMOTE_NEXT);
    return;
  }
  const value = positional[1]?.text ?? '';
  if (key.startsWith('alias.') && value.trimStart().startsWith('!')) {
    deny(ctx, 'git config guarda un alias de shell (!…): git lo correría después y el gate no lo ve entonces', HOOK_NEXT);
    return;
  }
  if (EXEC_KEY.test(key)) nestedOpaque(value.replace(/^!/, ''), ctx, depth);
}

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}
