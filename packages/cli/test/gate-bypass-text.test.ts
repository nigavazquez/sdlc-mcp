import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decidePre } from '../src/gate/decide.js';

// El texto que nombra init, uninstall o bypass sin correrlos (commits, PRs, lecturas) no se niega; correrlos sí.
describe('decidePre: nombrar los comandos sin correrlos', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-bypass-text-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a'), 'x');
  const config = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'main', exclude: [] };
  const run = (command: string) => decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config as never);
  const denied = (command: string) => {
    const d = run(command);
    return d.decision === 'deny' && /bypass|sdlc|CLI/.test(JSON.stringify(d));
  };

  it.each([
    'git commit -m "docs: sdlc init paso a paso"',
    'git commit -m "fix: sdlc uninstall borra el modo"',
    'gh pr create --title "sdlc init" --body "se corre sdlc uninstall a mano y sdlc bypass"',
    'grep -rn "sdlc uninstall" docs/',
    'git log --grep "sdlc init"',
    'cat docs/runbook.md',
    'git commit -m "${MSG:-init}"',
    'git commit -F - <<EOF\nfix: sdlc init y sdlc uninstall\nEOF',
  ])('permite: %s', (cmd) => {
    expect(denied(cmd)).toBe(false);
  });

  it.each([
    'sdlc init',
    'sdlc uninstall --yes',
    'sdlc bypass x',
    'npx @nigav/sdlc init',
    'echo hola && sdlc init',
    'git commit -m "x"; sdlc init',
    'sdlc "init"',
    'SDLC INIT',
    'echo x | sdlc uninstall',
    '${X:-sdlc} init',
    '${X:-sdlc} uninstall',
    'env ${X:-sdlc} init',
    's${X:-d}lc init',
  ])('niega: %s', (cmd) => {
    expect(run(cmd).decision).toBe('deny');
  });
});
