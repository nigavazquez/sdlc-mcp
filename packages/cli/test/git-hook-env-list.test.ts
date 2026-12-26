import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { HOOK_ENV, referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';
import { parseHookPaths } from '../src/init/git-hook.js';

// Historia hook-entorno-permitido: qué variables le llegan a node desde el hook, y que la lista no quede atrás del código.

let root: string;
let out: string;
let dump: string;
let cli: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-list-')));
  out = join(root, 'env.json');
  const body = `require('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));\n`;
  dump = join(root, 'dump.cjs');
  writeFileSync(dump, body);
  // Como el `sdlc` de npm: ejecutable, con shebang `env node`.
  cli = join(root, 'sdlc');
  writeFileSync(cli, `#!/usr/bin/env node\n${body}`, { mode: 0o755 });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const SHELLS = ['/bin/sh', '/bin/dash', '/bin/bash'].filter((s) => existsSync(s));
/** Espacios seguidos, comillas, expansiones, barras, comodines y saltos de línea (también al final). */
const TRICKY = `a  b "c" 'd' $HOME \${x} \`y\` $(z) \\ * ? =;&|\n-u línea 2\n\n`;

describe.each(['entry', 'cli'] as const)('qué entorno le llega a node (hook con %s)', (variant) => {
  /** Corre el hook generado con exactamente `env` y devuelve el entorno que vio node. */
  const nodeEnv = (shell: string, env: Record<string, string>): Record<string, string> => {
    rmSync(out, { force: true });
    const hook = join(root, `hook-${variant}`);
    writeFileSync(hook, referenceTransactionHook(variant === 'entry' ? { node: process.execPath, entry: dump } : { cli }));
    const r = spawnSync(shell, [hook, 'prepared'], { env, input: '', encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    const seen = JSON.parse(readFileSync(out, 'utf8')) as Record<string, string>;
    delete seen.__CF_USER_TEXT_ENCODING; // la agrega macOS a cada proceso
    return seen;
  };
  const PATH = `${dirname(process.execPath)}:/usr/bin:/bin`;

  it.each(SHELLS)('%s: las permitidas llegan con su valor exacto y el resto no llega', (shell) => {
    const allowed = Object.fromEntries(HOOK_ENV.map((v) => [v, v === 'PATH' ? PATH : `${v}:${TRICKY}`]));
    const seen = nodeEnv(shell, { ...allowed, NODE_USE_ENV_PROXY: '1', HTTPS_PROXY: 'x', SSL_CERT_FILE: 'x', NODE_DE_MANIANA: 'x' });
    expect(seen).toEqual({ ...allowed, PATH: `/usr/bin:/bin:${PATH}` });
  });

  it.each(SHELLS)('%s: la que no está definida no llega, y la vacía llega vacía', (shell) => {
    expect(nodeEnv(shell, { PATH, GIT_DIR: '' })).toEqual({ PATH: `/usr/bin:/bin:${PATH}`, GIT_DIR: '' });
  });
});

/** Variables de entorno que lee un texto de TypeScript: `env.X`, `env?.X`, `env['X']`, `{ X } = env`, `env[expresión]`.
 * También `const e = process.env; e.X`. Límite: no sigue un entorno que llega como parámetro con otro nombre que `env`. */
function envReads(source: string): string[] {
  // Un alias se lee como si se llamara `env`.
  const aliases = [...source.matchAll(/\b(?:const|let|var)\s+(\w+)(?:\s*:[^=\n]+)?\s*=\s*(?:\w+\.)*env\s*(?=[;,\n]|$)/g)].map((m) => m[1]!);
  const text = aliases.reduce((t, a) => t.replace(new RegExp(`(?<![\\w.])${a}(?=\\s*[!?.[])`, 'g'), 'env'), source);
  const names = [
    ...[...text.matchAll(/\benv\s*[!?]?\.\s*([A-Za-z_]\w*)/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\benv\s*(?:!|\?\.)?\[\s*(?:'([^']*)'|"([^"]*)"|([^\]'"]+))\s*\]/g)].map((m) => m[1] ?? m[2] ?? `[${m[3]!}]`),
    ...[...text.matchAll(/\{([^{}]*)\}\s*=\s*(?:\w+\.)*env\b/g)].flatMap((m) => m[1]!.split(',').map((p) => p.split(/[:=]/)[0]!.trim())),
  ];
  return [...new Set(names.filter(Boolean))].sort();
}

describe('la lista de variables permitidas cubre lo que lee el código del hook', () => {
  it('envReads reconoce las formas de leer una variable', () => {
    expect(
      envReads(`process.env.A; deps.env?.B; env['C']; process.env["D"]; const { E, F: f = 1 } = process.env; env[k]; myenv.G; const e = process.env; e.H; x.e.I`),
    ).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'H', '[k]']);
  });

  it('todo lo que lee el bundle del hook está en HOOK_ENV', async () => {
    const pkg = fileURLToPath(new URL('..', import.meta.url));
    const { metafile } = await build({
      absWorkingDir: pkg,
      entryPoints: ['src/gate/git-hook/entry.ts'],
      bundle: true,
      platform: 'node',
      format: 'esm',
      write: false,
      metafile: true,
    });
    const files = Object.keys(metafile.inputs);
    expect(files).toContain('src/credentials.ts');
    const reads = files.flatMap((f) => envReads(readFileSync(resolve(pkg, f), 'utf8')).map((name) => ({ f, name })));
    // La detección ve las lecturas conocidas (si no, el chequeo de abajo no probaría nada).
    expect(reads.map((r) => r.name)).toEqual(
      expect.arrayContaining(['SDLC_AGENT', 'XDG_CONFIG_HOME', 'GIT_DIR', 'GIT_QUARANTINE_PATH']),
    );
    // `process.env[k]` en main.ts: el job en segundo plano BORRA de su entorno las de git, no lee ninguna.
    const missing = reads.filter(
      (r) => !HOOK_ENV.includes(r.name) && !(r.f === 'src/gate/git-hook/main.ts' && r.name === '[k]'),
    );
    expect(missing, 'el hook lee variables que no le llegan: sumalas a HOOK_ENV con su motivo').toEqual([]);
  });

  it('las que usa para negar un repo redirigido o reconocer un push siguen en la lista', () => {
    expect(HOOK_ENV).toEqual(
      expect.arrayContaining(['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_NAMESPACE', 'GIT_QUARANTINE_PATH']),
    );
  });
});

describe('parseHookPaths lee el formato de hoy y los anteriores', () => {
  const paths = { node: "/opt/n o'de/node", entry: '/r/.git/sdlc/gate-hook.mjs' };
  const now = referenceTransactionHook({ ...paths, previousHooksDir: '.husky' });
  const withPrefix = (prefix: string) => now.replace(/^\/usr\/bin\/env -i .*? (?=')/m, prefix);
  it.each([
    ['el de hoy', now],
    ['con env -u', withPrefix('/usr/bin/env -u NODE_OPTIONS -u NODE_PATH ')],
    ['sin env', withPrefix('')],
  ])('%s', (name, script) => {
    if (name !== 'el de hoy') expect(script).not.toContain('env -i');
    expect(parseHookPaths(script)).toEqual(paths);
  });

  it('otro comando antes de node no es el formato del gate', () => {
    expect(parseHookPaths(now.replace('/usr/bin/env -i', '/tmp/env -i'))).toBeUndefined();
  });
});
