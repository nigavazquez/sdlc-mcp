import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';

// Historia "CLI: detectar commit por análisis del comando y no por texto" (RFC gate-observe-a-enforce, Cambio 5).
// Seam: `decidePre` (Bash) con el hook de git en observe (sin `git_hook: enforce`), cwd en main.

let base: string;
let repo: string;
const config: GateConfig = {
  version: 1,
  server_url: 'http://localhost:3100',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  release: { tag_patterns: ['v*'] },
} as GateConfig;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-commit-analysis-')));
  repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'README.md'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const bash = (command: string, cwd = repo): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd }, repo, config);

const NL = '\n';
const heredoc = (head: string, body: string, tag = 'EOF') => `${head} <<'${tag}'${NL}${body}${NL}${tag}`;

describe('AC1: el caso real (escribe fuera del repo y menciona git commit en un string o heredoc)', () => {
  it('heredoc a un script fuera del repo con git commit, cwd en main', () => {
    const script = join(base, 'scratch.sh');
    const cmd = heredoc(`cat > ${script}`, 'cd repo' + NL + 'git add -A' + NL + 'git commit -m "x"');
    expect(bash(cmd)).toEqual({ decision: 'allow' });
  });

  it('un string con git commit pasado a echo/printf', () => {
    expect(bash(`echo "recordá hacer git commit -m x antes de pushear" > ${join(base, 'nota.txt')}`)).toEqual({
      decision: 'allow',
    });
    expect(bash(`printf '%s\\n' 'git commit -am x' > ${join(base, 'n2.txt')}`)).toEqual({ decision: 'allow' });
  });

  it.each([
    ['git tag v1.0.0', 'git tag v1.0.0'],
    ['gh release create', 'gh release create v1.0.0 --notes x'],
    ['git push de un tag', 'git push origin v1.0.0'],
  ])('heredoc fuera del repo con %s no es un release ni pide lease', (_n, line) => {
    const script = join(base, 'rel.sh');
    expect(bash(heredoc(`cat > ${script}`, line))).toEqual({ decision: 'allow' });
  });
});

describe('falsos positivos del track', () => {
  it('gh pr comment con un heredoc en $(…) que menciona .git y commits', () => {
    const cmd = heredoc(
      'gh pr comment 12 --body "$(cat',
      'El hook ve los commits que escriben en .git/refs. Corre git commit y git push.',
    ).replace(/EOF$/, 'EOF\n)"');
    expect(bash(cmd)).toEqual({ decision: 'allow' });
  });

  it('un heredoc dentro de $(…) para el body de un PR', () => {
    const cmd = `gh pr create --title "x" --body "$(cat <<'EOF'${NL}Corre git commit -m y desde main${NL}EOF${NL})"`;
    expect(bash(cmd)).toEqual({ decision: 'allow' });
  });

  it('un script del scratchpad que escribe git commit, git tag y gh release create', () => {
    const body = ['git commit -m a', 'git tag v9.9.9', 'gh release create v9.9.9'].join(NL);
    expect(bash(heredoc(`cat > ${join(base, 'sp.sh')}`, body))).toEqual({ decision: 'allow' });
  });
});

describe('lo que sigue negado o pidiendo lease', () => {
  const denied = (d: PreDecision) => d.decision === 'deny' || d.decision === 'needs_lease' || d.decision === 'needs_release';
  it.each([
    'git commit -m y',
    'git -C ' + '$REPO' + ' commit -m y',
    'env X=1 git commit -m y',
    'command git commit -m y',
    'bash -c "git commit -m y"',
    'sh -c "git commit -m y"',
    'sh script.sh git commit -m y',
    'bash ./scripts/deploy.sh git commit -m y',
    'python3 hacer.py git commit -m y',
    'git --git-dir .git commit -m y',
    `cat <<'EOF' | sh\ngit commit -m y\nEOF`,
    './deploy.sh git push',
    '$x git commit -m y',
    `node -e "require('child_process').execSync('git commit -m y')"`,
    'eval "git commit -m y"',
    'echo "git commit -m y" | xargs sh -c',
    'echo x | xargs git commit -m',
    'source ./commit.sh git commit -m y',
    '. ./commit.sh git commit -m y',
    'timeout 60 git commit -m y',
    'sudo -u u git commit -m y',
    'x=1 git commit -m y',
    'git --no-pager commit -m y',
    'git -c user.name=a commit -m y',
    'exec git commit -m y',
    'builtin command git commit -m y',
    'git push origin main',
    'git push',
    'echo x > f && git commit -m y',
    'echo x > f; git commit -m y',
  ])('%s', (c) => {
    expect(denied(bash(c.replace('$REPO', repo)))).toBe(true);
  });

  it('un push de un tag de release real pide la validación de release', () => {
    expect(bash('git push origin v1.2.3').decision).toBe('needs_release');
    expect(bash('git tag v1.2.3').decision).toBe('needs_release');
    expect(bash('gh release create v1.2.3 --notes x').decision).toBe('needs_release');
  });

  it('un alias no resuelto sigue pidiendo lease (git -c alias.ci=commit)', () => {
    expect(denied(bash('git -c alias.ci=commit ci -m y'))).toBe(true);
  });

  it('un comando compuesto negado no tiene partes permitidas que se ejecuten (la decisión es del comando entero)', () => {
    const d = bash(`echo x > ${join(base, 'f')} && git commit -m y`);
    expect(denied(d)).toBe(true);
    expect(d.decision).not.toBe('allow');
  });
});
