import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fakeExecutable } from './helpers/fake-exec.js';

it('un binario falso sin su cuerpo falla en vez de salir bien', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-fake-exec-'));
  const bin = fakeExecutable(join(dir, 'bin'), 'exit 0');
  expect(spawnSync(bin).status).toBe(0);
  rmSync(`${bin}.body`);
  const r = spawnSync(bin, { encoding: 'utf8' });
  expect(r.status).toBe(127);
  expect(r.stderr).toContain(`${bin}.body`);
});
