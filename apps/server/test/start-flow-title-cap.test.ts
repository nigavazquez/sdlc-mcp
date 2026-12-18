import { describe, expect, it } from 'vitest';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { makeStartFlowTool, StartFlowInput } from '../src/mcp/tools/start-flow.js';
import { testCtx } from './helpers/tenant-ctx.js';

/** Seguimiento de #665: el título de start_flow tiene tope de 200 caracteres. */
describe('start_flow: tope de 200 caracteres en el título', () => {
  const base = { project: 'p1', initiative_type: 'feature' as const };

  it('201 caracteres se rechaza con un error que nombra el tope', () => {
    const r = StartFlowInput.safeParse({ ...base, title: 'x'.repeat(201) });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]!.message).toContain('200');
  });

  it('200 caracteres pasa el schema y crea el flow', async () => {
    const title = 'y'.repeat(200);
    expect(StartFlowInput.safeParse({ ...base, title }).success).toBe(true);
    const store = new InMemoryFlowStore();
    const ctx = testCtx({ tenantId: 't2', userId: 'u', roles: ['product-manager'], workspaces: ['p1'] });
    const res = await makeStartFlowTool(store).handler(StartFlowInput.parse({ ...base, title }), ctx);
    expect(res.ok).toBe(true);
  });
});
