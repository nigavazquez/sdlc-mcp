import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';
import { decidePre } from '../src/gate/decide.js';
it('perf', () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), 'perf-')));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(join(repo, 'a'), 'x');
  const config = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'main', exclude: [] };
  const unit = ['${(', '${X[', "$'", '\\\\', '"', '(', ';', 'sdlc ', 'sdlc -a ', '${X:-', '${${', '{', '}', 'sdlc init ', '$(', '`', '|', '<<', '&&'];
  let worst = 0, wname = '';
  for (const u of unit) {
    const cmd = u.repeat(Math.ceil(100000 / u.length));
    for (const [n, f] of [['cli', () => cliDenial(cmd)], ['pre', () => decidePre({ tool_name: 'Bash', tool_input: { command: cmd }, cwd: repo }, repo, config as never)]] as const) {
      const t = performance.now(); f(); const d = performance.now() - t;
      console.log('PERF', JSON.stringify(u), n, Math.round(d), 'ms');
      if (d > worst) { worst = d; wname = `${u} ${n}`; }
    }
  }
  console.log('WORST', wname, Math.round(worst));
}, 600000);
