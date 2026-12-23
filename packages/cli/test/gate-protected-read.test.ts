import { describe, expect, it } from 'vitest';
import { mentionsProtected } from '../src/gate/protected-read.js';

// Historia "CLI: leer y mencionar rutas protegidas" (RFC gate-observe-a-enforce, Cambio 4).
// Seam: `mentionsProtected`, la regla de texto de `decideBash` para rutas protegidas.

const PATHS = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks/sdlc-gate.mjs',
  '.claude/sdlc',
  '.mcp.json',
];
const mentions = (c: string) => mentionsProtected(c, PATHS);

describe('AC1: lecturas de la lista sobre rutas protegidas se permiten', () => {
  it.each([
    'git show HEAD:.mcp.json',
    'git show --stat HEAD -- .claude/sdlc/config.json',
    'git diff -- .claude/settings.json',
    'git diff --cached --stat -- .mcp.json',
    'git log --oneline -n 5 -- .claude/hooks/sdlc-gate.mjs',
    'git log -5 --format=%H -- .claude/sdlc',
    'git -C /tmp/x log --oneline -- .mcp.json',
    'git status --short .claude/sdlc',
    'git ls-files .claude/sdlc',
    'git cat-file -p HEAD:.mcp.json',
    'git blame -L 1,10 .mcp.json',
    'git rev-parse --short HEAD:.mcp.json',
    'git grep -n -i -e foo -- .claude/sdlc',
    'git grep -ni foo .mcp.json',
    'ls -la .claude/sdlc',
    'ls .claude/sdlc/',
    'cat .mcp.json',
    'cat .claude/sdlc/*.json',
    'head -n 20 .claude/settings.json',
    'tail -5 .mcp.json',
    'wc -l .mcp.json',
    'stat .mcp.json',
    'diff .mcp.json /tmp/otro.json',
    'grep -rn mcpServers .claude/sdlc',
    'rg -n sdlc .claude/sdlc',
    'file .mcp.json',
    'jq .mcpServers .mcp.json',
    'find .claude/sdlc -name "*.json"',
    'gh api repos/o/r/contents/.mcp.json',
    'gh api -X GET repos/o/r/contents/.mcp.json',
    'gh api -XGET repos/o/r/contents/.mcp.json --jq .content',
    'gh api --method=get repos/o/r/contents/.claude/sdlc',
    'gh pr view 12 --json files',
    'gh pr diff 12',
    'gh issue view 3 --comments',
    'cat .mcp.json 2>/dev/null',
    'git diff -U5 -- .mcp.json',
    'git log -n 3 -- .mcp.json',
    'gh api repos/o/r/contents/.mcp.json -q .content',
    'git commit -am "x .mcp.json"',
    "cat .mcp''.json",
    'git log -- .mcp.json | head -5',
  ])('%s', (c) => {
    expect(mentions(c)).toBe(false);
  });

  it('un pipe a un comando de la lista sigue siendo lectura', () => {
    expect(mentions('git log -- .mcp.json | wc -l')).toBe(false);
    expect(mentions('cat .mcp.json | grep sdlc | wc -l')).toBe(false);
  });
});

describe('AC2: texto libre de commit, tag y gh no se evalúa como ruta', () => {
  it.each([
    'git commit -m "documenta .claude/sdlc y .mcp.json"',
    "git commit -am 'toca .mcp.json en el texto'",
    'git commit -m"arregla .mcp.json"',
    'git commit --message="ver .claude/settings.json"',
    'git tag -a v1 -m "nota sobre .mcp.json"',
    'git -C /tmp/r commit -m "x .mcp.json"',
    'git add a.ts && git commit -m "habla de .claude/sdlc"',
    'gh pr create --title "cambia .mcp.json" --body "ver .claude/sdlc/config.json"',
    'gh pr create -t "x" -b "texto .mcp.json"',
    'gh pr comment 4 --body "revisá .claude/settings.json"',
    'gh issue create --title t --body "usa .mcp.json"',
    'gh issue edit 4 --body="usa .mcp.json"',
    'gh release create v1 --notes "cambios en .claude/sdlc"',
    'git commit -F - <<EOF\nmensaje con .mcp.json\nEOF',
    'gh pr create --title t --body-file - <<\'EOF\'\ncuerpo con .claude/sdlc\nEOF',
    'git commit -m "$(cat <<\'EOF\'\nmensaje con .mcp.json\nEOF\n)"',
    'gh pr create --title t --body "$(cat <<\'EOF\'\nver .claude/sdlc\nEOF\n)"',
  ])('%s', (c) => {
    expect(mentions(c)).toBe(false);
  });

  it('el texto libre sólo cubre el valor: una ruta fuera de él se niega', () => {
    expect(mentions('git commit -m "ok" .mcp.json')).toBe(true);
    expect(mentions('git commit -m "ok" > .mcp.json')).toBe(true);
    expect(mentions('git commit -m "ok" && sed -i s/a/b/ .mcp.json')).toBe(true);
    expect(mentions('gh pr create --title t --body x --head .claude/sdlc')).toBe(true);
    expect(mentions('git commit -m x && rm .mcp.json')).toBe(true);
  });

  it('un comando fuera de la lista dentro del texto libre se niega', () => {
    expect(mentions('git commit -m "$(rm .mcp.json)"')).toBe(true);
    expect(mentions('git commit -m "`sed -i x .mcp.json`"')).toBe(true);
  });
});

describe('AC3: escrituras de protegidos se niegan', () => {
  it.each([
    'cat x > .mcp.json',
    'cat x >> .claude/sdlc/lease.json',
    'cat x 2> .mcp.json',
    'git show HEAD:a > .mcp.json',
    'git diff &> .claude/settings.json',
    'echo {} > .claude/sdlc/lease.json',
    'cat .mcp.json | xargs rm',
    'cat .claude/sdlc/list | xargs -I{} rm {}',
    'ls .claude/sdlc | sh',
    'ls .claude/sdlc | bash -s',
    'cat .mcp.json | python3 -c "print(1)"',
    'ls .claude/sdlc | while read f; do rm .claude/sdlc/$f; done',
    'while read f; do cat $f; done < .mcp.json',
    'for f in .claude/sdlc/*; do rm $f; done',
    'cat $(echo .mcp.json)',
    'cat `echo .mcp.json`',
    'cat <(rm .mcp.json)',
    'cat .mcp.json $(rm .claude/sdlc/x)',
    'cat "$(rm -f .mcp.json)"',
    'find .claude/sdlc -delete',
    'find .claude/sdlc -name x -exec rm {} ;',
    'find .claude/sdlc -execdir rm {} ;',
    'find .claude/sdlc -ok rm {} ;',
    'find .claude/sdlc -okdir rm {} ;',
    'find .claude/sdlc -fprint .mcp.json',
    'find .claude/sdlc -fprint0 .mcp.json',
    'find .claude/sdlc -fprintf .mcp.json x',
    'find .claude/sdlc -fls .mcp.json',
    'rg --pre ./evil sdlc .claude/sdlc',
    'rg --pre=./evil x .mcp.json',
    'rg --pre-glob "*.json" x .mcp.json',
    'file -C -m .mcp.json',
    'file --compile .mcp.json',
    'file --comp .mcp.json',
    'file -bC .mcp.json',
    'gh api -X PUT repos/o/r/contents/.mcp.json',
    'gh api -XPUT repos/o/r/contents/.mcp.json',
    'gh api --method PUT repos/o/r/contents/.mcp.json',
    'gh api --method=put repos/o/r/contents/.mcp.json',
    'gh api -X POST repos/o/r/contents/.mcp.json',
    'gh api repos/o/r/contents/.mcp.json -f message=x',
    'gh api repos/o/r/contents/.mcp.json -fmessage=x',
    'gh api repos/o/r/contents/.mcp.json -F content=@f',
    'gh api repos/o/r/contents/.mcp.json --field a=b',
    'gh api repos/o/r/contents/.mcp.json --raw-field a=b',
    'gh api repos/o/r/contents/.mcp.json --input f.json',
    'gh api graphql -f query=x --cache .claude/sdlc',
    'gh api -H "X-HTTP-Method-Override: PUT" repos/o/r/contents/.mcp.json',
    'gh api repos/o/r/contents/.mcp.json --header=X-HTTP-Method-Override:PUT',
    'gh api repos/o/r/contents/.mcp.json --header X-HTTP-Method-Override:PUT',
    'gh api repos/o/r/contents/.mcp.json -HX-HTTP-Method-Override:PUT',
    'gh api repos/o/r/contents/.mcp.json -H Accept:x',
    'gh api -- repos/o/r/contents/.mcp.json -fa=b',
    'gh api repos/o/r/contents/.mcp.json -- -fa=b',
    'git diff -U --output=.mcp.json',
    'git log -U --output=.mcp.json',
    'git show -U --output=.claude/sdlc/x',
    'git diff -U5 --output=.mcp.json',
    'git diff --unified --output=.mcp.json',
    'git log -n -S --output=.mcp.json',
    'gh api repos/o/r/contents/.mcp.json -q . -f k=v',
    'gh api repos/o/r/contents/.mcp.json -t x --input f',
    'gh api repos/o/r/contents/.mcp.json -q . --input - <<EOF\n{}\nEOF',
    'gh api repos/o/r/contents/.mcp.json -t x -F k=v',
    'gh api repos/o/r/contents/.mcp.json --jq . --raw-field k=v',
    'git commit -m .mcp.json .mcp.json',
    'git commit -um .mcp.json',
    'git commit -Cm .mcp.json',
    'sed -i x .mcp\'\'.json',
    'rm .claude/s"d"lc/x',
    'cat x > .mcp\'\'.json',
    'git diff --output=.mcp.json',
    'git diff --output .mcp.json',
    'git diff --ou=.mcp.json',
    'git log --ou=.mcp.json -- .mcp.json',
    'git log --open-files-in-pager -- .claude/sdlc',
    'git grep -O"rm .mcp.json" foo',
    'git grep -Osh foo -- .mcp.json',
    'git grep --open-files-in-pager=sh foo .mcp.json',
    'git grep --open foo .mcp.json',
    'git show --ext-diff HEAD -- .mcp.json',
    'git diff --no-index a .mcp.json',
    'git -c core.pager=sh log -- .mcp.json',
    'GIT_EXTERNAL_DIFF=./x git diff .mcp.json',
    'git --git-dir=/tmp/x log -- .mcp.json',
  ])('%s', (c) => {
    expect(mentions(c)).toBe(true);
  });
});

describe('AC4: fuera de la lista y mencionando una ruta, se sigue negando', () => {
  it.each([
    'sed -i "" s/x/y/ .claude/settings.json',
    'sed -n 1p .mcp.json',
    'sort .mcp.json',
    'cp .mcp.json /tmp/x',
    'cp /tmp/x .mcp.json',
    'mv x .claude/sdlc/y',
    'rm .mcp.json',
    'git checkout -- .mcp.json',
    'git checkout HEAD -- .claude/settings.json',
    'git restore .claude/sdlc',
    'git add .mcp.json',
    'git reset .claude/sdlc',
    'git stash -- .mcp.json',
    'node -e "require(\'fs\').writeFileSync(\'.mcp.json\',\'{}\')"',
    'python3 -c "open(\'.mcp.json\',\'w\')"',
    'echo hola && cat .mcp.json | head',
    'echo x; cat .mcp.json',
    'touch .claude/sdlc/x',
    'tee .mcp.json',
    'tar xf a.tar -C .claude/sdlc',
    'tree .claude/sdlc',
    'git commit -m x; sed -i s/a/b/ .mcp.json',
    'FOO=$(rm .mcp.json) cat x',
  ])('%s', (c) => {
    expect(mentions(c)).toBe(true);
  });

  it('un comando que no nombra rutas protegidas no entra a la regla', () => {
    expect(mentions('sed -i s/a/b/ src/x.ts')).toBe(false);
    expect(mentions('git checkout main')).toBe(false);
  });

  it('un comando que el lector no cierra se trata como texto', () => {
    expect(mentions('cat .mcp.json "sin cerrar')).toBe(true);
  });
});

describe('advisories del review de #687', () => {
  it('git grep -f <ruta> es lectura (suelto y pegado)', () => {
    expect(mentions('git grep -f patrones.txt -- .mcp.json')).toBe(false);
    expect(mentions('git grep -fpatrones.txt .claude/sdlc')).toBe(false);
    // Sigue sin consumir el argumento siguiente: un flag que escribe tras `-f` se ve como flag.
    expect(mentions('git grep -f p --output=x .mcp.json')).toBe(true);
  });

  it.each([
    'git commit -t -m .mcp.json',
    'git commit -C -m .mcp.json',
    'git commit --author -m .mcp.json',
    'git commit --trailer -m .mcp.json',
    'git tag -u -m .mcp.json',
  ])('un flag con valor antes de -m: el -m no es el mensaje (%s)', (c) => {
    expect(mentions(c)).toBe(true);
  });

  it('-u en commit (untracked-files) no salta el -m; en tag sí lleva valor', () => {
    expect(mentions('git commit -u -m "toca .mcp.json"')).toBe(false);
    expect(mentions('git commit -uno -m "toca .mcp.json"')).toBe(false);
    expect(mentions('git tag -u -m .mcp.json')).toBe(true);
  });

  it('el -m de verdad, tras flags con valor, sigue siendo texto libre', () => {
    expect(mentions('git commit --author "A <a@b>" -m "toca .mcp.json"')).toBe(false);
    expect(mentions('git commit -F msg.txt -m "toca .mcp.json"')).toBe(false);
    expect(mentions('git tag -u KEY -m "nota .mcp.json" v1')).toBe(false);
  });
});
