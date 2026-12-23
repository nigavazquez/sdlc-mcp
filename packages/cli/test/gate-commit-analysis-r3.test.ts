import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { stripHeredocBodies } from '../src/gate/git-guard.js';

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
  it('un glob con código entre comillas (texto inerte) no es superficie', () => {
    expect(bash("echo '*(e:git commit -qam x:)'").decision).toBe('allow');
    expect(bash('echo "*(e:git commit -qam x:)"').decision).toBe('allow');
  });
  it('un glob con código entre comillas sin mención no pide nada', () => {
    expect(bash("echo '*(e:ls:)'").decision).toBe('allow');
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

describe('ronda 6: clase de glob con código sobre el texto crudo, delimitador de heredoc y rangos', () => {
  for (const mention of ['git commit -qam y', 'git tag v9', 'git push origin main']) {
    for (const pre of ['$(echo README)', '`echo README`', '\\.', '$(echo a)$(echo b)']) {
      it(`${pre}(e:"${mention}":) no se escapa`, () => {
        expect(blocked(`echo ${pre}(e:"${mention}":)`)).toBe(true);
      });
    }
  }
  it('(e2e), (+x) y (#q) en texto sin mención de commit o release no piden nada', () => {
    expect(bash('gh pr create --title "test(e2e): agrega pruebas" --body-file /private/tmp/x.md').decision).toBe('allow');
    expect(bash('echo "feat(e2e): ok"').decision).toBe('allow');
  });
  it('un git commit con (e2e) en el mensaje decide igual que sin él', () => {
    expect(bash('git commit -m "fix(e2e): ajusta"').decision).toBe(bash('git commit -m "fix: ajusta"').decision);
  });

  it("delimitador con partes con y sin comillas: <<'A'B es AB", () => {
    const cmd = ['echo "$(cat <<\'A\'B', "it's", 'AB', ')" ; git commit -qam x ; echo "', 'A', ')"'].join(NL);
    expect(blocked(cmd)).toBe(true);
    const cmd2 = ['echo "$(cat <<A\'B\'', "it's", 'AB', ')" ; git commit -qam x ; echo "', 'A', ')"'].join(NL);
    expect(blocked(cmd2)).toBe(true);
  });
  it('un delimitador con expansión no se puede leer: se niega si menciona commit', () => {
    const cmd = ['echo "$(cat <<$X', "it's", 'EOF', ')" ; git commit -qam x'].join(NL);
    expect(blocked(cmd)).toBe(true);
  });

  const BODY = 'BODYTEXT';
  const ranges: Record<string, string> = {
    'sustitución dentro de ${x:-…}': `y=$(: \${x:-$(cat <<'A'${NL}${BODY}${NL}A${NL})})${NL}echo after`,
    'aritmética': `echo $(( 1 + $(cat <<'A'${NL}${BODY}${NL}A${NL}) ))${NL}echo after`,
    'heredoc dentro de heredoc': `cat <<EOF${NL}$(cat <<'B'${NL}${BODY}${NL}B${NL})${NL}EOF${NL}echo after`,
    'heredoc con <<-': `cat <<-EOF${NL}\t$(cat <<'B'${NL}${BODY}${NL}B${NL})${NL}\tEOF${NL}echo after`,
    'cuerpo citado con <<-': `cat <<-'B'${NL}\t${BODY}${NL}\tB${NL}echo after`,
    'segundo nivel': `echo "$(echo "$(cat <<'A'${NL}${BODY}${NL}A${NL})")"${NL}echo after`,
  };
  for (const [name, cmd] of Object.entries(ranges)) {
    it(`stripHeredocBodies quita el cuerpo exacto: ${name}`, () => {
      const out = stripHeredocBodies(cmd);
      expect(out).not.toContain(BODY);
      expect(out).toContain('echo after');
      expect(out.length).toBeGreaterThanOrEqual(cmd.length - BODY.length - 1);
      expect(out.length).toBeLessThanOrEqual(cmd.length - BODY.length);
    });
  }
});

describe('git-tag como parte de un nombre no es git tag', () => {
  for (const c of ['pnpm run git-tag', 'make git-tag', 'npm run git-tag-check']) {
    it(`permite ${c}`, () => expect(bash(c).decision).toBe('allow'));
  }
  it('git tag con espacio sigue pidiendo la puerta', () => expect(bash('git tag v9').decision).toBe('needs_release'));
});

describe('ronda 7: la regla cruda deja pasar la prosa con (e…) en tramos inertes', () => {
  const prose = [
    'git commit -m "fix(e2e): no hace git push"',
    'git commit -m "docs: explica git tag (e.g. v1)"',
    'gh pr create --title "fix: git push (e.g. force)" --body x',
    'gh pr comment 3 --body "usar gh release (el tag lo crea la persona)"',
    "git commit -m 'fix: git push (e.g. force)'",
  ];
  for (const c of prose) {
    it(`no se trata como calificador: ${c}`, () => {
      // La decisión es la de la misma línea sin el paréntesis: nunca por el glob.
      const plain = c.replace(/\(e[^)]*\)?/g, '');
      expect(bash(c).decision).toBe(bash(plain).decision);
    });
  }
  it('heredoc citado con (e.g.) y git tag en un archivo', () => {
    const cmd = ["cat > /private/tmp/release-notes.md <<'EOF'", 'git tag v1 (e.g. v1.2)', 'EOF'].join(NL);
    expect(bash(cmd).decision).toBe('allow');
    const cmd2 = ["gh pr create --title t --body-file - <<'EOF'", 'Fix (e2e) de git tag', 'EOF'].join(NL);
    expect(bash(cmd2).decision).toBe('allow');
  });
  it('una comilla simple o doble con (e…) y mención no hace superficie', () => {
    expect(bash("echo 'git push (e.g. force)'").decision).toBe('allow');
    expect(bash('echo "git tag (el tag lo crea la persona)"').decision).toBe('allow');
  });
  for (const c of [
    'echo $(echo README)(e:"git commit -qam y":)',
    'echo `echo README`(e:"git commit -qam y":)',
    'echo \\.(e:"git commit -qam y":)',
    'echo "$(echo *(e:git commit -qam y:))"',
    'echo *(eZgit commit -qam yZ)',
    'echo x(e2e) git push origin main',
  ]) {
    it(`sigue negado: ${c}`, () => expect(blocked(c)).toBe(true));
  }
});

describe('ronda 8: una sola definición del calificador con código y mención sin límite de palabra', () => {
  const flags = ['NeZ', '.eZ', '#qNeZ', 'om[1]eZ', 'N.eZ'];
  const verbs = ['git commit -qam y', 'git push origin main', 'git tag v9'];
  for (const pre of ['$(ls README)', '`ls README`', '\\.']) {
    for (const f of flags) {
      for (const v of verbs) {
        it(`${pre}(${f}${v}Z) no se escapa`, () => {
          expect(blocked(`echo ${pre}(${f}${v}Z)`)).toBe(true);
        });
      }
    }
  }
  it('lo que el lector no cierra no se enmascara ni se mira con límite de palabra', () => {
    const cmd = ['echo "$(cat <<\'A\'', ')', 'A', 'echo *(eZgit commit -qam yZ))"'].join(NL);
    expect(blocked(cmd)).toBe(true);
    const cmd2 = ['echo "$(cat <<\'A\'', ')', 'A', 'echo *(eZgit tag v9Z))"'].join(NL);
    expect(blocked(cmd2)).toBe(true);
  });
  it('un comando legible con (e2e) en comillas sigue permitido', () => {
    expect(bash('gh pr create --title "fix(e2e): git push (e.g. force)" --body x').decision).toBe('allow');
  });
});

describe('ronda 9: rango numérico antes del calificador y github no es git', () => {
  for (const pre of ['/dev/fd/<->', '<->', '*<->', '<1-9>']) {
    for (const v of ['git tag v9', 'git commit -qam y', 'git push origin main']) {
      it(`echo ${pre}(eZ${v}Z) no se escapa`, () => {
        expect(blocked(`echo ${pre}(eZ${v}Z)`)).toBe(true);
      });
    }
  }
  it('un cuerpo con `)` sin abrir y un link a github no es mención de git', () => {
    for (const cmd of ['gh pr comment 1 --body', 'gh issue create --title t --body']) {
      const c = [`${cmd} "$(cat <<'EOF'`, '1) arreglo :)', 'ver github.com/o/r/commit/abc y gitignore', 'EOF', ')"'].join(NL);
      expect(bash(c).decision).toBe('allow');
    }
    const unreadable = ['echo "$(cat <<\'A\'', ')', 'A', 'echo github.com/o/r/commit/abc', ')"'].join(NL);
    expect(bash(unreadable).decision).toBe('allow');
  });
  it('un git commit real tras un cierre mal leído sigue negado', () => {
    const c = ['echo "$(cat <<\'A\'', ')', 'A', 'echo eZgit commit -qam y', ')"; git commit -qam y'].join(NL);
    expect(blocked(c)).toBe(true);
  });
});

describe('ronda 10: parámetros especiales antes del calificador y dos lecturas del cierre', () => {
  for (const pre of ['x$$', '*$$', 'x$#', 'x$?', 'x$1', 'x$_', 'x$!', 'x$-']) {
    for (const v of ['git tag v9', 'git commit -qam y', 'git push origin main']) {
      it(`echo ${pre}(eZ${v}Z) no se escapa`, () => {
        expect(blocked(`echo ${pre}(eZ${v}Z)`)).toBe(true);
      });
    }
  }
  for (const v of ['git tag v9', 'git commit -qam y', 'git push origin main']) {
    it(`echo x(N+fn) ${v} no se escapa`, () => expect(blocked(`echo x(N+fn) ${v}`)).toBe(true));
  }
  it('$(…) solo no cuenta como calificador', () => {
    expect(bash('git log $(echo hi) --grep commit').decision).toBe('allow');
  });

  const body = ['resumen 1) arreglo', 'git push origin main', 'ver 2) y git commit -m x'];
  for (const cmd of ['gh pr comment 1 --body', 'gh issue create --title t --body']) {
    it(`${cmd} con cuerpo citado y 1) en main es texto`, () => {
      const c = [`${cmd} "$(cat <<'EOF'`, ...body, 'EOF', ')"'].join(NL);
      expect(bash(c).decision).toBe('allow');
    });
    it(`${cmd}: un git commit real después del cierre sigue negado`, () => {
      const c = [`${cmd} "$(cat <<'EOF'`, ...body, 'EOF', ')"', 'git commit -qam y'].join(NL);
      expect(blocked(c)).toBe(true);
    });
  }
});

describe('ronda 11: presupuesto de lectura y cuerpos con backticks', () => {
  const L = 64 * 1024;
  const fit = (pre: string, unit: string, post: string) =>
    pre + unit.repeat(Math.max(1, Math.floor((L - pre.length - post.length) / unit.length))) + post;
  const perf: Record<string, string> = {
    'echo " + <<A + 1)': fit('echo "', '$(cat <<A\n1)\n', 'A\n)"'),
    'echo + <<A + 1)': fit('echo ', '$(cat <<A\n1)\n', 'A\n)'),
    '<<-A': fit('echo "', '$(cat <<-A\n\t1)\n', '\tA\n)"'),
    anidado: fit('echo "', '$(echo $(cat <<A\n1)\n', 'A\n)"'),
    'sin cerrar': fit('echo "', '$(cat <<A\n)\n', ''),
    'heredoc citado repetido': fit('', "echo \"$(cat <<'EOF'\nresumen 1) x\nEOF\n)\"\n", ''),
  };
  for (const [name, cmd] of Object.entries(perf)) {
    it(`64 KB ${name}: lineal`, () => {
      const t0 = Date.now();
      bash(cmd);
      expect(Date.now() - t0).toBeLessThan(1_500);
    });
  }
  it('al pasar el presupuesto el comando queda ilegible y se niega si menciona commit', () => {
    const cmd = perf['echo " + <<A + 1)']!.slice(0, L - 40) + '\ngit commit -m y';
    expect(blocked(cmd)).toBe(true);
  });

  const bodies = [
    ['resumen 1) arreglo', 'se corre `git push origin main` a mano', 'fin'],
    ['1) paso uno', '```', 'git push origin main', '```', 'listo'],
    ['ver 1) y `git tag v1` más `git commit -m x`'],
  ];
  for (const cmd of ['gh pr comment 1 --body', 'gh pr create --title t --body', 'gh issue create --title t --body']) {
    bodies.forEach((b, i) => {
      it(`${cmd}: cuerpo citado ${i + 1} con 1) y backticks o bloque es texto`, () => {
        const c = [`${cmd} "$(cat <<'EOF'`, ...b, 'EOF', ')"'].join(NL);
        expect(bash(c).decision).toBe('allow');
      });
    });
  }
});
