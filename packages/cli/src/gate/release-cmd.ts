import { execFileSync } from 'node:child_process';

/**
 * Detección de releases en comandos de Bash (historia #431, RFC playbook-metricas-evals-puertas):
 * `git tag <nombre>` (crear), `git push` de tags (`refs/tags/…`, `--tags`, `--follow-tags`, `tag <n>`
 * o un nombre que coincide con `release.tag_patterns`) y `gh release create <tag>`.
 *
 * No interpreta shell: parte el comando en segmentos por `;`, `&&`, `||`, `|` y saltos de línea,
 * y lee cada uno que empiece con `git` o `gh`. Ante la duda, un tag que coincide cuenta.
 */

export interface ReleaseOp {
  tag: string;
  /** Qué detectó: crear el tag, pushearlo o `gh release create`. */
  via: 'tag' | 'push' | 'gh';
  /** `git tag <nombre> <commit>`: el commit sobre el que se crea. */
  rev?: string;
}

export interface ReleaseScan {
  ops: ReleaseOp[];
  /** Hay un `git commit` o un push que no es sólo de tags que coinciden: pide lease como hoy. */
  needsLease: boolean;
}

const COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;
const SEGMENT_SPLIT = /;|&&|\|\||\||\n/;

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

function words(segment: string): string[] {
  const w = segment.trim().split(/\s+/).filter(Boolean);
  // Variables de entorno delante del comando (`FOO=1 git tag …`).
  while (w.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!)) w.shift();
  return w.map((t) => t.replace(/^['"]|['"]$/g, ''));
}

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return undefined;
  }
}

/** Los tags locales que coinciden con los patrones. */
function localMatchingTags(cwd: string, patterns: string[]): string[] {
  const out = git(cwd, ['tag', '--list']) ?? '';
  return out.split('\n').filter((t) => t && matchesAnyTag(patterns, t));
}

/** Tags que coinciden y apuntan a commits que `git push --follow-tags` llevaría (`@{u}..HEAD`). */
function followTags(cwd: string, patterns: string[]): string[] {
  const range = git(cwd, ['rev-list', '--max-count=200', '@{u}..HEAD']);
  const shas = range === undefined ? ['HEAD'] : range.split('\n').filter(Boolean);
  const found = new Set<string>();
  for (const sha of shas) {
    for (const t of (git(cwd, ['tag', '--points-at', sha]) ?? '').split('\n')) {
      if (t && matchesAnyTag(patterns, t)) found.add(t);
    }
  }
  return [...found];
}

const TAG_VALUE_OPTS = new Set(['-m', '-F', '-u', '--message', '--file', '--local-user', '--cleanup', '--sort', '--format']);
const TAG_NON_CREATE = new Set(['-l', '--list', '-d', '--delete', '-v', '--verify', '-n', '--contains', '--merged', '--no-merged', '--points-at']);
const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec', '--force-with-lease']);
const GH_VALUE_OPTS = new Set([
  '-t', '--title', '-n', '--notes', '-F', '--notes-file', '--target', '-R', '--repo',
  '--discussion-category', '--notes-start-tag',
]);

/** Argumentos que no son opciones, saltando el valor de las que lo llevan. */
function positionals(args: string[], valueOpts: Set<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (valueOpts.has(a)) i += 1;
    else if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

function isTagRef(cwd: string, name: string): boolean {
  return git(cwd, ['rev-parse', '--verify', '-q', `refs/tags/${name}`]) !== undefined;
}
function isBranchRef(cwd: string, name: string): boolean {
  return git(cwd, ['rev-parse', '--verify', '-q', `refs/heads/${name}`]) !== undefined;
}

/**
 * `cwd` es el directorio del repo donde corre el comando. `undefined` = ningún comando de release
 * ni de commit/push: el gate sigue como hoy.
 */
export function scanRelease(command: string, cwd: string, patterns: string[]): ReleaseScan {
  const ops: ReleaseOp[] = [];
  let needsLease = false;
  for (const segment of command.split(SEGMENT_SPLIT)) {
    const w = words(segment);
    const isGit = w[0] === 'git';
    const sub = isGit ? gitSub(w) : undefined;
    const segmentIsCommitOrPush = COMMIT_OR_PUSH.test(segment);

    if (isGit && sub?.name === 'tag') {
      const create = !sub.args.some((a) => TAG_NON_CREATE.has(a));
      const [name, rev] = positionals(sub.args, TAG_VALUE_OPTS);
      if (create && name && matchesAnyTag(patterns, name))
        ops.push({ tag: name, via: 'tag', ...(rev ? { rev } : {}) });
      // `git tag -m "fix: commit"` cuenta como commit por la regla conservadora de hoy.
      if (segmentIsCommitOrPush) needsLease = true;
      continue;
    }
    if (isGit && sub?.name === 'push') {
      const scan = scanPush(sub.args, cwd, patterns);
      ops.push(...scan.ops);
      if (scan.branchPush || (scan.ops.length === 0 && segmentIsCommitOrPush)) needsLease = true;
      continue;
    }
    if (w[0] === 'gh' && w[1] === 'release' && w[2] === 'create') {
      const [name] = positionals(w.slice(3), GH_VALUE_OPTS);
      if (name && matchesAnyTag(patterns, name)) ops.push({ tag: name, via: 'gh' });
      continue;
    }
    if (segmentIsCommitOrPush) needsLease = true;
  }
  return { ops: dedupe(ops), needsLease };
}

function dedupe(ops: ReleaseOp[]): ReleaseOp[] {
  const seen = new Set<string>();
  return ops.filter((o) => (seen.has(o.tag) ? false : (seen.add(o.tag), true)));
}

/** `git [opciones globales] <sub> args`. Salta `-C <dir>`, `-c k=v` y flags globales. */
function gitSub(w: string[]): { name: string; args: string[] } | undefined {
  for (let i = 1; i < w.length; i++) {
    const a = w[i]!;
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') i += 1;
    else if (a.startsWith('-')) continue;
    else return { name: a, args: w.slice(i + 1) };
  }
  return undefined;
}

function scanPush(
  args: string[],
  cwd: string,
  patterns: string[],
): { ops: ReleaseOp[]; branchPush: boolean } {
  const ops: ReleaseOp[] = [];
  const tagsFlag = args.includes('--tags');
  const follow = args.includes('--follow-tags');
  const [, ...refspecs] = positionals(args, PUSH_VALUE_OPTS); // el primero es el remoto
  let branchPush = false;

  const add = (tag: string) => {
    if (matchesAnyTag(patterns, tag)) ops.push({ tag, via: 'push' });
  };
  if (tagsFlag) for (const t of localMatchingTags(cwd, patterns)) add(t);
  if (follow) {
    for (const t of followTags(cwd, patterns)) add(t);
    branchPush = true; // `--follow-tags` empuja además la branch
  }
  for (let i = 0; i < refspecs.length; i++) {
    let spec = refspecs[i]!.replace(/^\+/, '');
    if (spec === 'tag' && refspecs[i + 1]) {
      add(refspecs[++i]!);
      continue;
    }
    const dst = spec.includes(':') ? spec.split(':')[1]! : spec;
    if (spec.startsWith(':')) continue; // borrar una ref: no es un release
    spec = dst;
    if (spec.startsWith('refs/tags/')) {
      add(spec.slice('refs/tags/'.length));
    } else if (matchesAnyTag(patterns, spec) && !(isBranchRef(cwd, spec) && !isTagRef(cwd, spec))) {
      add(spec);
    } else {
      branchPush = true;
    }
  }
  // `git push` / `git push origin` sin refspec empuja la branch; con `--tags` solo, sólo tags.
  if (refspecs.length === 0 && !tagsFlag) branchPush = true;
  return { ops, branchPush };
}

/**
 * El commit del release: `<tag>^{commit}` si el tag existe; al crear (`git tag`, o `gh release create`
 * sobre un tag que no existe) es `<commit>` o `HEAD`. Un push de un tag que no existe no tiene sha.
 */
export function releaseSha(cwd: string, op: ReleaseOp): string | undefined {
  if (op.via !== 'tag') {
    const sha = git(cwd, ['rev-parse', '--verify', '-q', `refs/tags/${op.tag}^{commit}`]);
    if (sha || op.via === 'push') return sha;
  }
  return git(cwd, ['rev-parse', '--verify', '-q', `${op.rev ?? 'HEAD'}^{commit}`]);
}
