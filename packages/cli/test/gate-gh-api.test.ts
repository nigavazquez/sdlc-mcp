import { describe, expect, it } from 'vitest';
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
  ])('se niega: %s', (cmd) => {
    expect(ghApiWrite(cmd)).toBeTypeOf('string');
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
  ])('pasa: %s', (cmd) => {
    expect(ghApiWrite(cmd)).toBeUndefined();
  });
});
