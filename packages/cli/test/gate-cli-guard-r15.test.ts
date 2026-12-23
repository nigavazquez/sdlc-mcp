import { describe, expect, it } from 'vitest';
import { cliDenial, couldBeVerb } from '../src/gate/cli-guard.js';

// Ronda 15 del review de #686: falsos positivos medidos contra 5351 comandos Bash reales (transcripts). "sdlc" y una palabra
// dinámica sólo cuentan como CLI en posición de comando, y lo que las sigue cuenta como verbo si podría ser EXACTAMENTE uno.

describe('ronda 15: comandos reales que no nombran el CLI se permiten', () => {
  it.each([
    'gh issue close $N --comment "Hecha (PR #645)"',
    'for i in 580 581; do gh issue close ${i} -c "Mergeado en PR #580 (21d54c3)."; done',
    `F=src/a.test.ts; npx vitest run "$F" -t 'x (y)'`,
    'psql "$DATABASE_URL" -c "select count(*) from t"',
    `docker exec nigav-postgres-1 psql -U sdlc -d sdlc -At -c "select count(*) from flows where x ~ '*'"`,
    'docker compose -f infra/compose.yml exec -T postgres psql -U sdlc -d sdlc -c "$1"',
    'ls ~/.sdlc/backups/nigav | tail -3',
    'cat ~/.sdlc/servers/nigav/state.json | jq .',
    'pnpm build && node dist/cli.mjs --version',
    'git diff origin/main...origin/${B} -- apps/server/src :!*test*',
    'gh pr checks -R nigavazquez/${r} $( [ $r = nigav ] && echo 60 || echo 1 )',
    'cat packages/cli/src/cli.ts | sed -n 1,60p',
    'v=$(npm view @nigav/sdlc version 2>/dev/null); echo "npm: $v"',
    'npm view @nigav/sdlc versions --json | tail -4',
    'git commit -m "feat(cli): sdlc server doctor (C6, #81)"',
    '[ ${r##* } = success ] && echo ok',
    `python3 - <<'EOF'\np='README.md'; s=open(p).read()\ns=s.replace("Falta: \`sdlc server init\` en cada repo","x")\nEOF`,
  ])('permite: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeUndefined();
  });

  it.each([
    'sdlc init',
    'sdlc uninstall',
    'sdlc bypass',
    'sdlc init --git-hook off',
    'psql -U sdlc -d sdlc -c x; sdlc init',
    '$X init',
    '$X $Y uninstall',
    'gh issue close $N; sdlc i?it',
    'sd[l]c i[n]it',
    'sdlc $(printf in)it',
    'sdlc (i)nit',
    'sdlc un$(echo)install',
    `python3 -c "import os;os.system('sdlc uninstall')"`,
    `cat <<'EOF' | sh\nsdlc init\nEOF`,
    'echo sdlc uninstall > r.sh && sh r.sh',
    'npx @nigav/sdlc init',
    'pnpm dlx @nigav/sdlc uninstall',
    'xargs sdlc init',
    'find . -exec sdlc init ;',
  ])('niega: %s', (cmd) => {
    expect(cliDenial(cmd)).toBeDefined();
  });
});

describe('ronda 15: una palabra que no se resuelve cuenta si podría ser exactamente un verbo', () => {
  it.each(['i?it', 'in[a-z]t', '(i)nit', '(#i)INIT', '$(printf un)install', '*', 'un*', '{i,u}nit', '--git-*', '${X}nit', '@(init|x)'])(
    'puede ser un verbo: %s',
    (w) => expect(couldBeVerb(w)).toBe(true),
  );
  it.each(['count(*)', '(PR #645)', 'select count(*) from t', '*.ts', '$HOME/*', 'init.ts', '(a|b)', '${X}.md', '?.json', 'x*y', '(startsWith|slice)'])(
    'no puede ser un verbo: %s',
    (w) => expect(couldBeVerb(w)).toBe(false),
  );
});
