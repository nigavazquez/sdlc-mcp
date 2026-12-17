import { describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../src/state/index.js';
import { makeGetFlowStateTool } from '../../src/mcp/tools/get-flow-state.js';
import { makeVerifyArtifactTool } from '../../src/mcp/tools/verify-artifact.js';
import { Catalog } from '@sdlc/catalog';
import { buildToolRegistry } from '../../src/mcp/tools/index.js';
import { InMemoryTaskSystemAdapter } from '../../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../../src/integrations/in-memory.js';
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

/** Input mínimo para cualquier tool con flow_id: el slug y un valor de relleno para los demás campos requeridos. */
function inputFor(shape: Record<string, { _def: { typeName: string; values?: unknown[]; innerType?: unknown }; isOptional(): boolean }>): never {
  const out: Record<string, unknown> = { flow_id: 'checkout' };
  for (const [k, f] of Object.entries(shape)) {
    if (k === 'flow_id' || f.isOptional()) continue;
    const t = f._def.typeName;
    out[k] = t === 'ZodArray' ? [] : t === 'ZodEnum' ? f._def.values![0] : t === 'ZodNumber' ? 1 : t === 'ZodBoolean' ? false : t === 'ZodObject' ? {} : 'x';
  }
  return out as never;
}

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

      // Con el slug la respuesta suma el id completo en data.flow_id (verify_artifact); el resto es igual.
      const sinId = (r: Out) => ({ ...r, data: r.data && { ...(r.data as object), flow_id: undefined } });
      expect(sinId(porSlug)).toEqual(sinId(porId));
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
      expect(res.error).toContain('claim "workspaces"');
      expect(res.error!.replace('checkout', 'X')).toBe(nada.error!.replace('inexistente', 'X'));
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

    it('todas las demás tools con flow_id rechazan un slug suelto, aunque el flow exista, sin efectos', async () => {
      const env = await newEnv();
      const flow = await mk(env, 'a', 'checkout');
      const registry = buildToolRegistry({
        catalog: await Catalog.load(),
        store: env.store,
        taskSystemProvider: new ConfigBackedTaskSystemProvider({
          configStore: new InMemoryIntegrationConfigStore(),
          inMemory: new InMemoryTaskSystemAdapter(),
        }),
      });
      // Salen del registry: una tool nueva con flow_id queda incluida sin tocar este test.
      const otras = registry.list().filter((t) => 'flow_id' in t.inputSchema.shape && !both.includes(t.name as never));
      expect(otras.length).toBeGreaterThan(10);
      const snap = async () => JSON.stringify([
        await env.store.getFlow(flow.flow_id),
        await env.store.listEvents(flow.flow_id),
        await env.store.listStoriesByFlow(flow.flow_id),
      ]);
      const antes = await snap();

      for (const tool of otras) {
        const res = (await tool.handler(inputFor(tool.inputSchema.shape), ctxOf('a'))) as Out;
        expect(res.ok, tool.name).toBe(false);
        expect(res.error, tool.name).toContain('tenant:workspace:slug');
        expect(res.error, tool.name).toContain('get_flow_state devuelve');
        expect(res.error, tool.name).not.toContain('verify_artifact');
      }
      expect(await snap()).toBe(antes);
    });

    it('get_flow_state sin coincidencias no se manda a sí mismo', async () => {
      const env = await newEnv();
      const res = await tools(env.store).get_flow_state({ flow_id: 'nada' }, ctxOf('a'));
      expect(res.error).not.toContain('get_flow_state');
    });

    it('sin el claim workspaces el mensaje dice que hay que volver a loguearse, exista o no el flow', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'checkout');
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      const t = tools(env.store).get_flow_state;
      const existe = await t({ flow_id: 'checkout' }, sinClaim);
      const noExiste = await t({ flow_id: 'inexistente' }, sinClaim);
      expect(existe.error).toContain('Volvé a autenticarte');
      expect(existe.error!.replace('checkout', 'X')).toBe(noExiste.error!.replace('inexistente', 'X'));
    });

    it('el mensaje de ambiguo cuenta flows, no workspaces', async () => {
      const env = await newEnv();
      const viejo = await mk(env, 'viejo', 'checkout');
      await env.archive(viejo.flow_id, 'viejo', 'nuevo');
      await mk(env, 'nuevo', 'checkout');
      const res = await tools(env.store).get_flow_state({ flow_id: 'checkout' }, ctxOf('nuevo'));
      expect(res.error).toContain('2 flows');
      expect(res.error).not.toContain('workspaces tuyos');
    });

    it.each(both)('%s: con un slug repetido entre uno vigente y uno archivado, marca el archivado y su origen', async (tool) => {
      const env = await newEnv();
      const viejo = await mk(env, 'viejo', 'checkout');
      await env.archive(viejo.flow_id, 'viejo', 'nuevo');
      const vigente = await mk(env, 'nuevo', 'checkout');

      const res = await tools(env.store)[tool]({ flow_id: 'checkout' }, ctxOf('nuevo'));

      expect(res.ok).toBe(false);
      expect(res.error).toContain(`${viejo.flow_id} (archivado, historial del workspace "viejo")`);
      expect(res.error).toContain(vigente.flow_id);
      expect(res.error).not.toContain(`${vigente.flow_id} (archivado`);
    });

    it.each(both)('%s: sin ver el archivado, el slug repetido no lo nombra', async (tool) => {
      const env = await newEnv();
      const viejo = await mk(env, 'viejo', 'checkout');
      await env.archive(viejo.flow_id, 'viejo', 'nuevo');
      const vigente = await mk(env, 'nuevo', 'checkout');

      // Sólo miembro del workspace viejo: el historial no se ve, así que no hay nada que desambiguar.
      const soloViejo = await tools(env.store)[tool]({ flow_id: 'checkout' }, ctxOf('viejo'));
      expect(soloViejo.error).not.toContain('archivado');
      expect(soloViejo.error).not.toContain(vigente.flow_id);
    });

    it.each(both)('%s: un slug de un flow ajeno y uno inexistente dan la misma respuesta completa, con find_flows', async (tool) => {
      const env = await newEnv();
      await mk(env, 'ajeno', 'secreto');
      const t = tools(env.store)[tool];

      const ajeno = await t({ flow_id: 'secreto' }, ctxOf('a'));
      const noExiste = await t({ flow_id: 'inexistente' }, ctxOf('a'));

      expect(ajeno.error).toContain('find_flows');
      expect(ajeno).toEqual({ ...noExiste, error: noExiste.error!.replace('inexistente', 'secreto') });
    });

    it('sin el claim workspaces no dice que no existe ni ofrece el id completo', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'checkout');
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      for (const tool of both) {
        const res = await tools(env.store)[tool]({ flow_id: 'checkout' }, sinClaim);
        expect(res.error, tool).toContain('Volvé a autenticarte');
        expect(res.error, tool).not.toMatch(/Unknown flow|No hay un flow/);
        expect(res.error, tool).not.toMatch(/usá el id completo|Formato del id/i);
      }
    });

    it('verify_artifact: sólo agrega flow_id cuando se consultó por slug, y no cambia nada más', async () => {
      const env = await newEnv();
      const flow = await mk(env, 'a', 'checkout');
      await env.store.updateFlow(flow.flow_id, { prd_ref: { url: 'https://x/prd', external_id: 'e1', sha256: 'abc' } } as never);
      const t = tools(env.store).verify_artifact;
      for (const kind of ['adr', 'prd', 'rfc', 'change_note']) {
        const porSlug = await t({ flow_id: 'checkout', kind }, ctxOf('a'));
        const porId = await t({ flow_id: flow.flow_id, kind }, ctxOf('a'));
        expect(porId.ok, kind).toBe(false);
        expect((porId.data as Record<string, unknown>).flow_id, kind).toBeUndefined();
        expect(porSlug, kind).toEqual({ ...porId, data: { ...(porId.data as object), flow_id: flow.flow_id } });
      }
    });

    it.each(both)('%s: con el id completo los errores de acceso y de inexistencia no cambian', async (tool) => {
      const env = await newEnv();
      await mk(env, 'ajeno', 'checkout');
      const t = tools(env.store)[tool];

      expect((await t({ flow_id: 't1:a:no-existe' }, ctxOf('a'))).error).toMatch(/^Unknown flow: t1:a:no-existe\. .*find_flows/);
      expect((await t({ flow_id: 't1:ajeno:checkout' }, ctxOf('a'))).error).toContain('No tenés acceso al workspace "ajeno"');
      expect((await t({ flow_id: 'otro:a:checkout' }, ctxOf('a'))).error).toBe('Flow belongs to a different tenant');
    });
  });
}
