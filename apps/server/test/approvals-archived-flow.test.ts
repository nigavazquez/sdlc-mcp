import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryDirectoryStore } from '../src/oauth/directory-in-memory.js';
import { InMemoryAdminStore } from '../src/admin/in-memory.js';
import { registerApprovalRoutes } from '../src/approvals/routes.js';
import { hashApprovalToken, issueApprovalLink } from '../src/approvals/links.js';
import { APPROVER_COOKIE, createApproverSession, csrfToken } from '../src/approvals/session.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Historia #630: un link de aprobación emitido antes de la unión y todavía vigente no
 * aprueba nada en un flow archivado (historial de sólo lectura).
 */
const SECRET = 's'.repeat(64);
const MIEMBRO = 'pm@example.com'; // product-manager en el destino
const AJENO = 'afuera@example.com'; // product-manager sólo en el workspace viejo
const SHA = 'a'.repeat(64);

async function setup() {
  const store = new InMemoryFlowStore();
  const directory = new InMemoryDirectoryStore();
  const admin = new InMemoryAdminStore();
  await directory.upsertMember({ email: MIEMBRO, workspace_id: 'nuevo', roles: ['product-manager'] });
  await directory.upsertMember({ email: AJENO, workspace_id: 'viejo', roles: ['product-manager'] });

  let flow = await store.createFlow({ tenant_id: 't1', project: 'viejo', slug: 'mi-flow', title: 'Mi flow' });
  flow = await store.updateFlow(flow.flow_id, { prd_ref: { sha256: SHA, url: 'https://docs.example.com/prd' } });
  await store.appendEvent({ flow_id: flow.flow_id, type: 'prd.submitted', actor: 'autor@example.com', payload: { sha256: SHA } });
  flow = await seedFlowStatus(store, flow.flow_id, { status: 'prd_in_review', current_phase: 'prd' });
  const link = await issueApprovalLink({ store, flow, artifact: 'prd', requestedBy: 'autor@example.com', publicUrl: 'https://sdlc.example.com' });
  const token = link.url.split('/approve/')[1]!;
  // La unión ocurre con el link ya emitido.
  store.archiveFlow(flow.flow_id, 'viejo', 'nuevo');

  const app = Fastify();
  registerApprovalRoutes(app, { flowStore: store, directory, adminStore: admin, sessionSecret: SECRET });
  await app.ready();
  return { app, store, flow, token };
}

const cookieFor = (email: string) => `${APPROVER_COOKIE}=${createApproverSession(SECRET, email)}`;

async function estado(c: Awaited<ReturnType<typeof setup>>) {
  return JSON.stringify({
    approvals: await c.store.listApprovals(c.flow.flow_id),
    events: await c.store.listEvents(c.flow.flow_id),
    flow: await c.store.getFlow(c.flow.flow_id),
    link: await c.store.getApprovalRequest(hashApprovalToken(c.token)),
  });
}

describe('link de aprobación de un flow archivado', () => {
  it('GET: miembro del destino recibe 410 que nombra el workspace nuevo, sin formulario', async () => {
    const c = await setup();
    const r = await c.app.inject({ method: 'GET', url: `/approve/${c.token}`, headers: { cookie: cookieFor(MIEMBRO) } });
    expect(r.statusCode).toBe(410);
    expect(r.body).toContain('<b>nuevo</b>');
    expect(r.body).not.toContain('<form');
  });

  it('GET: quien no es miembro del destino recibe 410 genérico, sin nombres de workspace', async () => {
    const c = await setup();
    const r = await c.app.inject({ method: 'GET', url: `/approve/${c.token}`, headers: { cookie: cookieFor(AJENO) } });
    expect(r.statusCode).toBe(410);
    expect(r.body).not.toContain('<b>nuevo</b>');
    expect(r.body).not.toContain('viejo');
  });

  it('POST (con CSRF y slug válidos): 410, sin aprobación, sin eventos y sin marcar el link como usado', async () => {
    const c = await setup();
    const antes = await estado(c);
    for (const email of [MIEMBRO, AJENO]) {
      const r = await c.app.inject({
        method: 'POST',
        url: `/approve/${c.token}`,
        headers: { cookie: cookieFor(email), 'content-type': 'application/x-www-form-urlencoded' },
        payload: new URLSearchParams({ csrf: csrfToken(SECRET, hashApprovalToken(c.token), email), slug: 'mi-flow' }).toString(),
      });
      expect(r.statusCode).toBe(410);
    }
    expect(await estado(c)).toBe(antes);
    expect((await c.store.getApprovalRequest(hashApprovalToken(c.token)))?.used_at).toBeUndefined();
  });
});
