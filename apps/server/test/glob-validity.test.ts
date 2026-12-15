import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isValidGlob } from '../src/integrations/glob-valid.js';

// #599: isValidGlob replica a mano la validez de packages/cli/src/gate/glob.ts. El fixture
// es el mismo que lee packages/cli/test/gate-glob-validity.test.ts: si divergen, falla uno.
const { cases } = JSON.parse(
  readFileSync(
    new URL('../../../packages/cli/test/fixtures/glob-validity.json', import.meta.url),
    'utf8',
  ),
) as { cases: { glob: string; valid: boolean }[] };

describe('validez de globs de protected_paths (fixture compartido con el CLI)', () => {
  it.each(cases)('$glob -> valid=$valid', ({ glob, valid }) => {
    expect(isValidGlob(glob)).toBe(valid);
  });
});
