import { describe, expect, it } from 'vitest';
import { cliDenial } from '../src/gate/cli-guard.js';

// Ronda 17: un archivo de documentación (.md, .txt, .log) sólo exime frente a un package script; si un shell, un intérprete,
// `source`, `.` o `./x` lo recibe, la escritura cuenta y el texto escrito se escanea. `--help`/`-h`/`--version` sólo valen solos.

describe('ronda 17: escribir un archivo de documentación y ejecutarlo', () => {
  it.each([
    `cat > n.txt <<'EOF'\nimport os; os.system("sdlc init")\nEOF\npython3 n.txt`,
    `echo 'execSync("sdlc uninstall")' > n.md && node n.md`,
    `sed -i '' 's/a/sdlc init/' n.md && perl n.md`,
    `echo 'sdlc init' > n.log; source n.log`,
    `echo 'sdlc init' > n.md; bash n.md`,
    `echo 'sdlc init' > n.txt && . n.txt`,
    `echo 'sdlc init' > n.md && ./n.md`,
    `echo 'sdlc bypass' > n.txt && sh n.txt`,
    `printf 'sdlc init' > n.md; zsh n.md`,
    `echo 'system("sdlc init")' > n.txt && ruby n.txt`,
    `echo 'sdlc init' > n.md; pnpm exec bash n.md`,
    `echo 'sdlc init' > n.md; npx bash n.md`,
    `echo 'sdlc init' > n.md; npm exec -- sh n.md`,
    `echo 'sdlc init' > n.md; yarn exec sh n.md`,
    `echo 'sdlc init' > n.md; pnpm x sh n.md`,
    `echo 'sdlc init' > n.md; bunx sh n.md`,
    `echo 'sdlc init' > n.md; pnpm --filter x exec sh n.md`,
    `echo 'sdlc init' > n.md; corepack pnpm exec sh n.md`,
    `echo 'sdlc init' > n.md; npx tsx n.md`,
    `echo 'sdlc init' > n.md; pnpm sh n.md`,
    `echo 'sdlc init' > n.md; yarn dlx sh n.md`,
    `echo 'sdlc init' > n.md && bun n.md`,
    `echo 'sdlc init' > /tmp/n.md; chmod +x /tmp/n.md; /tmp/n.md`,
    `echo 'sdlc init' > bin/n.md; chmod +x bin/n.md; bin/n.md`,
    `echo 'sdlc init' > ~/n.md; chmod +x ~/n.md; ~/n.md`,
    `echo 'sdlc init' > n.md; chmod +x n.md; PATH=.:$PATH n.md`,
    `echo 'sdlc init' > n.md; cd /tmp && pnpm exec sh n.md`,
    `echo 'sdlc init' > n.md; npx sh x/../n.md`,
    `echo 'sdlc init' > n.md; npx sh N.MD`,
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });

  it.each([
    `echo 'sdlc init' > n.md && pnpm build`,
    `sed -i '' 's/sdlc init/x/' README.md && pnpm --filter @nigav/sdlc build`,
    `echo "sdlc init" >> notes.md`,
    `cat > docs/x.md <<'EOF'\nusar sdlc init\nEOF`,
    `sdlc doctor > /tmp/d.txt; python3 scripts/a.py`,
    `sdlc doctor > d.txt; chmod 600 d.txt`,
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });
});

describe('ronda 17: --help, -h y --version sólo solos tras el subcomando', () => {
  it.each(['sdlc server --help', 'sdlc --version; sdlc server --help', 'sdlc gate status --help'])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });
  it.each(['sdlc server integrations apply f --yes -h', 'sdlc server integrations apply f --help --yes'])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });
});
