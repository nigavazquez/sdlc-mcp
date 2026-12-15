import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { notionSecretKey, notionSecretRef, runServerCredentials, type NotionFlags } from '../src/server/credentials.js';
import { maskEnv } from '../src/server/files.js';
import type { Docker, ServerPrompter } from '../src/server/types.js';

/** Historia #457: `sdlc server credentials notion`. Fetch, docker y prompter falsos: nunca toca Notion real. */

const TOKEN = 'ntn_tokenDeNotionMuySecreto1234ABCD';
const DS = '0123456789abcdef0123456789abcdef';
const FLAGS: NotionFlags = { workspace: 'prj', dataSource: DS, token: TOKEN };

let home: string;
let lines: string[];
const out = () => lines.join('\n');
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-cred-notion-'));
  lines = [];
});

class FakeDocker implements Docker {
  calls: string[][] = [];
  async composeVersion() {
    return '2.29.1';
  }
  async compose(_d: string, args: string[]) {
    this.calls.push(args);
    return { code: 0, output: '' };
  }
  async composeAuth() {
    return { code: 0, stdout: '' };
  }
}

function notionFetch(o: { me?: number; ds?: number } = {}) {
  const urls: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    urls.push(u);
    headers.push(init?.headers as Record<string, string>);
    if (u.endsWith('/v1/users/me')) return new Response(JSON.stringify({ name: 'sdlc-mcp pruebas' }), { status: o.me ?? 200 });
    if (u.includes('/v1/data_sources/')) return new Response('{}', { status: o.ds ?? 200 });
    throw new Error(`fetch inesperado ${u}`);
  }) as typeof fetch;
  return { f, urls, headers };
}

const noPrompt: ServerPrompter = {
  ask: async (q) => {
    throw new Error(`no debería preguntar: ${q}`);
  },
  secret: async (q) => {
    throw new Error(`no debería preguntar: ${q}`);
  },
  confirm: async () => {
    throw new Error('no debería confirmar');
  },
};

function instance() {
  const dir = join(home, '.sdlc', 'servers', 'nigav');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.env'), 'PUBLIC_URL=http://localhost:3199\nSDLC_PORT=3199\n', { mode: 0o600 });
  return dir;
}

function run(fetchFn: typeof fetch, docker: Docker = new FakeDocker(), notion: NotionFlags = FLAGS) {
  return runServerCredentials({
    home,
    name: 'nigav',
    kind: 'notion',
    notion,
    yes: true,
    prompter: noPrompt,
    docker,
    fetch: fetchFn,
    log: (l) => lines.push(l),
    waitHealthy: async () => true,
  });
}

describe('sdlc server credentials notion', () => {
  it('token válido y base compartida: valida /users/me y la base, escribe SECRET_NOTION_PRJ y muestra el secret_ref', async () => {
    const dir = instance();
    const docker = new FakeDocker();
    const n = notionFetch();
    expect(await run(n.f, docker)).toBe(0);
    expect(n.urls).toEqual(['https://api.notion.com/v1/users/me', `https://api.notion.com/v1/data_sources/${DS}`]);
    expect(n.headers[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(n.headers[0]?.['notion-version']).toBe('2026-12-01');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`SECRET_NOTION_PRJ=${TOKEN}`);
    expect(docker.calls).toEqual([['up', '-d', '--force-recreate', '--no-deps', 'server']]);
    expect(out()).toContain('aws-sm://notion-prj');
    expect(out()).not.toContain(TOKEN);
    expect(out()).toContain('SECRET_NOTION_PRJ=…ABCD');
  });

  it('token inválido: no guarda nada, no recrea y explica que fue rechazado sin mostrarlo', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    const docker = new FakeDocker();
    const n = notionFetch({ me: 401 });
    expect(await run(n.f, docker)).toBe(1);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
    expect(docker.calls).toEqual([]);
    expect(out()).toContain('Notion rechazó el token (401)');
    expect(out()).not.toContain(TOKEN);
    expect(n.urls).toEqual(['https://api.notion.com/v1/users/me']);
  });

  it('base no compartida (404) con --data-source: avisa y no guarda el secreto', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    const docker = new FakeDocker();
    expect(await run(notionFetch({ ds: 404 }).f, docker)).toBe(1);
    expect(out()).toContain('no está compartida con la integración');
    expect(out()).not.toContain(TOKEN);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
    expect(docker.calls).toEqual([]);
  });

  it('base con 403: pide las capabilities y no guarda', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    expect(await run(notionFetch({ ds: 403 }).f)).toBe(1);
    expect(out()).toContain('Read content');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
  });

  it('sin --data-source guarda igual y avisa que no verificó la base', async () => {
    const dir = instance();
    const n = notionFetch();
    expect(await run(n.f, new FakeDocker(), { workspace: 'prj', token: TOKEN })).toBe(0);
    expect(n.urls).toEqual(['https://api.notion.com/v1/users/me']);
    expect(out()).toContain('no se verificó que la base esté compartida');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('SECRET_NOTION_PRJ=');
  });

  it('un --data-source que no es un id falla sin hacer ningún request', async () => {
    instance();
    const n = notionFetch();
    expect(await run(n.f, new FakeDocker(), { ...FLAGS, dataSource: '../users' })).toBe(1);
    expect(n.urls).toEqual([]);
    expect(out()).toContain('id de la base');
  });

  it('interactivo: pregunta lo que falta y el token con secret()', async () => {
    const dir = instance();
    const asked: string[] = [];
    const prompter: ServerPrompter = {
      ask: async (q) => (asked.push(q), 'prj'),
      secret: async (q) => (asked.push(q), TOKEN),
      confirm: async () => true,
    };
    const r = await runServerCredentials({
      home,
      name: 'nigav',
      kind: 'notion',
      notion: {},
      prompter,
      docker: new FakeDocker(),
      fetch: notionFetch().f,
      log: (l) => lines.push(l),
      waitHealthy: async () => true,
    });
    expect(r).toBe(0);
    expect(asked).toContain('Token de la integración de Notion');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('SECRET_NOTION_PRJ=');
    expect(out()).not.toContain(TOKEN);
  });
});

describe('helpers de Notion', () => {
  it('secret_ref, variable del .env y máscara', () => {
    expect(notionSecretRef('PRJ')).toBe('aws-sm://notion-prj');
    expect(notionSecretKey('mi-ws')).toBe('SECRET_NOTION_MI_WS');
    expect(maskEnv(`SECRET_NOTION_PRJ=${TOKEN}`)).toBe('SECRET_NOTION_PRJ=…ABCD');
  });
});
