import { scanShell, type Scan, type Simple, type Word } from './shell-scan.js';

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
 * Se lee el comando con `shell-scan` (palabras, asignaciones, redirecciones) y se niega lo ambiguo:
 * un comando cuyo nombre es una variable, una opción de git dinámica antes del subcomando, un
 * `git config` con una clave que no se puede leer.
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
}

/** Variables de entorno que desactivan o redirigen el hook de git, o el repo que git abre. */
const HAZARD_ENV =
  /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_CONFIG|GIT_CONFIG_[A-Z]+|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/;
const HOME_ENV = new Set(['HOME', 'XDG_CONFIG_HOME']);
const HAZARD_ENV_IN_TEXT = /(?:^|\s)(?:GIT_(?:DIR|COMMON_DIR|NAMESPACE|WORK_TREE|EXEC_PATH|CONFIG[A-Z_0-9]*))=/;

const WRAPPERS = new Set([
  'env', 'command', 'exec', 'sudo', 'doas', 'nice', 'nohup', 'time', 'timeout', 'xargs', 'setsid',
  'stdbuf', 'ionice', 'caffeinate', 'builtin', 'unbuffer', 'watch', 'parallel',
]);
const ASSIGNERS = new Set(['export', 'declare', 'typeset', 'readonly', 'local', 'env']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
/** Intérpretes que pueden escribir un archivo desde un texto: ahí se mira cualquier mención de `.git`. */
const INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|awk|gawk|mawk|tclsh|osascript)$/;
/** Comandos que sólo leen: nombrar `.git/…` en ellos no escribe nada (sus redirecciones se miran aparte). */
const READ_ONLY = new Set([
  'cat', 'ls', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'wc', 'stat', 'file',
  'diff', 'cmp', 'du', 'tree', 'echo', 'printf', 'test', '[', 'realpath', 'readlink', 'basename',
  'dirname', 'sort', 'uniq', 'cut', 'od', 'xxd', 'hexdump', 'strings', 'md5sum', 'shasum', 'sha1sum',
  'sha256sum', 'true', 'false', 'git', 'sed', 'find', 'date', 'pwd', 'whoami', 'which', 'type',
]);
const FIND_WRITES = new Set(['-delete', '-fprint', '-fprint0', '-fls', '-fprintf']);
const FIND_EXEC = new Set(['-exec', '-execdir', '-ok', '-okdir']);
const SUB_READ_VERBS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l']);

/** Ruta que nombra `.git` (el directorio o un archivo `.git`) como palabra entera. */
const DOT_GIT_PATH = /^(?:[^\s]*[/=:])?\.git(?:\/\S*)?$/;
const DOT_GIT_ANYWHERE = /(?:^|[^A-Za-z0-9._-])\.git(?![A-Za-z0-9._-])/;
const GIT_DIR_EXPANSION =
  /(?:\$\{?GIT_(?:COMMON_)?DIR\}?|\$\(\s*git\s[^)]*--(?:absolute-)?git-(?:common-)?dir[^)]*\))(?:\/\S*)?$/;

/** `true` si la palabra apunta dentro de `.git` o de un directorio que se calcula como tal. */
export function pointsToDotGit(text: string, anywhere = false): boolean {
  if (DOT_GIT_PATH.test(text) || GIT_DIR_EXPANSION.test(text)) return true;
  return anywhere && (DOT_GIT_ANYWHERE.test(text) || /\$\{?GIT_(?:COMMON_)?DIR\b|--(?:absolute-)?git-(?:common-)?dir/.test(text));
}

const base = (w: Word): string => w.text.split('/').pop() ?? '';

const HOOK_NEXT =
  'corré git sin esa opción; la config de los hooks la cambia una persona desde su terminal';
const REPO_NEXT =
  'usá `git -C <ruta>` o corré desde el worktree, sin GIT_DIR, GIT_COMMON_DIR, GIT_NAMESPACE, GIT_WORK_TREE, --git-dir, --work-tree ni --namespace';
const DOTGIT_NEXT =
  'cambiá el repo con comandos de git (commit, branch, update-ref); `.git/` (config, hooks, refs, caché) no se escribe a mano desde el agente';
const AMBIGUOUS_NEXT =
  'escribí el comando de git literal: sin variables en el nombre del comando ni en las opciones previas al subcomando';

interface Ctx {
  enforce: boolean;
  denial?: GuardDenial;
  push: boolean;
  commit: boolean;
  dirs: string[];
  sawGit: boolean;
  homeAssigned: boolean;
}

/**
 * Lee un comando de Bash. `enforce` agrega las reglas del hook de git (desactivarlo o redirigir el
 * repo); escribir bajo `.git/` se niega siempre. Ante un error de lectura sin menciones de git, deja pasar.
 */
export function scanBash(command: string, enforce: boolean): BashScan {
  const ctx: Ctx = { enforce, push: false, commit: false, dirs: [], sawGit: false, homeAssigned: false };
  const scan = scanShell(command);
  processScan(scan, ctx, 0);
  if (!ctx.denial && enforce && ctx.homeAssigned && ctx.sawGit) {
    deny(ctx, 'el comando cambia HOME o XDG_CONFIG_HOME y corre git: git leería otra config (con otro core.hooksPath)', HOOK_NEXT);
  }
  if (!ctx.denial && enforce && scan.errors.length > 0 && /\bgit\b/.test(command)) {
    deny(
      ctx,
      `el gate no puede leer el comando (${scan.errors[0]}) y nombra git`,
      'simplificá el comando (comillas y paréntesis balanceados; para un mensaje de commit usá -F <archivo>)',
    );
  }
  return { ...(ctx.denial ? { denial: ctx.denial } : {}), push: ctx.push, commit: ctx.commit, dirs: ctx.dirs };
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

function nested(src: string, ctx: Ctx, depth: number): void {
  processScan(scanShell(src, depth + 1), ctx, depth + 1);
}

function processSimple(sc: Simple, ctx: Ctx, depth: number): void {
  // 1. Redirecciones que escriben dentro de .git.
  for (const r of sc.redirects) {
    if (r.writes && r.target && pointsToDotGit(r.target.text)) {
      deny(ctx, `una redirección escribe dentro de .git (${clip(r.target.text)})`, DOTGIT_NEXT);
      return;
    }
  }
  // 2. Asignaciones del comando (`GIT_DIR=x git …`).
  for (const a of sc.assigns) hazardAssign(a.name, ctx);
  if (ctx.denial) return;
  if (sc.words.length === 0) return;

  // 3. Wrappers (`env`, `sudo`, `timeout`, `xargs`…): el comando real viene después.
  let ws = sc.words;
  for (;;) {
    const w = ws[0]!;
    if (w.bareVariable) {
      if (ctx.enforce) deny(ctx, `el nombre del comando es una variable (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    const name = base(w);
    if (!WRAPPERS.has(name) || w.dynamic) break;
    const rest = ws.slice(1);
    for (const a of rest) {
      if (ASSIGNERS.has(name) || WRAPPERS.has(name)) {
        const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.text);
        if (m) hazardAssign(m[1]!, ctx);
        else if (ctx.enforce && /\s/.test(a.text) && HAZARD_ENV_IN_TEXT.test(a.text)) {
          deny(ctx, 'el comando asigna una variable de git que redirige el repo o la config', REPO_NEXT);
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
  const eachAssignArg = ASSIGNERS.has(name);
  if (eachAssignArg) {
    for (const a of args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.text);
      if (m) hazardAssign(m[1]!, ctx);
    }
    if (ctx.denial) return;
  }

  // 4. Qué comando es.
  if (name === 'git') {
    ctx.sawGit = true;
    gitCommand(args, ctx, depth);
    return;
  }
  if (name === 'eval') {
    nested(args.map((a) => a.text).join(' '), ctx, depth);
    return;
  }
  if (SHELLS.has(name)) {
    const ci = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a.text));
    const str = ci >= 0 ? args[ci + 1] : undefined;
    if (str) nested(str.text, ctx, depth);
    for (const h of sc.heredocs) nested(h.body, ctx, depth);
    if (ctx.denial) return;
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
    if (args.some((a) => pointsToDotGit(a.text))) {
      deny(ctx, 'el comando entra a .git: ahí cualquier escritura relativa cae dentro del repo', DOTGIT_NEXT);
      return;
    }
    const dir = args.find((a) => !a.text.startsWith('-'));
    if (dir && !dir.dynamic) ctx.dirs.push(dir.text);
  }

  // 5. Nombrar .git en un comando que escribe.
  if (writesNaming(name, args)) {
    const anywhere = INTERPRETERS.test(name);
    // Copiar desde `.git` (un backup) lee; sólo escribe el destino: el último argumento o el de `-t`.
    const candidates = COPIERS.has(name) ? copyTargets(args) : args;
    const hit = candidates.find((a) => pointsToDotGit(a.text, anywhere));
    if (hit) deny(ctx, `el comando ${name} escribe o puede escribir dentro de .git (${clip(hit.text)})`, DOTGIT_NEXT);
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
  // Un destino armado con una expansión que no se lee: se mira todo.
  return out.some((w) => w.dynamic) ? args : out;
}

/** `true` si el comando, nombrando `.git`, no es de los que sólo leen. */
function writesNaming(name: string, args: Word[]): boolean {
  if (!READ_ONLY.has(name)) return true;
  if (name === 'sed') return args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a.text));
  if (name === 'find') return args.some((a) => FIND_WRITES.has(a.text) || FIND_EXEC.has(a.text));
  return false;
}

function hazardAssign(name: string, ctx: Ctx): void {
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
      configPair(value === undefined ? undefined : { text: value, dynamic: w.dynamic, bareVariable: false }, ctx, depth);
      i += t.includes('=') ? 1 : 2;
    } else if (ctx.enforce && ['--git-dir', '--work-tree', '--namespace', '--bare', '--exec-path', '--super-prefix'].includes(flag)) {
      deny(ctx, `git se corre con ${flag}: redirige el repositorio`, REPO_NEXT);
      return;
    } else if (ctx.enforce && w.dynamic) {
      deny(ctx, `una opción de git antes del subcomando no se puede leer (${clip(t)})`, AMBIGUOUS_NEXT);
      return;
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
    if (ctx.enforce && sub.bareVariable) deny(ctx, `el subcomando de git es una variable (${clip(sub.text)})`, AMBIGUOUS_NEXT);
    return;
  }
  switch (sub.text) {
    case 'push':
      ctx.push = true;
      break;
    case 'commit':
      ctx.commit = true;
      break;
    case 'config':
      configCommand(rest, ctx);
      break;
    case 'init':
      if (ctx.enforce && rest.some((a) => a.text.split('=')[0] === '--separate-git-dir')) {
        deny(ctx, 'git init --separate-git-dir mueve el .git del repo: redirige el repositorio', REPO_NEXT);
      }
      break;
    default:
  }
}

/** `-c clave=valor` o `--config-env=clave=VAR`. */
function configPair(w: Word | undefined, ctx: Ctx, depth: number): void {
  if (!w) return;
  const eq = w.text.indexOf('=');
  const key = (eq < 0 ? w.text : w.text.slice(0, eq)).trim().toLowerCase();
  const value = eq < 0 ? '' : w.text.slice(eq + 1);
  if (ctx.enforce) {
    if (/[$`]/.test(key) || (w.dynamic && eq < 0)) {
      deny(ctx, `una clave de git -c no se puede leer (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    if (HOOK_KEY(key) || key.includes('hookspath')) {
      deny(ctx, `git se corre con -c ${key}: desactiva o redirige el hook de git`, HOOK_NEXT);
      return;
    }
  }
  if (key.startsWith('alias.')) {
    const v = value.trim();
    if (v.startsWith('!')) nested(v.slice(1), ctx, depth);
    else if (/^push\b/.test(v)) ctx.push = true;
    else if (/^commit\b/.test(v)) ctx.commit = true;
  }
}

/** `git config`: leer pasa; escribir una clave que cambia hooks o el repo se niega. */
function configCommand(args: Word[], ctx: Ctx): void {
  if (!ctx.enforce) return;
  const texts = args.map((a) => a.text);
  if (texts.some((t) => SUB_READ_VERBS.has(t))) return;
  for (const a of args) {
    const t = a.text;
    const lower = t.toLowerCase();
    if (t === '-e' || t === '--edit' || t === '--remove-section' || t === '--rename-section') {
      deny(ctx, `git config ${t} puede quitar o cambiar core.hooksPath`, HOOK_NEXT);
      return;
    }
    if (t.startsWith('-')) continue;
    if (a.dynamic) {
      deny(ctx, `git config con un argumento que no se puede leer (${clip(t)})`, AMBIGUOUS_NEXT);
      return;
    }
    if (HOOK_KEY(lower) || lower.includes('hookspath') || lower.startsWith('includeif.')) {
      deny(ctx, `git config ${clip(t)} cambia el hook de git o la config que se incluye`, HOOK_NEXT);
      return;
    }
  }
}

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ');
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}
