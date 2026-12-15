import { describe, expect, it } from 'vitest';
import { adoRepoIdentity, githubRepoIdentity } from '../src/repos/identity.js';
import { byRepoIdentity } from '../../../packages/cli/src/server/repo-identity.js';

// Historia #521 (seguimiento de #472). `packages/cli/src/server/repo-identity.ts` es una copia de
// `apps/server/src/repos/identity.ts`: este test las mantiene iguales.
const INPUTS = [
  'https://github.com/Acme/Checkout', 'https://github.com/acme/checkout.git/', 'git@github.com:Acme/checkout.git',
  'ssh://git@github.com/acme/checkout.git', 'acme/checkout', 'github.com/acme/checkout', 'www.github.com/acme/checkout',
  'https://user:tok@github.com/acme/checkout', 'https://tok@github.com/acme/checkout.git',
  'https://github.com/acme/checkout/tree/main', 'https://github.com/acme/checkout.git/tree/main',
  'https://github.com/acme/checkout?tab=readme', 'https://github.com/acme/checkout#readme',
  'https://github.com/ac%20me/check%2Fout', 'https://github.com/%E0%A4/x', 'https://github.com.evil.io/acme/checkout',
  'https://evil.com/acme/checkout', 'evil.com/acme/checkout', 'monorepo/services/checkout', '/srv/repos/checkout',
  './x/y', '../x/y', '', '  ', 'a b/c', 'acme', 'acme/', '/acme/checkout', 'HTTP://GITHUB.COM/Acme/Checkout',
  'https://dev.azure.com/Org/Proj/_git/Repo', 'https://user@dev.azure.com/Org/Proj/_git/Repo',
  'https://Org.visualstudio.com/Proj/_git/Repo', 'https://Org.visualstudio.com/DefaultCollection/Proj/_git/Repo',
  'dev.azure.com/org/p%20q/_git/r%2Fx', 'https://dev.azure.com/org/proj/_git/repo/?path=/a',
  'https://dev.azure.com/org/proj/_git/repo.git', 'https://dev.azure.com/org/_git/repo',
  'git@ssh.dev.azure.com:v3/org/proj/repo', 'https://gitlab.com/acme/checkout', 'git@gitlab.com:acme/checkout.git',
  'file:///x/y', 'github.com:acme/checkout', 'git@github.com:acme/checkout/tree/x', 'https://github.com//acme/checkout',
  'https://github.com/acme//checkout', 'https://github.com/acme/.git', 'https://github.com/nigavazquez/sdlc-mcp',
  'nigavazquez/sdlc-mcp',
];

describe('paridad de identidad de repo: CLI vs server (#521)', () => {
  it('hay al menos 40 inputs', () => expect(INPUTS.length).toBeGreaterThanOrEqual(40));

  it.each(INPUTS)('byRepoIdentity(%j) del CLI es githubRepoIdentity ?? adoRepoIdentity del server', (input) => {
    expect(byRepoIdentity(input)).toBe(githubRepoIdentity(input) ?? adoRepoIdentity(input));
  });
});
