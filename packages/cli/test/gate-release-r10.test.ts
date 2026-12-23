import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { scanRelease } from '../src/gate/release-cmd.js';

// Historia 8, review ronda 10: llaves, opciones abreviadas y opciones globales de gh.
let repo: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  release: { tag_patterns: ['v*', 'zz-*'] },
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-r10-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});

const decide = (command: string) =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config).decision;

describe('creación escrita con llaves, abreviaturas y opciones globales de gh', () => {
  it.each([
    ['git tag {zz-1,HEAD}'],
    ['git tag -a -m x {zz-1,HEAD}'],
    ['git tag zz-{1,}'],
    ['git tag zz-{1..3}'],
    ['gh release create {zz-1,--draft}'],
    ['gh release -R o/r create zz-1'],
    ['gh -R o/r release create zz-1'],
    ['git tag --trailer k:v zz-1 -m x'],
    ['git tag -a --mess hola zz-1'],
    ['git tag -mm zz-1'],
    ['git tag -amx zz-1'],
    // Historia 10: una llave que deja una palabra vacía (bash la saca) no cambia el nombre del tag.
    ['git tag {,zz-1}'],
    ['git tag {{zz-1,a},HEAD}'],
    ['gh release create {,zz-1} --target HEAD'],
  ])('%s', (cmd) => expect(decide(cmd)).toBe('needs_release'));

  it.each([
    ['git push origin {refs/tags/zz-1,main}', 'zz-1'],
    ['git push origin {zz-1,main}', 'zz-1'],
  ])('un refspec con llaves se expande: %s', (cmd, tag) => {
    expect(scanRelease(cmd, repo, ['zz-*']).ops.map((o) => o.tag)).toContain(tag);
  });

  it('git tag -d es una lectura (borra un tag local) y las listas siguen pasando', () => {
    expect(decide('git tag -d zz-1')).toBe('allow');
    expect(decide("git tag --list 'zz-*' --sort=-v:refname")).toBe('allow');
  });
});
