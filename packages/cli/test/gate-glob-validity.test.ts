import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { tryGlobToRegExp } from '../src/gate/glob.js';

// #599: el server (apps/server/src/integrations/glob-valid.ts) replica a mano esta validez.
// Mismo fixture en apps/server/test/glob-validity.test.ts: si divergen, falla uno de los dos.
const { cases } = JSON.parse(
  readFileSync(new URL('./fixtures/glob-validity.json', import.meta.url), 'utf8'),
) as { cases: { glob: string; valid: boolean }[] };

describe('validez de globs del gate (fixture compartido con el server)', () => {
  it.each(cases)('$glob -> valid=$valid', ({ glob, valid }) => {
    expect(tryGlobToRegExp(glob) !== undefined).toBe(valid);
  });
});
