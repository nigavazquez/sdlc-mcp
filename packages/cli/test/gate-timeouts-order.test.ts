import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { HARD_TIMEOUT_MS } from '../src/gate/git-hook/main.js';
import { GATE_TIMEOUT_MS, REF_CHECK_TIMEOUT_MS } from '../src/gate/server.js';

// #700: el ref-check del hook de git tiene que esperar más que el server al proveedor y cortar antes que el
// tope duro del proceso. El harness PreToolUse sigue con su timeout corto.
const source = readFileSync(
  new URL('../../../apps/server/src/gate/remote-confirm.ts', import.meta.url),
  'utf8',
);
const found = /REMOTE_CONFIRM_TIMEOUT_MS\s*=\s*([\d_]+)/.exec(source)?.[1];
if (!found) {
  throw new Error(
    'no se encontró REMOTE_CONFIRM_TIMEOUT_MS en apps/server/src/gate/remote-confirm.ts: actualizá este test',
  );
}
const remoteConfirmMs = Number(found.replace(/_/g, ''));

describe('orden de los timeouts del gate', () => {
  it('espera al proveedor del server, con margen, y queda por debajo del tope duro del hook', () => {
    expect(remoteConfirmMs).toBeGreaterThan(0);
    expect(REF_CHECK_TIMEOUT_MS).toBeGreaterThanOrEqual(remoteConfirmMs + 500);
    expect(REF_CHECK_TIMEOUT_MS).toBeLessThan(HARD_TIMEOUT_MS);
  });

  it('el harness no se vuelve más lento', () => {
    expect(GATE_TIMEOUT_MS).toBe(1500);
  });
});
