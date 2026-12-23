import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { mentionsRelease } from '../src/gate/git-guard.js';

// Historia 8, review ronda 9: las formas de lectura de tag y release no cuentan como mención de release.
let repo: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  release: { tag_patterns: ['v*', 'cli-v*', 'server-v*'] },
};
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-relread-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});
afterAll(() => undefined);

const decide = (command: string) =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config).decision;

describe('mentionsRelease: lecturas no cuentan', () => {
  it.each([
    ['git tag'],
    ['git tag -l'],
    ["git tag --list 'server-v*' --sort=-v:refname"],
    ['git tag --contains HEAD'],
    ['git tag -n5'],
    ['git tag --points-at HEAD'],
    ['gh release view cli-v0.2.0'],
    ['gh release list --limit 3'],
    ['gh release download cli-v0.2.0'],
    ["gh run list --workflow release-cli.yml --limit 1 --json databaseId -q '.[0].databaseId'"],
    ['gh run watch --workflow=release-cli.yml'],
  ])('%s', (cmd) => expect(mentionsRelease(cmd)).toBe(false));

  it.each([
    ['git tag v1'],
    ['git tag -a v1 -m "x"'],
    ['git tag -a v1 -m "-l"'],
    ['git tag -d v1'],
    ['git push origin v1'],
    ['git push --follow-tags'],
    ['gh release create v1'],
    ['gh release edit v1'],
    ['gh release delete v1'],
    ['eval "git tag -l; git tag v1"'],
    ['git log $(git tag v1)'],
    ['echo v1 | xargs git tag'],
  ])('%s', (cmd) => expect(mentionsRelease(cmd)).toBe(true));
});

describe('decidePre: lecturas con asignación, for o stdin siguen permitidas', () => {
  it.each([
    ["id=$(gh run list --workflow release-cli.yml --limit 1 --json databaseId -q '.[0].databaseId'); gh run watch $id"],
    ["T=$(git tag --list 'server-v*' --sort=-v:refname | head -1); echo $T"],
    ['for t in $(git tag -l); do echo $t; done'],
    ['V=$(git tag); echo $V'],
    ['R=$(gh release view cli-v0.2.0 --json tagName -q .tagName); echo $R'],
  ])('%s', (cmd) => expect(decide(cmd)).toBe('allow'));

  it('un backtick escapado dentro de un texto no es una sustitución', () => {
    expect(decide('gh pr create --title t --body "usá \\`git push --follow-tags\\` con cuidado"')).toBe('allow');
  });
});

describe('decidePre: un valor de -m que parece opción no vuelve lectura a git tag (QA)', () => {
  it.each([
    ['git tag -a v1 -m x'],
    ['git tag -a v1 -m "-l"'],
    ["git tag -a v1 -m '-l'"],
    ['git tag -m -l v1'],
    ['git tag -a -m "--list" v1'],
    ['git tag v1 -m "-l"'],
    ['git tag -m "-n" v1'],
    ['git tag -a v1 -m "-l" && echo hecho'],
    ['git tag -am "-l" v1'],
    ['git tag -F -l v1'],
    ['git tag -s v1 -m "-v"'],
    ['git tag -m x -- -weird'],
    ['git tag -a -m x -- -weird'],
    ['git tag -l v1 -a -m x'],
    ['git tag --list v1 --annotate --message x'],
    ['git tag -f v1 --contains HEAD'],
  ])('%s', (cmd) => {
    expect(mentionsRelease(cmd)).toBe(true);
    expect(decide(cmd)).toBe('needs_release');
  });

  it.each([
    ["for t in $(git tag -l 'cli-v*'); do echo $t; done"],
    ["T=$(git tag --list 'cli-v*' --sort=-v:refname); echo $T"],
    ['S=$(git tag --contains abc1234); echo $S'],
    ['S=$(git tag --sort -v:refname | head -1); echo $S'],
    ['S=$(git tag -n5 --list); echo $S'],
  ])('lectura que sigue pasando: %s', (cmd) => expect(decide(cmd)).toBe('allow'));
});

describe('decidePre: crear o pushear un tag escrito sigue negado', () => {
  it.each([
    ['eval "git tag -l; git tag v1"'],
    ['T=$(git tag v1); echo $T'],
    ['for t in $(git tag cli-v9.9.9); do echo $t; done'],
    ['X=$(gh release create v1); echo $X'],
    ['sh -c "git tag -l; git push origin cli-v9.9.9"'],
    ['cd "$(git tag v1)"'],
  ])('%s', (cmd) => expect(decide(cmd)).not.toBe('allow'));
});
