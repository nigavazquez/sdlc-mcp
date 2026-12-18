import { describe, expect, it, vi } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import type { FlowStore } from '../../src/state/index.js';
import { makeFindFlowsTool } from '../../src/mcp/tools/find-flows.js';
import { seedFlowStatus } from './flow-status.js';
import { testCtx } from './tenant-ctx.js';

/** Lo que cambia entre el store en memoria y Postgres: cómo se arma un flow archivado y se fija la fecha. */
export interface FindFlowsEnv {
  store: FlowStore;
  /** Deja el flow como historial de `from` dentro de `into`. */
  archive(flowId: string, from: string, into: string): Promise<void>;
  setUpdatedAt(flowId: string, iso: string): Promise<void>;
}

type Out = { ok: boolean; error?: string; data?: any; next_actions?: string[] };

const T = 't1';
const DAY = (n: number) => `2026-12-${String(n).padStart(2, '0')}T10:00:00.000Z`;

/** La misma suite para los dos stores: mismos resultados y mismo orden, sea cual sea el store. */
export function findFlowsSuite(name: string, newEnv: () => Promise<FindFlowsEnv>): void {
  const ctxOf = (...ws: string[]) => testCtx({ tenantId: T, workspaces: ws });
  const search = (store: FlowStore, query: string, ctx: TenantCtx) =>
    makeFindFlowsTool(store).handler({ query }, ctx) as Promise<Out>;
  const mk = async (env: FindFlowsEnv, project: string, slug: string, title = slug, day = 1) => {
    const f = await env.store.createFlow({ tenant_id: T, project, slug, title });
    await env.setUpdatedAt(f.flow_id, DAY(day));
    return f;
  };
  const addStory = (env: FindFlowsEnv, flowId: string, externalId: string) =>
    env.store.createStory({ flow_id: flowId, external_id: externalId, external_url: `https://x/${externalId}`, title: 't', acceptance_criteria: ['a'] });
  const ids = (r: Out) => (r.data.flows as Array<{ flow_id: string }>).map((f) => f.flow_id);

  describe(`find_flows (${name})`, () => {
    it('encuentra por palabras del título o del slug, en otro orden, con otras mayúsculas y sin tildes', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'notificaciones-v2', 'Notificaciones por correo electrónico');
      await mk(env, 'a', 'otro', 'Pagos');

      for (const q of ['CORREO notificaciones', 'electronico  correo', 'notificaciones-v2', 'v2 NOTIFICACIONES', 'notificaciónes']) {
        expect(ids(await search(env.store, q, ctxOf('a'))), q).toEqual([f.flow_id]);
      }
      // Una palabra que no coincide descarta el flow.
      expect((await search(env.store, 'correo pagos', ctxOf('a'))).data.flows).toEqual([]);
      expect((await search(env.store, 'correo inexistente', ctxOf('a'))).data.total).toBe(0);
    });

    it('PRJ-12 no trae PRJ-123: la clave es completa (ticket de origen, épica o historia)', async () => {
      const env = await newEnv();
      const porHistoria = await mk(env, 'a', 'uno', 'Uno');
      await addStory(env, porHistoria.flow_id, 'PRJ-12');
      const porEpica = await mk(env, 'a', 'dos', 'Dos');
      await env.store.updateFlow(porEpica.flow_id, { epic_external_id: 'PRJ-123' });
      const porAncla = await mk(env, 'a', 'tres', 'Tres');
      await env.store.updateFlow(porAncla.flow_id, { spec_ref: { external_id: 'PRJ-1234', url: 'https://x', sha256: 'h', pending_count: 0 } });

      expect(ids(await search(env.store, 'prj-12', ctxOf('a')))).toEqual([porHistoria.flow_id]);
      expect(ids(await search(env.store, 'PRJ-123', ctxOf('a')))).toEqual([porEpica.flow_id]);
      expect(ids(await search(env.store, 'prj-1234', ctxOf('a')))).toEqual([porAncla.flow_id]);
    });

    it('con claves numéricas, 649 y #649 dan el mismo resultado', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'uno', 'Uno');
      await env.store.updateFlow(f.flow_id, { epic_external_id: '649' });
      await mk(env, 'a', 'otro', 'Otro');
      const a = await search(env.store, '649', ctxOf('a'));
      const b = await search(env.store, '#649', ctxOf('a'));
      expect(ids(a)).toEqual([f.flow_id]);
      expect(b).toEqual({ ...a, data: { ...a.data, query: '#649' } });
    });

    it('cada resultado trae id completo, título, workspace, fase, estado, fecha y los links que existan', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'checkout', 'Checkout', 5);
      await env.store.updateFlow(f.flow_id, { prd_ref: { url: 'https://docs.example.com/prd' }, rfc_ref: { url: 'https://docs.example.com/rfc' } });
      await env.setUpdatedAt(f.flow_id, DAY(5));
      const sinDocs = await mk(env, 'a', 'checkout-dos', 'Checkout dos', 4);

      const res = await search(env.store, 'checkout', ctxOf('a'));

      expect(res.ok).toBe(true);
      expect(res.data.flows[0]).toEqual({
        flow_id: f.flow_id,
        title: 'Checkout',
        workspace: 'a',
        phase: 'prd',
        status: 'draft',
        updated_at: DAY(5),
        docs: { prd: 'https://docs.example.com/prd', rfc: 'https://docs.example.com/rfc' },
      });
      expect(res.data.flows[1]).toEqual({ flow_id: sinDocs.flow_id, title: 'Checkout dos', workspace: 'a', phase: 'prd', status: 'draft', updated_at: DAY(4) });
      expect(res.data).toMatchObject({ searched_workspaces: ['a'], total: 2, has_more: false });
      expect(res.next_actions).toEqual([]);
    });

    it('con un solo resultado next_actions trae la llamada armada', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'checkout', 'Checkout');
      const res = await search(env.store, 'checkout', ctxOf('a'));
      expect(res.next_actions).toEqual([`get_flow_state({flow_id:"${f.flow_id}"})`]);
    });

    it('orden: primero los iguales al slug o ticket buscado, después el más reciente, y por flow_id si empatan', async () => {
      const env = await newEnv();
      const viejoExacto = await mk(env, 'a', 'pagos', 'Cobros', 1);
      const nuevo = await mk(env, 'a', 'pagos-nuevos', 'Pagos nuevos', 9);
      const medio = await mk(env, 'a', 'pagos-b', 'Pagos b', 5);
      const empateZ = await mk(env, 'a', 'pagos-z', 'Pagos z', 3);
      const empateY = await mk(env, 'a', 'pagos-y', 'Pagos y', 3);
      const porTicket = await mk(env, 'b', 'otra-cosa', 'Pagos con ticket', 2);

      expect(ids(await search(env.store, 'pagos', ctxOf('a', 'b')))).toEqual([
        viejoExacto.flow_id, nuevo.flow_id, medio.flow_id, empateY.flow_id, empateZ.flow_id, porTicket.flow_id,
      ]);

      // Con el ticket igual a la búsqueda entera, ese flow se suma al grupo de los exactos, el más reciente primero.
      await addStory(env, porTicket.flow_id, 'pagos');
      expect(ids(await search(env.store, 'pagos', ctxOf('a', 'b'))).slice(0, 2)).toEqual([porTicket.flow_id, viejoExacto.flow_id]);
    });

    it('un flow ajeno que coincide no cambia la respuesta: se compara completa con y sin ese flow', async () => {
      const conAjeno = await newEnv();
      for (let i = 0; i < 11; i++) await mk(conAjeno, 'a', `reporte-${String(i).padStart(2, '0')}`, `Reporte ${i}`, 1 + i);
      const ajeno = await mk(conAjeno, 'ajeno', 'reporte-secreto', 'Reporte secreto', 20);
      await addStory(conAjeno, ajeno.flow_id, 'SEC-1');
      const queries = ['reporte', 'reporte secreto', 'SEC-1', 'reporte-secreto', 'secreto'];
      const con = await Promise.all(queries.map((q) => search(conAjeno.store, q, ctxOf('a'))));

      const sinAjeno = await newEnv();
      for (let i = 0; i < 11; i++) await mk(sinAjeno, 'a', `reporte-${String(i).padStart(2, '0')}`, `Reporte ${i}`, 1 + i);
      const sin = await Promise.all(queries.map((q) => search(sinAjeno.store, q, ctxOf('a'))));

      expect(con).toEqual(sin);
      expect(JSON.stringify(con)).not.toContain('ajeno');
      expect(JSON.stringify(con[0])).not.toContain(ajeno.flow_id);
      expect(con[0]!.data).toMatchObject({ total: 11, has_more: true });
    });

    it('los flows de otro tenant nunca aparecen', async () => {
      const env = await newEnv();
      await env.store.createFlow({ tenant_id: 'otro', project: 'a', slug: 'checkout', title: 'Checkout' });
      expect((await search(env.store, 'checkout', ctxOf('a'))).data.total).toBe(0);
    });

    it('un flow archivado lo ve el miembro del destino, con merged_from; con sólo el workspace viejo responde como si no existiera', async () => {
      const env = await newEnv();
      const f = await mk(env, 'viejo', 'historial', 'Historial de pagos');
      await env.archive(f.flow_id, 'viejo', 'nuevo');
      await mk(env, 'nuevo', 'actual', 'Actual');

      const miembro = await search(env.store, 'historial', ctxOf('nuevo'));
      const ambos = await search(env.store, 'historial', ctxOf('nuevo', 'viejo'));
      const soloViejo = await search(env.store, 'historial', ctxOf('viejo'));
      const nada = await search(env.store, 'inexistente', ctxOf('viejo'));

      expect(miembro.data.flows).toEqual([expect.objectContaining({ flow_id: f.flow_id, workspace: 'nuevo', merged_from: 'viejo' })]);
      expect(ambos.data.flows).toHaveLength(1);
      expect(soloViejo.data.flows).toEqual([]);
      expect(JSON.stringify(soloViejo)).not.toContain(f.flow_id);
      expect(JSON.stringify(soloViejo).replace('historial', 'X')).toBe(JSON.stringify(nada).replace('inexistente', 'X'));
    });

    it('sin el claim workspaces pide volver a loguearse, exista o no el flow', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'checkout');
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;

      const existe = await search(env.store, 'checkout', sinClaim);
      const noExiste = await search(env.store, 'inexistente', sinClaim);

      expect(existe.ok).toBe(false);
      expect(existe.error).toContain('volvé a autenticarte');
      expect(existe).toEqual(noExiste);
    });

    it('con SDLC_ALLOW_UNSCOPED_CTX busca en todo el tenant, y nunca en otro', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'checkout');
      await env.store.createFlow({ tenant_id: 'otro', project: 'a', slug: 'checkout-otro', title: 'x' });
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      vi.stubEnv('SDLC_ALLOW_UNSCOPED_CTX', 'true');
      try {
        const res = await search(env.store, 'checkout', sinClaim);
        expect(ids(res)).toEqual([f.flow_id]);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('valida el texto: de 2 a 200 caracteres sin los bordes, o un dígito', async () => {
      const env = await newEnv();
      const f = await mk(env, 'a', 'uno', 'Uno');
      await env.store.updateFlow(f.flow_id, { epic_external_id: '7' });
      const t = (q: string) => search(env.store, q, ctxOf('a'));

      expect((await t('a')).ok).toBe(false);
      expect((await t('   ')).ok).toBe(false);
      expect((await t(' a ')).ok).toBe(false);
      expect((await t('x'.repeat(201))).ok).toBe(false);
      expect((await t('x'.repeat(200))).ok).toBe(true);
      expect(ids(await t('7'))).toEqual([f.flow_id]);
      expect((await t('  un  ')).ok).toBe(true);
    });

    it('el texto se compara como texto: comodines, comillas y expresiones no se interpretan', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'uno', 'Reporte 100% real');
      for (const q of ['%%', '__', '.*', "'; DROP TABLE flows; --", '\\\\', '((', '[a-z]+', 'u.o']) {
        const res = await search(env.store, q, ctxOf('a'));
        expect(res.ok, q).toBe(true);
        expect(res.data.flows, q).toEqual([]);
      }
      expect((await search(env.store, '100%', ctxOf('a'))).data.total).toBe(1);
    });

    it('el alias de un workspace se consulta una vez por búsqueda, no una vez por flow', async () => {
      const env = await newEnv();
      for (let i = 0; i < 12; i++) await mk(env, 'a', `item-${i}`, 'Item');
      await mk(env, 'b', 'item-b', 'Item');
      const spy = vi.spyOn(env.store, 'getWorkspaceMergedInto');

      await search(env.store, 'item', ctxOf('a', 'b'));

      expect(spy).toHaveBeenCalledTimes(2);
    });

    it('con workspace, el alias de ese workspace también se consulta una sola vez', async () => {
      const env = await newEnv();
      for (let i = 0; i < 12; i++) await mk(env, 'a', `item-${i}`, 'Item');
      const spy = vi.spyOn(env.store, 'getWorkspaceMergedInto');

      const res = await makeFindFlowsTool(env.store).handler({ query: 'item', workspace: 'a' }, ctxOf('a')) as Out;

      expect(res.data.total).toBe(12);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('sin el claim workspaces rechaza sin consultar el alias', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'checkout');
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      const spy = vi.spyOn(env.store, 'getWorkspaceMergedInto');

      const sinWs = await search(env.store, 'checkout', sinClaim);
      const conWs = await makeFindFlowsTool(env.store).handler({ query: 'checkout', workspace: 'a' }, sinClaim) as Out;

      expect(sinWs.ok).toBe(false);
      expect(conWs.ok).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    });

    it('una palabra con forma de clave coincide como palabra entera: prj-12 no trae "PRJ-123" ni 649 trae fix-1649', async () => {
      const env = await newEnv();
      const largo = await mk(env, 'a', 'otro-uno', 'PRJ-123 notificaciones');
      const sufijo = await mk(env, 'a', 'fix-1649', 'Arreglo');
      const entero = await mk(env, 'a', 'pr-649-algo', 'Algo del PRJ-12 nuevo');
      const porTicket = await mk(env, 'a', 'sin-clave', 'Sin clave');
      await addStory(env, porTicket.flow_id, 'PRJ-12');

      expect(ids(await search(env.store, 'prj-12', ctxOf('a'))).sort()).toEqual([entero.flow_id, porTicket.flow_id].sort());
      expect(ids(await search(env.store, 'PRJ-123', ctxOf('a')))).toEqual([largo.flow_id]);
      expect(ids(await search(env.store, '649', ctxOf('a')))).toEqual([entero.flow_id]);
      // 1649 sí es una palabra entera del slug fix-1649 (separada por el guion).
      expect(ids(await search(env.store, '#1649', ctxOf('a')))).toEqual([sufijo.flow_id]);
      // Una palabra común sigue coincidiendo como subcadena.
      expect(ids(await search(env.store, 'notif', ctxOf('a')))).toEqual([largo.flow_id]);
      // Combinada con otras palabras, la clave sigue siendo entera.
      expect(ids(await search(env.store, 'prj-12 notificaciones', ctxOf('a')))).toEqual([]);
      expect(ids(await search(env.store, 'prj-123 notificaciones', ctxOf('a')))).toEqual([largo.flow_id]);
    });

    it('workspace acota la búsqueda a uno del token', async () => {
      const env = await newEnv();
      const a = await mk(env, 'a', 'pagos-a', 'Pagos A');
      const b = await mk(env, 'b', 'pagos-b', 'Pagos B');
      const todos = await search(env.store, 'pagos', ctxOf('a', 'b'));
      const acotado = await makeFindFlowsTool(env.store).handler({ query: 'pagos', workspace: 'b' }, ctxOf('a', 'b')) as Out;

      expect(ids(todos).sort()).toEqual([a.flow_id, b.flow_id].sort());
      const soloA = await makeFindFlowsTool(env.store).handler({ query: 'pagos', workspace: 'a' }, ctxOf('a', 'b')) as Out;
      expect(ids(soloA)).toEqual([a.flow_id]);
      expect(JSON.stringify(soloA)).not.toContain(b.flow_id);
      expect(ids(acotado)).toEqual([b.flow_id]);
      expect(acotado.data).toMatchObject({ searched_workspaces: ['b'], total: 1, has_more: false });
    });

    it('workspace sin membresía: el mismo rechazo exista o no, sin nombrar flows', async () => {
      const env = await newEnv();
      await mk(env, 'ajeno', 'pagos', 'Pagos');
      const run = (ws: string) => makeFindFlowsTool(env.store).handler({ query: 'pagos', workspace: ws }, ctxOf('a')) as Promise<Out>;

      const existe = await run('ajeno');
      const noExiste = await run('fantasma');

      expect(existe.ok).toBe(false);
      expect(existe.error).toContain('No tenés acceso al workspace "ajeno"');
      expect(JSON.stringify(existe).replaceAll('ajeno', 'X')).toBe(JSON.stringify(noExiste).replaceAll('fantasma', 'X'));
    });

    it('workspace ya unido: el miembro del destino ve sólo el historial de ese origen; con sólo el origen, el rechazo de siempre', async () => {
      const env = await newEnv();
      const hist = await mk(env, 'viejo', 'pagos-viejo', 'Pagos del viejo');
      await env.archive(hist.flow_id, 'viejo', 'nuevo');
      const propio = await mk(env, 'nuevo', 'pagos-nuevo', 'Pagos del nuevo');
      const otroOrigen = await mk(env, 'otro', 'pagos-otro', 'Pagos del otro');
      await env.archive(otroOrigen.flow_id, 'otro', 'nuevo');
      const run = (ws: string, ctx: TenantCtx) => makeFindFlowsTool(env.store).handler({ query: 'pagos', workspace: ws }, ctx) as Promise<Out>;

      const delOrigen = await run('viejo', ctxOf('nuevo'));
      const conAmbos = await run('viejo', ctxOf('nuevo', 'viejo'));
      const destino = await run('nuevo', ctxOf('nuevo'));
      const soloViejo = await run('viejo', ctxOf('viejo'));

      expect(ids(delOrigen)).toEqual([hist.flow_id]);
      expect(delOrigen.data.searched_workspaces).toEqual(['viejo']);
      expect(ids(conAmbos)).toEqual([hist.flow_id]);
      expect(ids(destino).sort()).toEqual([hist.flow_id, otroOrigen.flow_id, propio.flow_id].sort());
      expect(soloViejo.ok).toBe(false);
      expect(soloViejo.error).toContain('No tenés acceso al workspace "viejo"');
      expect(JSON.stringify(soloViejo)).not.toContain(hist.flow_id);
      // Para quien no es miembro del destino, un workspace unido da lo mismo que uno inexistente.
      const ajeno = await run('viejo', ctxOf('otro-ws'));
      const fantasma = await run('fantasma', ctxOf('otro-ws'));
      expect(ajeno.ok).toBe(false);
      expect(JSON.stringify(ajeno).replaceAll('viejo', 'X')).toBe(JSON.stringify(fantasma).replaceAll('fantasma', 'X'));
      expect(JSON.stringify(ajeno)).not.toContain('nuevo');
    });

    it('con SDLC_ALLOW_UNSCOPED_CTX, searched_workspaces sale de los flows visibles del tenant y no cambia con el texto', async () => {
      const env = await newEnv();
      await mk(env, 'b', 'checkout-b');
      await mk(env, 'a', 'pagos-a');
      await env.store.createFlow({ tenant_id: 'otro', project: 'zeta', slug: 'checkout-z', title: 'x' });
      const sinClaim = { ...ctxOf('a'), workspaces: undefined } as TenantCtx;
      vi.stubEnv('SDLC_ALLOW_UNSCOPED_CTX', 'true');
      try {
        const coincide = await search(env.store, 'checkout', sinClaim);
        const noCoincide = await search(env.store, 'inexistente', sinClaim);
        expect(coincide.data.searched_workspaces).toEqual(['a', 'b']);
        expect(noCoincide.data.searched_workspaces).toEqual(['a', 'b']);
        const acotado = await makeFindFlowsTool(env.store).handler({ query: 'checkout', workspace: 'b' }, sinClaim) as Out;
        expect(acotado.data.searched_workspaces).toEqual(['b']);
        expect(acotado.data.total).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('rama dev (sin claim workspaces): workspace igual a un origen unido devuelve el historial con merged_from y searched_workspaces igual al pedido', async () => {
      const env = await newEnv();
      const f = await mk(env, 'viejo', 'historial', 'Historial de pagos');
      await env.archive(f.flow_id, 'viejo', 'nuevo');
      await mk(env, 'nuevo', 'actual', 'Historial actual');
      const sinClaim = { ...ctxOf('nuevo'), workspaces: undefined } as TenantCtx;
      vi.stubEnv('SDLC_ALLOW_UNSCOPED_CTX', 'true');
      try {
        const res = (await makeFindFlowsTool(env.store).handler({ query: 'historial', workspace: 'viejo' }, sinClaim)) as Out;
        expect(res.ok).toBe(true);
        expect(res.data.searched_workspaces).toEqual(['viejo']);
        expect(res.data.flows).toEqual([expect.objectContaining({ flow_id: f.flow_id, workspace: 'nuevo', merged_from: 'viejo' })]);
        expect(res.data.total).toBe(1);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('cada resumen trae su tenant_id', async () => {
      const env = await newEnv();
      await mk(env, 'a', 'uno');
      await env.store.createFlow({ tenant_id: 'otro', project: 'a', slug: 'dos', title: 'x' });
      expect((await env.store.listFlowSummaries(T)).map((f) => f.tenant_id)).toEqual([T]);
      expect((await env.store.listFlowSummaries('otro', ['a'])).map((f) => f.tenant_id)).toEqual(['otro']);
    });

    it('los flows cerrados (merged y aborted) aparecen con su estado', async () => {
      const env = await newEnv();
      const merged = await mk(env, 'a', 'cierre-uno', 'Cierre uno', 3);
      const aborted = await mk(env, 'a', 'cierre-dos', 'Cierre dos', 2);
      await seedFlowStatus(env.store, merged.flow_id, { status: 'merged', current_phase: 'done' });
      await seedFlowStatus(env.store, aborted.flow_id, { status: 'aborted', current_phase: 'implementation' });
      await env.setUpdatedAt(merged.flow_id, DAY(3));
      await env.setUpdatedAt(aborted.flow_id, DAY(2));

      const res = await search(env.store, 'cierre', ctxOf('a'));

      expect(res.data.flows.map((f: { flow_id: string; status: string }) => [f.flow_id, f.status])).toEqual([
        [merged.flow_id, 'merged'],
        [aborted.flow_id, 'aborted'],
      ]);
    });

    it('una respuesta de 10 resultados con textos largos pesa menos de 8 KB', async () => {
      const env = await newEnv();
      const largo = 'informe de cobranzas '.repeat(10).trim().slice(0, 190);
      for (let i = 0; i < 12; i++) {
        const f = await mk(env, 'a', `informe-${String(i).padStart(2, '0')}-${'x'.repeat(40)}`, `${largo} ${i}`, 1 + i);
        await env.store.updateFlow(f.flow_id, { prd_ref: { url: `https://docs.example.com/${'p'.repeat(60)}` }, rfc_ref: { url: `https://docs.example.com/${'r'.repeat(60)}` } });
        await env.setUpdatedAt(f.flow_id, DAY(1 + i));
      }

      const res = await search(env.store, 'informe cobranzas', ctxOf('a'));

      expect(res.data.flows).toHaveLength(10);
      expect(res.data).toMatchObject({ total: 12, has_more: true });
      expect(Buffer.byteLength(JSON.stringify(res), 'utf8')).toBeLessThan(8 * 1024);
    });

    it('sin coincidencias: ok, lista vacía, los workspaces donde se buscó y una sugerencia', async () => {
      const env = await newEnv();
      const res = await search(env.store, 'nada', ctxOf('b', 'a'));
      expect(res).toMatchObject({ ok: true, data: { searched_workspaces: ['a', 'b'], total: 0, has_more: false, flows: [] } });
      expect(res.data.note).toContain('menos palabras');
    });
  });
}
