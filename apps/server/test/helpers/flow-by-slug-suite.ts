import { describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../src/state/index.js';
import { makeGetFlowStateTool } from '../../src/mcp/tools/get-flow-state.js';
import { makeVerifyArtifactTool } from '../../src/mcp/tools/verify-artifact.js';
import { makeAbortFlowTool } from '../../src/mcp/tools/abort-flow.js';
import { singleDocStore } from '../../src/adapters/doc-store-provider.js';
import type { DocStoreProvider } from '../../src/adapters/doc-store-provider.js';
import { testCtx } from './tenant-ctx.js';

/** Lo que cambia entre el store en memoria y Postgres: cómo se arma un flow archivado. */
export interface SlugSuiteEnv {
  store: FlowStore;
  /** Deja el flow como historial de `from` dentro de `into` (el estado de después de la unión). */
  archive(flowId: string, from: string, into: string): Promise<void>;
}

type Out = { ok: boolean; error?: string; data?: unknown };

const provider = { resolve: vi.fn().mockResolvedValue(singleDocStore({ kind: 'google-drive', publish: vi.fn(), fetch: vi.fn() })) } as unknown as DocStoreProvider;

/** Las mismas pruebas para los dos stores: la búsqueda por slug no puede depender de cuál sea. */
export function flowBySlugSuite(name: string, newEnv: () => Promise<SlugSuiteEnv>): void {
  const T = 't1';
  const mk = async (env: SlugSuiteEnv, project: string, slug: string) =>
    env.store.createFlow({ tenant_id: T, project, slug, title: slug });
  const ctxOf = (...ws: string[]) => testCtx({ tenantId: T, workspaces: ws });
  const tools = (store: FlowStore) => ({
    get_flow_state: (input: Record<string, unknown>, ctx: TenantCtx) =>
      makeGetFlowStateTool(store).handler(input as never, ctx) as Promise<Out>,
    verify_artifact: (input: Record<string, unknown>, ctx: TenantCtx) =>
      makeVerifyArtifactTool(store, provider).handler({ kind: 'prd', ...input } as never, ctx) as Promise<Out>,
  });
  const both = ['get_flow_state', 'verify_artifact'] as const;

  describe(`consulta de un flow por slug (${name})`, () => {
    it.each(both)('%s: un slug en un solo workspace propio resuelve el mismo flow que el id completo', async (tool) => {
      const env = await newEnv();
      const flow = await mk(env, 'a', 'checkout');
      await mk(env, 'ajeno', 'otro');
      const t = tools(env.store)[tool];

      const porSlug = await t({ flow_id: 'checkout' }, ctxOf('a'));
      const porId = await t({ flow_id: flow.flow_id }, ctxOf('a'));

      expect(porSlug).toEqual(porId);
      expect(JSON.stringify(porSlug)).toContain(flow.flow_id);
    });

    it.each(both)('%s: un slug en varios workspaces propios es ambiguo y lista los ids completos', async (tool) => {
      const env = await newEnv();
      const a = await mk(env, 'a', 'checkout');
      const b = await mk(env, 'b', 'checkout');
      await mk(env, 'ajeno', 'checkout');

      const res = await tools(env.store)[tool]({ flow_id: 'checkout' }, ctxOf('a', 'b'));

      expect(res.ok).toBe(false);
      expect(res.error).toContain(a.flow_id);
      expect(res.error).toContain(b.flow_id);
      expect(res.error).not.toContain('ajeno');
    });

    it.each(both)('%s: un slug que sólo existe en un workspace ajeno responde igual que uno inexistente', async (tool) => {
      const env = await newEnv();
      await mk(env, 'ajeno', 'secreto');
      const t = tools(env.store)[tool];

      const ajeno = await t({ flow_id: 'secreto' }, ctxOf('a'));
      const nada = await t({ flow_id: 'inexistente' }, ctxOf('a'));

      expect(ajeno.ok).toBe(false);
      expect(ajeno.error!.replace('secreto', 'X')).toBe(nada.error!.replace('inexistente', 'X'));
    });

    it.each(both)('%s: si existe en uno propio y en uno ajeno, el ajeno no se menciona', async (tool) => {
      const env = await newEnv();
      const mio = await mk(env, 'a', 'checkout');
      await mk(env, 'ajeno', 'checkout');
      const t = tools(env.store)[tool];

      const res = await t({ flow_id: 'checkout' }, ctxOf('a'));

      expect(JSON.stringify(res)).toContain(mio.flow_id);
      expect(JSON.stringify(res)).not.toContain('ajeno');
    });

    it.each(both)('%s: sin coincidencias el error empieza con Unknown flow y explica el formato', async (tool) => {
      const env = await newEnv();

      const res = await tools(env.store)[tool]({ flow_id: 'nada-por-aca' }, ctxOf('a'));

      expect(res.ok).toBe(false);
      expect(res.error!.startsWith('Unknown flow: nada-por-aca')).toBe(true);
      expect(res.error).toContain('tenant:workspace:slug');
    });

    it.each(both)('%s: sin el claim workspaces no encuentra nada, ni siquiera lo que existe', async (tool) => {
      const env = await newEnv();
      await mk(env, 'a', 'checkout');
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      const t = tools(env.store)[tool];

      const res = await t({ flow_id: 'checkout' }, sinClaim);
      const nada = await t({ flow_id: 'inexistente' }, sinClaim);

      expect(res.ok).toBe(false);
      expect(res.error!.startsWith('Unknown flow: checkout')).toBe(true);
      expect(nada.error!.startsWith('Unknown flow: inexistente')).toBe(true);
    });

    it.each(both)('%s: con SDLC_ALLOW_UNSCOPED_CTX busca en todo el tenant, y nunca en otro', async (tool) => {
      const env = await newEnv();
      const flow = await mk(env, 'a', 'checkout');
      await env.store.createFlow({ tenant_id: 'otro', project: 'a', slug: 'solo-otro-tenant', title: 'x' });
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      const t = tools(env.store)[tool];
      vi.stubEnv('SDLC_ALLOW_UNSCOPED_CTX', 'true');
      try {
        const res = await t({ flow_id: 'checkout' }, sinClaim);
        const otro = await t({ flow_id: 'solo-otro-tenant' }, sinClaim);

        expect(JSON.stringify(res)).toContain(flow.flow_id);
        expect(otro.ok).toBe(false);
        expect(otro.error!.startsWith('Unknown flow: solo-otro-tenant')).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.each(both)('%s: un flow archivado se encuentra siendo miembro del destino, no sólo del viejo', async (tool) => {
      const env = await newEnv();
      const flow = await mk(env, 'viejo', 'historial');
      await env.archive(flow.flow_id, 'viejo', 'nuevo');
      const t = tools(env.store)[tool];

      const miembro = await t({ flow_id: 'historial' }, ctxOf('nuevo'));
      const soloViejo = await t({ flow_id: 'historial' }, ctxOf('viejo'));

      expect(JSON.stringify(miembro)).toContain(flow.flow_id);
      expect(soloViejo.ok).toBe(false);
      expect(soloViejo.error!.startsWith('Unknown flow: historial')).toBe(true);
    });

    it('las demás tools rechazan un slug suelto, aunque el flow exista, sin efectos', async () => {
      const env = await newEnv();
      const flow = await mk(env, 'a', 'checkout');

      const res = (await makeAbortFlowTool(env.store).handler({ flow_id: 'checkout', reason: 'x' } as never, ctxOf('a'))) as Out;

      expect(res.ok).toBe(false);
      expect(res.error).toContain('tenant:workspace:slug');
      expect((await env.store.getFlow(flow.flow_id))?.status).toBe('draft');
    });

    it.each(both)('%s: con el id completo los errores de acceso y de inexistencia no cambian', async (tool) => {
      const env = await newEnv();
      await mk(env, 'ajeno', 'checkout');
      const t = tools(env.store)[tool];

      expect((await t({ flow_id: 't1:a:no-existe' }, ctxOf('a'))).error).toBe('Unknown flow: t1:a:no-existe');
      expect((await t({ flow_id: 't1:ajeno:checkout' }, ctxOf('a'))).error).toContain('No tenés acceso al workspace "ajeno"');
      expect((await t({ flow_id: 'otro:a:checkout' }, ctxOf('a'))).error).toBe('Flow belongs to a different tenant');
    });
  });
}
