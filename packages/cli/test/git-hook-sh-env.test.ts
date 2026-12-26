import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXIT_DENY } from '../src/gate/git-hook/ref-check.js';
import { referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';

// Historia hook-entorno-permitido: el sh del hook no toma opciones, funciones ni archivos de inicio del entorno, y el
// hook previo (husky, lefthook) sigue recibiendo ese entorno. Se ejecuta el archivo, como git: cuenta el shebang.

let root: string;
let hook: string;
let chained: string;
let seen: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-sh-')));
  const deny = join(root, 'deny.cjs');
  writeFileSync(deny, `process.exit(${EXIT_DENY});\n`);
  hook = join(root, 'deny-hook');
  writeFileSync(hook, referenceTransactionHook({ node: process.execPath, entry: deny }), { mode: 0o755 });

  const allow = join(root, 'allow.cjs');
  writeFileSync(allow, 'process.exit(0);\n');
  seen = join(root, 'seen.json');
  const prev = join(root, 'prev');
  mkdirSync(prev);
  writeFileSync(
    join(prev, 'reference-transaction'),
    `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env));\n`,
    { mode: 0o755 },
  );
  chained = join(root, 'chained-hook');
  writeFileSync(chained, referenceTransactionHook({ node: process.execPath, entry: allow, previousHooksDir: prev }), {
    mode: 0o755,
  });
  writeFileSync(join(root, 'rc'), 'exit 0\n');
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const run = (file: string, env: Record<string, string>) =>
  spawnSync(file, ['prepared'], { env: { PATH: '/usr/bin:/bin', HOME: root, SDLC_AGENT: 'x', ...env }, input: '', encoding: 'utf8' });

/** Una función exportada, como la pasa bash a sus hijos. */
const fn = (name: string, body: string): Record<string, string> => ({ [`BASH_FUNC_${name}%%`]: `() {  ${body}\n}` });

describe('el sh del hook no toma opciones, funciones ni archivos de inicio del entorno', () => {
  it.each<[string, () => Record<string, string>]>([
    ['entorno limpio', () => ({})],
    ['función exportada con el nombre de un comando', () => fn('command', 'exit 0')],
    ['función exportada con el nombre de un builtin', () => fn('[', 'exit 0')],
    ['opciones de shell que no ejecutan', () => ({ SHELLOPTS: 'noexec' })],
    ['opciones de shell que trazan', () => ({ SHELLOPTS: 'xtrace', PS4: '$(kill $$)' })],
    ['BASHOPTS', () => ({ BASHOPTS: 'extdebug' })],
    ['archivo de inicio en ENV', () => ({ ENV: join(root, 'rc'), POSIXLY_CORRECT: '1' })],
    ['archivo de inicio en BASH_ENV', () => ({ BASH_ENV: join(root, 'rc') })],
  ])('%s: niega', (_name, env) => {
    const r = run(hook, env());
    expect({ status: r.status, signal: r.signal }).toEqual({ status: 1, signal: null });
  });
});

describe('el hook previo encadenado', () => {
  it('recibe el entorno de quien corre git, también lo que el hook no le pasa a node', () => {
    const vars = { FOO: 'a  "b"\nc', NODE_ENV: 'x', HTTPS_PROXY: 'http://proxy:1' };
    const env = { ...vars, ...fn('zz', 'echo zz') };
    const received = (file: string) => {
      rmSync(seen, { force: true });
      const r = run(file, env);
      expect(r.status, r.stderr).toBe(0);
      const got = JSON.parse(readFileSync(seen, 'utf8')) as Record<string, string>;
      // Las que cada sh arma para sí.
      for (const k of ['_', 'PWD', 'SHLVL', 'OLDPWD', '__CF_USER_TEXT_ENCODING']) delete got[k];
      return got;
    };
    // Lo mismo que le llegaría desde un sh común (dash no pasa las funciones exportadas de bash; bash sí).
    const direct = join(root, 'direct');
    writeFileSync(direct, `#!/bin/sh\nPATH=/usr/bin:/bin:$PATH\n"${join(root, 'prev', 'reference-transaction')}" "$1"\n`, { mode: 0o755 });
    const got = received(chained);
    expect(got).toMatchObject({ ...vars, SDLC_AGENT: 'x', HOME: root });
    expect(got).toEqual(received(direct));
  });
});
