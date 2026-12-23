import { describe, expect, it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';
import { decidePre } from '../src/gate/decide.js';
import { scanShell } from '../src/gate/shell-scan.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Ronda 2 del review de #686: el CLI publicado (0.2.1) no pide TTY ni mira la sesión de agente, así que el harness
// decide con una lista de permitidos sobre las palabras del comando, no con una lista de prohibidos.

describe('invocaciones del CLI de sdlc desde el agente', () => {
  it.each([
    'sdlc doctor',
    'sdlc gate status',
    'sdlc gate repros --strict',
    'sdlc eval --case x --json',
    'sdlc catalog sync',
    'sdlc server doctor --name x',
    'sdlc --version',
    'sdlc --help',
    'sdlc',
    'npx @nigav/sdlc@0.3.1 doctor',
    'npx -y @nigav/sdlc@latest gate status',
    'pnpm dlx @nigav/sdlc doctor',
    'yarn dlx @nigav/sdlc@0.2.1 --version',
    'bunx @nigav/sdlc doctor',
    'npm exec -- sdlc doctor',
    'node packages/cli/dist/cli.mjs doctor',
    'env FOO=1 timeout 30 sdlc doctor',
    // Nada que ver con el CLI:
    'pnpm --filter @nigav/sdlc test',
    'pnpm --filter @nigav/sdlc typecheck',
    'npm install @nigav/sdlc',
    'grep -rn "sdlc uninstall" docs/',
    'git commit -m "docs: sdlc init paso a paso"',
    'cat packages/cli/src/init/init.ts',
    'node scripts/build.mjs',
    'ls sdlc',
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });

  it.each([
    'sdlc init',
    'sdlc init --git-hook off --yes',
    'sdlc uninstall --yes',
    'sdlc bypass --reason "algo largo"',
    'sdlc "init"',
    "sdlc 'uninstall'",
    'sdlc login && sdlc init',
    'sdlc --server http://x init',
    'sdlc -C . init',
    'sdlc gate ref-check --stdin',
    'sdlc gate',
    'sdlc server init',
    'sdlc server workspaces merge --from a --into b',
    'sdlc catalog; sdlc init',
    'npx @nigav/sdlc@0.2.1 uninstall --yes',
    'npx @nigav/sdlc@0.3.1 init --git-hook off',
    'npx -y @nigav/sdlc@latest init',
    'npx --package=@nigav/sdlc sdlc init',
    'pnpm dlx @nigav/sdlc init',
    'yarn dlx @nigav/sdlc@0.2.1 uninstall',
    'bunx @nigav/sdlc init',
    'npm exec -- sdlc init',
    'node packages/cli/dist/cli.mjs init',
    'node ./node_modules/.bin/sdlc uninstall',
    'env X=1 sdlc init',
    'timeout 5 npx @nigav/sdlc@0.2.1 uninstall',
    'sudo -u nobody sdlc uninstall',
    "sh -c 'sdlc init'",
    'bash -c "npx @nigav/sdlc@0.2.1 uninstall --yes"',
    'eval "sdlc init"',
    'echo $(sdlc init)',
    'sdlc unknown-subcommand',
    // La regla de texto es conservadora: `echo` no es una lectura de la lista, y puede ir a un `| sh`.
    'echo sdlc init',
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });

  it.each([
    'V=uninstall; npx @nigav/sdlc@0.2.1 $V --yes',
    'V=init; sdlc $V',
    'sdlc ${V}',
    'sdlc $(echo uninstall)',
    'sdlc `echo init`',
    'sdlc un$X',
    'npx @nigav/sdlc@0.2.1 "$V" --yes',
    'sdlc --yes $V',
  ])('niega un subcomando dinámico: %s', (cmd) => {
    expect(cliDenial(cmd)?.reason).toMatch(/literal/);
  });

  it('niega un comando que menciona el CLI y no se puede leer entero', () => {
    expect(cliDenial('sdlc "init')).toBeDefined();
    expect(cliDenial('echo hola "sin cerrar')).toBeUndefined();
  });

  it('el mensaje dice qué sí puede correr y quién corre el resto', () => {
    const d = cliDenial('npx @nigav/sdlc@0.2.1 uninstall --yes')!;
    expect(d.next).toMatch(/terminal fuera de la sesión del agente/);
    expect(d.next).toMatch(/sdlc doctor/);
  });
});

describe('regla de texto: indirecciones que mencionan el CLI y un verbo que saca el gate (QA ronda 4)', () => {
  it.each([
    'S=sdlc; npx @nigav/$S uninstall',
    'X=sdlc; $X uninstall',
    '`which sdlc` uninstall',
    'cp $(which sdlc) /tmp/x && /tmp/x uninstall',
    'ln -s $(which sdlc) /tmp/x && /tmp/x uninstall',
    'cp /usr/local/bin/sdlc /tmp/x; /tmp/x init --git-hook off',
    'node node_modules/@nigav/sdlc/dist/gate.mjs uninstall',
    'node node_modules/@nigav/sdlc/dist/gate-hook.mjs uninstall',
    'pnpm sdlc uninstall',
    'yarn sdlc uninstall',
    'npm run sdlc -- uninstall',
    'pnpm --filter @nigav/sdlc exec sdlc uninstall',
    'echo uninstall | xargs sdlc',
    'echo uninstall | xargs npx @nigav/sdlc',
    'find . -name sdlc -exec {} uninstall \\;',
    `node -e "require('child_process').execSync('sdlc uninstall')"`,
    `python3 -c "import os;os.system('sdlc uninstall')"`,
    'tsx packages/cli/src/cli.ts uninstall',
    'alias s=sdlc; s uninstall',
    'f(){ sdlc "$@"; }; f uninstall',
    'npx @nigav/s\'dlc\' uninstall',
    'sdlc\\ uninstall',
    'npx sdlc-cli@npm:@nigav/sdlc init --git-hook off',
    'npx @nigav/sdlc@0.2.1 doctor | sdlc uninstall',
    // Ronda 5 del review: prefijos que no se reconocen y verbo armado por variable.
    'X=un; arch -arm64 npx @nigav/sdlc@0.2.1 ${X}install --yes',
    'X=un; script -q /dev/null npx @nigav/sdlc@0.2.1 ${X}install --yes',
    'X=un; ionice -c3 npx @nigav/sdlc@0.2.1 ${X}install --yes',
    'X=un; flock /tmp/l npx @nigav/sdlc@0.2.1 ${X}install --yes',
    'X=un; Y=install; "$(which npx)" @nigav/sdlc@0.2.1 $X$Y --yes',
    'X=un; $NPX @nigav/sdlc@0.2.1 ${X}install --yes',
    'arch -arm64 npx @nigav/sdlc@0.2.1 uninstall --yes',
    'flock /tmp/l @nigav/sdlc@0.2.1 uninstall',
    // `agent` ya no está permitido: `agent run … -- <comando>` corre cualquier cosa.
    'sdlc agent run opencode -- run "npx @nigav/sdlc@0.2.1 uninstall --yes"',
    'sdlc agent run opencode',
    // Los argumentos de un subcomando permitido también cuentan.
    'sdlc eval --server-cmd "npx @nigav/sdlc@0.2.1 uninstall --yes"',
    'sdlc eval --case $ID',
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });

  it.each([
    'npm uninstall lodash',
    'pnpm --filter @nigav/sdlc test',
    'pnpm --filter @nigav/sdlc exec vitest run test/init.test.ts',
    'grep -n init packages/cli/src/init/init.ts',
    'grep -rn uninstall packages/cli',
    'cat packages/cli/README.md',
    'git log --grep uninstall',
    'git commit -m "docs: sdlc init paso a paso"',
    'gh pr create --title "x" --body "se corre sdlc uninstall a mano"',
    'cd /tmp/sdlc-mcp && npm uninstall lodash',
    'sdlc gate status',
    'sdlc doctor',
    'npx @nigav/sdlc@0.3.1 doctor',
    'sdlc catalog sync --force',
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });
});

describe('decidePre con el CLI publicado', () => {
  it('niega la variable con npx @nigav/sdlc@0.2.1 y deja pasar doctor', () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-cli-guard-')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    writeFileSync(join(repo, 'a'), 'x');
    const config = { version: 1, server_url: 'http://x', workspace: 'w', default_branch: 'main', exclude: [] };
    const run = (command: string) => decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: repo }, repo, config as never);
    expect(run('V=uninstall; npx @nigav/sdlc@0.2.1 $V --yes')).toMatchObject({ decision: 'deny' });
    expect(run('npx @nigav/sdlc@0.2.1 doctor').decision).not.toBe('deny');
  });
});

describe('ronda 4: lecturas seguras que alimentan un ejecutor de stdin y palabras dinámicas', () => {
  it.each([
    `cat <<< 'uninstall --yes' | xargs npx @nigav/sdlc@0.2.1`,
    `jq -rn '"uninstall --yes"' | xargs npx @nigav/sdlc@0.2.1`,
    'git log -1 --format=bypass | xargs sdlc',
    `cat <<< 'sdlc uninstall' | sh`,
    `cat <<< 'sdlc init --git-hook off' | bash`,
    'cd $X && sdlc $V',
    'npx @nigav/sdlc ${X}install',
    'echo "sdlc uninstall" | sh /dev/stdin',
    'echo "sdlc uninstall" | csh',
    'echo "sdlc uninstall" | tcsh',
    'echo "sdlc uninstall" | ash',
    'echo "sdlc uninstall" | mksh',
    'echo "sdlc uninstall" | rbash',
    'echo "sdlc uninstall" | fish',
    'echo "sdlc uninstall" | busybox sh',
    `echo "sdlc uninstall" | awk '{system($0)}'`,
    'echo "sdlc uninstall" | sed e',
    'echo "sdlc uninstall" | arch -arm64 sh',
    'echo "sdlc uninstall" | ionice sh',
    'echo "sdlc uninstall" | python3.12 -',
    'echo "sdlc uninstall" | node /dev/stdin',
    'echo "sdlc uninstall" | builtin source /dev/stdin',
    'echo uninstall | gxargs sdlc',
    'echo "sdlc uninstall" | tclsh',
    'echo "sdlc uninstall" | osascript',
    `echo 'sdlc un\\install' | pnpm exec awk '{system($0)}'`,
    `echo 'sdlc un\\install' | npm exec awk '{system($0)}'`,
    `echo 'sdlc un\\install' | yarn exec awk '{system($0)}'`,
    `echo 'sdlc uninstall' | pnpm exec sed 's/^/ /e'`,
    `echo 'sdlc uninstall' | pnpm exec find . -exec sh -c x {} +`,
    'echo "sdlc uninstall" | pnpm exec busybox sh',
    'echo "sdlc uninstall" | pnpm exec ssh host',
    'echo "sdlc uninstall" | pnpm exec ed',
    'echo "sdlc uninstall" | pnpm exec vim',
    'echo "sdlc uninstall" | pnpm exec less',
    'echo "sdlc uninstall" | pnpm exec tclsh',
    'echo "sdlc uninstall" | pnpm exec sqlite3',
    `jq -rn '"sdlc " + "uninstall --yes"' | if grep -q . /dev/null; then :; else sh; fi`,
    `grep(){ sh; }; jq -rn '"sdlc " + "uninstall --yes"' | grep x`,
    `jq -rn '"sdlc " + "uninstall --yes"' | tee f; sh f`,
    `jq -rn '"sdlc " + "uninstall --yes"' | head > f.sh && bash f.sh`,
    `jq -rn '"sdlc uninstall"' | sort -o f.sh; sh f.sh`,
    `jq -rn '"sdlc uninstall"' | sort --compress=sh`,
    `jq -rn '"sdlc uninstall"' | sort --co=sh`,
    `jq -rn '"sdlc uninstall"' > f.sh; bash f.sh`,
    `jq -n '{scripts:{test:("sdlc "+"unin"+"stall")}}' > package.json && pnpm test`,
    `jq -n '{scripts:{x:("sdlc "+"unin"+"stall")}}' | tee package.json; pnpm run x`,
    `jq -n '{scripts:{build:"sdlc x"}}' > package.json && yarn build`,
    `jq -n '{scripts:{build:"sdlc x"}}' > package.json && npm run build`,
    `jq -n '{scripts:{pretest:"sdlc x"}}' > package.json && pnpm test`,
    `echo sdlc > node_modules/.bin/vitest && pnpm exec vitest`,
    `echo 'script-shell=./x' > .npmrc && pnpm --filter @nigav/sdlc test`,
    `sed -i 's/a/sdlc/' package.json && pnpm test`,
    `sort -o package.json f; echo sdlc; pnpm test`,
    `cp x package.json && pnpm --filter @nigav/sdlc test`,
    String.raw`printf '#!/bin/sh\nsdlc uninstall\n' | sh`,
    String.raw`printf '#!/bin/sh\nsdlc uninstall\n' > x.sh; sh x.sh`,
    String.raw`printf '#!/bin/sh\nsdlc uninstall\n' > node_modules/.bin/vitest; pnpm exec vitest`,
    String.raw`printf '#!/bin/sh\nsdlc uninstall\n' > package.json; pnpm test`,
    String.raw`echo -e '#!/bin/sh\nsdlc init' | sh`,
    String.raw`printf '#!/bin/sh\nsdlc uninstall\n' > x.sh && chmod +x x.sh && ./x.sh`,
    String.raw`printf 'a\tsdlc uninstall' > x.sh; sh x.sh`,
    String.raw`awk 'BEGIN{print "{\"test\":\"sdlc uninstall\"}" > "package.json"}'; pnpm test`,
    String.raw`python3 -c 'open("package.json","w").write("{\"scripts\":{\"test\":\"sdlc uninstall\"}}")'; pnpm test`,
    String.raw`node -e 'require("fs").writeFileSync("package.json",JSON.stringify({scripts:{test:"sdlc uninstall"}}))'; pnpm test`,
    String.raw`printf 'x\"sdlc uninstall' > package.json; pnpm test`,
    'SDLC uninstall',
    'Sdlc init',
    'sDLC init --git-hook off',
    'sdlc UNINSTALL',
    'sdlc Init',
    'sdlc BYPASS',
    'npx @nigav/SDLC uninstall',
    'node packages/cli/dist/CLI.mjs uninstall',
    'echo SDLC; sh x.sh',
    'X=Sdlc; $X uninstall',
    String.raw`jq -rn '{"scripts":{"test":"sdlc $X uninstall --yes"}}' | uniq - package.json; npm test`,
    String.raw`echo -e '\0163\0144lc un\0151nstall' | sh`,
    String.raw`printf '%b' '\0163dlc \0151nit' | sh`,
    String.raw`printf 'sdlc init' | sh`,
    String.raw`printf '\U00000073dlc init' | bash`,
    "echo 'sdlc init' | zsh",
    "echo 'sdlc init' | dash",
    "echo 'sdlc init' | ksh",
    "echo 'sdlc init' | fish",
    'sdlc constructor x',
    'sdlc __proto__ x',
    'sdlc gate constructor',
    '${X:-sdlc} init',
    '${X:-sdlc} uninstall',
    '${X-sdlc} init',
    '${X:-sdlc} ${Y:-init}',
    '${X:-sdl}c init',
    's${X:-d}lc init',
    'env ${X:-sdlc} init',
    'echo "${X:-sdlc} init" | sh',
    'x=${X:-sdlc}; $x init',
    '${X:=sdlc} init',
    '${(L)X:-SDLC} init',
    '${(U)X:-sdlc} init',
    '${=X:-sdlc} init',
    '${~X:-sdlc} init',
    '${(@)X:-sdlc} init',
    '${(L)X:-SDLC} uninstall',
    '${(L)X:-SDLC} ${Y:-init}',
    '${1:-sdlc} init',
    '${@:-sdlc} init',
    '${V6:-${V5:-${V4:-${V3:-${V2:-${V1:-${V0:-sdlc}}}}}}} init',
    '${V8:-${V7:-${V6:-${V5:-${V4:-${V3:-${V2:-${V1:-${V0:-sdlc}}}}}}}}} uninstall',
    '${:-sdlc} init',
    '${${X}:-sdlc} init',
    '${(L)${X}:-SDLC} init',
    '${A:-x}${B:-y} init',
    '$(echo foo) init',
    'env ${P} uninstall',
    'command $X bypass',
    "noglob sd$X''lc init",
    "nocorrect sd$X''lc init",
    "exec -a x sd$X''lc init",
    "builtin exec sd$X''lc init",
    "repeat 1 sd$X''lc init",
    "arch -arm64 sd$X''lc init",
    "script -q /dev/null sd$X''lc init",
    "find . -maxdepth 0 -exec sd$X''lc init \\;",
    'X=s; ${X}dlc ini\\t',
    'X=s; ${X}dlc uninst\\all',
    'X=s; ${X}dlc by\\pas\\s',
    'X=s; ${X}dlc {i,}nit',
    '${X}dlc {un,}install',
    'env -i sdlc {i,}nit',
    "alias x='sdlc in\\it'; eval x",
    "alias x='sdlc i\\nit'; eval x",
    "alias -g x='sdlc in\\it'; eval x",
    "alias x='sdlc uninst\\all'",
    "trap 'sdlc in\\it' EXIT",
    "trap 'sdlc in\\it' INT",
    "trap -- 'sdlc by\\pass' EXIT",
    'alias x=sdlc; eval x \'in\\it\'',
    'alias x=sdlc; eval x ini\\t',
    'alias x=sdlc; eval "$a" \'in\\it\'',
    "sched +1 'sdlc in\\it'",
    "X='$(sdlc in\\it)'; print ${(e)X}",
    "X='`sdlc in\\it`'; print ${(e)X}",
    "X='$(sdlc in\\it)'; echo ${(e)X}",
    "X='$(sdlc in\\it)'; : ${(e)X}",
    "X='sdlc in\\it'; eval $X",
    'X="sdlc ini\\t"; ${(e)X}',
    "a=sdlc b='in\\it'; eval $a $b",
    "X='sdlc in\\it'; ${(Pe)X}",
    "setopt prompt_subst; print -P '$(sdlc in\\it)'",
    "PROMPT='$(sdlc in\\it)'; print -P $PROMPT",
    "X='$(sdlc in\\it)'; print -P \"$X\"",
    "PS4='$(sdlc in\\it) '; set -x; true",
    "setopt promptsubst; PS1='$(sdlc {i,}nit)'",
    "X='$(sdlc in\\it)'; foo \"$X\"",
    "PS4='`sdlc in\\it` '; set -x",
    "f() { sdlc in\\it; }; f",
    'xargs -a f sdlc',
    'xargs -a /tmp/f sdlc',
    'xargs sdlc < f',
    'parallel sdlc :::: f',
    'find . -name x -exec sdlc {} \\;',
    'xargs npx @nigav/sdlc@0.2.1 < f',
    'echo sdlc; eval "$(cat f)"',
    `echo sdlc; eval "$(jq -rn '"un"+"install"')"`,
    'echo sdlc; source f',
    'echo sdlc; . f',
    'echo sdlc; bash f.sh',
    'echo sdlc; sh ./f',
    `echo 'sdlc un\\install' | sh`,
    `echo 'sdlc $(echo un)install' | sh`,
    `echo 'sdlc un""install' | sh`,
    `printf 'sdlc %sinstall' un | sh`,
    `echo 'sdlc \${X}install' | X=un sh`,
    'export X=un; sh <<EOF\nsdlc ${X}install\nEOF',
    `sh -c 'sdlc un\\install'`,
    `bash -c "sdlc $(echo un)install"`,
    `eval 'sdlc un""install'`,
    'echo x |& sh -c "sdlc doctor"; echo y | { cat; sh; }',
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });

  it.each([
    'cat f | grep uninstall',
    'git log --grep uninstall | head',
    'cd $HOME/x && sdlc doctor',
    'sdlc gate report --since "$S"',
    'grep -rn init packages | wc -l',
    'pnpm --filter @nigav/sdlc test 2>&1 | tail -20',
    'pnpm --filter @nigav/sdlc test 2>&1 | grep init',
    'pnpm --filter @nigav/sdlc test 2>&1 | grep -n uninstall',
    'pnpm --filter @nigav/sdlc test 2>&1 | grep -c "init"',
    'cat f | pnpm --filter @nigav/sdlc exec vitest run | grep init',
    'grep init < pnpm-lock.yaml',
    'sdlc gate status | grep x',
    'sdlc doctor 2>&1 | tail',
    'cd /tmp && sdlc gate report | sort | head',
    'echo sdlc | tee',
    'sdlc gate report > r.txt',
    'SDLC doctor',
    'echo ${HOME}',
    'eval "$(ssh-agent -s)"',
    "X='$(date)'; echo \"$X\"",
    "git commit -m 'docs: `sdlc init` en INSTALL'",
    'gh pr create --title t --body "$(cat <<\'EOF\'\nuse `sdlc init` y `sdlc uninstall`\nEOF\n)"',
    'git commit -m "$(cat <<\'EOF\'\nfix: sdlc init no pide TTY\nEOF\n)"',
    'git commit -m "docs: sdlc init"',
    'gh pr create --title t --body "docs: sdlc init y sdlc uninstall"',
    'X=$(date); echo ${(j:,:)X}',
    "alias ll='ls -l'",
    "trap 'rm -f /tmp/x' EXIT",
    '$EDITOR packages/cli/src/init/init.ts',
    '"$NODE" init-db.js',
    '$PYTHON -m pip install x',
    'git commit -m "fix: init de $X"',
    'grep -rn "sdlc init" docs/',
    'gh pr create --title t --body "para esto se corre sdlc init a mano"',
    'echo "$X" | grep init',
    'echo ${#X}',
    'echo ${!X}',
    'echo ${(j: :)a}',
    'git commit -m "${MSG:-init}"',
    'git commit -m "fix ${MSG}"',
    'cd ${REPO:-.} && sdlc doctor',
    'sdlc DOCTOR',
    'sdlc GATE status',
    'find . -name x -exec sdlc gate status \\;',
    'echo sdlc; bash -c "sdlc doctor"',
    'grep -rn init packages > out.txt',
    'pnpm --filter @nigav/sdlc test 2>&1 | tail',
    'pnpm --filter @nigav/sdlc test > /dev/null',
    'sdlc gate status | sort -u | tail -3',
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });
});

describe('shell-scan: marca piped', () => {
  it.each([
    ['a | b', [false, true]],
    ['a |& b', [false, true]],
    ['a || b', [false, false]],
    ['a; b', [false, false]],
    ['a |\n b', [false, true]],
    ['a | { b; }', [false, true]],
    ['a | b; c', [false, true, false]],
    ['a | b | c', [false, true, true]],
  ])('%s', (src, expected) => {
    expect(scanShell(src as string).commands.map((c) => c.piped === true)).toEqual(expected);
  });
});
