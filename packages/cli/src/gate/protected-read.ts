import { scanShell, type Simple } from './shell-scan.js';

/**
 * Lecturas y texto libre que el gate no trata como "tocar una ruta protegida" (RFC gate-observe-a-enforce,
 * Cambio 4). Lista propia y cerrada: NO es `READ_ONLY` de git-guard (que incluye git entero, sed, sort, tree…).
 *
 * `mentionsProtected` decide si un comando de Bash nombra una ruta protegida de forma que importe:
 * - un comando que, ENTERO, son lecturas de la lista (`PROTECTED_READ_SAFE`) no cuenta;
 * - el valor de `-m`/`--message`/`-F -` de `git commit|tag` y de `--title`/`--body`/`--notes` de
 *   `gh pr|issue|release create|edit|comment` (con sus heredocs) no se evalúa como ruta;
 * - todo lo demás sigue con la regla de texto de siempre.
 */
export function mentionsProtected(command: string, paths: readonly string[]): boolean {
  const has = (s: string) => paths.some((p) => s.includes(p));
  const scan = scanShell(command);
  // Palabras ya sin comillas ni barras (`.mcp''.json`): también cuentan.
  const decodedHit = scan.commands.some((c) => has(textOf(c, { kind: 'other' })));
  if (!has(command) && !decodedHit) return false;
  // Lo que el lector no cierra no se interpreta: regla de texto.
  if (scan.errors.length > 0) return true;

  const classes = scan.commands.map(classify);
  const anyFree = classes.some((c) => c.kind === 'free');
  const anyOther = classes.some((c) => c.kind === 'other') || scan.loopVars.length > 0;

  if (!anyOther) {
    // Sólo lecturas seguras y comandos con texto libre: los últimos se miran sin ese texto.
    return scan.commands.some((cmd, i) => classes[i]!.kind === 'free' && has(textOf(cmd, classes[i]!)));
  }
  // Hay un comando fuera de la lista: se mira todo el comando; lo único que se descuenta es el texto libre.
  if (!anyFree) return true;
  return scan.commands.some((cmd, i) => has(textOf(cmd, classes[i]!)));
}

export type Class =
  | { kind: 'safe' }
  | { kind: 'other' }
  | { kind: 'free'; values: Set<number>; stdinFree: boolean };

/** Texto de un comando simple que cuenta para la regla: palabras, asignaciones, redirecciones y heredocs. */
export function textOf(cmd: Simple, cls: Class): string {
  const free = cls.kind === 'free' ? cls.values : new Set<number>();
  const parts: string[] = [];
  for (const a of cmd.assigns) parts.push(a.value.text);
  cmd.words.forEach((w, i) => {
    if (!free.has(i)) parts.push(w.text);
  });
  for (const r of cmd.redirects) if (r.target) parts.push(r.target.text);
  if (!(cls.kind === 'free' && cls.stdinFree)) for (const h of cmd.heredocs) parts.push(h.body);
  return parts.join('\n');
}

export function classify(cmd: Simple): Class {
  const free = freeText(cmd);
  if (free) return free;
  return isSafeRead(cmd) ? { kind: 'safe' } : { kind: 'other' };
}

const SUBST = /\$\(|`|<\(|>\(/;

function isSafeRead(cmd: Simple): boolean {
  if (cmd.assigns.length > 0 || cmd.words.length === 0) return false;
  if (cmd.words.some((w) => w.opaque || SUBST.test(w.text))) return false;
  for (const r of cmd.redirects) {
    if (r.writes && !(r.target && !r.target.dynamic && r.target.text === '/dev/null')) return false;
    if (r.target && (r.target.opaque || SUBST.test(r.target.text))) return false;
  }
  const [name, ...args] = cmd.words.map((w) => w.text);
  if (cmd.words[0]!.dynamic) return false;
  switch (name) {
    case 'cat':
    case 'head':
    case 'tail':
    case 'wc':
    case 'ls':
    case 'stat':
    case 'diff':
    case 'grep':
    case 'jq':
      return true;
    case 'rg':
      return !rgExecutes(args);
    case 'file':
      return !args.some((a) => isFileCompile(a));
    case 'find':
      return !args.some((a) => FIND_BAD.has(a));
    case 'git':
      return isSafeGit(args);
    case 'gh':
      return isSafeGh(args);
    default:
      return false;
  }
}

/** Flags de `rg` que ejecutan un comando (`--pre`, `--pre-glob`, `--hostname-bin`). */
export function rgExecutes(args: readonly string[]): boolean {
  return args.some((a) => a.startsWith('--pre') || a.startsWith('--hostname-bin'));
}

const FIND_BAD = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls',
]);

/** `file -C`/`--compile` escribe un `.mgc`; getopt_long acepta prefijos únicos de `--compile`. */
function isFileCompile(a: string): boolean {
  if (/^-[A-Za-z]+$/.test(a)) return a.includes('C');
  if (!a.startsWith('--')) return false;
  const name = a.split('=')[0]!;
  return name.length >= 3 && '--compile'.startsWith(name);
}

interface FlagSpec {
  /** Flags sin valor (largos y cortos sueltos). */
  bool: string[];
  /** Flags con valor: `--x=v` (y `--x` solo), `-x v`, `-xv`. */
  value: string[];
  /** Flags cortos que se pueden agrupar (`-ni`). */
  cluster?: string;
  /** Acepta `-<n>` (`git log -5`). */
  numeric?: boolean;
}

const DIFF_COMMON = [
  '--stat', '--name-only', '--name-status', '--shortstat', '--numstat', '--summary', '--raw', '-p', '--patch',
  '--no-patch', '-s', '--no-color', '--color', '-w', '--ignore-all-space', '-b', '--ignore-space-change',
  '--cached', '--staged', '--check', '--quiet', '--exit-code', '--minimal', '--histogram', '-M', '--no-renames',
  '--oneline', '--abbrev-commit', '--no-abbrev', '--full-index', '--stat-only',
];

const GIT: Record<string, FlagSpec> = {
  show: { bool: DIFF_COMMON, value: ['--format', '--pretty', '--unified', '-U', '--diff-filter', '--abbrev'] },
  diff: { bool: DIFF_COMMON, value: ['--format', '--pretty', '--unified', '-U', '--diff-filter', '--abbrev'] },
  log: {
    bool: [
      ...DIFF_COMMON, '--all', '--graph', '--decorate', '--follow', '--merges', '--no-merges', '--first-parent',
      '--reverse', '-i', '--regexp-ignore-case', '--no-decorate', '--topo-order', '--date-order', '--all-match',
    ],
    value: [
      '--format', '--pretty', '--unified', '-U', '--diff-filter', '--abbrev', '-n', '--max-count', '--since',
      '--until', '--after', '--before', '--author', '--committer', '--grep', '--date', '-S', '-G',
    ],
    numeric: true,
  },
  status: {
    bool: ['-s', '--short', '-b', '--branch', '--porcelain', '--long', '--ignored', '-u', '--untracked-files'],
    value: ['--porcelain', '--untracked-files', '-u', '--ignored'],
  },
  'ls-files': {
    bool: [
      '-s', '--stage', '-m', '--modified', '-o', '--others', '-c', '--cached', '-d', '--deleted', '-z',
      '--exclude-standard', '--error-unmatch', '--full-name', '-t',
    ],
    value: [],
  },
  'cat-file': { bool: ['-p', '-t', '-s', '-e'], value: [] },
  blame: { bool: ['-l', '-s', '-e', '--porcelain', '--line-porcelain', '-w', '-M', '--show-email'], value: ['-L'] },
  'rev-parse': {
    bool: ['--show-toplevel', '--verify', '--git-dir', '--is-inside-work-tree', '--abbrev-ref', '--symbolic-full-name', '--short'],
    value: ['--short', '--abbrev-ref'],
  },
  grep: {
    bool: [
      '-n', '-i', '-E', '-F', '-w', '-l', '-L', '-c', '-h', '-H', '-v', '-I', '-q', '-r', '--cached',
      '--line-number', '--ignore-case', '--extended-regexp', '--fixed-strings', '--word-regexp', '--count',
      '--name-only', '--files-with-matches', '--recursive', '--no-color', '--color', '--untracked', '-a', '--text',
    ],
    // `-f <archivo>` lee los patrones de un archivo: es lectura (como `-e`, la forma suelta no consume el argumento siguiente).
    value: ['-e', '-f', '-A', '-B', '-C', '--max-depth'],
    cluster: 'niEFwlLchHvIqra',
  },
};

/** Valida los flags de un subcomando de git contra su lista blanca. Todo lo demás saca el comando de la exención. */
function flagsOk(args: string[], spec: FlagSpec): boolean {
  const value = new Set(spec.value);
  const bool = new Set(spec.bool);
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (positional || !a.startsWith('-') || a === '-') continue;
    if (a === '--') {
      positional = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      if (eq < 0 ? bool.has(name) || value.has(name) : value.has(name)) continue;
      return false;
    }
    if (spec.numeric && /^-\d+$/.test(a)) continue;
    // `-xvalor` pegado. Nunca se saltea el argumento siguiente: git sólo toma pegado el valor de algunos
    // flags (`-U`), así que `-U --output=x` tiene que verse como flag. Un valor suelto que empiece con `-` se niega.
    if (bool.has(a) || (a.length <= 2 && value.has(a))) continue;
    if (a.length > 2 && value.has(a.slice(0, 2))) continue;
    if (spec.cluster && /^-[A-Za-z]+$/.test(a) && [...a.slice(1)].every((c) => spec.cluster!.includes(c))) continue;
    return false;
  }
  return true;
}

function isSafeGit(args: string[]): boolean {
  let i = 0;
  // Opciones globales permitidas: `--no-pager` y `-C <dir>`.
  for (;;) {
    if (args[i] === '--no-pager') i++;
    else if (args[i] === '-C' && args[i + 1] !== undefined) i += 2;
    else break;
  }
  const sub = args[i];
  if (!sub) return false;
  const spec = GIT[sub];
  return !!spec && flagsOk(args.slice(i + 1), spec);
}

const GH_API: FlagSpec = {
  bool: ['--paginate', '--slurp', '-i', '--include', '--silent', '--verbose', '--cache'],
  value: ['-q', '--jq', '-t', '--template', '--hostname', '--cache'],
};
const GH_VIEW: FlagSpec = {
  bool: ['--comments', '-c', '--patch', '--name-only', '--color'],
  value: ['--json', '-q', '--jq', '-t', '--template', '-R', '--repo', '--color'],
};

function isSafeGh(args: string[]): boolean {
  const [area, action, ...rest] = args;
  if (area === 'api') return isSafeGhApi([action, ...rest].filter((x): x is string => x !== undefined));
  if ((area === 'pr' && (action === 'view' || action === 'diff')) || (area === 'issue' && action === 'view')) {
    return flagsOk(rest, GH_VIEW);
  }
  return false;
}

function isSafeGhApi(args: string[]): boolean {
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // Método: `-X GET`, `-XGET`, `--method GET`, `--method=GET`; cualquier otro (o ausente) no es una lectura.
    let m: string | undefined;
    if (a === '-X' || a === '--method') m = args[++i];
    else if (a.startsWith('--method=')) m = a.slice(9);
    else if (a.startsWith('-X')) m = a.slice(2);
    if (a === '-X' || a === '--method' || a.startsWith('--method=') || a.startsWith('-X')) {
      if (m === undefined || m.toUpperCase() !== 'GET') return false;
      continue;
    }
    // Cualquier forma de header (`-H x`, `-Hx`, `--header x`, `--header=x`) o un `--` saca la exención:
    // un header puede cambiar el método (`X-HTTP-Method-Override`) y tras `--` los flags no se leen igual.
    if (a === '--' || a.startsWith('--header') || (a.startsWith('-H') && !a.startsWith('--'))) return false;
    rest.push(a);
  }
  // `graphql` es POST aunque no se diga.
  if (rest.includes('graphql')) return false;
  // Los flags se validan en orden y sin separar: el valor de `-q`/`-t` no se saltea.
  return flagsOk(rest, GH_API);
}

/** Flags de `git commit|tag` que llevan su valor en la palabra siguiente. */
const COMMIT_VALUE_FLAGS = new Set([
  '-t', '-C', '-c', '-F', '--author', '--date', '--trailer', '--squash', '--fixup', '--template',
  '--file', '--reuse-message', '--reedit-message', '--cleanup', '--local-user',
]);

/** Comandos con texto libre: `git commit|tag` y `gh pr|issue|release create|edit|comment`. */
function freeText(cmd: Simple): Class | undefined {
  if (cmd.assigns.length > 0 || cmd.words.length === 0) return undefined;
  const w = cmd.words.map((x) => x.text);
  if (cmd.words[0]!.dynamic) return undefined;
  const values = new Set<number>();
  let stdinFree = false;
  if (w[0] === 'git') {
    let i = 1;
    for (;;) {
      if (w[i] === '--no-pager') i++;
      else if (w[i] === '-C' && w[i + 1] !== undefined) i += 2;
      else break;
    }
    if (w[i] !== 'commit' && w[i] !== 'tag') return undefined;
    for (let k = i + 1; k < w.length; k++) {
      const a = w[k]!;
      if (a === '--') break;
      // `-m` solo o tras flags booleanos de commit/tag (`-am`); en `-Cm` o `-um` la `m` es el valor de otro flag.
      const short = /^-[asvneqf]*m(.*)$/.exec(a);
      if (short) {
        if (short[1]) values.add(k);
        else if (w[k + 1] !== undefined) values.add(++k);
      } else if (a === '--message') {
        if (w[k + 1] !== undefined) values.add(++k);
      } else if (a.startsWith('--message=')) values.add(k);
      else if ((a === '-F' && w[k + 1] === '-') || a === '-F-' || (a === '--file' && w[k + 1] === '-') || a === '--file=-') {
        stdinFree = true;
        if (a === '-F' || a === '--file') k++;
      } else if (COMMIT_VALUE_FLAGS.has(a) || (a === '-u' && w[i] === 'tag')) {
        // El valor de otro flag (`-t -m`, `-C <sha>`, `--author x`): lo que sigue no es el mensaje aunque sea `-m`.
        k++;
      }
    }
  } else if (w[0] === 'gh') {
    const [, area, action] = w;
    const ok =
      (area === 'pr' || area === 'issue' || area === 'release') &&
      (action === 'create' || action === 'edit' || action === 'comment');
    if (!ok) return undefined;
    for (let k = 3; k < w.length; k++) {
      const a = w[k]!;
      if (['--title', '--body', '--notes', '-t', '-b', '-n'].includes(a)) {
        if (w[k + 1] !== undefined) values.add(++k);
      } else if (/^--(title|body|notes)=/.test(a)) values.add(k);
      else if (/^-[tbn]./.test(a)) values.add(k);
      else if (['--body-file', '-F', '--notes-file'].includes(a) && w[k + 1] === '-') {
        stdinFree = true;
        k++;
      } else if (/^--(body|notes)-file=-$/.test(a)) stdinFree = true;
    }
  } else return undefined;
  // Una sustitución dentro del valor no esconde nada: sus comandos están aparte en `scan.commands`.
  return { kind: 'free', values, stdinFree };
}
