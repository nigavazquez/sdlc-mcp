import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { runServerDoctor, type DoctorDeps } from '../src/server/doctor.js';
import type { WorkspaceRow } from '../src/server/doctor-workspaces.js';
import type { DockerOps } from '../src/server/types.js';
import type { ServerState } from '../src/server/files.js';

/** Historia #457: `sdlc server doctor` con Notion. Docker y Notion son falsos. */

const TOKEN = 'ntn_tokenDeNotionMuySecreto1234ABCD';
const DS = '0123456789abcdef0123456789abcdef';
let home: string;
let lines: string[];
let notionCalls: string[];
const dir = () => join(home, '.sdlc', 'servers', 'nigav');
const out = () => lines.join('\n');

class FakeDocker implements DockerOps {
  constructor(private readonly rows: WorkspaceRow[]) {}
  async composeVersion() { return '2.29.1'; }
  async composeAuth() { return { code: 1, stdout: '' }; }
  async pull() { return { code: 0, output: '' }; }
  async composeCapture() { return { code: 0, stdout: Buffer.alloc(0), stderr: '' }; }
  async composeInput() { return { code: 0, output: '' }; }
  async compose(_d: string, args: string[]) {
    if (args[0] === 'ps') {
      return { code: 0, output: ['postgres', 'server', 'diagrams'].map((s) => JSON.stringify({ Service: s, State: 'running', Health: 'healthy' })).join('\n') };
    }
    if (args.includes('--check')) return { code: 0, output: '' };
    if (args[0] === 'exec') return { code: 0, output: `${JSON.stringify(this.rows)}\n` };
    return { code: 0, output: '' };
  }
}

function instance(extraEnv = '') {
  mkdirSync(dir(), { recursive: true });
  chmodSync(dir(), 0o700);
  const st: ServerState = {
    version: 1, name: 'nigav', image: 'ghcr.io/nigavazquez/sdlc-mcp', current: '0.0.2', previous: '0.0.1',
    public_url: 'http://localhost:3199', created_at: '2026-11-01T00:00:00.000Z',
    backups: [{ file: 'b.sql.gz', version: '0.0.1', at: '2026-11-28T00:00:00.000Z' }], history: [],
  };
  writeFileSync(join(dir(), 'state.json'), JSON.stringify(st), { mode: 0o600 });
  writeFileSync(join(dir(), '.env'), `PUBLIC_URL=http://localhost:3199\nSDLC_PORT=3199\n${extraEnv}`, { mode: 0o600 });
  writeFileSync(join(dir(), 'compose.yml'), 'name: sdlc-nigav\n', { mode: 0o600 });
}

const PROPS = {
  Name: { type: 'title' }, Tipo: { type: 'select' }, Estado: { type: 'status' }, Padre: { type: 'relation' },
  Componente: { type: 'select' }, 'Bloqueado por': { type: 'relation' }, Etiquetas: { type: 'multi_select' },
};
type World = { me?: number; ds?: number; props?: Record<string, { type: string }>; throws?: boolean };

function deps(rows: WorkspaceRow[], w: World = {}): DoctorDeps {
  const f = (async (url: string, init?: RequestInit) => {
    if (url.includes('127.0.0.1')) {
      return new Response(JSON.stringify({ ok: true, version: '0.0.2', setup: { oidc: true, docstore: true, pr_provider: true } }));
    }
    notionCalls.push(`${url} ${(init?.headers as Record<string, string>).authorization}`);
    if (w.throws) throw new Error('getaddrinfo ENOTFOUND');
    if (url.endsWith('/v1/users/me')) return new Response('{}', { status: w.me ?? 200 });
    return new Response(JSON.stringify({ properties: w.props ?? PROPS }), { status: w.ds ?? 200 });
  }) as unknown as typeof fetch;
  return { home, name: 'nigav', docker: new FakeDocker(rows), fetch: f, log: (l) => lines.push(l), now: () => new Date('2026-11-29T12:00:00.000Z') };
}

const ws = (settings: Record<string, unknown> = {}): WorkspaceRow => ({
  project: 'prj',
  task_system: { kind: 'notion', secret_ref: 'aws-sm://notion-prj', settings: { data_source_id: DS, ...settings } },
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-doctor-notion-'));
  lines = [];
  notionCalls = [];
});

describe('sdlc server doctor: Notion (#457)', () => {
  it('sano: muestra notion responde, notion base y notion propiedades en verde y no imprime el token', async () => {
    instance(`SECRET_NOTION_PRJ=${TOKEN}\n`);
    const r = await runServerDoctor(deps([ws()]));
    expect(r.exitCode, out()).toBe(0);
    for (const n of ['notion responde', 'notion base', 'notion propiedades']) {
      expect(r.results.find((x) => x.name === `workspace prj: ${n}`)?.status, n).toBe('ok');
    }
    expect(out()).not.toContain(TOKEN);
    expect(notionCalls.every((c) => c.startsWith('https://api.notion.com/v1/'))).toBe(true);
  });

  it('falta la variable del secret_ref: falla y no llama a Notion', async () => {
    instance();
    const r = await runServerDoctor(deps([ws()]));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('falta SECRET_NOTION_PRJ en el .env');
    expect(notionCalls).toEqual([]);
  });

  it('token rechazado (401), base no compartida (404), sin capabilities (403) y red caída', async () => {
    instance(`SECRET_NOTION_PRJ=${TOKEN}\n`);
    for (const [w, msg] of [
      [{ me: 401 }, 'Notion rechazó el token (401)'],
      [{ ds: 404 }, 'no está compartida con la integración'],
      [{ ds: 403 }, 'faltan capabilities'],
      [{ throws: true }, 'no pude conectar con Notion'],
    ] as const) {
      lines = [];
      const r = await runServerDoctor(deps([ws()], w));
      expect(r.exitCode).toBe(2);
      expect(out()).toContain(msg);
    }
  });

  it('#537: /users/me responde y la base falla por red: una sola línea fail, la de notion base', async () => {
    instance(`SECRET_NOTION_PRJ=${TOKEN}\n`);
    const d = deps([ws()]);
    d.fetch = (async (url: string) => {
      if (url.endsWith('/v1/users/me')) return new Response('{}', { status: 200 });
      throw new Error('ETIMEDOUT');
    }) as unknown as typeof fetch;
    const r = await runServerDoctor(d);
    expect(r.exitCode).toBe(2);
    const notion = r.results.filter((x) => x.name.startsWith('workspace prj: notion'));
    expect(notion.filter((x) => x.status === 'fail').map((x) => x.name)).toEqual(['workspace prj: notion base']);
    expect(notion.filter((x) => x.name === 'workspace prj: notion responde').map((x) => x.status)).toEqual(['ok']);
  });

  it('propiedades que faltan o de otro tipo, y nombres de settings.properties', async () => {
    instance(`SECRET_NOTION_PRJ=${TOKEN}\n`);
    const { Estado: _e, ...sinEstado } = PROPS;
    let r = await runServerDoctor(deps([ws()], { props: { ...sinEstado, Tipo: { type: 'rich_text' } } }));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('falta "Estado" (tiene que ser status)');
    expect(out()).toContain('"Tipo" es rich_text y tiene que ser select');
    lines = [];
    r = await runServerDoctor(deps([ws({ properties: { status: 'Status' } })], { props: { ...sinEstado, Status: { type: 'status' } } }));
    expect(r.exitCode, out()).toBe(0);
  });

  it('origen ticket con Notion: component_map vacío falla, con mapa pasa', async () => {
    instance(`SECRET_NOTION_PRJ=${TOKEN}\n`);
    let r = await runServerDoctor(deps([{ ...ws(), process: { flow_origins: ['ticket'] } }]));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('component_map');
    lines = [];
    r = await runServerDoctor(deps([{ ...ws({ component_map: { a: { repo: 'o/r', base_branch: 'main' } } }), process: { flow_origins: ['ticket'] } }]));
    expect(r.exitCode, out()).toBe(0);
  });
});
