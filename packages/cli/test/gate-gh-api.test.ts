import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre } from '../src/gate/decide.js';
import { ghApiWrite } from '../src/gate/gh-api.js';

// Historia 10 (RFC gate-observe-a-enforce, Cambio 9): `gh api -X PUT .../contents` escribe en el remoto sin pasar por git.
describe('gh api que escribe contenido o refs', () => {
  it.each([
    'gh api -X PUT repos/o/r/contents/README.md -f message=x -f content=eA==',
    'gh api --method PUT repos/o/r/contents/README.md -f message=x',
    'gh api --method=PUT repos/o/r/contents/README.md -f message=x',
    'gh api -XPUT repos/o/r/contents/README.md -f message=x',
    'gh api -X put repos/o/r/contents/README.md',
    'gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=abc',
    'gh api -X POST repos/o/r/git/refs -f ref=refs/heads/x -f sha=abc',
    'gh api -X DELETE repos/o/r/git/refs/heads/main',
    'gh api repos/o/r/contents/README.md -f message=x -f content=eA==', // los campos hacen un POST implícito
    'gh api repos/o/r/git/refs --input body.json',
    'gh api repos/o/r/merges -f base=main -f head=x',
    'gh --repo o/r api -X PUT repos/o/r/contents/f -f message=x',
    'env GH_TOKEN=x gh api -X PUT repos/o/r/contents/f -f message=x',
    'echo hi && gh api -X PUT repos/o/r/contents/f -f message=x',
    'gh api -X "$M" repos/o/r/contents/f',
    'gh api -X PUT "repos/$R/contents/f"',
    'gh api graphql -f query=\'mutation { createCommitOnBranch(input: {}) { commit { oid } } }\'',
    'gh api $URL -X PUT',
    'timeout 10 gh api -X PUT repos/o/r/contents/f -f message=x',
    'nice gh api -X PUT repos/o/r/contents/f -f message=x',
    'time -p gh api -X PUT repos/o/r/contents/f -f message=x',
    "sh -c 'time -p gh api -X DELETE repos/o/r/git/refs/heads/main'",
    'time -p gh api -X PUT repos/o/r/contents/f -f message=x',
    'time -p gh api -X DELETE repos/o/r/git/refs/heads/main',
    'time -p gh api -X PUT "repos/$R/contents/f" -f message=x',
    "sh -c 'time -p gh api -X PUT repos/o/r/contents/f -f message=x'",
    'sudo -u x gh api -X PUT repos/o/r/contents/f -f message=x',
    "sh -c 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    "bash -lc 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    "eval 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    "sh -c \"sh -c 'gh api -X PUT repos/o/r/contents/f -f message=x'\"",
    'echo repos/o/r/contents/f | xargs gh api -X PUT',
    'echo x | xargs -I{} gh api -X PUT repos/o/r/contents/{} -f message=x',
    'find . -name x -exec gh api -X PUT repos/o/r/contents/f -f message=x \\;',
    'gh api -X "$M" repos/o/r/git/refs/heads/x',
    'gh api -X PATCH "repos/$R/git/refs/heads/$B" -f sha=abc',
    'gh api -X DELETE repos/nigavazquez/sdlc-mcp/git/refs/heads/chore/x',
  ])('se niega: %s', (cmd) => {
    expect(ghApiWrite(cmd)).toBeTypeOf('string');
  });

  it('el mensaje dice el método real y no confunde un GET con un POST', () => {
    expect(ghApiWrite('gh api -X PATCH repos/o/r/git/refs/heads/main -f sha=a')).toContain('gh api PATCH ');
    expect(ghApiWrite('gh api repos/o/r/git/refs -f ref=x -f sha=a')).toContain('gh api POST ');
    expect(ghApiWrite('gh api -X "$M" repos/o/r/contents/f')).toContain('método que se calcula');
  });

  it.each([
    'gh api repos/o/r/contents/README.md',
    'gh api -X GET repos/o/r/git/refs/heads/main',
    'gh api --method GET repos/o/r/contents/f -q .sha',
    'gh api repos/o/r/pulls/1/comments -f body=x',
    'gh api -X POST repos/o/r/issues -f title=x',
    'gh api -X PATCH repos/o/r/pulls/1 -f state=closed',
    'gh api graphql -f query=\'{ viewer { login } }\'',
    'gh pr create --title t --body b',
    'gh release create v1 --notes x',
    'echo "gh api -X PUT repos/o/r/contents/f"',
    'git commit -m "gh api -X PUT x"',
    // Lecturas reales (QA de la historia 10): un GET nunca se niega, tenga o no partes calculadas o un ?query.
    'gh api repos/o/r/contents/x?ref=main',
    // Mergear un PR por la API es de uso común (como `gh pr merge`): no se niega.
    'gh api -X PUT repos/o/r/pulls/3/merge -f merge_method=squash',
    'gh api -X PUT "repos/$R/pulls/$N/merge"',
    "sh -c 'gh api repos/o/r/pulls/3/comments'",
    'timeout 10 gh api repos/o/r/contents/x',
    'gh api "repos/o/r/contents/x?ref=$BR"',
    'gh api repos/$R/pulls/3/comments',
    'gh api repos/o/r/commits/$SHA/check-runs',
    'gh api repos/o/r/git/trees/main?recursive=1',
    'gh api $URL',
    'gh api "$R/compare/heads/main...$A?per_page=1" --jq .status',
    'gh api repos/$r/releases/latest -q .tag_name',
    'gh api repos/o/r/contents/x?ref=main -q .content | base64 -d',
    'gh api -i repos/o/r/branches/main',
    // Un no-GET cuyo destino no puede ser contenido ni refs.
    'gh api repos/o/r/issues/$N/comments -f body=hi',
    'gh api repos/$R/issues/$N/comments -X POST -f body=hi',
    'gh api -X POST repos/$R/pulls/3/comments -f body=x',
    'gh api -X "$M" repos/o/r/issues/3/comments',
  ])('pasa: %s', (cmd) => {
    expect(ghApiWrite(cmd)).toBeUndefined();
  });
});

describe('gh api a nivel decidePre (la decisión que ve el hook)', () => {
  const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const config: GateConfig = { version: 1, server_url: 'http://127.0.0.1:1', workspace: 'demo', default_branch: 'main', exclude: [] };
  const decide = (command: string) => decidePre({ tool_name: 'Bash', tool_input: { command }, cwd: top }, top, config).decision;

  it.each([
    'gh api -X PUT repos/o/r/contents/f -f message=x',
    'timeout 10 gh api -X PUT repos/o/r/contents/f -f message=x',
    'nice gh api -X PUT repos/o/r/contents/f -f message=x',
    "sh -c 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    "bash -c 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    "eval 'gh api -X PUT repos/o/r/contents/f -f message=x'",
    'echo repos/o/r/contents/f | xargs gh api -X PUT',
  ])('se niega: %s', (cmd) => expect(decide(cmd)).toBe('deny'));

  it.each([
    'gh api repos/o/r/contents/x?ref=main',
    'gh api -X PUT repos/o/r/pulls/3/merge -f merge_method=squash',
    "sh -c 'gh api repos/o/r/pulls/3/comments'",
  ])('pasa: %s', (cmd) => expect(decide(cmd)).toBe('allow'));
});
