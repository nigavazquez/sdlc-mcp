import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';

// Ronda 3 del review de #693: heredocs citados por el lector (no por regex), calificadores de glob con delimitador
// alfanumérico, texto entre comillas y expansiones `$~x`, `$=x`, `$^x`.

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
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-commit-analysis3-')));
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

const bash = (command: string): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config);
const blocked = (c: string): boolean => bash(c).decision !== 'allow';

const NL = '\n';
const EVAL_BODY = '${(e):-\\$(git commit -qam x)}';

describe('heredocs: sólo los que el lector marca como citados se quitan', () => {
  it('un <<\'X\' dentro del cuerpo de un heredoc sin comillas no oculta lo que sigue', () => {
    const cmd = ['cat > /dev/null <<EOF', "<<'X'", EVAL_BODY, 'X', 'EOF'].join(NL);
    expect(blocked(cmd)).toBe(true);
  });
  it('un <<\'X\' en un comentario no oculta lo que sigue', () => {
    const cmd = ["true # <<'X'", 'echo ' + EVAL_BODY, 'X'].join(NL);
    expect(blocked(cmd)).toBe(true);
  });
  it('un <<\'X\' dentro de un string no oculta lo que sigue', () => {
    const cmd = ['echo "<<\'X\'"', 'echo ' + EVAL_BODY, 'X'].join(NL);
    expect(blocked(cmd)).toBe(true);
  });
  it('un heredoc citado real sigue sin contar', () => {
    const cmd = ["cat > /private/tmp/x.sh <<'EOF'", EVAL_BODY, 'git commit -m y', 'EOF'].join(NL);
    expect(bash(cmd).decision).toBe('allow');
  });
});

describe('calificadores de glob con delimitador alfanumérico', () => {
  for (const c of [
    'echo *(eZgit commit -qam yZ)',
    'echo *(#qeZgit commit -qam yZ)',
    'echo *(NeZgit commit -qam yZ)',
    'echo *(eZgit push origin mainZ)',
    'echo *(eZgit tag v9.9.9Z)',
    '[ x ] && echo *(e1git commit -qam y1)',
  ]) {
    it(`niega ${c}`, () => expect(blocked(c)).toBe(true));
  }
  for (const c of ['ls *(.)', 'ls *(#q.)', 'ls *(#qN)', 'ls *(/)', 'ls *(@)', 'ls *(L+10)', 'ls *(Lk+10)', 'ls *(m-1)', 'echo *(om[1])', 'echo *(On[1,3])', 'echo *(#qN.om[1,3])']) {
    it(`permite ${c}`, () => expect(bash(c).decision).toBe('allow'));
  }
});

describe('sólo el texto sin comillas cuenta como superficie', () => {
  it('un título de PR con paréntesis y tag entre comillas', () => {
    const cmd = 'gh pr comment 1 --body "fix(release): git tag v1 en el cuerpo"';
    expect(bash(cmd).decision).toBe('allow');
  });
  it("un regex con $ al final entre comillas simples no es $'…'", () => {
    expect(bash("grep -n 'git push$' notes.txt").decision).toBe('allow');
  });
  for (const c of ['x=a; echo $~x git commit -qam y', 'x=a; echo $=x git commit -qam y', 'x=a; echo $^x git commit -qam y']) {
    it(`niega ${c}`, () => expect(blocked(c)).toBe(true));
  }
});

describe('ronda 4: posiciones del lector, sin texto adivinado', () => {
  const EV = '${(e):-\\$(git commit -qam x)}';
  for (const body of ["'", 'e', '(', '"', '`']) {
    it(`un cuerpo citado igual a ${body} no oculta el comando de después`, () => {
      const cmd = ["cat <<'X'", body, 'X', `echo ${EV} ${body}${body}`].join(NL);
      expect(blocked(cmd)).toBe(true);
    });
  }
  it("un cuerpo citado '…' seguido de un glob con código se niega", () => {
    const cmd = ["cat <<'X'", "'", 'X', "echo *(e:'git commit -qam x':)"].join(NL);
    expect(blocked(cmd)).toBe(true);
  });
  it('un heredoc citado dentro de $(…) sigue sin contar (body de gh pr comment)', () => {
    const cmd = ['gh pr comment 1 --body "$(cat <<\'EOF\'', 'git tag v1; git commit -m x; ' + EV, 'EOF', ')"'].join(NL);
    expect(bash(cmd).decision).toBe('allow');
  });
  it('un apóstrofo en un comentario no tapa las líneas siguientes', () => {
    expect(blocked(["# it's", 'echo ' + EV].join(NL))).toBe(true);
    expect(blocked(["# it's", "# don't", "# can't", 'echo *(e:git tag v9:)'].join(NL))).toBe(true);
    expect(blocked(["echo a # it's", 'echo ' + EV].join(NL))).toBe(true);
  });
  it('un glob con código dentro de $(…) entre comillas dobles se niega', () => {
    expect(blocked('echo "$(echo *(e:git commit -qam x:))"')).toBe(true);
    expect(blocked('echo "$(echo *(e:git tag v9.9.9:))"')).toBe(true);
    expect(blocked('echo "`echo *(e:git commit -qam x:)`"')).toBe(true);
    expect(blocked('echo "a $(echo "b $(echo *(e:git push origin main:))")"')).toBe(true);
  });
  it('un glob con código entre comillas (texto) no es superficie', () => {
    expect(bash("echo '*(e:git commit -qam x:)'").decision).toBe('allow');
    expect(bash('echo "*(e:git commit -qam x:)"').decision).toBe('allow');
  });
});

describe('el análisis de git es lineal con comandos repetidos', () => {
  for (const u of ['git ', 'git -C . ', 'git -c a=b ']) {
    it(`${u.trim()} repetido, 250 KB`, () => {
      const t0 = Date.now();
      bash(u.repeat(Math.ceil(250_000 / u.length)));
      expect(Date.now() - t0).toBeLessThan(3_000);
    });
  }
});

describe('ronda 5: la puerta de release lee comandos del lector de shell', () => {
  const prefixes: Array<(c: string) => string> = [
    (c) => ["# it's", c].join(NL),
    (c) => ["echo x # '", c].join(NL),
    (c) => ["echo a;# it's", c].join(NL),
    (c) => ["cat <<'A'", "$'", 'A', c].join(NL),
    (c) => ["cat <<-'A'", "\t'", '\tA', c].join(NL),
    (c) => [`echo $(cat <<'A'`, "'", 'A', `); ${c}`].join(NL),
  ];
  for (const real of ['git tag v9', 'git push origin v9', 'gh release create v9']) {
    prefixes.forEach((pre, i) => {
      it(`${real}: caso ${i + 1} tras comilla suelta no se escapa`, () => {
        expect(bash(pre(real)).decision).toBe('needs_release');
      });
    });
  }
  it('un cuerpo citado con apóstrofe es texto (gh pr comment)', () => {
    for (const text of ["Don't panic, luego git commit", "git tag v1.2.3\nDon't panic", "it's git push origin v1.2.3"]) {
      const cmd = ['gh pr comment 1 --body "$(cat <<\'EOF\'', text, 'EOF', ')"'].join(NL);
      expect(bash(cmd).decision).toBe('allow');
    }
  });
});
