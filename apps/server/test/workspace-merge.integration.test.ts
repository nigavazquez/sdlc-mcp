import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { applyMigrations, createPostgresDriver } from '../src/state/migrate.js';
import { PostgresGateStore } from '../src/gate/postgres.js';
import { PostgresEvalStore } from '../src/evals/postgres.js';
import { PostgresOAuthStore } from '../src/oauth/oauth-postgres.js';
import { MERGE_TABLES, planMerge, runMerge, untreatedWorkspaceColumns, type MergeOptions } from '../src/workspaces/merge.js';
import { openPostgres, runWorkspaces, type ScriptIo } from '../src/scripts/workspaces.js';

/**
 * Historia #632: unión de workspaces contra Postgres real. Base propia (se crea y se borra), así no
 * se pisa con otras suites. Sin TEST_DATABASE_URL se saltea (el CI no lo define); la cobertura de
 * tablas nuevas (criterio 5) corre también sin base en workspace-merge-coverage.test.ts.
 */
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIfDb = TEST_DATABASE_URL ? describe : describe.skip;
const MIGRATIONS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../migrations');
const T = 'default';
const OPTS: MergeOptions = { tenantId: T, from: ['sdlc-mcp', 'nigav-web'], into: 'nigav', copyMembers: false };

describeIfDb('unión de workspaces (Postgres)', () => {
  const DB = 'sdlc_workspace_merge_run_test';
  let admin: ReturnType<typeof postgres>;
  let sql: ReturnType<typeof postgres>;
  let url: string;

  async function wipe() {
    const rows = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> '_sdlc_migrations'`;
    await sql.unsafe(`TRUNCATE ${rows.map((r) => `"${r.table_name}"`).join(', ')} RESTART IDENTITY`);
  }

  async function flow(project: string, slug: string, status: string, extra: Record<string, unknown> = {}) {
    const id = `${T}:${project}:${slug}`;
    await sql`INSERT INTO flows (flow_id, tenant_id, project, slug, title, status, current_phase, created_at, updated_at, origin, spec_ref)
              VALUES (${id}, ${T}, ${project}, ${slug}, ${'T ' + slug}, ${status}, 'prd', '2026-01-01T10:00:00Z', '2026-01-02T10:00:00Z',
                      ${(extra.origin as string) ?? null}, ${extra.anchor ? sql.json({ external_id: extra.anchor as string, url: 'u', sha256: 's', pending_count: 0 }) : null})`;
    await sql`INSERT INTO stories (story_id, flow_id, external_id, external_url, title, acceptance_criteria, status, assignee, created_at, updated_at)
              VALUES (${id + '::1'}, ${id}, '1', ${'https://github.com/o/r/issues/' + slug}, 'S', '["a"]'::jsonb, 'merged', 'autora@example.com', '2026-01-01T11:00:00Z', '2026-01-01T12:00:00Z')`;
    await sql`INSERT INTO flow_events (flow_id, seq, type, actor, payload, ts) VALUES (${id}, 1, 'flow.created', 'autora@example.com', '{"flow_id":"x"}'::jsonb, '2026-01-01T10:00:00Z')`;
    await sql`INSERT INTO flow_approvals (id, tenant_id, flow_id, artifact, sha256, approved_by, approver_roles, self_signed, approved_at)
              VALUES (${'ap-' + slug}, ${T}, ${id}, 'prd', 'abc', 'pm@example.com', ARRAY['product-manager'], true, '2026-01-01T13:00:00Z')`;
    await sql`INSERT INTO approval_requests (token_hash, tenant_id, flow_id, artifact, sha256, requested_by, expires_at)
              VALUES (${'tok-' + slug}, ${T}, ${id}, 'prd', 'abc', 'pm@example.com', '2026-01-09T00:00:00Z')`;
    return id;
  }

  async function seedWorld() {
    await wipe();
    for (const ws of ['sdlc-mcp', 'nigav-web', 'nigav', 'otro']) {
      await sql`INSERT INTO workspaces (workspace_id, name) VALUES (${ws}, ${ws})`;
      await sql`INSERT INTO tenant_integrations (tenant_id, project, task_system, pr_provider)
                VALUES (${T}, ${ws}, ${sql.json({ kind: 'github', secret_ref: 'aws-sm://gh-' + ws, settings: {} })}, ${sql.json({ kind: 'github', settings: {} })})`;
      await sql`INSERT INTO gate_events (tenant_id, workspace_id, user_id, repo, kind, created_at)
                VALUES (${T}, ${ws}, 'autora@example.com', 'https://github.com/o/r', 'commit.allowed', '2026-01-03T00:00:00Z')`;
      await sql`INSERT INTO eval_runs (id, tenant_id, workspace_id, catalog_version, catalog_digest, trigger, threshold, pass_rate, target, agent, cases, reported_by)
                VALUES (${'er-' + ws}, ${T}, ${ws}, '1', 'd', 'manual', 0.8, 0.9, 't', 'a', '[]'::jsonb, 'autora@example.com')`;
      await sql`INSERT INTO eval_report_tokens (id, tenant_id, workspace_id, token_hash, created_by) VALUES (${'et-' + ws}, ${T}, ${ws}, ${'eh-' + ws}, 'autora@example.com')`;
      await sql`INSERT INTO release_approval_requests (token_hash, tenant_id, workspace_id, repo, tag, commit_sha, requested_by, expires_at)
                VALUES (${'rr-' + ws}, ${T}, ${ws}, ${'https://github.com/o/' + ws}, 'v1', 'sha', 'autora@example.com', '2026-01-09T00:00:00Z')`;
      await sql`INSERT INTO release_approvals (id, tenant_id, workspace_id, repo, tag, commit_sha, approved_by, approver_roles, self_signed)
                VALUES (${'ra-' + ws}, ${T}, ${ws}, ${'https://github.com/o/' + ws}, 'v1', 'sha', 'autora@example.com', ARRAY['qa'], true)`;
      await sql`INSERT INTO workspace_settings_audit (workspace_id, setting, old_value, new_value, actor)
                VALUES (${ws}, 'self_signoff', 'true'::jsonb, 'false'::jsonb, 'autora@example.com')`;
    }
    await flow('sdlc-mcp', 'uno', 'merged');
    await flow('sdlc-mcp', 'dos', 'aborted');
    await flow('nigav-web', 'tres', 'merged');
    await flow('nigav', 'propio', 'merged');
    await flow('otro', 'ajeno', 'merged');
    for (const [ws, user] of [['sdlc-mcp', 'story'], ['nigav-web', 'story'], ['otro', 'story']] as const) {
      const f = `${T}:${ws}:${ws === 'sdlc-mcp' ? 'uno' : ws === 'nigav-web' ? 'tres' : 'ajeno'}`;
      await sql`INSERT INTO gate_leases (lease_hash, tenant_id, workspace_id, kind, story_id, flow_id, user_id, expires_at)
                VALUES (${'lease-' + ws}, ${T}, ${ws}, ${user}, ${f + '::1'}, ${f}, 'autora@example.com', now() + interval '7 days')`;
    }
    await sql`INSERT INTO workspace_members (email, workspace_id, roles) VALUES
      ('autora@example.com', 'sdlc-mcp', '["developer","qa"]'::jsonb),
      ('autora@example.com', 'nigav-web', '["developer","reviewer"]'::jsonb),
      ('autora@example.com', 'nigav', '["pmo"]'::jsonb),
      ('socio@example.com', 'nigav-web', '["developer"]'::jsonb),
      ('ajeno@example.com', 'otro', '["developer"]'::jsonb)`;
  }

  /** Todo el contenido de las tablas del modelo, para comparar que no cambió nada. */
  async function dump() {
    const rows = await sql<{ table_name: string }[]>`
      SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name <> '_sdlc_migrations' ORDER BY 1`;
    const out: Record<string, unknown[]> = {};
    for (const { table_name } of rows) {
      out[table_name] = (await sql.unsafe(`SELECT to_jsonb(t) AS j FROM "${table_name}" t ORDER BY 1::text`)).map((r) => r.j as unknown).sort((a, b) =>
        JSON.stringify(a) < JSON.stringify(b) ? -1 : 1,
      );
    }
    return out;
  }

  beforeAll(async () => {
    admin = postgres(TEST_DATABASE_URL!, { max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.unsafe(`CREATE DATABASE ${DB}`);
    const u = new URL(TEST_DATABASE_URL!);
    u.pathname = `/${DB}`;
    url = u.toString();
    sql = postgres(url, { max: 4 });
    await applyMigrations({ dir: MIGRATIONS_DIR, driver: createPostgresDriver(sql), log: () => {} });
  }, 60_000);

  afterAll(async () => {
    await sql?.end({ timeout: 5 });
    if (admin) {
      await admin.unsafe(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
      await admin.end({ timeout: 5 });
    }
  });

  beforeEach(seedWorld);

  // ---------------------------------------------------------------------------------------------
  it('criterio 1: todo queda en el destino con los mismos ids, fechas y autores, y cada flow registra su origen', async () => {
    const before = await dump();
    const r = await runMerge(sql, OPTS);
    expect(r.merged).toBe(true);
    expect(r.problems).toEqual([]);
    const after = await dump();

    // Cuelgan de flow_id: idénticos fila por fila.
    for (const t of ['stories', 'flow_events', 'flow_approvals', 'approval_requests', 'tenants', 'tenant_members', 'tenant_api_keys', 'groups']) {
      expect(after[t], t).toEqual(before[t]);
    }
    // flows: sólo cambian project y merged_from; ids, fechas (incluido updated_at) y títulos igual.
    const strip = (rows: unknown[]) => rows.map((x) => { const { project: _p, merged_from: _m, ...rest } = x as Record<string, unknown>; return rest; });
    expect(strip(after.flows!)).toEqual(strip(before.flows!));
    const flows = await sql<{ flow_id: string; project: string; merged_from: string | null; updated_at: Date }[]>`SELECT flow_id, project, merged_from, updated_at FROM flows ORDER BY flow_id`;
    const byId = Object.fromEntries(flows.map((f) => [f.flow_id, f]));
    expect(byId[`${T}:sdlc-mcp:uno`]).toMatchObject({ project: 'nigav', merged_from: 'sdlc-mcp' });
    expect(byId[`${T}:sdlc-mcp:dos`]).toMatchObject({ project: 'nigav', merged_from: 'sdlc-mcp' });
    expect(byId[`${T}:nigav-web:tres`]).toMatchObject({ project: 'nigav', merged_from: 'nigav-web' });
    expect(byId[`${T}:nigav:propio`]).toMatchObject({ project: 'nigav', merged_from: null });
    expect(byId[`${T}:otro:ajeno`]).toMatchObject({ project: 'otro', merged_from: null });
    expect(byId[`${T}:sdlc-mcp:uno`]!.updated_at.toISOString()).toBe('2026-01-02T10:00:00.000Z');

    // Gate, release y evals: sólo cambia workspace_id; los demás datos igual.
    const onlyWs = (rows: unknown[]) => rows.map((x) => { const { workspace_id: _w, revoked_at: _r, ...rest } = x as Record<string, unknown>; return rest; });
    for (const t of ['gate_events', 'gate_leases', 'release_approvals', 'release_approval_requests', 'eval_runs']) {
      expect(onlyWs(after[t]!), t).toEqual(onlyWs(before[t]!));
      const left = await sql.unsafe(`SELECT count(*)::int AS n FROM "${t}" WHERE workspace_id IN ('sdlc-mcp','nigav-web')`);
      expect(left[0]!.n, t).toBe(0);
    }
    expect((await sql`SELECT count(*)::int AS n FROM gate_events WHERE workspace_id = 'nigav'`)[0]!.n).toBe(3);
    // El workspace ajeno no se toca.
    expect((await sql`SELECT count(*)::int AS n FROM gate_events WHERE workspace_id = 'otro'`)[0]!.n).toBe(1);

    // Marcas, auditoría e integraciones.
    const ws = await sql<{ workspace_id: string; merged_into: string | null }[]>`SELECT workspace_id, merged_into FROM workspaces ORDER BY 1`;
    expect(ws.filter((w) => w.merged_into).map((w) => `${w.workspace_id}>${w.merged_into}`)).toEqual(['nigav-web>nigav', 'sdlc-mcp>nigav']);
    const audit = await sql<{ workspace_id: string; old_value: { task_system?: { secret_ref?: string } }; new_value: unknown }[]>`
      SELECT workspace_id, old_value, new_value FROM workspace_settings_audit WHERE setting = 'merged_into' ORDER BY workspace_id`;
    expect(audit.map((a) => a.workspace_id)).toEqual(['nigav-web', 'sdlc-mcp']);
    expect(audit[1]!.old_value.task_system?.secret_ref).toBe('aws-sm://gh-sdlc-mcp');
    expect(audit[1]!.new_value).toEqual({ merged_into: 'nigav' });
    expect((await sql`SELECT count(*)::int AS n FROM workspace_settings_audit WHERE setting = 'self_signoff'`)[0]!.n).toBe(4);
    expect((await sql<{ project: string }[]>`SELECT project FROM tenant_integrations ORDER BY 1`).map((r) => r.project)).toEqual(['nigav', 'otro']);
    // Un reintento ya no puede: los orígenes están unidos.
    const again = await runMerge(sql, OPTS);
    expect(again.merged).toBe(false);
    expect(again.problems.map((p) => p.code)).toContain('already_merged');
  });

  // ---------------------------------------------------------------------------------------------
  describe('criterio 2: problemas del plan', () => {
    it('lista todos los problemas, sale con código 1 y la base no cambia (plan y merge)', async () => {
      await flow('sdlc-mcp', 'abierto', 'impl_in_review');
      await sql`DELETE FROM release_approvals WHERE workspace_id = 'nigav'`;
      await sql`UPDATE release_approvals SET repo = 'https://github.com/o/mismo' WHERE workspace_id IN ('sdlc-mcp', 'nigav-web')`;
      await flow('sdlc-mcp', 'anc1', 'merged', { origin: 'ticket', anchor: '34' });
      await flow('nigav-web', 'anc2', 'merged', { origin: 'ticket', anchor: '34' });
      await sql`UPDATE tenant_integrations SET task_system = NULL WHERE project = 'nigav'`;
      const before = await dump();

      const opts = { ...OPTS, from: [...OPTS.from, 'fantasma'] };
      const plan = await planMerge(sql, opts);
      expect(plan.ok).toBe(false);
      expect(plan.problems.map((p) => p.code).sort()).toEqual(
        ['open_flows', 'release_approval_conflict', 'source_not_found', 'target_without_integration', 'ticket_anchor_conflict'].sort(),
      );
      expect(plan.problems.find((p) => p.code === 'open_flows')!.items).toEqual([`${T}:sdlc-mcp:abierto (impl_in_review)`]);
      expect(await dump()).toEqual(before);

      const r = await runMerge(sql, opts);
      expect(r.merged).toBe(false);
      expect(r.problems.map((p) => p.code).sort()).toEqual(plan.problems.map((p) => p.code).sort());
      expect(await dump()).toEqual(before);
    });

    it('destino inexistente, destino entre los orígenes y workspace ya unido', async () => {
      const a = await planMerge(sql, { ...OPTS, into: 'nada' });
      expect(a.problems.map((p) => p.code)).toContain('target_not_found');
      const b = await planMerge(sql, { ...OPTS, into: 'sdlc-mcp' });
      expect(b.problems.map((p) => p.code)).toContain('target_is_source');
      await sql`UPDATE workspaces SET merged_into = 'otro', merged_at = now() WHERE workspace_id = 'nigav-web'`;
      const c = await planMerge(sql, OPTS);
      expect(c.problems.find((p) => p.code === 'already_merged')).toMatchObject({ workspace: 'nigav-web' });
    });

    it('no se encadenan uniones: A→B y después B→C se rechaza en plan y en merge sin cambiar la base', async () => {
      const first = await runMerge(sql, { ...OPTS, from: ['sdlc-mcp'], into: 'nigav' });
      expect(first.merged).toBe(true);
      const before = await dump();
      const opts = { ...OPTS, from: ['nigav'], into: 'otro' };
      const plan = await planMerge(sql, opts);
      expect(plan.ok).toBe(false);
      const p = plan.problems.find((x) => x.code === 'already_merged')!;
      expect(p.workspace).toBe('nigav');
      expect(p.message).toContain('"sdlc-mcp"');
      expect(p.message).toContain('Usá "nigav" como destino');
      const r = await runMerge(sql, opts);
      expect(r.merged).toBe(false);
      expect(r.problems.map((x) => x.code)).toContain('already_merged');
      expect(await dump()).toEqual(before);
    });

    it('un destino que ya recibió uniones puede recibir más: A→B y D→B, y los flows de A conservan su origen', async () => {
      expect((await runMerge(sql, { ...OPTS, from: ['sdlc-mcp'], into: 'nigav' })).merged).toBe(true);
      const r = await runMerge(sql, { ...OPTS, from: ['nigav-web'], into: 'nigav' });
      expect(r.merged).toBe(true);
      const m = await sql<{ flow_id: string; project: string; merged_from: string | null }[]>`SELECT flow_id, project, merged_from FROM flows ORDER BY flow_id`;
      const by = Object.fromEntries(m.map((f) => [f.flow_id, f]));
      expect(by[`${T}:sdlc-mcp:uno`]).toMatchObject({ project: 'nigav', merged_from: 'sdlc-mcp' });
      expect(by[`${T}:nigav-web:tres`]).toMatchObject({ project: 'nigav', merged_from: 'nigav-web' });
      expect(by[`${T}:nigav:propio`]).toMatchObject({ merged_from: null });
    });

    it('defensa: si algo pisa el merged_from de un flow que ya era historial, rollback', async () => {
      expect((await runMerge(sql, { ...OPTS, from: ['sdlc-mcp'], into: 'nigav' })).merged).toBe(true);
      const before = await dump();
      const r = await runMerge(sql, { ...OPTS, from: ['nigav-web'], into: 'nigav' }, {
        afterMutations: async (tx) => void (await tx`UPDATE flows SET merged_from = 'otro-origen' WHERE flow_id = ${`${T}:sdlc-mcp:uno`}`),
      });
      expect(r.merged).toBe(false);
      expect(r.verification_failures?.join('\n')).toContain('merged_from');
      const after = await dump();
      expect(after).toEqual(before);
    });

    it('filas de un origen con otro tenant_id: el plan las informa y la unión no sigue', async () => {
      await sql`INSERT INTO gate_events (tenant_id, workspace_id, user_id, repo, kind) VALUES ('otro-tenant', 'sdlc-mcp', 'u', 'r', 'commit.allowed')`;
      const before = await dump();
      const plan = await planMerge(sql, OPTS);
      const p = plan.problems.find((x) => x.code === 'other_tenant_rows')!;
      expect(p.items).toEqual(['gate_events: 1 filas del tenant "otro-tenant"']);
      const r = await runMerge(sql, OPTS);
      expect(r.merged).toBe(false);
      expect(r.problems.map((x) => x.code)).toContain('other_tenant_rows');
      expect(await dump()).toEqual(before);
    });

    it('un aviso (NOTICE) de Postgres va a stderr y no rompe la salida', async () => {
      const out: string[] = [];
      const err: string[] = [];
      const conn = openPostgres(url, { err: (l) => err.push(l) });
      try {
        await conn.sql.unsafe("DO $$ BEGIN RAISE NOTICE 'hola'; END $$");
      } finally {
        await conn.close();
      }
      expect(out).toEqual([]);
      expect(err.join('\n')).toContain('hola');
    });

    it('con --json, una excepción de la base (trigger) escribe un solo objeto con ok false y sale 1', async () => {
      await sql.unsafe(`CREATE FUNCTION falla_unir() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'dato sensible'; END $$ LANGUAGE plpgsql`);
      await sql.unsafe('CREATE TRIGGER falla_unir BEFORE UPDATE ON workspaces FOR EACH ROW EXECUTE FUNCTION falla_unir()');
      try {
        const before = await dump();
        const out: string[] = [];
        const io: ScriptIo = { out: (l) => out.push(l), err: () => {}, env: {} };
        const code = await runWorkspaces(['merge', '--from', 'sdlc-mcp,nigav-web', '--into', 'nigav', '--yes', '--json'], io, () => openPostgres(url, io));
        expect(code).toBe(1);
        expect(out).toHaveLength(1);
        const o = JSON.parse(out[0]!);
        expect(o).toMatchObject({ ok: false, merged: false, error: 'PostgresError (P0001)' });
        expect(out[0]).not.toContain('sensible');
        expect(await dump()).toEqual(before);
      } finally {
        await sql.unsafe('DROP TRIGGER falla_unir ON workspaces');
        await sql.unsafe('DROP FUNCTION falla_unir()');
      }
    });

    it('un plan sin problemas no cambia nada y cuenta lo que se movería', async () => {
      const before = await dump();
      const plan = await planMerge(sql, OPTS);
      expect(plan.ok).toBe(true);
      expect(plan.counts).toMatchObject({ flows: 3, flows_by_workspace: { 'sdlc-mcp': 2, 'nigav-web': 1 }, stories: 3, gate_leases: 2, leases_to_revoke: 2, members_to_delete: 3 });
      expect(await dump()).toEqual(before);
    });

    it('el script sale con 0, 1 y 2, y --json lleva el contrato', async () => {
      const out: string[] = [];
      const err: string[] = [];
      const io: ScriptIo = { out: (l) => out.push(l), err: (l) => err.push(l), env: {} };
      const open = () => ({ sql: postgres(url, { max: 2 }), close: async () => {} });
      const run = async (argv: string[]) => {
        const conn = open();
        try {
          return await runWorkspaces(argv, io, () => ({ sql: conn.sql, close: () => conn.sql.end({ timeout: 5 }) }));
        } catch (e) {
          await conn.sql.end({ timeout: 5 });
          throw e;
        }
      };
      expect(await run(['plan', '--from', 'sdlc-mcp,nigav-web', '--into', 'nigav', '--json'])).toBe(0);
      const json = JSON.parse(out.pop()!);
      expect(json).toMatchObject({ command: 'plan', ok: true, tenant: T, from: ['sdlc-mcp', 'nigav-web'], into: 'nigav', copy_members: false, problems: [] });
      expect(json.counts.flows).toBe(3);
      expect(typeof json.duration_ms).toBe('number');
      expect(JSON.stringify(json)).not.toContain('autora@example.com');
      expect(await run(['plan', '--from', 'sdlc-mcp', '--into', 'nada'])).toBe(1);
      expect(out.join('\n')).toContain('[target_not_found]');
      expect(await run(['merge', '--from', 'sdlc-mcp', '--into', 'nigav'])).toBe(2);
      expect(await run(['plan', '--from', 'sdlc-mcp'])).toBe(2);
      expect(await run(['otra'])).toBe(2);
      expect((await sql`SELECT count(*)::int AS n FROM flows WHERE merged_from IS NOT NULL`)[0]!.n).toBe(0);
      expect(await run(['merge', '--from', 'sdlc-mcp,nigav-web', '--into', 'nigav', '--yes', '--json'])).toBe(0);
      expect(JSON.parse(out.pop()!)).toMatchObject({ command: 'merge', ok: true, merged: true });
      expect(await run(['merge', '--from', 'sdlc-mcp', '--into', 'nigav', '--yes', '--json'])).toBe(1);
      expect(JSON.parse(out.pop()!)).toMatchObject({ ok: false, merged: false });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('criterio 3: una diferencia de conteo o de huella revierte todo', () => {
    it('si se pierde una fila (conteo), rollback completo', async () => {
      const before = await dump();
      const r = await runMerge(sql, OPTS, { afterMutations: async (tx) => void (await tx`DELETE FROM stories WHERE story_id = ${`${T}:sdlc-mcp:uno::1`}`) });
      expect(r.merged).toBe(false);
      expect(r.verification_failures?.join('\n')).toContain('stories: conteo');
      expect(await dump()).toEqual(before);
    });

    it('si cambia un dato sin cambiar el conteo (huella), rollback completo', async () => {
      const before = await dump();
      const r = await runMerge(sql, OPTS, {
        afterMutations: async (tx) => void (await tx`UPDATE flow_events SET actor = 'otra@example.com' WHERE flow_id = ${`${T}:nigav-web:tres`}`),
      });
      expect(r.merged).toBe(false);
      expect(r.verification_failures?.join('\n')).toContain('flow_events: la huella cambió');
      expect(await dump()).toEqual(before);
    });

    it('si se toca una tabla ajena a la unión (workspace otro), también se revierte', async () => {
      const before = await dump();
      const r = await runMerge(sql, OPTS, { afterMutations: async (tx) => void (await tx`UPDATE gate_events SET repo = 'x' WHERE workspace_id = 'otro'`) });
      expect(r.merged).toBe(false);
      expect(r.verification_failures?.join('\n')).toContain('gate_events');
      expect(await dump()).toEqual(before);
    });

    it('si el gancho lanza, la excepción sale y la base no cambia', async () => {
      const before = await dump();
      await expect(runMerge(sql, OPTS, { afterMutations: async () => { throw new Error('boom'); } })).rejects.toThrow('boom');
      expect(await dump()).toEqual(before);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('criterio 4: sesiones y miembros', () => {
    async function emitir() {
      const oauth = new PostgresOAuthStore({ databaseUrl: url });
      const gate = new PostgresGateStore({ databaseUrl: url });
      const evals = new PostgresEvalStore({ databaseUrl: url });
      const claims = { email: 'autora@example.com', tenant_id: T, roles: ['developer'], workspaces: { 'sdlc-mcp': ['developer'] } };
      const rt = await oauth.issueRefreshToken({ ...claims, client_id: 'c' });
      const rtAjeno = await oauth.issueRefreshToken({ email: 'ajeno@example.com', tenant_id: T, roles: ['developer'], workspaces: { otro: ['developer'] }, client_id: 'c' });
      const code = await oauth.issueCode({ ...claims, client_id: 'c', redirect_uri: 'http://x', code_challenge: 'cc' });
      return { oauth, gate, evals, rt, rtAjeno, code };
    }

    it('un refresh token, un código, un lease y un token de evals de los orígenes se rechazan', async () => {
      const { oauth, gate, evals, rt, rtAjeno, code } = await emitir();
      try {
        const r = await runMerge(sql, OPTS);
        expect(r.merged).toBe(true);
        expect(await oauth.consumeRefreshToken(rt)).toBeNull();
        expect(await oauth.consumeCode(code)).toBeNull();
        // Los de una persona ajena a los orígenes siguen valiendo.
        expect(await oauth.consumeRefreshToken(rtAjeno)).not.toBeNull();
        const lease = await gate.getLease('lease-sdlc-mcp');
        expect(lease?.revoked_at).not.toBeNull();
        expect(lease?.workspace_id).toBe('nigav');
        expect(await gate.bindAndRenew('lease-sdlc-mcp', { repo: 'r', branch: 'b', expires_at: new Date(Date.now() + 1e6).toISOString() })).toBeUndefined();
        expect((await gate.getLease('lease-otro'))?.revoked_at).toBeNull();
        const tok = await evals.findTokenByHash('eh-nigav-web');
        expect(tok?.revoked_at).not.toBeNull();
        expect(tok?.workspace_id).toBe('nigav-web');
        expect((await evals.findTokenByHash('eh-otro'))?.revoked_at).toBeNull();
        expect((await evals.findTokenByHash('eh-nigav'))?.revoked_at).toBeNull();
      } finally {
        await Promise.all([oauth.close(), gate.close(), evals.close()]);
      }
    });

    it('un ex miembro cuya sesión todavía lista un origen también se revoca; las sesiones ajenas no se tocan', async () => {
      const oauth = new PostgresOAuthStore({ databaseUrl: url });
      try {
        const claimsEx = { email: 'exmiembro@example.com', tenant_id: T, roles: ['developer'], workspaces: { 'nigav-web': ['developer'], otro: ['developer'] } };
        const rtEx = await oauth.issueRefreshToken({ ...claimsEx, client_id: 'c' });
        const codeEx = await oauth.issueCode({ ...claimsEx, client_id: 'c', redirect_uri: 'http://x', code_challenge: 'cc' });
        const ajeno = { email: 'ajeno@example.com', tenant_id: T, roles: ['developer'], workspaces: { otro: ['developer'] } };
        const rtAjeno = await oauth.issueRefreshToken({ ...ajeno, client_id: 'c' });
        const codeAjeno = await oauth.issueCode({ ...ajeno, client_id: 'c', redirect_uri: 'http://x', code_challenge: 'cc' });
        const plan = await planMerge(sql, OPTS);
        expect(plan.counts).toMatchObject({ refresh_tokens_to_revoke: 1, oauth_codes_to_delete: 1 });
        expect((await runMerge(sql, OPTS)).merged).toBe(true);
        expect(await oauth.consumeRefreshToken(rtEx)).toBeNull();
        expect(await oauth.consumeCode(codeEx)).toBeNull();
        expect(await oauth.consumeRefreshToken(rtAjeno)).not.toBeNull();
        expect(await oauth.consumeCode(codeAjeno)).not.toBeNull();
      } finally {
        await oauth.close();
      }
    });

    it('un revoked_at puesto por error en una sesión ajena revierte la unión', async () => {
      const oauth = new PostgresOAuthStore({ databaseUrl: url });
      try {
        const rtAjeno = await oauth.issueRefreshToken({ email: 'ajeno@example.com', tenant_id: T, roles: ['developer'], workspaces: { otro: ['developer'] }, client_id: 'c' });
        const before = await dump();
        const r = await runMerge(sql, OPTS, {
          afterMutations: async (tx) => void (await tx`UPDATE oauth_refresh_tokens SET revoked_at = now() WHERE email = 'ajeno@example.com'`),
        });
        expect(r.merged).toBe(false);
        expect(r.verification_failures?.join('\n')).toContain('oauth_refresh_tokens: la huella cambió');
        expect(await dump()).toEqual(before);
        expect(await oauth.consumeRefreshToken(rtAjeno)).not.toBeNull();
      } finally {
        await oauth.close();
      }
    });

    it('sin --copy-members los miembros de los orígenes se borran y el destino queda como estaba', async () => {
      const r = await runMerge(sql, OPTS);
      expect(r.merged).toBe(true);
      const m = await sql<{ email: string; workspace_id: string; roles: string[] }[]>`SELECT email, workspace_id, roles FROM workspace_members ORDER BY 1, 2`;
      expect(m).toEqual([
        { email: 'ajeno@example.com', workspace_id: 'otro', roles: ['developer'] },
        { email: 'autora@example.com', workspace_id: 'nigav', roles: ['pmo'] },
      ]);
    });

    it('con --copy-members los miembros pasan al destino sumando roles', async () => {
      const plan = await planMerge(sql, { ...OPTS, copyMembers: true });
      expect(plan.members.map((p) => ({ email: p.email, roles: p.roles }))).toEqual([
        { email: 'a***@example.com', roles: ['pmo', 'developer', 'reviewer', 'qa'] },
        { email: 's***@example.com', roles: ['developer'] },
      ]);
      expect(plan.counts.members_to_copy).toBe(1);
      const r = await runMerge(sql, { ...OPTS, copyMembers: true });
      expect(r.merged).toBe(true);
      const m = await sql<{ email: string; workspace_id: string; roles: string[] }[]>`SELECT email, workspace_id, roles FROM workspace_members ORDER BY 1, 2`;
      expect(m).toEqual([
        { email: 'ajeno@example.com', workspace_id: 'otro', roles: ['developer'] },
        { email: 'autora@example.com', workspace_id: 'nigav', roles: ['pmo', 'developer', 'reviewer', 'qa'] },
        { email: 'socio@example.com', workspace_id: 'nigav', roles: ['developer'] },
      ]);
    });
  });

  // ---------------------------------------------------------------------------------------------
  it('criterio 5 (contra la base real): toda tabla y columna de workspace está cubierta', async () => {
    const cols = await sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`;
    const schema: Record<string, string[]> = {};
    for (const c of cols) (schema[c.table_name] ??= []).push(c.column_name);
    expect(untreatedWorkspaceColumns(schema)).toEqual([]);
    // Si una tabla nueva apareciera sin tratar, el mensaje la nombra.
    await sql`CREATE TABLE tabla_nueva_sin_tratar (id text PRIMARY KEY, workspace_id text)`;
    try {
      const cols2 = await sql<{ table_name: string; column_name: string }[]>`
        SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`;
      const s2: Record<string, string[]> = {};
      for (const c of cols2) (s2[c.table_name] ??= []).push(c.column_name);
      expect(untreatedWorkspaceColumns(s2).join('\n')).toContain('tabla_nueva_sin_tratar');
    } finally {
      await sql`DROP TABLE tabla_nueva_sin_tratar`;
    }
    expect(Object.keys(MERGE_TABLES).length).toBeGreaterThan(20);
  });

  it('las tablas se bloquean para escritura durante la unión (otra sesión espera)', async () => {
    let writerDone = false;
    const writer = postgres(url, { max: 1 });
    const r = await runMerge(sql, OPTS, {
      afterMutations: async () => {
        const p = writer`INSERT INTO gate_events (tenant_id, workspace_id, user_id, repo, kind) VALUES (${T}, 'otro', 'u', 'r', 'commit.allowed')`.then(() => { writerDone = true; });
        await new Promise((res) => setTimeout(res, 400));
        expect(writerDone).toBe(false);
        void p;
      },
    });
    expect(r.merged).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(writerDone).toBe(true);
    await writer.end({ timeout: 5 });
  });
});
