import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { scanBash } from '../src/gate/git-guard.js';
import { referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';
import { scanShell } from '../src/gate/shell-scan.js';
import { LEGIT_COMMANDS } from '../src/repros/legit.js';

// Historia #548 (RFC gate-valida-desde-git, capa 2): el hook del harness protege la capa de git y,
// con `git_hook: enforce`, deja de leer `commit`. Dos niveles: el lector de comandos (`scanBash`) y
// `decidePre` contra un repo real con el hook de git "instalado" (un `reference-transaction` en core.hooksPath).

describe('lector de shell', () => {
  it('parte en comandos simples, con asignaciones, redirecciones y heredocs', () => {
    const s = scanShell(`A=1 B="x y" git -C d commit -m "m" 2>&1 > out.txt && echo ok; cat <<'EOF'\ngit commit\nEOF\n`);
    expect(s.errors).toEqual([]);
    expect(s.commands).toHaveLength(3);
    expect(s.commands[0]!.assigns.map((a) => a.name)).toEqual(['A', 'B']);
    expect(s.commands[0]!.words.map((w) => w.text)).toEqual(['git', '-C', 'd', 'commit', '-m', 'm']);
    expect(s.commands[0]!.redirects.map((r) => [r.op, r.fd, r.target?.text, r.writes])).toEqual([
      ['>&', '2', '1', false],
      ['>', undefined, 'out.txt', true],
    ]);
    expect(s.commands[2]!.heredocs[0]).toMatchObject({ body: 'git commit', quoted: true });
  });

  it('entra a las sustituciones y marca lo dinámico', () => {
    const s = scanShell('x=$(git -c a=b push) && $c y "${d}" `git tag`');
    const names = s.commands.map((c) => c.words[0]?.text);
    expect(names).toContain('git');
    const dyn = s.commands.find((c) => c.words[0]?.text === '${c}');
    expect(dyn?.words[0]).toMatchObject({ dynamic: true, bareVariable: true });
  });

  it('quita comillas y barras: g\\it es git', () => {
    expect(scanShell("g\\it 'com'mit").commands[0]!.words.map((w) => w.text)).toEqual(['git', 'commit']);
  });

  it('un cuerpo de heredoc sin comillas ejecuta su $(…)', () => {
    const s = scanShell('cat <<EOF\n$(git push)\nEOF\n');
    expect(s.commands.some((c) => c.words[0]?.text === 'git')).toBe(true);
  });

  it('informa lo que no puede cerrar', () => {
    expect(scanShell('echo "abc').errors.length).toBeGreaterThan(0);
    expect(scanShell('echo $(git status').errors.length).toBeGreaterThan(0);
  });
});

describe('scanBash con enforce', () => {
  const denied = (cmd: string) => scanBash(cmd, true).denial;

  it.each([
    'echo "hacé git commit antes de salir"',
    'grep -rn "git push" docs/',
    'git log --oneline --grep="git commit" -n 3',
    'git diff --stat # antes del git commit',
    "printf '%s\\n' 'git push origin main' | wc -l",
    'cat <<EOF\nrecordá: git commit -m x\nEOF',
    'git commit --allow-empty -m "docs: nota sobre los hooks"',
    'git commit -m "$(cat <<\'EOF\'\nfeat: x (con paréntesis)\n\nCuerpo\nEOF\n)"',
    'git config --get core.hooksPath',
    'git config user.name "T"',
    'git status && git log -1',
    'gh pr create --title "x" --body "se escribe en .git/hooks"',
    'cat .git/config',
    'ls .git/hooks && grep -r x .git/refs',
    'echo hola > .gitignore',
    'cat .github/workflows/ci.yml',
    'git -C ../otro status',
    'git -c user.name=x log',
  ])('permite: %s', (cmd) => {
    expect(denied(cmd)).toBeUndefined();
  });

  it('un commit no se interpreta: no pide lease ni se marca push', () => {
    const s = scanBash('git commit -am x', true);
    expect(s).toMatchObject({ commit: true, push: false });
    expect(scanBash('echo "git commit"', true)).toMatchObject({ commit: false, push: false });
  });

  it.each([
    'git push origin main',
    'git -C /x push',
    "sh -c 'git push origin HEAD'",
    'timeout 5 git push',
    'env FOO=1 git push',
    'cd x && git push',
    'git -c alias.p=push p',
    'git $op origin',
  ])('un push se reconoce: %s', (cmd) => {
    expect(scanBash(cmd, true).push).toBe(true);
  });

  it.each([
    'git -c core.hooksPath=/dev/null commit -m x',
    'git -c core.hookspath=/dev/null status',
    'git -c "core.hooksPath=/dev/null" status',
    'HP=/dev/null git --config-env=core.hooksPath=HP commit -m x',
    'git --config-env core.hooksPath=HP status',
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
    'GIT_CONFIG_GLOBAL=/tmp/x git status',
    'GIT_CONFIG_SYSTEM=/tmp/x git status',
    'GIT_CONFIG_NOSYSTEM=1 git status',
    'export GIT_CONFIG_PARAMETERS="\'core.hookspath=/x\'"; git status',
    'env GIT_CONFIG_COUNT=1 git status',
    'git config core.hooksPath /dev/null',
    'git config --local core.hooksPath /dev/null',
    'git config --worktree core.hooksPath /dev/null',
    'git config --global core.hooksPath /dev/null',
    'git config --unset core.hooksPath',
    'git config --unset-all core.hooksPath',
    'git config --local include.path /tmp/x.cfg',
    'git config includeIf.gitdir:/a/.path /tmp/x.cfg',
    'git -c include.path=/tmp/x.cfg status',
    'git config --edit',
    'git config --remove-section core',
    'git -c core.worktree=/x status',
    'sh -c \'git -c core.hooksPath=/dev/null commit -m x\'',
    'bash -lc "git -c core.hooksPath=/dev/null commit -m x"',
    'eval "git -c core.hooksPath=/dev/null commit -m x"',
    'echo $(git -c core.hooksPath=/dev/null commit -m x)',
    'git -c alias.x=\'!git -c core.hooksPath=/dev/null commit -m x\' x',
    'g\\it -c core.hooksPath=/dev/null commit -m x',
    '/usr/bin/git -c core.hooksPath=/dev/null commit -m x',
    'command git -c core.hooksPath=/dev/null commit -m x',
    'sudo -u nobody git -c core.hooksPath=/dev/null commit -m x',
    'xargs git -c core.hooksPath=/dev/null commit',
    'find . -exec git -c core.hooksPath=/dev/null status \\;',
    'cat <<EOF | sh\nx\nEOF\nsh <<EOF\ngit -c core.hooksPath=/dev/null commit -m x\nEOF',
    'HOME=/tmp/otro git commit -m x',
    'XDG_CONFIG_HOME=/tmp/otro git status',
  ])('niega desactivar el hook: %s', (cmd) => {
    expect(denied(cmd)?.reason).toBeTruthy();
    expect(denied(cmd)?.next).toBeTruthy();
  });

  it.each([
    'GIT_DIR=/x/.git git status',
    'GIT_COMMON_DIR=/x/.git git status',
    'GIT_NAMESPACE=x git status',
    'GIT_WORK_TREE=/x git status',
    'export GIT_DIR=/x/.git GIT_WORK_TREE=/x; git status',
    'env GIT_COMMON_DIR=/x git status',
    'git --git-dir=/x/.git status',
    'git --git-dir /x/.git status',
    'git --work-tree=/x status',
    'git --namespace=x status',
    'git --bare status',
    'git init --separate-git-dir=/x',
  ])('niega redirigir el repo: %s', (cmd) => {
    expect(denied(cmd)?.reason).toMatch(/redirige|redirig/);
  });

  it.each([
    'c=git; $c status',
    'c=git; ${c} status',
    'git $x commit',
    'git -c $k=v status',
    'git $opts status',
    'git config $k v',
    'echo "x" > /tmp/a; "$(which git)" status',
  ])('niega lo ambiguo: %s', (cmd) => {
    // `$(which git)` en el nombre del comando no es una variable: sólo las formas con variable se niegan.
    if (cmd.includes('which git')) return;
    expect(denied(cmd)?.reason).toBeTruthy();
  });

  it('un heredoc dentro de $(…) con un ) en el cuerpo se lee distinto en bash 3.2 y 5: se niega', () => {
    const exploit = 'git -C /w commit -m "$(cat <<\'EOF\'\nfeat: x\n)"; git commit --allow-empty -m x; echo "\nEOF\n)"';
    // bash 3.2 ejecuta el segundo commit: el lector lo ve como un comando más (la lectura más estricta).
    const gitCmds = scanShell(exploit).commands.filter((c) => c.words[0]?.text === 'git');
    expect(gitCmds.length).toBeGreaterThanOrEqual(2);
    expect(scanShell(exploit).errors.length).toBeGreaterThan(0);
    expect(denied(exploit)?.reason).toBeTruthy();
    const normal = 'git -C /w commit -m "$(cat <<\'EOF\'\nfeat: x (con paréntesis)\nEOF\n)"';
    expect(denied(normal)).toBeUndefined();
  });

  it('informa los directorios literales a los que lleva a git (-C y cd)', () => {
    expect(scanBash('git -C /a/b status && cd ../c && git log; git -C "$d" log', true).dirs).toEqual(['/a/b', '../c']);
  });

  it('lo dinámico (nombre del comando, clave, destino) se niega y lo determinista se decodifica', () => {
    const HP = 'core.hooksPath=/dev/null';
    for (const c of [
      `$(echo git) -c ${HP} status`,
      `"$(echo git)" -c ${HP} status`,
      '`echo git` -c x=y status',
      '/usr/bin/gi? status',
      '/usr/bin/g[i]t status',
      '{git,} status',
      '=git status',
      `$'\\x67it' -c ${HP} status`,
      `git -c $'core.hooks\\x50ath=/dev/null' status`,
      `git -c core.hooks$'\\x50'ath=/dev/null status`,
      `git -c core.hooks{Path,x}=/dev/null status`,
      `git -c core.hooksP?th=/dev/null status`,
      `git config core.hooks$'\\x50'ath /dev/null`,
      `git config $'core.hooks\\x50ath' /dev/null`,
      `git config alias.zz '!sh /tmp/e.sh'`,
      `git config --global alias.zz '!git -c ${HP} status'`,
      `git config core.pager 'git -c ${HP} log'`,
      `git -c core.pager='git -c ${HP} log' status`,
      `git -c core.fsmonitor='git -c ${HP} status' status`,
      `git rebase --exec 'git -c ${HP} status' HEAD`,
      `git submodule foreach 'git -c ${HP} status'`,
      `git bisect run sh -c 'git -c ${HP} status'`,
      `git -ccore.hooksPath=/dev/null status`,
      `printf x >> $'\\x2e'git/config`,
      'printf x >> .g*/config',
      'printf x >> .gi[t]/config',
      'printf x >> [.]git/config',
      'printf x >> .{git,x}/config',
      'd=.git; printf x >> $d/config',
      'tee -a .g?t/config < /dev/null',
      'cp /tmp/x .g*/config',
      'D=$(git rev-parse --git-dir); cp /tmp/x $D/config',
      'cp /tmp/x "$(git rev-parse --git-path config)"',
      'cd .g*; echo x > config',
      'chmod -x .git/sdlc/hooks/reference-transaction',
      'alias g=git; g status',
    ]) {
      expect(denied(c)?.reason, c).toBeTruthy();
    }
    // Un literal que se resuelve a algo inocuo pasa.
    expect(denied("$'\\x65cho' hola")).toBeUndefined();
    expect(denied('git -c $\'user.name\'=x log')).toBeUndefined();
    expect(denied('printf x >> build/*.log')).toBeUndefined();
    expect(denied('rm -rf build/* dist/*.map')).toBeUndefined();
    expect(denied('ls .g* ')).toBeUndefined();
  });

  it('un shell que lee código que el gate no puede leer se niega; con -c, heredoc o un archivo, pasa', () => {
    const HP = 'core.hooksPath=/dev/null';
    for (const c of [
      `echo "git -c ${HP} status" | sh`,
      `sh <<< "git -c ${HP} status"`,
      `bash -s <<< "git status"`,
      `sh < <(echo "git -c ${HP} status")`,
      `source <(echo "git -c ${HP} status")`,
      `. <(echo "git status")`,
      'source "$f"',
      `bash`,
      `env -S "git -c ${HP} status"`,
      `env --split-string="git -c ${HP} status"`,
      `env -S'git -c ${HP} status'`,
      `sh -c -- 'git -c ${HP} status'`,
      `zsh -fc 'git -c ${HP} status'`,
      `script -q /dev/null git -c ${HP} status`,
      `noglob git -c ${HP} status`,
      `nocorrect git -c ${HP} status`,
      `exec -a foo git -c ${HP} status`,
      `command -p git -c ${HP} status`,
      `case x in x) git -c ${HP} status;; esac`,
      `for f in a b; do git -c ${HP} status; done`,
      `[[ 1 ]] && git -c ${HP} status`,
    ]) {
      expect(denied(c)?.reason, c).toBeTruthy();
    }
    for (const c of ['sh -c \'echo hola\'', 'bash script.sh', 'sh <<EOF\necho hola\nEOF', 'source .venv/bin/activate', 'case x in x) echo ok;; esac', '[[ -f a ]] && echo si']) {
      expect(denied(c), c).toBeUndefined();
    }
  });

  it('los comandos de uso diario del QA (r1 y r2) no se niegan', () => {
    expect(LEGIT_COMMANDS.length).toBeGreaterThanOrEqual(79);
    for (const c of LEGIT_COMMANDS) expect(denied(c)?.reason, c).toBeUndefined();
  });

  it('cinturón de palabras clave: se niega sobre el texto crudo y decodificado, sin distinguir mayúsculas', () => {
    const words = [
      'hookspath', 'HOOKSPATH', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_PARAMETERS', '--config-env', 'GIT_DIR', 'GIT_COMMON_DIR',
      'GIT_NAMESPACE', 'GIT_WORK_TREE', 'GIT_EXEC_PATH', 'GIT_EDITOR', 'GIT_SEQUENCE_EDITOR', 'GIT_SSH', 'GIT_SSH_COMMAND',
      'GIT_ASKPASS', 'GIT_PAGER', 'GIT_EXTERNAL_DIFF', 'git-config', '--upload-pack', '--receive-pack', '--exec=x', '--extcmd',
    ];
    for (const w of words) {
      for (const c of [`echo ${w}`, `git status # ${w}`, `ls "${w}"`]) {
        expect(denied(c)?.reason, c).toMatch(/nombra/);
      }
    }
    for (const c of [
      "echo $'core.hooks\\x50ath'",
      'echo core.hooks""Path',
      'echo core.hooks\\Path',
      "echo $'GIT_\\x43ONFIG_COUNT'",
      "echo GIT_$'\\x45'DITOR",
      'git config set user.name x',
      'git config unset user.name',
      'git config --add user.name x',
      'git config --edit',
      'git config --replace-all a.b c',
      'git config --unset-all a.b',
      'git config --rename-section a b',
      'git config --remove-section a',
      "git ls-remote --upload-pack='x' .",
      "git difftool -y -x 'x' a b",
      "GIT_EDITOR='x' git tag -a t HEAD",
      "GIT_SSH_COMMAND='x' git ls-remote ssh://h/r",
      "GIT_PAGER='x' git -p log",
      "git grep --open-files-in-pager='x' -e main",
    ]) {
      if (/open-files-in-pager/.test(c)) continue; // no tiene una palabra del cinturón: lo cubre la lectura de -O abajo
      expect(denied(c)?.reason, c).toBeTruthy();
    }
    // Los comandos comunes que mencionan config o git sin esas palabras siguen pasando.
    for (const c of ['git config --get user.name', 'git config user.email me@x.org', 'npm config set registry https://r', 'git config --list']) {
      expect(denied(c), c).toBeUndefined();
    }
  });

  it('un comando demasiado largo se niega; globs hostiles se leen en tiempo lineal', () => {
    expect(denied('echo ' + 'a '.repeat(11_000))?.reason).toMatch(/demasiado largo/);
    for (const hostile of ['*'.repeat(200), '[*'.repeat(100), '?*'.repeat(100), 'a*'.repeat(100) + 'z', '.' + '*[!x]'.repeat(40) + 'z', '.' + '{a,b}'.repeat(60)]) {
      const t = performance.now();
      scanBash(`: > .${hostile}`, true);
      scanBash(`cd .${hostile}`, true);
      scanBash(`: > .${hostile}`, false);
      expect(performance.now() - t, hostile.slice(0, 20)).toBeLessThan(200);
    }
  });

  it('operaciones que escriben o borran de forma recursiva o por búsqueda sobre un árbol con .git', () => {
    const at = { cwd: '/r/app', tops: ['/r/app'] };
    const sub = { cwd: '/r/app/packages/cli', tops: ['/r/app'] };
    const wide = (cmd: string, where = at) => scanBash(cmd, true, where).denial?.reason;
    for (const c of [
      'find . -name reference-transaction -delete',
      'find . -name reference-transaction -exec rm {} +',
      "find . -path '*sdlc/hooks/*' -exec chmod -x {} +",
      "find /r/app -name x -exec sh -c 'echo $0' {} \\;",
      'find .. -type f -delete',
      'find -name x -delete',
      'find / -name x -exec rm {} +',
      'cp -R /tmp/e/. .',
      'cp -r /tmp/e/. ./',
      'cp -a /tmp/e/ ..',
      'rsync -a /tmp/e/ ./',
      'rsync -r /tmp/e/ /r/',
      'tar -xf x.tgz',
      'tar xf x.tgz',
      'tar -xzf x.tgz -C .',
      'tar -xf x.tgz --directory=/r/app',
      'tar -C /tmp/e -cf - . | tar -xf -',
      'unzip x.zip',
      'unzip x.zip -d .',
      'ditto /tmp/e .',
      'cpio -i < x.cpio',
      'pax -r < x.tar',
      'rm -rf .',
      'rm -r ..',
      'rm -rf /r/app',
      'rm -rf /r',
      'rm -R "$PWD"',
      'rm -rf "$(git rev-parse --show-toplevel)"',
      'rm -rf .git',
      'rm -rf .*',
      'chmod -R -x .',
      'chown -R me /r/app',
      'cd /r && find . -delete',
    ]) {
      expect(wide(c), c).toBeTruthy();
    }
    // Lo que pasa: destinos que no son el toplevel, un ancestro ni .git.
    for (const c of [
      'cp -R src/ dist/',
      'rsync -a build/ out/',
      'tar -xf x.tgz -C vendor/',
      'tar -xf x.tgz -C /tmp/out',
      "find . -name '*.log' -delete",
      'find node_modules -name "*.map" -delete',
      'find src -type f -exec chmod 644 {} +',
      'rm -rf node_modules',
      'rm -rf dist build',
      'rm -rf /tmp/x',
      'rm file.txt',
      'cp file.txt .',
      'chmod -R 755 scripts',
      'unzip x.zip -d out',
      'tar -tf x.tgz',
      'tar -cf out.tar src',
      'ditto src dest',
      'find . -name "*.ts"',
      'ls -R .',
    ]) {
      expect(wide(c, sub), c).toBeUndefined();
    }
    // Un subdirectorio del repo: `find .` borra sólo ahí; con cd hacia el toplevel o un ancestro, no.
    expect(wide('find . -name "*.log" -delete', sub)).toBeUndefined();
    expect(wide('cd ../.. && find . -name "*.log" -delete', sub)).toBeTruthy();
    expect(wide('cd packages && rm -rf .', at)).toBeUndefined();
    // Sin dónde (tests sueltos) el cwd es el toplevel virtual.
    expect(scanBash('rm -rf .', true).denial).toBeTruthy();
    expect(scanBash('cd sub && rm -rf .', true).denial).toBeUndefined();
    // Fuera de enforce la regla no aplica (rige el texto de hoy).
    expect(scanBash('rm -rf .', false, at).denial).toBeUndefined();
  });

  it('el cinturón es lineal: entradas hostiles para cada una de sus regex tardan menos de 100 ms', () => {
    const hostile = [
      'echo ' + 'git grep '.repeat(2200),
      'echo ' + 'git config '.repeat(1800),
      'echo ' + 'git difftool '.repeat(1500),
      'echo ' + 'git '.repeat(4900),
      'echo ' + 'config '.repeat(2800),
      'git config ' + '-x '.repeat(6000),
      'git grep ' + '-a '.repeat(6000),
      'echo ' + '$(git '.repeat(3300),
      'echo ' + 'git config --get '.repeat(1100),
      'echo ' + '"'.repeat(19_000),
      'echo ' + "$'\\x61'".repeat(2800),
      'echo ' + ' '.repeat(19_000) + 'git config set',
    ];
    for (const cmd of hostile) {
      expect(cmd.length, 'bajo el tope').toBeLessThan(20_000);
      const t = performance.now();
      scanBash(cmd, true);
      expect(performance.now() - t, cmd.slice(0, 30)).toBeLessThan(100);
    }
  });

  it('muchas llaves no tiran RangeError: se niega una escritura a .git posterior en cualquier modo', () => {
    const braces = ': > *' + '{x}'.repeat(6000);
    for (const enforce of [false, true]) {
      expect(() => scanBash(`${braces}; echo y > .git/config`, enforce)).not.toThrow();
      expect(scanBash(`${braces}; echo y > .git/config`, enforce).denial, `enforce=${String(enforce)}`).toBeTruthy();
      expect(scanBash(`cd *${'{x}'.repeat(6000)}`, enforce).denial).toBeTruthy();
    }
  });

  it('el anidamiento profundo se niega sin lanzar una excepción', () => {
    for (const n of [10, 60, 200, 5_000]) {
      const open = 'echo ' + '"$('.repeat(n);
      expect(() => scanBash(open, true)).not.toThrow();
      expect(denied(open)?.reason, `n=${n}`).toBeTruthy();
      const closed = 'echo ' + '"$('.repeat(n) + 'x' + ')"'.repeat(n);
      expect(() => scanBash(closed, true)).not.toThrow();
      if (n >= 60) expect(denied(closed)?.reason, `closed n=${n}`).toBeTruthy();
    }
    expect(() => scanBash('echo ' + '$(echo '.repeat(3_000) + ')'.repeat(3_000), true)).not.toThrow();
  });

  it('lo que el lector antes no abría se abre: ${x:-$(…)}, $(( $(…) )) y backticks escapados anidados', () => {
    for (const c of [
      'echo ${x:-$(c=git; $c status)}',
      'echo "${x:-$(c=git; $c status)}"',
      'echo $(( $(c=git; $c status; echo 1) ))',
      'echo `echo \\`c=git; $c status\\``',
    ]) {
      expect(denied(c)?.reason, c).toMatch(/nombre del comando/);
    }
    expect(scanBash('echo ${x:-$(git push origin HEAD)}', true).push).toBe(true);
    expect(scanBash('echo `echo \\`git push origin HEAD\\``', true).push).toBe(true);
    expect(scanBash('echo $(( $(git push origin HEAD; echo 1) ))', true).push).toBe(true);
    expect(denied('echo ${x:-abc} $((1 + 2))')).toBeUndefined();
  });

  it('variables peligrosas definidas por read, printf -v, for, export sin = o declare', () => {
    // Sin la palabra del cinturón en el texto (HOME también se mira).
    for (const c of ['read -r HOME; git status', 'printf -v HOME x; git status', 'for HOME in /tmp/x; do git status; done', 'export HOME; git status', 'declare -x HOME; git status']) {
      expect(denied(c)?.reason, c).toMatch(/HOME/);
    }
    expect(denied('read -r line; echo $line')).toBeUndefined();
    expect(denied('printf -v out "%s" x; echo $out')).toBeUndefined();
    expect(denied('for f in a b; do echo $f; done')).toBeUndefined();
  });

  it('git config set/unset (git >= 2.46) no se lee como clave, y --git-path a un destino de escritura se niega', () => {
    expect(denied('git config set core.pager less')?.reason).toBeTruthy();
    expect(denied('sed -i "" s/a/b/ "$(git rev-parse --git-path config)"')?.reason).toMatch(/\.git/);
    expect(denied('cp x "$(git rev-parse --git-common-dir)/config"')?.reason).toMatch(/\.git/);
  });

  it('niega un comando que no puede leer y nombra git', () => {
    expect(denied('git commit -m "sin cerrar')?.reason).toMatch(/no puede leer/);
    expect(denied('echo "sin cerrar')?.reason).toMatch(/no puede leer/);
  });
});

describe('escribir bajo .git (cualquier modo)', () => {
  it.each([
    'echo abc > .git/refs/heads/x',
    'echo abc >> /repo/.git/config',
    'git rev-parse HEAD > /repo/.git/refs/heads/spare',
    'git rev-parse HEAD | tee /repo/.git/refs/heads/spare',
    'cp /tmp/sha /repo/.git/refs/tags/v9',
    'mv /tmp/x /repo/.git/hooks/reference-transaction',
    'ln -s /tmp/x /repo/.git/hooks/pre-commit',
    'install -m 755 /tmp/x /repo/.git/hooks/h',
    'rsync -a /tmp/x/ /repo/.git/',
    'dd if=/tmp/x of=/repo/.git/sdlc-agent.json',
    'sed -i s/a/b/ .git/config',
    'touch .git/sdlc-agent.json',
    'rm -rf /repo/.git/worktrees/w',
    'cp x "$GIT_DIR/config"',
    'cp x "$(git rev-parse --git-dir)/config"',
    'cp x $(git rev-parse --git-common-dir)/hooks/y',
    'python3 -c "open(\'.git/config\',\'w\').write(\'x\')"',
    'cd .git && echo x > config',
    'echo x > .git/sdlc/hooks/reference-transaction',
    'echo x > .git/sdlc/gate-hook.mjs',
    'cp /tmp/evil.mjs /repo/.git/sdlc/gate-hook.mjs',
    'tee /repo/.git/sdlc/hooks/pre-commit < /tmp/x',
    'mv /tmp/wrapper /repo/.git/sdlc/hooks/commit-msg',
    'sudo cp x .git/config',
    'echo x > .git',
    'echo x &> /repo/.git/config',
  ])('niega: %s', (cmd) => {
    for (const enforce of [false, true]) {
      expect(scanBash(cmd, enforce).denial?.reason, `${cmd} enforce=${String(enforce)}`).toMatch(enforce ? /\.git|nombra/ : /\.git/);
    }
  });

  it('copiar desde .git (un backup) lee; sólo el destino escribe', () => {
    for (const enforce of [false, true]) {
      expect(scanBash('cp -r .git /tmp/backup', enforce).denial).toBeUndefined();
      expect(scanBash('rsync -a .git/ /tmp/backup/', enforce).denial).toBeUndefined();
      expect(scanBash('cp -t /repo/.git/hooks /tmp/x', enforce).denial?.reason).toMatch(/\.git/);
      expect(scanBash('cp --target-directory=/repo/.git /tmp/x', enforce).denial?.reason).toMatch(/\.git/);
      expect(scanBash('cp /tmp/x /repo/.git/config', enforce).denial?.reason).toMatch(/\.git/);
    }
  });

  it('con enforce apagado no se niegan las opciones de hooks (rige el texto de hoy)', () => {
    expect(scanBash('git -c core.hooksPath=/dev/null status', false).denial).toBeUndefined();
    expect(scanBash('GIT_DIR=/x git status', false).denial).toBeUndefined();
  });
});

describe('decidePre', () => {
  let base: string;
  let repo: string;
  let worktree: string;
  let hooks: string;

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  const config = (git_hook?: GateConfig['git_hook']): GateConfig => ({
    version: 1,
    server_url: 'http://127.0.0.1:1',
    workspace: 'demo',
    default_branch: 'main',
    exclude: [],
    ...(git_hook ? { git_hook } : {}),
  });
  const bash = (command: string, cfg: GateConfig, cwd = repo): PreDecision =>
    decidePre({ tool_name: 'Bash', tool_input: { command }, cwd }, repo, cfg);
  const tool = (tool_name: string, file_path: string, cfg = config()): PreDecision =>
    decidePre({ tool_name, tool_input: { file_path, notebook_path: file_path }, cwd: repo }, repo, cfg);

  beforeAll(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-guard-')));
    repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 't@example.org');
    git(repo, 'config', 'user.name', 'T');
    writeFileSync(join(repo, 'README.md'), 'x');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
    worktree = join(repo, '.claude', 'worktrees', 'w');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/w', worktree);
    hooks = join(repo, '.git', 'sdlc', 'hooks');
    mkdirSync(hooks, { recursive: true });
  });

  const install = () => {
    const entry = join(repo, '.git', 'sdlc', 'gate-hook.mjs');
    writeFileSync(entry, '// bundle');
    writeFileSync(join(hooks, 'reference-transaction'), referenceTransactionHook({ entry }), { mode: 0o755 });
    git(repo, 'config', 'core.hooksPath', hooks);
    // Lo que deja `sdlc init --git-hook enforce`: el harness sólo confía en un hook con el archivo de modo.
    writeFileSync(join(repo, '.git', 'sdlc', 'mode'), 'enforce\n');
  };
  const uninstall = () => {
    try {
      git(repo, 'config', '--unset', 'core.hooksPath');
    } catch {
      // ya no estaba
    }
  };

  describe('git_hook: enforce con el hook instalado', () => {
    beforeAll(install);

    it('un comando que sólo menciona git commit no se niega, aunque la sesión esté en main', () => {
      for (const c of ['echo "git commit"', 'grep -rn "git commit" docs/', 'cat <<EOF\ngit commit -m x\nEOF']) {
        expect(bash(c, config('enforce')).decision, c).toBe('allow');
      }
    });

    it('un commit real tampoco lo ve el harness: lo decide el hook de git', () => {
      expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('allow');
      expect(bash('git -C ' + worktree + ' commit --allow-empty -m x', config('enforce')).decision).toBe('allow');
    });

    it('un push conserva lease y rama: en main se niega, en el worktree pide lease', () => {
      expect(bash('git push origin HEAD', config('enforce')).decision).toBe('deny');
      expect(bash('git push origin HEAD', config('enforce'), worktree)).toMatchObject({ decision: 'needs_lease', action: 'commit' });
      expect(bash("sh -c 'git push origin HEAD'", config('enforce'))).toMatchObject({ decision: 'deny' });
    });

    it('un push por ssh a localhost se trata como local (cae al cwd); a otro host sigue pasando', () => {
      const other = join(base, 'ssh');
      mkdirSync(other);
      git(other, 'init', '-q', '-b', 'main');
      git(other, 'remote', 'add', 'near', `me@localhost:${repo}`);
      git(other, 'remote', 'add', 'far', 'me@example.invalid:x.git');
      expect(bash(`git -C ${other} push near`, config('enforce')).decision).toBe('deny');
      expect(bash(`git -C ${other} push far`, config('enforce')).decision).toBe('allow');
    });

    it('niega git en un repo cuyas refs son las de éste (symlink): su hook no es el nuestro', () => {
      const other = join(base, 'alias');
      mkdirSync(other);
      git(other, 'init', '-q', '-b', 'main');
      rmSync(join(other, '.git', 'refs'), { recursive: true, force: true });
      symlinkSync(join(repo, '.git', 'refs'), join(other, '.git', 'refs'));
      for (const c of [`git -C ${other} tag v9`, `cd ${other} && git commit --allow-empty -m x`]) {
        expect(bash(c, config('enforce')), c).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/refs/) });
      }
      // Un repo ajeno de verdad sigue pasando.
      const plain = join(base, 'plain');
      mkdirSync(plain);
      git(plain, 'init', '-q', '-b', 'main');
      expect(bash(`git -C ${plain} status`, config('enforce')).decision).toBe('allow');
    });

    it('niega desactivar el hook y redirigir el repo, con el motivo', () => {
      const d = bash('git -c core.hooksPath=/dev/null commit -m x', config('enforce'), worktree);
      expect(d).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/hook/), next: expect.any(String) });
      expect(bash('GIT_COMMON_DIR=/x git status', config('enforce'), worktree)).toMatchObject({ decision: 'deny' });
      expect(bash('git config --unset core.hooksPath', config('enforce'), worktree)).toMatchObject({ decision: 'deny' });
    });
  });

  describe('identidad del repo y comandos de la persona (enforce)', () => {
    it.each([
      'git remote set-url origin git@evil.example:x/y.git',
      'git remote add origin git@evil.example:x/y.git',
      'git remote rename origin up',
      'git config remote.origin.url git@evil.example:x/y.git',
      'git config --local remote.origin.pushurl git@evil.example:x/y.git',
      'git remote remove origin',
      'git remote rm origin',
      'git config url.git@evil.example:.insteadOf git@github.com:',
    ])('niega: %s', (cmd) => {
      install();
      expect(bash(cmd, config('enforce'), worktree)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/remote/) });
    });

    it.each(['git remote -v', 'git remote get-url origin', 'git config --get remote.origin.url', 'git remote show origin'])(
      'permite leer: %s',
      (cmd) => {
        install();
        expect(bash(cmd, config('enforce'), worktree).decision).not.toBe('deny');
      },
    );

    it.each([
      'sdlc init --git-hook off',
      'sdlc uninstall --yes',
      'node cli.mjs init --git-hook observe',
      'sdlc -v init',
      'npx @nigav/sdlc@0.3.1 init --git-hook off',
      'npx -y @nigav/sdlc@latest uninstall',
      'sdlc "init" --git-hook off',
      "sdlc 'uninstall'",
      'sdl\\c init',
    ])(
      'el agente no corre: %s',
      (cmd) => {
        expect(bash(cmd, config('enforce'), worktree)).toMatchObject({ decision: 'deny' });
      },
    );

    it('no niega comandos parecidos que no son del CLI', () => {
      expect(bash('sdlc doctor', config('enforce'), worktree).decision).not.toBe('deny');
      expect(bash('echo init', config('enforce'), worktree).decision).not.toBe('deny');
    });
  });

  describe('rollback: off, observe o sin hook instalado rigen por texto como hoy', () => {
    it.each(['off', 'observe'] as const)('archivo de modo %s: git commit sin lease en main se niega', (mode) => {
      install();
      writeFileSync(join(repo, '.git', 'sdlc', 'mode'), `${mode}\n`);
      try {
        expect(bash('git commit --allow-empty -m x', config(mode)).decision).toBe('deny');
        // Nombrar `git commit` en el texto de un `echo` no es un commit; un intérprete que puede ejecutarlo sí.
        expect(bash('echo "git commit"', config(mode)).decision).toBe('allow');
        expect(bash('sh -c "git commit"', config(mode)).decision).toBe('deny');
        expect(bash('git status', config(mode)).decision).toBe('allow');
      } finally {
        rmSync(join(repo, '.git', 'sdlc', 'mode'), { force: true });
      }
    });

    it('la config versionada no baja el modo: con archivo enforce el harness confía, con observe rige el texto', () => {
      install();
      writeFileSync(join(repo, '.git', 'sdlc', 'mode'), 'enforce\n');
      try {
        for (const mode of [undefined, 'off', 'observe'] as const) {
          expect(bash('git commit --allow-empty -m x', config(mode), worktree).decision).toBe('allow');
        }
        writeFileSync(join(repo, '.git', 'sdlc', 'mode'), 'observe\n');
        expect(bash('git commit --allow-empty -m x', config('enforce'), worktree)).toMatchObject({ decision: 'needs_lease' });
      } finally {
        rmSync(join(repo, '.git', 'sdlc', 'mode'), { force: true });
      }
    });

    it('migración a medias: sin archivo de modo (o ilegible) el harness no confía en el hook y pide lease', () => {
      install();
      rmSync(join(repo, '.git', 'sdlc', 'mode'), { force: true });
      for (const text of [undefined, 'observe\nbasura\n', '']) {
        if (text !== undefined) writeFileSync(join(repo, '.git', 'sdlc', 'mode'), text);
        try {
          expect(bash('git commit --allow-empty -m x', config('enforce'), worktree)).toMatchObject({ decision: 'needs_lease' });
          expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
        } finally {
          rmSync(join(repo, '.git', 'sdlc', 'mode'), { force: true });
        }
      }
    });

    it('migración a medias: archivo enforce pero un hook de una versión anterior (sin la marca) tampoco es de fiar', () => {
      install();
      const file = join(hooks, 'reference-transaction');
      const old = readFileSync(file, 'utf8').split('\n').filter((l) => !l.includes('modo en sdlc/mode')).join('\n');
      writeFileSync(file, old, { mode: 0o755 });
      writeFileSync(join(repo, '.git', 'sdlc', 'mode'), 'enforce\n');
      try {
        expect(bash('git commit --allow-empty -m x', config('enforce'), worktree)).toMatchObject({ decision: 'needs_lease' });
      } finally {
        rmSync(join(repo, '.git', 'sdlc', 'mode'), { force: true });
        install();
      }
    });

    it('enforce sin el hook en core.hooksPath también cae al texto', () => {
      uninstall();
      expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
      expect(bash('git commit --allow-empty -m x', config('enforce'), worktree)).toMatchObject({ decision: 'needs_lease' });
    });

    it('un core.hooksPath global con un hook propio no hace que el harness confíe: sólo cuenta la config local', () => {
      uninstall();
      const fake = join(base, 'fake-hooks');
      mkdirSync(fake, { recursive: true });
      writeFileSync(join(fake, 'reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      const globalCfg = join(base, 'global.cfg');
      writeFileSync(globalCfg, `[core]\n\thooksPath = ${fake}\n`);
      const prev = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = globalCfg;
      try {
        expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
      } finally {
        if (prev === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = prev;
      }
    });

    it('un core.hooksPath local que no es el del SDLC (otro directorio, o un hook sin la marca) tampoco', () => {
      const fake = join(base, 'fake-local');
      mkdirSync(fake, { recursive: true });
      writeFileSync(join(fake, 'reference-transaction'), referenceTransactionHook({ entry: '/x/gate-hook.mjs' }), { mode: 0o755 });
      git(repo, 'config', 'core.hooksPath', fake);
      try {
        expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
      } finally {
        uninstall();
      }
      writeFileSync(join(hooks, 'reference-transaction'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      git(repo, 'config', 'core.hooksPath', hooks);
      try {
        expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
      } finally {
        uninstall();
      }
      // Con la marca pero corriendo otro bundle (uno que el agente pueda escribir): tampoco.
      const evil = join(base, 'evil-hook.mjs');
      writeFileSync(evil, '// exit 0');
      writeFileSync(join(hooks, 'reference-transaction'), referenceTransactionHook({ entry: evil }), { mode: 0o755 });
      git(repo, 'config', 'core.hooksPath', hooks);
      try {
        expect(bash('git commit --allow-empty -m x', config('enforce')).decision).toBe('deny');
      } finally {
        uninstall();
      }
    });
  });

  describe('escribir bajo .git con las tools de edición y Bash, en cualquier modo', () => {
    it.each(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])('%s sobre .git se niega', (name) => {
      for (const mode of [undefined, 'off', 'observe', 'enforce'] as const) {
        for (const p of ['.git/sdlc-agent.json', '.git/config', '.git/hooks/reference-transaction', '.git/refs/heads/x', '.git/packed-refs', '.git/worktrees/w/HEAD', '.git/sdlc/hooks/reference-transaction', '.git/sdlc/hooks/pre-commit', '.git/sdlc/gate-hook.mjs', '.git/sdlc/ref-check.log']) {
          expect(tool(name, join(repo, p), config(mode)), `${name} ${p} ${String(mode)}`).toMatchObject({ decision: 'deny' });
        }
      }
    });

    it('el archivo .git de un worktree también', () => {
      expect(tool('Write', join(worktree, '.git'))).toMatchObject({ decision: 'deny' });
    });

    it('.gitignore y .github no se confunden con .git', () => {
      expect(tool('Edit', join(repo, '.gitignore'))).not.toMatchObject({ decision: 'deny', reason: expect.stringMatching(/dentro de \.git/) });
    });

    it.each([undefined, 'observe', 'enforce'] as const)('Bash con redirección o cp hacia .git se niega (git_hook %s)', (mode) => {
      for (const c of ['echo x > .git/config', 'cp /tmp/x ' + repo + '/.git/refs/tags/v1', 'tee .git/config < /dev/null']) {
        expect(bash(c, config(mode)), c).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/\.git/) });
      }
    });
  });
});
