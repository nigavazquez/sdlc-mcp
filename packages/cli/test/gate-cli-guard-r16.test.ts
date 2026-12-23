import { describe, expect, it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';

// Ronda 16 del QA de #686: una variable usada como comando no es el CLI por tener argumentos; el texto que sólo se escribe a un
// archivo o se imprime no se niega; `--version` y `--help` no son verbos protegidos.

describe('ronda 16: una variable en posición de comando no es el CLI', () => {
  it.each([
    'ADB=$HOME/a; $ADB devices',
    'G=$PWD/gradlew; $G build',
    'BIN=$(which node); $BIN script.js',
    'KC=$(command -v kubectl); $KC get pods',
    'PY=$HOME/.venv/bin/python; $PY -m pytest',
    '$(which docker) ps',
    'DC="docker compose -f $F"; $DC up -d',
    'cd "$ROOT" && $RUN test',
    'npm_bin=$(npm bin); $npm_bin/vitest run',
    '$HOME/bin/tool deploy',
    '"$X" build',
    '${CLI} run',
    'TF=$(which terraform); $TF init',
    'ADB=$HOME/a; $ADB wait-for-device; $ADB devices -l; $ADB shell getprop x',
    `node -e 'const r=require("./a.json"); eval("1"); r.forEach(p=>console.log(\`\${p.a} | \${p.b}\`))'`,
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });

  it.each(['$X init', '$X $Y uninstall', '${a}dlc init', 'S=$(which sdlc); $S init', '$(which sdlc) bypass', 'noglob ${X}dlc init'])(
    'niega con el verbo escrito: %s',
    (cmd) => {
      expect(cliDenial(cmd)).toBeDefined();
    },
  );
});

describe('ronda 16: texto que sólo se escribe o se imprime', () => {
  it.each([
    "sed -i '' 's/sdlc init/sdlc init --yes/' README.md",
    `cat > docs/x.md <<'EOF'\nCorré sdlc init para instalar.\nEOF`,
    'echo "sdlc init" >> notes.md',
    `printf 'sdlc init\\n' | tee notes.txt`,
    `gh pr comment 5 --body-file - <<'EOF'\nProbé sdlc init en un repo limpio\nEOF`,
    "sed -i '' 's/foo/bar/' README.md && pnpm --filter @nigav/sdlc build",
    'sdlc --version; sdlc server --help',
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });

  it.each([
    `cat > a.sh <<'EOF'\nsdlc init\nEOF\nbash a.sh`,
    'echo "sdlc init" | sh',
    `bash <<'EOF'\nsdlc init\nEOF`,
    `sh -c 'sdlc init'`,
    'eval "sdlc init"',
    `echo "sdlc uninstall" | python3.12 -`,
    'sdlc init --help',
    's"d"lc ini\\t',
    '{sdlc,init}',
    "$'sdlc' init",
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });
});
