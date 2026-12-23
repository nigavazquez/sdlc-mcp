import { execFileSync } from 'node:child_process';
import { NESTED } from './commit-files.js';
import { mentionsCommitOrPush, mentionsRelease, normalizeTagArgs, tagListsOnly } from './git-guard.js';
import { scanShell } from './shell-scan.js';

/**
 * Detección de releases en comandos de Bash (historia #431, RFC playbook-metricas-evals-puertas):
 * `git tag <nombre>` (crear), `git push` de tags (`refs/tags/…`, `--tags`, `--follow-tags`, `tag <n>`
 * o un nombre que coincide con `release.tag_patterns`) y `gh release create <tag>`.
 *
 * Lee los comandos simples que da el lector de shell (`scanShell`: comillas, comentarios y cuerpos de heredoc
 * citado ya descartados; cada `$(…)` y backtick, un comando más) y lee cada segmento cuyo comando sea `git` o `gh` (también `command git`, `/usr/bin/git`, `env X=1 git`).
 * Los intérpretes anidados (`sh -c`, `bash -c`, `eval`, `xargs`) se leen recursivamente. Ante la duda,
 * un tag que coincide cuenta; lo que no se puede leer se deniega (`unresolved`).
 */

export interface ReleaseOp {
  tag: string;
  /** Qué detectó: crear el tag, pushearlo o `gh release create`. */
  via: 'tag' | 'push' | 'gh';
  /**
   * `git tag <nombre> <commit>`: el commit sobre el que se crea; en un push, el `src` del refspec
   * (`HEAD:refs/tags/x`, `<sha>:x`): es lo que se publica, no el tag local.
   */
  rev?: string;
  /** `gh release create --target`: dónde GitHub crea el tag si no existe. */
  target?: string;
  /** `gh release create -R <repo>`: el repo destino, tal como se escribió. */
  repo?: string;
}

export interface ReleaseScan {
  ops: ReleaseOp[];
  /** Hay un `git commit` o un push que no es sólo de tags que coinciden: pide lease como hoy. */
  needsLease: boolean;
  /** Una forma que no se puede leer con certeza (`sh -c` ilegible, git que falla): el gate deniega. */
  unresolved?: string;
}

const SIMPLE_ONLY =
  'la puerta de release necesita el comando simple (`git push …` / `gh release create …` directo, sin `timeout`, `env -u`, `sudo -u`, `$(…)` ni backticks)';

const MAX_DEPTH = 4;
/** Una palabra que el shell calcula (variable, sustitución, backtick): su valor no se conoce. */
const DYNAMIC = /[$`]/;
const GH_RELEASE_VERBS = new Set(['create', 'upload', 'edit', 'delete']);

/** Globs de tags: `*` es cualquier tramo y `?` un carácter. Igual que `tagMatches` del server. */
export function tagMatches(pattern: string, tag: string): boolean {
  const re = pattern
    .split('')
    .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\/-]/g, '\\$&')))
    .join('');
  return new RegExp(`^${re}$`).test(tag);
}

const matchesAnyTag = (patterns: string[], tag: string): boolean =>
  patterns.some((p) => tagMatches(p, tag));

function git(cwd: string, args: string[], timeout?: number, env?: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      ...(timeout ? { timeout } : {}),
      ...(env ? { env } : {}),
    }).trim();
  } catch {
    return undefined;
  }
}

/** Los tags locales que coinciden con los patrones; `undefined` si git falla (no se puede saber). */
function localMatchingTags(cwd: string, patterns: string[]): string[] | undefined {
  const out = git(cwd, ['tag', '--list']);
  return out === undefined ? undefined : out.split('\n').filter((t) => t && matchesAnyTag(patterns, t));
}

/**
 * El remoto al que `git push` empuja, como git: el de la línea, `--repo`, `branch.<b>.pushRemote`,
 * `remote.pushDefault`, `branch.<b>.remote` u `origin`. `undefined` si no se puede determinar con
 * certeza (`-c` de push, `pushurl`): el llamador falla cerrado.
 */
function pushRemote(cwd: string, cmd: GitCmd, remoteName?: string): string | undefined {
  if (cmd.config.some(([k]) => /pushdefault|pushremote|pushurl|pushinsteadof|\.url$/.test(k))) return undefined;
  if (remoteName) return remoteName;
  const repo = optValue(cmd.args, '--repo');
  if (repo) return repo;
  const branch = git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const cfg = (k: string) => git(cwd, ['config', '--get', k]) || undefined;
  const remote =
    (branch && cfg(`branch.${branch}.pushRemote`)) ||
    cfg('remote.pushDefault') ||
    (branch && cfg(`branch.${branch}.remote`)) ||
    'origin';
  if (git(cwd, ['config', '--get', `remote.${remote}.pushurl`])) return undefined;
  // `url.<base>.pushInsteadOf` cambia la URL del push pero no la del ls-remote.
  if (git(cwd, ['config', '--get-regexp', '^url\\..*\\.pushinsteadof$'])) return undefined;
  return remote;
}

/** Tags anotados que coinciden con los patrones y son alcanzables desde HEAD (y no desde `notIn`). */
function annotatedMerged(cwd: string, patterns: string[], notIn?: string): string[] | undefined {
  const out = git(cwd, [
    'for-each-ref',
    '--merged',
    'HEAD',
    ...(notIn ? ['--no-merged', notIn] : []),
    '--format=%(objecttype) %(refname)',
    'refs/tags',
  ]);
  if (out === undefined) return undefined;
  const tags: string[] = [];
  for (const line of out.split('\n')) {
    const [type, ref] = line.split(' ');
    const t = ref?.replace(/^refs\/tags\//, '');
    if (type === 'tag' && t && matchesAnyTag(patterns, t)) tags.push(t);
  }
  return tags;
}

/**
 * Entorno del `ls-remote`: sin prompts, y ssh en BatchMode sin pisar la config del usuario: parte de
 * `GIT_SSH_COMMAND` o `core.sshCommand`; con sólo `GIT_SSH` no toca nada (alcanza el timeout).
 */
export function lsRemoteEnv(cwd: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const ssh = base.GIT_SSH_COMMAND || git(cwd, ['config', '--get', 'core.sshCommand']);
  if (ssh) env.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  else if (!base.GIT_SSH) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes';
  return env;
}

/** Los tags de `names` que el remoto no tiene; ante cualquier duda (sin remoto, falla), todos. */
function missingInRemote(cwd: string, remote: string | undefined, names: string[]): string[] {
  if (!remote) return names;
  const env = lsRemoteEnv(cwd);
  const listed = git(cwd, ['ls-remote', '--tags', remote, ...names.map((t) => `refs/tags/${t}`)], 8000, env);
  if (listed === undefined) return names;
  const there = new Set(
    listed.split('\n').map((l) => l.split('\t')[1]?.replace(/^refs\/tags\//, '').replace(/\^\{\}$/, '')),
  );
  return names.filter((t) => !there.has(t));
}

/**
 * Tags que coinciden y que `git push --follow-tags` llevaría. Con upstream: los que apuntan a
 * commits de `@{u}..HEAD`. Sin upstream no hay rango: todos los tags anotados alcanzables desde HEAD.
 * `remote`: adonde empuja; `undefined` = no se sabe (los tags viejos cuentan como faltantes).
 */
function followTags(cwd: string, patterns: string[], remote: string | undefined): string[] | undefined {
  const found = new Set<string>();
  if (git(cwd, ['rev-parse', '--verify', '-q', '@{u}']) !== undefined) {
    const range = git(cwd, ['rev-list', '--max-count=200', '@{u}..HEAD']);
    if (range === undefined) return undefined;
    for (const sha of range.split('\n').filter(Boolean)) {
      for (const t of (git(cwd, ['tag', '--points-at', sha]) ?? '').split('\n')) {
        if (t && matchesAnyTag(patterns, t)) found.add(t);
      }
    }
    // Además, todo tag anotado alcanzable desde HEAD que el upstream no tiene (git los lleva aunque
    // apunten a un commit fuera del rango por el que se mira).
    const extra = annotatedMerged(cwd, patterns, '@{u}');
    const all = annotatedMerged(cwd, patterns);
    if (!extra || !all) return undefined;
    for (const t of extra) found.add(t);
    // Un tag anotado viejo, en un commit que el upstream ya tiene, pero que el remoto no tiene como
    // tag: `--follow-tags` también lo publica. Un solo `ls-remote`, sólo en este camino.
    const old = all.filter((t) => !found.has(t));
    if (old.length) for (const t of missingInRemote(cwd, remote, old)) found.add(t);
    return [...found];
  }
  return annotatedMerged(cwd, patterns);
}

const TAG_VALUE_OPTS = new Set(['-m', '-F', '-u', '--message', '--file', '--local-user', '--cleanup', '--sort', '--format', '--trailer']);
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);
const GH_VALUE_OPTS = new Set([
  '-t', '--title', '-n', '--notes', '-F', '--notes-file', '--target', '-R', '--repo',
  '--discussion-category', '--notes-start-tag',
]);
const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix']);
const WRAPPERS = new Set(['env', 'exec', 'command', 'sudo', 'time', 'nohup', 'nice', 'builtin']);

/** Argumentos que no son opciones, saltando el valor de las que lo llevan (también `-am msg`). */
function positionals(args: string[], valueOpts: Set<string>, shortValue = ''): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valueOpts.has(a)) i += 1;
    else if (shortValue && /^-[A-Za-z]+$/.test(a)) {
      // `-am msg` lleva el valor en el argumento siguiente; `-mmsg` o `-mm` lo llevan pegado.
      const k = [...a.slice(1)].findIndex((ch) => shortValue.includes(ch));
      if (k >= 0 && k === a.length - 2) i += 1;
    }
    else if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

/** `-R repo`, `-Rrepo`, `--repo repo` o `--repo=repo`; si se repite, gana el último (como gh). */
function ghRepo(args: string[]): string | undefined {
  let repo: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-R' || a === '--repo') repo = args[++i];
    else if (GH_VALUE_OPTS.has(a)) i += 1; // el valor de otra opción (`--notes "-Rx/y"`)
    else if (a.startsWith('--repo=')) repo = a.slice('--repo='.length);
    else if (a.startsWith('-R') && !a.startsWith('--')) repo = a.slice(2);
  }
  return repo;
}

function optValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return undefined;
}

/** Expansión de llaves `{a,b}` del shell (sin rangos). Con más de 64 resultados queda como palabra dinámica (`$…`). */
function expandBraces(text: string): string[] {
  const out: string[] = [];
  const walk = (t: string): void => {
    if (out.length > 64) return;
    const m = /\{([^{}]*,[^{}]*)\}/.exec(t);
    if (!m) {
      // Una palabra que las llaves dejaron vacía (`{,zz-1}`) el shell la saca de la línea (bash): no es un argumento.
      if (t !== '' || text === '') out.push(t);
      return;
    }
    for (const alt of m[1]!.split(',')) walk(t.slice(0, m.index) + alt + t.slice(m.index + m[0].length));
  };
  walk(text);
  return out.length > 64 ? [`$${text}`] : out;
}

function isTagRef(cwd: string, name: string): boolean {
  return git(cwd, ['rev-parse', '--verify', '-q', `refs/tags/${name}`]) !== undefined;
}
function isBranchRef(cwd: string, name: string): boolean {
  return git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]) !== undefined;
}

interface Found {
  ops: ReleaseOp[];
  needsLease: boolean;
  unresolved: string | undefined;
  /** Algún segmento ejecutó `git` o `gh` (para saber si una forma anidada se pudo leer). */
  sawGit: boolean;
}

const empty = (): Found => ({ ops: [], needsLease: false, unresolved: undefined, sawGit: false });

/**
 * `cwd` es el directorio del repo donde corre el comando. `ops` vacío y `needsLease` falso = ningún
 * comando de release ni de commit/push: el gate sigue como hoy.
 */
export function scanRelease(command: string, cwd: string, patterns: string[]): ReleaseScan {
  const f = scan(command, cwd, patterns, 0);
  return {
    ops: dedupe(f.ops),
    needsLease: f.needsLease,
    ...(f.unresolved ? { unresolved: f.unresolved } : {}),
  };
}

function scan(command: string, cwd: string, patterns: string[], depth: number): Found {
  const out = empty();
  // `alias g=git; g tag v1`: tras un alias, un nombre que no es git puede serlo.
  let aliasSeen = false;
  const read = scanShell(command);
  // Algo que el lector no pudo cerrar: ante un texto que nombra tag, push o release, el gate deniega.
  if (read.errors.length > 0 && mentionsRelease(command)) out.unresolved ??= SIMPLE_ONLY;
  for (const simple of read.commands) {
    // `{a,b}` se expande como lo hace el shell (`git tag {zz-1,HEAD}` son dos argumentos); lo que sigue dinámico
    // (glob, `{1..3}`) se recuerda en `dyn` para contarlo como nombre que se calcula.
    const dyn = new Set<string>();
    const words: string[] = [];
    for (const [wi, w] of simple.words.entries()) {
      // El nombre del comando no se expande: `{git,x} tag` sigue siendo un comando que se calcula.
      const parts = w.dynamic && wi > 0 ? expandBraces(w.text) : [w.text];
      if (w.dynamic && parts.length === 1 && parts[0] === w.text) dyn.add(w.text);
      words.push(...parts);
    }
    const seg = [...simple.assigns.map((a) => `${a.name}=${a.value.text}`), ...words];
    const c = commandOf(seg);
    const raw = seg.join(' ');
    if (!c) {
      if (mentionsCommitOrPush(raw)) out.needsLease = true;
      if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
      continue;
    }
    const base = c.name.replace(/^.*\//, '');
    if (base === 'git') {
      out.sawGit = true;
      const g = parseGit(c.args);
      if (!g) {
        if (mentionsCommitOrPush(raw)) out.needsLease = true;
        if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
        continue;
      }
      if (g.sub === 'tag') {
        const targs = normalizeTagArgs(g.args);
        const create = !tagListsOnly(targs);
        const [name, rev] = positionals(targs, TAG_VALUE_OPTS, 'mFu');
        // Un nombre que se calcula (`$TAG`, `$(…)`, glob) no se puede comparar con los patrones: cuenta (conservador).
        // Con `-` delante (sólo posible tras `--`) tampoco se compara: cuenta, falla cerrado.
        if (create && name && (DYNAMIC.test(name) || dyn.has(name) || name.startsWith('-') || matchesAnyTag(patterns, name)))
          out.ops.push({ tag: name, via: 'tag', ...(rev ? { rev } : {}) });
      } else if (g.sub === 'push') {
        const p = scanPush(g, cwd, patterns);
        out.ops.push(...p.ops);
        out.unresolved ??= p.unresolved;
        if (p.branchPush) out.needsLease = true;
      } else if (g.sub === 'commit') out.needsLease = true;
      continue;
    }
    if (base === 'gh') {
      out.sawGit = true;
      // `create`, y también `upload`, `edit` y `delete`: tocan un release publicado igual que crearlo.
      // Las opciones globales (`-R o/r`) pueden ir antes de `release` y antes del verbo.
      const skipOpts = (from: number): number => {
        let j = from;
        while (j < c.args.length && c.args[j]!.startsWith('-')) j += c.args[j] === '-R' || c.args[j] === '--repo' ? 2 : 1;
        return j;
      };
      const ri = skipOpts(0);
      const vi = c.args[ri] === 'release' ? skipOpts(ri + 1) : -1;
      if (vi >= 0 && GH_RELEASE_VERBS.has(c.args[vi] ?? '')) {
        const rest = c.args.slice(vi + 1);
        const [name] = positionals(rest, GH_VALUE_OPTS);
        const target = optValue(rest, '--target');
        const repo = ghRepo(c.args) ?? c.env.GH_REPO;
        if (name && (DYNAMIC.test(name) || dyn.has(name) || matchesAnyTag(patterns, name)))
          out.ops.push({ tag: name, via: 'gh', ...(target ? { target } : {}), ...(repo ? { repo } : {}) });
      }
      continue;
    }
    if (NESTED.test(base)) {
      // `sh -c '…'`, `eval …`, `xargs git …`: cada argumento puede ser un comando entero.
      const texts = c.args.filter((a) => a !== '-c' && a !== '-lc');
      if (base === 'eval' || base === 'xargs') texts.push(c.args.join(' '));
      const mentions = c.args.some((a) => /\b(?:git|gh)\b/.test(a));
      if (depth >= MAX_DEPTH) {
        if (mentions) out.unresolved ??= 'el comando anida intérpretes más de lo que el gate puede leer';
        continue;
      }
      const sub = empty();
      for (const t of texts) {
        const r = scan(t, cwd, patterns, depth + 1);
        sub.ops.push(...r.ops);
        sub.needsLease ||= r.needsLease;
        sub.unresolved ??= r.unresolved;
        sub.sawGit ||= r.sawGit;
      }
      out.ops.push(...sub.ops);
      out.needsLease ||= sub.needsLease;
      out.unresolved ??= sub.unresolved;
      out.sawGit ||= sub.sawGit;
      if (mentions && !sub.sawGit) out.unresolved ??= `no se puede leer el comando anidado (${base})`;
      continue;
    }
    if (base === 'alias' && c.args.some((a) => a.includes('='))) aliasSeen = true;
    // Un nombre de comando que no es literal (`$GIT commit`), o cualquiera tras un alias: si los argumentos
    // nombran el subcomando, cuenta como git (conservador).
    if (DYNAMIC.test(c.name) || aliasSeen) {
      if (c.args.some((a) => /^(?:commit|push)$/.test(a))) out.needsLease = true;
      if (c.args.some((a) => /^(?:tag|push|release)$/.test(a))) out.unresolved ??= SIMPLE_ONLY;
    }
    if (mentionsCommitOrPush(raw)) out.needsLease = true;
    // `timeout 60 git push …`, `env -u X git push …`, `sudo -u u git push …`, `"$(git push …)"`: el
    // comando real no es `git`/`gh`; no se puede leer con certeza y no pasa sin release-check.
    if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
  }
  return out;
}

/** El comando real del segmento, sin variables de entorno ni wrappers (`command`, `env`, `sudo`…). */
function commandOf(seg: string[]): { name: string; args: string[]; env: Record<string, string> } | undefined {
  let i = 0;
  const env: Record<string, string> = {};
  while (i < seg.length) {
    const a = seg[i]!;
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a);
    if (assign) env[assign[1]!] = assign[2]!;
    else if (!(WRAPPERS.has(a) || a.startsWith('-') || /^\d+$/.test(a))) break;
    i++;
  }
  return i < seg.length ? { name: seg[i]!, args: seg.slice(i + 1), env } : undefined;
}

function dedupe(ops: ReleaseOp[]): ReleaseOp[] {
  const seen = new Set<string>();
  return ops.filter((o) => {
    const k = `${o.via}|${o.tag}|${o.rev ?? ''}|${o.target ?? ''}|${o.repo ?? ''}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
}

interface GitCmd {
  sub: string;
  args: string[];
  /** `-c clave=valor` del comando (clave en minúsculas, en orden). */
  config: Array<[string, string]>;
}

/** `git [opciones globales] <sub> args`. Lee `-c`, salta `-C <dir>` y los demás flags globales. */
function parseGit(args: string[]): GitCmd | undefined {
  const config: Array<[string, string]> = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c') {
      const kv = args[++i] ?? '';
      const eq = kv.indexOf('=');
      config.push([(eq < 0 ? kv : kv.slice(0, eq)).toLowerCase(), eq < 0 ? 'true' : kv.slice(eq + 1)]);
    } else if (GIT_GLOBAL_VALUE_OPTS.has(a)) i += 1;
    else if (a.startsWith('-')) continue;
    else return { sub: a, args: args.slice(i + 1), config };
  }
  return undefined;
}

const TRUE = /^(?:true|1|yes|on)$/i;

/** `push.followTags` y `remote.*.push` de la config del repo, más los `-c` del comando. */
function pushConfig(
  cwd: string,
  cmd: GitCmd,
): { followTags: boolean; remotePush: string[]; mirrorRemotes: Map<string, boolean> } {
  const entries: Array<[string, string]> = [];
  const raw = git(cwd, ['config', '--get-regexp', '^(push\\.followtags|remote\\..*\\.(push|mirror))$']);
  for (const line of (raw ?? '').split('\n')) {
    const sp = line.indexOf(' ');
    if (line) entries.push(sp < 0 ? [line, 'true'] : [line.slice(0, sp), line.slice(sp + 1)]);
  }
  entries.push(...cmd.config);
  let followTags = false;
  const remotePush: string[] = [];
  const mirrorRemotes = new Map<string, boolean>();
  for (const [k, v] of entries) {
    const mirror = /^remote\.(.*)\.mirror$/.exec(k);
    if (k === 'push.followtags') followTags = TRUE.test(v);
    else if (/^remote\..*\.push$/.test(k) && v) remotePush.push(v);
    else if (mirror) mirrorRemotes.set(mirror[1]!.toLowerCase(), TRUE.test(v));
  }
  return { followTags, remotePush, mirrorRemotes };
}

/** `remote.<r>.mirror=true` para el remoto de la línea; sin remoto, cualquiera con mirror cuenta. */
function isMirror(mirrorRemotes: Map<string, boolean>, remoteName?: string): boolean {
  return remoteName
    ? mirrorRemotes.get(remoteName.toLowerCase()) === true
    : [...mirrorRemotes.values()].some(Boolean);
}

/** `--delete` o `-d` (también en un grupo `-fd`), sin confundirlo con el valor de `-o` & co. */
function hasDelete(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--delete') return true;
    if (PUSH_VALUE_OPTS.has(a)) i += 1;
    else if (/^-[A-Za-z]+$/.test(a)) {
      for (const c of a.slice(1)) {
        if (c === 'd') return true;
        if (c === 'o') break; // el resto del grupo es el valor de `-o`
      }
    }
  }
  return false;
}

function scanPush(
  cmd: GitCmd,
  cwd: string,
  patterns: string[],
): { ops: ReleaseOp[]; branchPush: boolean; unresolved?: string } {
  const args = cmd.args;
  const ops: ReleaseOp[] = [];
  let unresolved: string | undefined;
  const cfg = pushConfig(cwd, cmd);
  const tagsFlag = args.includes('--tags');
  const [remoteName, ...explicit] = positionals(args, PUSH_VALUE_OPTS);
  // `remote.<r>.mirror=true` (config o `-c`) equivale a `--mirror`; sin remoto en la línea no se sabe
  // cuál usa git, así que cualquiera con mirror cuenta.
  const mirror = args.includes('--mirror') || isMirror(cfg.mirrorRemotes, remoteName);
  const follow = args.includes('--follow-tags') || (cfg.followTags && !args.includes('--no-follow-tags'));
  // Sin refspec en la línea de comandos, git usa `remote.<n>.push`.
  const refspecs = explicit.length === 0 && !tagsFlag && !mirror ? cfg.remotePush : explicit;
  let branchPush = false;

  const add = (tag: string, rev?: string) => {
    if (matchesAnyTag(patterns, tag)) ops.push({ tag, via: 'push', ...(rev ? { rev } : {}) });
  };
  const local = () => {
    const t = localMatchingTags(cwd, patterns);
    if (t === undefined) unresolved ??= 'git no pudo listar los tags locales';
    return t ?? [];
  };
  if (tagsFlag || mirror) for (const t of local()) add(t);
  if (mirror) branchPush = true; // `--mirror` empuja todas las refs
  if (follow) {
    const t = followTags(cwd, patterns, pushRemote(cwd, cmd, remoteName));
    if (t === undefined) unresolved ??= 'git no pudo calcular los tags de --follow-tags';
    for (const x of t ?? []) add(x);
    branchPush = true; // `--follow-tags` empuja además la branch
  }
  // `--delete` / `-d`: cada refspec borra una ref remota; no publica ningún tag.
  const deleting = hasDelete(args);
  for (let i = 0; i < refspecs.length; i++) {
    const spec = refspecs[i]!.replace(/^\+/, '');
    if (deleting) {
      const name = spec.replace(/^refs\/(?:tags|heads)\//, '');
      if (!spec.startsWith('refs/tags/') && !matchesAnyTag(patterns, name)) branchPush = true;
      continue;
    }
    if (spec === 'tag' && refspecs[i + 1]) {
      add(refspecs[++i]!);
      continue;
    }
    const colon = spec.indexOf(':');
    const src = colon < 0 ? '' : spec.slice(0, colon);
    const dst = colon < 0 ? spec : spec.slice(colon + 1) || src;
    if (colon === 0) continue; // `:ref` borra una ref: no es un release
    if (/[*?[]/.test(dst)) {
      // Un glob (`refs/tags/*`, `cli-v*`, `refs/*`): todo tag local que coincide con él y con los patrones.
      for (const t of local()) {
        if (tagMatches(dst, `refs/tags/${t}`) || tagMatches(dst, t)) add(t);
      }
      if (!dst.startsWith('refs/tags/')) branchPush = true;
      continue;
    }
    if (dst.startsWith('refs/tags/')) {
      add(dst.slice('refs/tags/'.length), src || undefined);
    } else if (matchesAnyTag(patterns, dst) && !(isBranchRef(cwd, dst) && !isTagRef(cwd, dst))) {
      add(dst, src || undefined);
    } else {
      branchPush = true;
    }
  }
  // `git push` / `git push origin` sin refspec empuja la branch; con `--tags` solo, sólo tags.
  if (refspecs.length === 0 && !tagsFlag && !mirror) branchPush = true;
  return { ops, branchPush, ...(unresolved ? { unresolved } : {}) };
}

/**
 * El commit que el release publica, o `undefined` (el gate deniega: falla cerrado).
 * - `git tag <n> [<commit>]`: `<commit>` o HEAD.
 * - push: el `src` del refspec si lo hay (`HEAD:refs/tags/x`, `<sha>:x`); si no, `<tag>^{commit}`.
 * - `gh release create`: el tag remoto si ya existe; si no, GitHub lo crea en `--target` o en la
 *   punta real de la branch default (`git ls-remote origin refs/heads/<default>`).
 */
export function releaseSha(cwd: string, op: ReleaseOp, defaultBranch = 'main'): string | undefined {
  const rev = (r: string) => git(cwd, ['rev-parse', '--verify', '-q', `${r}^{commit}`]) || undefined;
  if (op.via === 'tag') return rev(op.rev ?? 'HEAD');
  if (op.via === 'push') return rev(op.rev ?? `refs/tags/${op.tag}`);
  const ref = `refs/tags/${op.tag}`;
  const remote = git(cwd, ['ls-remote', '--tags', 'origin', ref, `${ref}^{}`], 8000);
  if (remote === undefined) return undefined; // sin poder saber si el tag existe, no hay sha confiable
  if (remote) {
    const lines = remote.split('\n').map((l) => l.split('\t'));
    return (lines.find((l) => l[1]?.endsWith('^{}')) ?? lines[0])?.[0] || undefined;
  }
  if (op.target && /^[0-9a-f]{7,40}$/i.test(op.target)) return rev(op.target);
  // La punta real de la branch en el remoto (no el `origin/<branch>` local, que puede estar viejo).
  const branch = (op.target ?? defaultBranch).replace(/^refs\/heads\//, '');
  const tip = git(cwd, ['ls-remote', 'origin', `refs/heads/${branch}`], 8000);
  return tip?.split('\n')[0]?.split('\t')[0] || undefined;
}
