import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { mentionsCommitOrPush, scanBash } from '../src/gate/git-guard.js';

const decideScan = (c: string): boolean => scanBash(c, false).nonInert;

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

  // QA de #693 (EDGE-1): estos comandos ejecutan lo que reciben como argumento; no son inertes.
  it.each([
    "rg --pre 'git commit -m y' pat file",
    "rg --pre-glob '*' --pre 'git commit -m y' pat file",
    "rg --hostname-bin='git commit -m y' pat",
    "sort --compress-program='git commit -m y' f",
    "sort --compr='git commit -m y' f",
    "echo 'git commit -m y' | tee >(sh)",
    "echo 'git commit -m y' | tee >(bash) >/dev/null",
    "find . -exec git commit -m y \\;",
    "find . -ok git commit -m y \\;",
    "echo y | xargs git commit -m",
    "GIT=git; $GIT commit -m y",
    'x=git; $x commit -m y',
    '"$GIT" commit -m y',
    'alias g=git; g commit -m y',
    'alias g=git; g push',
  ])('no es inerte: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it('rg y sort sin flags que ejecutan siguen siendo inertes', () => {
    expect(bash(`rg -n 'git commit' ${join(base, 'a')} > ${join(base, 'o')}`)).toEqual({ decision: 'allow' });
    expect(bash(`sort -u ${join(base, 'a')} > ${join(base, 'o')} # git commit`)).toEqual({ decision: 'allow' });
  });

  // Puerta de release conservadora (con `release` en la config).
  it.each([
    'echo v1 | xargs git tag',
    'echo v1 | xargs -I{} git tag {}',
    'echo v1 | xargs gh release create',
    'cat tags | xargs git push origin',
    "echo 'git tag v1.2.3' | sh",
    'xargs git tag < tags',
  ])('un release cuyo nombre o comando llega por stdin se niega: %s', (c) => {
    expect(bash(c).decision).toBe('deny');
  });

  it.each([
    'TAG=v1; git tag $TAG',
    'git tag $(cat v)',
    'gh release create "$TAG"',
    'gh release upload v1.2.3 f.zip',
    'gh release edit v1.2.3 --notes x',
    'gh release delete v1.2.3 --yes',
  ])('entra a la puerta de release: %s', (c) => {
    expect(bash(c).decision).toBe('needs_release');
  });

  it('un nombre dinámico con un tag o un release se niega por no poder leerlo', () => {
    expect(bash('GIT=git; $GIT tag v1.2.3').decision).toBe('deny');
    expect(bash('alias g=git; g tag v1.2.3').decision).toBe('deny');
  });

  // Residuo documentado: un alias de la config del repo (`git ci` con `alias.ci=commit`) no lo resuelve el
  // harness; lo frena el hook de git (reference-transaction).
  // QA ronda 2: superficie de evaluación. Con asignación, eval, trap, alias, source, aritmética, [[ ]], printf -v,
  // set -x o git -c alias.*, un texto que menciona commit, push, tag o release vuelve a la regla de texto.
  it.each([
    "GIT_EXTERNAL_DIFF='git commit -am y #' git diff",
    "GIT_SSH_COMMAND='git commit -am y #' git fetch",
    "export GIT_EXTERNAL_DIFF='git commit -am y #'; git diff",
    "export GIT_SSH_COMMAND='git commit -am y #'; git fetch",
    "export PAGER='git commit -m y'; git log",
    "export GIT_PAGER='git commit -m y'; git log",
    "export LESSOPEN='|git commit -m y %s'; less a",
    "export GIT_EDITOR='git commit -m y'; git rebase -i HEAD~1",
    "export EDITOR='git commit -m y'; git var GIT_EDITOR",
    "VISUAL='git commit -m y' git var GIT_EDITOR",
    "PS4='$(git commit -m y) '; set -x; true",
    "x='a[$(git commit -m y)]'; echo $((x))",
    "[[ 1 -eq 'a[$(git commit -m y)]' ]]",
    "test 1 -eq 'a[$(git commit -m y)]'",
    "unset 'a[$(git commit -m y)]'",
    "printf -v 'a[$(git commit -m y)]' x",
    'echo $(( $(git commit -m y) ))',
    "echo 'git commit -m y' > f; BASH_ENV=f bash -c true",
    "mkdir -p e; printf '#!/bin/sh\\ngit commit -am y\\n' > e/ls; PATH=e:$PATH ls",
    "trap 'git commit -m y' EXIT; true",
    "alias t='git commit -m y'; t",
    "git -c alias.x='!git commit -m y' x",
  ])('superficie de evaluación con commit: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it.each([
    "alias t='git tag v1.0'; t",
    "alias gr='gh release create v1.0'; gr",
    "alias pt='git push origin v1.0'; pt",
    "trap 'git tag v1.0' EXIT; true",
    "trap 'gh release create v1.0' EXIT; true",
    "PS4='$(git tag v1.0) '; set -x; true",
    "git -c alias.x='!git tag v1.0' x",
    "export GIT_SSH_COMMAND='git tag v1.0'; git fetch",
  ])('superficie de evaluación con un tag o release: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it('asignar PATH, BASH_ENV, RIPGREP_CONFIG_PATH o GIT_* saca al comando de la lista inerte (puerta de release)', () => {
    for (const c of ['RIPGREP_CONFIG_PATH=c rg x a', 'PATH=e:$PATH ls', 'BASH_ENV=f cat a', 'GIT_X=1 cat a']) {
      expect(decideScan(c)).toBe(true);
    }
  });

  it('sin superficie de evaluación, nombrar commit, push o tag en un texto sigue permitido', () => {
    const cases = [
      `cat > ${join(base, 'x.sh')} <<'EOF'\ngit commit -m y\ngit tag v1\ngh release create v1\nEOF`,
      `gh pr comment 3 --body "$(cat <<'EOF'\nhace git commit y git push; usa .git\nEOF\n)"`,
      'echo "git commit"',
      `grep -n "git push" ${join(base, 'a')}`,
      `printf '%s\\n' 'git tag v1' > ${join(base, 'n')}`,
      `rg -n 'git commit' ${join(base, 'a')} | sort | uniq -c`,
    ];
    for (const c of cases) expect(bash(c)).toEqual({ decision: 'allow' });
  });

  // Límite documentado (baranda, no sandbox): un script escrito y ejecutado en el mismo comando (`./s.sh`, `bash s.sh`)
  // y los ataques en dos pasos quedan fuera; van al runbook de la historia 11.
  it('un script escrito y ejecutado en el mismo comando no se lee (límite documentado)', () => {
    expect(bash(`printf 'git commit -m y' > ${join(base, 's.sh')}; ${join(base, 's.sh')}`)).toEqual({ decision: 'allow' });
  });

  // Review v1: opciones de git cuyo valor corre en un shell (suelta, pegada, en grupo y con prefijo de la larga).
  it.each([
    "git difftool -y -x 'git commit -qam x;:'",
    "git difftool -yx 'git commit -qam x;:'",
    "git difftool -x'git commit -qam x'",
    "git difftool --extcmd='git commit -qam x'",
    "git difftool --extc='git commit -qam x'",
    "git difftool --extc 'git commit -qam x'",
    "git grep -O'git commit -am x' foo",
    "git grep -nO'git commit -am x' foo",
    "git grep --open-files-in-pager='git commit -am x' foo",
    "git grep --open-files='git commit -am x' foo",
    "git fetch --upload-pack 'git commit -m y' origin",
    "git fetch --upload-p='git commit -m y' origin",
    "git pull --upload-pack='git commit -m y'",
    "git ls-remote --upload-pack='git commit -m y' origin",
    "git push --receive-pack='git commit -m y' origin x",
    "git clone -u 'git commit -m y' u d",
    "git clone -u'git commit -m y' u d",
    "git clone --upload-pack='git commit -m y' u d",
    "git clone --config core.sshCommand='git commit -m y' u d",
    "git clone -c core.pager='git commit -m y' u d",
    "git archive --exec='git commit -m y' --remote=u HEAD",
    "git send-email --sendmail-cmd='git commit -m y' f",
    "git send-email --to-cmd 'git commit -m y' f",
    "git send-email --cc-cmd='git commit -m y' f",
    "git send-email --header-cmd='git commit -m y' f",
    "git instaweb --httpd='git commit -m y'",
    "git instaweb -d 'git commit -m y'",
    "git instaweb --browser='git commit -m y'",
    "git rebase -x'git commit -m y' HEAD~1",
    "git rebase --exe='git commit -m y' HEAD~1",
  ])('opción de git que ejecuta su valor: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  // QA ronda 4: lista cerrada de subcomandos. Uno que el análisis no entiende, con commit, push, tag o release en el
  // texto, vuelve a la regla de texto conservadora y a la puerta de release.
  it.each([
    "git fetch-pack --upload-pack='git commit -qam x;:' ../a",
    "git send-pack --receive-pack='git commit -qam x;:' ../a",
    "git send-pack --exec='git commit -qam x;:' ../a",
    'git for-each-repo --config=r commit -qam x',
    'git for-each-repo --config r commit -am x',
    'git for-each-repo --config=r tag v1',
    'git for-each-repo --config=r push origin v1',
    "git frobnicate --x='git commit'",
    "git upload-archive 'git commit -qam x'",
    "git daemon --init-timeout='git push'",
    'git commit-tree HEAD^{tree} -m x',
    "git send-email --bcc-cmd='git commit -qam x;:' f",
  ])('subcomando fuera de la lista cerrada con mención: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  // QA ronda 5: lista cerrada de claves de config inofensivas, y `ext::` como texto ejecutable.
  it.each([
    "git -c protocol.ext.allow=always ls-remote 'ext::git commit -qam x;:'",
    "git -c protocol.ext.allow=always fetch 'ext::sh -c \"git commit -qam x\" %S'",
    "git -c protocol.ext.allow=always clone 'ext::git commit -qam x;:' b",
    "git remote add -f x 'ext::git commit -qam x;:'",
    "git remote add x 'ext::git commit -qam x;:' && git -c protocol.ext.allow=always fetch x",
    "git -c remote.origin.uploadpack='git commit -qam x;git-upload-pack' fetch origin",
    "git -c remote.origin.uploadpack='git commit -qam x;git-upload-pack' ls-remote origin",
    "git -c remote.origin.receivepack='git push;x' push origin",
    "git config remote.o.uploadpack 'git commit -qam x;git-upload-pack' && git fetch o",
    "git -c man.x.cmd='git commit -qam x;:' -c man.viewer=x help -m log",
    "git -c core.pager='git commit -qam x;:' log",
    "git -c credential.helper='!git commit -qam x;:' fetch https://h/x",
    "git clone -c remote.origin.uploadpack='git commit -qam x' u d",
  ])('clave de config que ejecuta o transporte con commit en el texto: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  // Review ronda 2: el Bash del harness corre en zsh; una expansión `${…}` que no es una variable simple evalúa.
  it.each([
    "echo ${(e):-'$''(git commit -qam x)'}",
    "echo ${(e):-'$''(git push)'}",
    "echo ${(e)x}; x='$(git commit -qam x)'",
    "x='$(git commit -qam x)'; echo ${~x}",
    "x='git commit -qam x'; echo ${=x}",
    "x='$(git commit -qam x)'; echo ${^x}",
    "x='git commit -qam x'; y=x; echo ${!y}",
    "echo ${a:-${b:-$(git commit -qam x)}}",
    "echo ${x/$y/git commit}",
    "echo $'\\x67it commit -qam x'",
    'echo $"git commit"',
    "cat <<EOF\n${(e):-'$''(git commit -qam x)'}\nEOF",
  ])('expansión que evalúa con commit o push: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it.each([
    "echo ${(e):-'$''(git tag v1)'}",
    "echo ${(e):-'$''(gh release create v1)'}",
    "cat <<EOF\n${(e):-'$''(git tag v1)'}\nEOF",
  ])('expansión que evalúa con tag o release: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  // QA ronda 8: calificador de glob de zsh con código.
  it.each([
    "echo *(e:'git tag v9.9.9':)",
    "echo *(e:'git tag -a v1 -m x':)",
    "echo *(e:'gh release create v1':)",
    "echo *(e'git tag v1')",
    "echo *(e#git tag v1#)",
    "echo *(e[git tag v1])",
    "echo *(#q e:'git tag v1':)",
    "echo *(.e:'git tag v1':)",
    "echo *(e:'git commit -qam x':)",
    "echo *(e:'git push origin main':)",
    'echo *(+hacer) git tag v1',
    // ronda 9: `#q` pegado y cualquier orden de calificadores
    "echo *(#qe:'git tag v9':)",
    "echo (#q e:'git tag v9.9.9':)*",
    "echo *(#qe:'gh release create v9':)",
    "echo *(#qe:'git commit -qam x':)",
    "echo *(#qe'git tag v9')",
    "echo *(#qe#git tag v9#)",
    "echo *(#qNe:'git tag v9':)",
    "echo *(#q.e:'git tag v9':)",
    "echo **/*(#qe:'git tag v9':)",
    "ls *(#qe:'git tag v9':)",
    "for f in *(#qe:'git tag v9':); do :; done",
    "echo *(#qom[1]e:'git tag v9':)",
    "echo (*|x)(#qe:'git tag v9':)",
    "echo *(N.e:'git tag v9':)",
    "echo *(om[1]e:'git tag v9':)",
    "echo *(^@e:'git tag v9':)",
    "echo *(-.e|git tag v9|)",
    "echo *(.+hacer) git tag v1",
  ])('glob qualifier con código y mención: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it('glob qualifiers sin código siguen permitidos', () => {
    for (const c of [
      'ls *(.)',
      'ls **/*.ts(.N)',
      'echo *(om[1])',
      'echo *(.)  # git commit',
      'ls *.md(On[1,3])',
      'ls *(#q.)',
      'ls *(#qN)',
      'ls *(/)',
      'ls *(@)',
      'ls *(L+10)',
      'ls *(Lk+10)',
      'ls *(m-1)',
      'ls *(#qN.om[1,3])',
      "echo *(.) 'git tag v1 no se ejecuta'",
    ]) {
      expect(bash(c)).toEqual({ decision: 'allow' });
    }
  });

  it('variables simples y heredocs entre comillas no son superficie de evaluación', () => {
    for (const c of [
      'echo "${HOME} git commit"',
      'echo "${X:-literal} git commit"',
      `cat > ${join(base, 'q.sh')} <<'EOF'\n\${(e):-'$''(git commit -qam x)'}\ngit commit\nEOF`,
    ]) {
      expect(bash(c)).toEqual({ decision: 'allow' });
    }
  });

  it('QUOTED_HEREDOC lineal: entrada patológica', () => {
    const t0 = Date.now();
    bash("<<'EOF'\n".repeat(40_000));
    bash("x <<'A' ".repeat(40_000));
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('un grupo de cortas se recorre hasta una opción con valor', () => {
    expect(denied(bash("git difftool -yx 'git commit -m y'"))).toBe(true);
    expect(bash("git difftool -tx 'git commit'")).toEqual({ decision: 'allow' });
    expect(bash("git difftool -ytx 'git commit'")).toEqual({ decision: 'allow' });
  });

  it('help.autocorrect ya no es una clave inofensiva', () => {
    expect(denied(bash("git -c help.autocorrect='git commit' log"))).toBe(true);
  });

  // QA ronda 6: con url.<base>.insteadOf el comando va en la clave.
  it.each([
    "git -c protocol.ext.allow=always -c 'url.ext::git commit -qam x;:.insteadOf=zz' ls-remote zz",
    "git -c protocol.ext.allow=always -c 'url.ext::git commit -qam x;:.insteadOf=zz' fetch zz",
    "git -c protocol.ext.allow=always -c 'url.ext::git push;:.pushInsteadOf=zz' push zz",
    "git config url.'ext::git commit -qam x;:'.insteadOf zz && git config protocol.ext.allow always && git ls-remote zz",
    "git clone -c 'url.ext::git commit -qam x;:.insteadOf=zz' u d",
    "git -c 'url.xext::git commit -qam x;:.insteadOf=zz' ls-remote zz",
    "git -c 'url.ext::git tag v1;:.insteadOf=zz' ls-remote zz",
    "git -c 'url.ext::git push origin v1;:.pushInsteadOf=zz' ls-remote zz",
    "git -c 'url.ext::gh release create v1;:.insteadOf=zz' ls-remote zz",
    "git config url.'ext::git tag v1;:'.insteadOf zz",
    "git ls-remote 'x:ext::git commit -qam x;:'",
  ])('el comando va en la clave (insteadOf, ext::): %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it.each([
    "git -c protocol.ext.allow=always ls-remote 'ext::git tag v1'",
    "git -c protocol.ext.allow=always fetch 'ext::git push origin v1'",
    "git -c protocol.ext.allow=always fetch 'ext::gh release create v1'",
    "git -c remote.origin.uploadpack='git tag v1;x' fetch origin",
  ])('un release en una clave de transporte pasa por la puerta de release: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it('claves inofensivas y lecturas siguen permitidas; commit con -c inofensivo sigue pidiendo lease', () => {
    for (const c of [
      'git -c color.ui=never log --grep commit',
      'git -c core.pager=cat log',
      'git -c user.name=x -c user.email=y log',
      'git -c remote.origin.uploadpack=x fetch origin',
      'git config user.name x',
      'git commit-graph write',
      'git verify-commit HEAD',
      'git verify-tag v1',
      'git maintenance run --task=commit-graph',
    ]) {
      expect(bash(c)).toEqual({ decision: 'allow' });
    }
    expect(denied(bash('git -c user.name=x -c user.email=y commit -m z'))).toBe(true);
  });

  it('subcomandos fuera de la lista pero sin mención siguen permitidos', () => {
    for (const c of ['git ls-files', 'git rev-parse HEAD', 'git for-each-ref', 'git frobnicate --x=1', 'git for-each-repo --config=r status']) {
      expect(bash(c)).toEqual({ decision: 'allow' });
    }
  });

  it('git grep con el texto, git difftool sin -x y fetch común siguen permitidos', () => {
    for (const c of [
      "git grep -n 'git commit' README.md",
      'git grep -n -e commit -- README.md',
      'git difftool -y',
      'git difftool --tool=vimdiff -y',
      'git fetch origin',
      'git clone u d',
      'git instaweb',
    ]) {
      expect(bash(c)).toEqual({ decision: 'allow' });
    }
  });

  it.each([
    'cd "$(git tag v1)"',
    'echo `gh release create v1`',
    "git -c core.pager='git tag v1' log",
    "git -c alias.x='tag v1' x",
    "git difftool -x 'git tag v1'",
    "git fetch --upload-pack='git push origin v1' origin",
    'echo "$(git push origin v1)"',
  ])('un release dentro de una sustitución o de un texto que git ejecuta pasa por la puerta: %s', (c) => {
    expect(denied(bash(c))).toBe(true);
  });

  it('la regla de texto es lineal con entrada patológica', () => {
    const t0 = Date.now();
    expect(mentionsCommitOrPush('git'.repeat(40_000))).toBe(false);
    expect(mentionsCommitOrPush('git '.repeat(40_000))).toBe(false);
    expect(mentionsCommitOrPush('git'.repeat(40_000), false)).toBe(false);
    bash(`FOO=1 true ${'git'.repeat(30_000)}`);
    bash(`FOO=1 true ${'git '.repeat(30_000)}`);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(mentionsCommitOrPush('git commit -m x')).toBe(true);
    expect(mentionsCommitOrPush('x\ngit push')).toBe(true);
  });

  it('git ci con un alias de la config del repo no se resuelve en el harness (límite documentado)', () => {
    expect(bash('git ci -m y')).toEqual({ decision: 'allow' });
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
