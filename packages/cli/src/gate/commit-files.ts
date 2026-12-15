import { execFileSync } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';

/**
 * Archivos que llevaría un `git commit` de un comando de shell, para las rutas protegidas.
 * Suma: el índice, los modificados con `-a`, los pathspec del commit y lo que agregan los
 * `git add` que van antes en el mismo comando. Una sola llamada a git (`status`). Ante una
 * forma que no se puede resolver con certeza toma todos los modificados y no trackeados
 * (errar hacia denegar): globs, magic pathspec, `add -p`, `--pathspec-from-file`, un `cd` o
 * un `-C` relativo antes del commit, y un comando que nombra `git` y `commit` sin que se
 * pueda leer un `git commit` (subshell anidado, `sh -c`, `bash -c`, `eval`).
 *
 * Interfaz: `commitFiles(top, cwd, command)` devuelve rutas relativas a `top` con `/`; tira si
 * git falla (el llamador deniega). Lo usan las rutas protegidas (#428) y el lock del repro (#429).
 */

type Token = { text: string } | { sep: true };

/** Tokeniza como un shell básico: comillas, `\` y separadores `; & | \n`. */
function shellTokens(command: string): Token[] {
  const out: Token[] = [];
  let cur = '';
  let has = false;
  let quote: '"' | "'" | undefined;
  const push = () => {
    if (has) out.push({ text: cur });
    cur = '';
    has = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      push();
      out.push({ sep: true });
    } else if (/\s/.test(c)) push();
    else {
      cur += c;
      has = true;
    }
  }
  push();
  return out;
}

export function segments(command: string): string[][] {
  const segs: string[][] = [[]];
  for (const t of shellTokens(command)) {
    if ('sep' in t) segs.push([]);
    else segs[segs.length - 1]!.push(t.text.replace(/^[{!]+/, ''));
  }
  return segs.map((s) => s.filter((t) => t !== '')).filter((s) => s.length);
}

/** Subcomando de git y sus argumentos; undefined si el segmento no es un `git`. */
function gitSub(
  seg: string[],
): { sub: string; args: string[]; dirs: string[]; redirected: boolean } | undefined {
  let i = seg.findIndex((t) => /(?:^|\/)git$/.test(t));
  if (i < 0) return undefined;
  const dirs: string[] = [];
  let redirected = false;
  for (i++; i < seg.length; i++) {
    const t = seg[i]!;
    if (t === '-C') dirs.push(seg[++i] ?? '');
    else if (t === '--git-dir' || t === '--work-tree') {
      redirected = true;
      i++;
    } else if (/^--(?:git-dir|work-tree)=/.test(t)) redirected = true;
    else if (t === '-c') i++;
    else if (!t.startsWith('-')) return { sub: t, args: seg.slice(i + 1), dirs, redirected };
  }
  return undefined;
}

const COMMIT_VALUE_LONG = new Set([
  '--message',
  '--file',
  '--author',
  '--date',
  '--template',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--cleanup',
  '--pathspec-from-file',
]);
const COMMIT_VALUE_SHORT = /[mFCct]$/;

/** Pathspec posicionales de un `git commit`, y si toma `-a`. */
function parseCommit(args: string[]): { all: boolean; paths: string[] } {
  let all = false;
  const paths: string[] = [];
  let rest = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (rest || !t.startsWith('-')) paths.push(t);
    else if (t === '--') rest = true;
    else if (t.startsWith('--')) {
      if (t === '--all') all = true;
      else if (COMMIT_VALUE_LONG.has(t)) i++;
    } else {
      if (t.replace(/^-/, '').replace(/[mFCct].*$/, '').includes('a')) all = true;
      if (COMMIT_VALUE_SHORT.test(t)) i++;
    }
  }
  return { all, paths };
}

/** Pathspec de un `git add`; `null` si agrega todo (o no se puede resolver). */
function parseAdd(args: string[]): string[] | null {
  const paths: string[] = [];
  let rest = false;
  for (const t of args) {
    if (rest || !t.startsWith('-')) paths.push(t);
    else if (t === '--') rest = true;
    else if (t === '--all' || t === '--update' || t === '--patch' || t === '--interactive') return null;
    else if (!t.startsWith('--') && /[Aupie]/.test(t)) return null;
  }
  return paths.length ? paths : null;
}

export const NESTED = /^(?:ba|z|da|k|c|fi)?sh$|^eval$|^xargs$|^source$|^\.$/;
const WRAPPERS = new Set(['env', 'exec', 'command', 'sudo', 'time', 'nohup', 'nice', 'builtin']);

/** ¿El segmento ejecuta otro intérprete o texto (`bash -c`, `eval`, `xargs`...)? */
function nested(seg: string[]): boolean {
  const cmd = seg.find((t) => !/^\w+=/.test(t) && !WRAPPERS.has(t) && !t.startsWith('-'));
  return cmd !== undefined && NESTED.test(cmd.replace(/^.*\//, ''));
}

const GLOBBY = /[*?[\]{}]|^:|^~|\$|`/;

type Entry = { path: string; staged: boolean; worktree: boolean };

function status(top: string): Entry[] {
  const raw = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: top,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).split('\0');
  const out: Entry[] = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i]!;
    if (e.length < 4) continue;
    const x = e[0]!;
    const y = e[1]!;
    out.push({
      path: e.slice(3),
      staged: x !== ' ' && x !== '?' && x !== '!',
      worktree: y !== ' ' || x === '?',
    });
    if (x === 'R' || x === 'C') i++; // el origen del rename viene en la entrada siguiente
  }
  return out;
}

/** Archivos que lleva el commit (relativos a la raíz del árbol). Si git falla, tira: deny. */
export function commitFiles(top: string, cwd: string, command: string): string[] {
  const picks: { all: boolean; paths: string[]; base: string }[] = [];
  const adds: { specs: string[] | null; base: string }[] = [];
  let unsure = /--pathspec-from-file/.test(command);
  for (const seg of segments(command)) {
    if (/^(?:cd|pushd|popd)$/.test(seg[0]!)) unsure = true;
    const g = gitSub(seg);
    if (!g) continue;
    // `-C` relativo o `--git-dir`: la base de los pathspec ya no es el cwd que conocemos.
    if (g.redirected || g.dirs.some((d) => !isAbsolute(d))) unsure = true;
    const base = g.dirs.length ? resolve(cwd, ...g.dirs) : cwd;
    if (g.sub === 'add') adds.push({ specs: parseAdd(g.args), base });
    else if (g.sub === 'commit') picks.push({ ...parseCommit(g.args), base });
  }
  // Cualquier forma anidada (`bash -c`, `sh -c`, `eval`...) puede esconder un commit o un `add`
  // que no leemos, aunque haya un `git commit` legible delante: todos los modificados.
  if (segments(command).some(nested)) unsure = true;
  // Nombra git y commit pero ningún segmento es un `git commit` legible: forma anidada.
  if (!picks.length && /\bgit\b/.test(command) && /\bcommit\b/.test(command)) unsure = true;
  const entries = status(top);
  const chosen = new Set<string>();
  const everything = () => entries.forEach((e) => chosen.add(e.path));
  if (unsure) {
    everything();
    return [...chosen];
  }
  const bySpec = (specs: string[], base: string) => {
    for (const spec of specs) {
      if (GLOBBY.test(spec)) return everything();
      const rel = relative(top, isAbsolute(spec) ? spec : resolve(base, spec)).replace(/\\/g, '/');
      const p = rel.replace(/\/+$/, '');
      for (const e of entries) {
        if (p === '' || e.path === p || e.path.startsWith(`${p}/`)) chosen.add(e.path);
      }
    }
  };
  entries.filter((e) => e.staged).forEach((e) => chosen.add(e.path));
  if (picks.some((p) => p.all)) entries.filter((e) => e.worktree).forEach((e) => chosen.add(e.path));
  for (const p of picks) bySpec(p.paths, p.base);
  for (const a of adds) {
    if (a.specs === null) everything();
    else bySpec(a.specs, a.base);
  }
  return [...chosen];
}
