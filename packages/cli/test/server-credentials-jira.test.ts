import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { jiraSecretKey, jiraSecretRef, normalizeJiraSite, runServerCredentials, type JiraFlags } from '../src/server/credentials.js';
import { maskEnv } from '../src/server/files.js';
import type { Docker, ServerPrompter } from '../src/server/types.js';

/** Historia #273: `sdlc server credentials jira`. Fetch, docker y prompter falsos: nunca toca Jira real. */

const TOKEN = 'ATATT3xFfGF0-token-jira-muy-secreto-QWER';
const FLAGS: JiraFlags = { site: 'acme', project: 'prj', email: 'bot@acme.com', workspace: 'prj', token: TOKEN };

let home: string;
let lines: string[];
const out = () => lines.join('\n');
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-cred-jira-'));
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

interface JiraOpts {
  me?: number;
  project?: number;
  perms?: Record<string, boolean>;
}
function jiraFetch(o: JiraOpts = {}) {
  const urls: string[] = [];
  const auth: string[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    urls.push(u);
    auth.push((init?.headers as Record<string, string>)?.authorization ?? '');
    if (u.endsWith('/myself')) return new Response(JSON.stringify({ displayName: 'Bot' }), { status: o.me ?? 200 });
    if (u.includes('/project/')) return new Response('{}', { status: o.project ?? 200 });
    if (u.includes('/mypermissions')) {
      const perms = o.perms ?? { BROWSE_PROJECTS: true };
      return new Response(JSON.stringify({ permissions: Object.fromEntries(Object.entries(perms).map(([k, v]) => [k, { havePermission: v }])) }));
    }
    throw new Error(`fetch inesperado ${u}`);
  }) as typeof fetch;
  return { f, urls, auth };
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

type Deps = Parameters<typeof runServerCredentials>[0];

function runWith(fetchFn: typeof fetch, docker: Docker = new FakeDocker(), over: Partial<Deps> = {}) {
  return runServerCredentials({
    home,
    name: 'nigav',
    kind: 'jira',
    jira: FLAGS,
    yes: true,
    prompter: noPrompt,
    docker,
    fetch: fetchFn,
    log: (l) => lines.push(l),
    waitHealthy: async () => true,
    ...over,
  });
}

describe('sdlc server credentials jira', () => {
  it('token válido: valida myself, project y mypermissions, escribe SECRET_JIRA_PRJ, recrea el server y muestra el secret_ref', async () => {
    const dir = instance();
    const docker = new FakeDocker();
    const j = jiraFetch();
    expect(await runWith(j.f, docker)).toBe(0);
    expect(j.urls).toEqual([
      'https://acme.atlassian.net/rest/api/3/myself',
      'https://acme.atlassian.net/rest/api/3/project/PRJ',
      expect.stringMatching(/^https:\/\/acme\.atlassian\.net\/rest\/api\/3\/mypermissions\?projectKey=PRJ&permissions=BROWSE_PROJECTS,ADD_COMMENTS/),
    ]);
    expect(j.auth[0]).toBe(`Basic ${Buffer.from(`bot@acme.com:${TOKEN}`).toString('base64')}`);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(`SECRET_JIRA_PRJ=bot@acme.com:${TOKEN}`);
    expect(docker.calls).toEqual([['up', '-d', '--force-recreate', '--no-deps', 'server']]);
    expect(out()).toContain('aws-sm://jira-prj');
  });

  it('token inválido: no escribe nada, no recrea y el error dice qué corregir', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    const docker = new FakeDocker();
    expect(await runWith(jiraFetch({ me: 401 }).f, docker)).toBe(1);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
    expect(docker.calls).toEqual([]);
    expect(out()).toContain('generá un API token nuevo');
    expect(out()).not.toContain(TOKEN);
  });

  it('proyecto que no se ve, o sin Browse projects: no escribe nada', async () => {
    const dir = instance();
    const antes = readFileSync(join(dir, '.env'), 'utf8');
    for (const [o, msg] of [
      [{ project: 404 }, 'no ve el proyecto PRJ'],
      [{ perms: { BROWSE_PROJECTS: false } }, 'no tiene "Browse projects"'],
    ] as const) {
      lines = [];
      expect(await runWith(jiraFetch(o).f)).toBe(1);
      expect(out()).toContain(msg);
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(antes);
    }
  });

  it('con permisos de escritura avisa y recomienda Browse projects, sin bloquear', async () => {
    const dir = instance();
    const f = jiraFetch({ perms: { BROWSE_PROJECTS: true, EDIT_ISSUES: true, ADD_COMMENTS: true } }).f;
    expect(await runWith(f)).toBe(0);
    expect(out()).toContain('también puede escribir (ADD_COMMENTS, EDIT_ISSUES)');
    expect(out()).toContain('sólo "Browse projects"');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('SECRET_JIRA_PRJ=');
  });

  it('sin preguntas con todos los flags, y el token nunca aparece en la salida', async () => {
    instance();
    expect(await runWith(jiraFetch().f)).toBe(0);
    expect(out()).not.toContain(TOKEN);
    expect(out()).toContain('…QWER');
    expect(out()).toContain('SECRET_JIRA_PRJ=…');
  });

  it('interactivo: pregunta lo que falta y el token con secret()', async () => {
    const dir = instance();
    const asked: string[] = [];
    const answers: Record<string, string> = {
      'Sitio de Jira (ej. acme.atlassian.net)': 'https://acme.atlassian.net/',
      'Clave del proyecto (ej. PRJ)': 'PRJ',
      'Email del usuario de servicio': 'bot@acme.com',
    };
    const prompter: ServerPrompter = {
      ask: async (q, d) => (asked.push(q), answers[q] ?? d ?? ''),
      secret: async (q) => (asked.push(q), TOKEN),
      confirm: async () => true,
    };
    expect(await runWith(jiraFetch().f, new FakeDocker(), { jira: {}, yes: false, prompter })).toBe(0);
    expect(asked).toContain('API token de Jira');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain('SECRET_JIRA_PRJ=bot@acme.com:');
    expect(out()).not.toContain(TOKEN);
  });
});

describe('helpers de Jira', () => {
  it('normaliza el sitio, la clave del .env y el secret_ref', () => {
    expect(normalizeJiraSite('acme')).toBe('acme.atlassian.net');
    expect(normalizeJiraSite('https://Acme.atlassian.net/jira')).toBe('acme.atlassian.net');
    expect(jiraSecretKey('mi-ws')).toBe('SECRET_JIRA_MI_WS');
    expect(jiraSecretRef('PRJ')).toBe('aws-sm://jira-prj');
  });

  it('maskEnv tapa SECRET_JIRA_*', () => {
    expect(maskEnv(`SECRET_JIRA_PRJ=bot@acme.com:${TOKEN}`)).toBe('SECRET_JIRA_PRJ=…QWER');
  });
});
