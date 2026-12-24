/**
 * Transacción de refs que git le pasa al hook `reference-transaction` por stdin (historia #546):
 * una línea `<old> <new> <ref>` por ref. Un valor puede ser un sha o `ref:<destino>` (ref simbólica).
 *
 * El hook NO filtra por prefijo `refs/heads/` o `refs/tags/` (eso se evade con `refs/HEADS/x`,
 * `refs/headſ/x` o invisibles que el FS ignora). Saltea sólo una lista exacta, en ASCII, de lugares
 * que no mueven ramas ni tags; todo lo demás va al server, que niega lo que no tiene forma canónica.
 */

export const ZERO_SHA_RE = /^0+$/;

export interface RefLine {
  ref: string;
  /** Sha viejo o `ref:<destino>`. */
  old: string;
  /** Sha nuevo o `ref:<destino>`. */
  new: string;
}

/** Prefijos de refs que no son ramas ni tags (comparación exacta, sin plegar mayúsculas ni Unicode). */
const SKIP_PREFIXES = [
  'refs/remotes/',
  'refs/notes/',
  'refs/bisect/',
  'refs/rewritten/',
  'refs/worktree/',
  'refs/prefetch/',
  // Namespaces que `git fetch origin pull/N/head:refs/qa/N` o el refspec de PRs de GitHub escriben: no son ramas ni tags.
  'refs/pull/',
  'refs/qa/',
] as const;

/**
 * Pseudo-refs de `$GIT_DIR` que git actualiza dentro de la transacción (se vieron en commit, merge,
 * rebase, cherry-pick y switch con git 2.54). No viven bajo `refs/`, así que no pueden ser una rama.
 */
const SKIP_EXACT = new Set([
  'refs/stash',
  'ORIG_HEAD',
  'FETCH_HEAD',
  'AUTO_MERGE',
  'MERGE_HEAD',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'BISECT_HEAD',
]);

export function parseTransaction(stdin: string): RefLine[] {
  const out: RefLine[] = [];
  for (const line of stdin.split('\n')) {
    if (line === '') continue;
    const a = line.indexOf(' ');
    const b = a === -1 ? -1 : line.indexOf(' ', a + 1);
    if (a === -1 || b === -1) {
      // Una línea que no se entiende no se saltea: va al server, que la rechaza (400).
      out.push({ old: '', new: '', ref: line });
      continue;
    }
    out.push({ old: line.slice(0, a), new: line.slice(a + 1, b), ref: line.slice(b + 1) });
  }
  return out;
}

export const isSymbolic = (value: string): boolean => value.startsWith('ref:');
export const isZero = (value: string): boolean => ZERO_SHA_RE.test(value);

/** `git switch`, `git checkout <rama>`, `git symbolic-ref HEAD …`: cambia a qué rama apunta HEAD y nada más. */
export function isSymbolicHeadUpdate(l: RefLine): boolean {
  return l.ref === 'HEAD' && isSymbolic(l.new);
}

/** HEAD detached que se mueve a un sha (commit con HEAD detached, rebase, `update-ref --no-deref HEAD`). */
export function isDetachedHeadUpdate(l: RefLine): boolean {
  return l.ref === 'HEAD' && !isSymbolic(l.new);
}

/** La actualización deja la ref como estaba (`git stash`, `reset --hard` al mismo commit, `worktree add`): no mueve nada. */
const unchanged = (l: RefLine): boolean => l.old !== '' && l.old === l.new && !isSymbolic(l.new);

/** Refs que el hook no manda a ningún lado. */
export function isSafeRef(l: RefLine): boolean {
  if (SKIP_EXACT.has(l.ref)) return true;
  if (isSymbolicHeadUpdate(l)) return true;
  if (unchanged(l) && l.ref !== 'HEAD') return true;
  return inSkippedPrefix(l);
}

/** ¿La ref cae en un namespace salteado (fetch de PRs, remotes…)? */
const inSkippedPrefix = (l: RefLine): boolean => SKIP_PREFIXES.some((p) => l.ref.startsWith(p));

/**
 * Todo lo que no es seguro, salvo HEAD detached (que se decide con reglas locales).
 *
 * Una línea en un prefijo salteado deja de saltearse si es la ref a la que apunta el HEAD del worktree
 * (`git symbolic-ref HEAD refs/qa/x && git commit`): ahí es una rama de hecho. `git fetch` no puede
 * actualizar la rama checkouteada, así que el fetch de PRs sigue sin costo. `headRefs` se llama una vez
 * y sólo si hay alguna línea salteada por prefijo. Si devuelve `undefined` (no se sabe a qué apunta HEAD:
 * cwd que no es un repo, HEAD ilegible o reftable) falla hacia juzgar: toda línea salteada va al server.
 */
export function refsForServer(
  lines: readonly RefLine[],
  headRefs?: () => ReadonlySet<string> | undefined,
): RefLine[] {
  let heads: ReadonlySet<string> | undefined;
  let asked = false;
  return lines.filter((l) => {
    if (isDetachedHeadUpdate(l)) return false;
    if (!isSafeRef(l)) return true;
    if (!headRefs || !inSkippedPrefix(l)) return false;
    if (unchanged(l)) return false;
    if (!asked) {
      heads = headRefs();
      asked = true;
    }
    return heads === undefined || heads.has(l.ref);
  });
}

export type RefOp =
  | 'commit'
  | 'tag'
  | 'branch'
  | 'reset'
  | 'merge'
  | 'rebase'
  | 'receive'
  | 'other';

export interface OpContext {
  /** `GIT_QUARANTINE_PATH` presente: git recibe un push (el hook corre del lado que recibe). */
  receiving: boolean;
  /** Hay un rebase, merge o cherry-pick en curso (archivos de estado bajo el gitdir). */
  rebasing: boolean;
  merging: boolean;
}

/**
 * Clasificación barata (sin procesos): sólo informa en el evento, no cambia ninguna decisión.
 * `reset` y `commit` no se distinguen (haría falta `merge-base`): un avance normal sale `commit`.
 */
export function classifyOp(l: RefLine, ctx: OpContext): RefOp {
  if (ctx.receiving) return 'receive';
  if (l.ref.startsWith('refs/tags/')) return 'tag';
  if (isZero(l.old) || isZero(l.new)) return 'branch';
  if (ctx.rebasing) return 'rebase';
  if (ctx.merging) return 'merge';
  if (l.ref.startsWith('refs/heads/')) return 'commit';
  return 'other';
}

/**
 * Git corre el hook del lado que recibe un push local con el cwd dentro de `.git` y `GIT_DIR=.`
 * (medido con git 2.54); si hay cuarentena de objetos (`GIT_QUARANTINE_PATH`) también es un push.
 */
export function isReceiving(env: Record<string, string | undefined>): boolean {
  return !!env.GIT_QUARANTINE_PATH || env.GIT_DIR === '.';
}
