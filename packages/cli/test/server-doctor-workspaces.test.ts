import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { runServerDoctor, type DoctorDeps } from '../src/server/doctor.js';
import { jiraSecretKey, jiraSecretRef } from '../src/server/credentials.js';
import type { WorkspaceRow } from '../src/server/doctor-workspaces.js';
import { secretEnvName } from '../src/server/secrets.js';
import type { DockerOps } from '../src/server/types.js';
import type { ServerState } from '../src/server/files.js';

/**
 * Historia #275: `sdlc server doctor` suma chequeos por workspace con Jira, process o varios
 * destinos de documentos. Docker y Jira son falsos: no se le pega a Jira real.
 */

let home: string;
let lines: string[];
let jiraCalls: string[];
const dir = () => join(home, '.sdlc', 'servers', 'nigav');
const out = () => lines.join('\n');

class FakeDocker implements DockerOps {
  constructor(private readonly rows: WorkspaceRow[] | 'fail') {}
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
    if (args[0] === 'exec') {
      return this.rows === 'fail' ? { code: 1, output: 'boom' } : { code: 0, output: `${JSON.stringify(this.rows)}\n` };
    }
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

type JiraWorld = { myself?: number; project?: number; perms?: Record<string, boolean>; throws?: boolean };

function deps(rows: WorkspaceRow[] | 'fail', jira: JiraWorld = {}): DoctorDeps {
  const f = (async (url: string) => {
    if (url.includes('127.0.0.1')) {
      return new Response(JSON.stringify({ ok: true, version: '0.0.2', setup: { oidc: true, docstore: true, pr_provider: true } }));
    }
    jiraCalls.push(url);
    if (jira.throws) throw new Error('getaddrinfo ENOTFOUND');
    if (url.includes('/myself')) return new Response('{}', { status: jira.myself ?? 200 });
    if (url.includes('/mypermissions')) {
      const permissions = Object.fromEntries(
        ['BROWSE_PROJECTS', 'ADD_COMMENTS', 'CREATE_ISSUES', 'EDIT_ISSUES', 'TRANSITION_ISSUES'].map((p) => [p, { havePermission: jira.perms?.[p] ?? p === 'BROWSE_PROJECTS' }]),
      );
      return new Response(JSON.stringify({ permissions }));
    }
    return new Response('{}', { status: jira.project ?? 200 });
  }) as unknown as typeof fetch;
  return { home, name: 'nigav', docker: new FakeDocker(rows), fetch: f, log: (l) => lines.push(l), now: () => new Date('2026-11-29T12:00:00.000Z') };
}

const jiraWs = (over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({
  project: 'prj',
  task_system: {
    kind: 'jira',
    secret_ref: 'aws-sm://jira-prj',
    settings: { site: 'acme.atlassian.net', project_key: 'PRJ', component_map: { backoffice: { repo: 'org/backoffice', base_branch: 'release' } } },
  },
  process: { flow_origins: ['ticket', 'standard'] },
  ...over,
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-doctor-ws-'));
  lines = [];
  jiraCalls = [];
});

describe('sdlc server doctor: workspaces con configuración nueva (#275)', () => {
  it('Jira sano: variable en el .env, responde, ve el proyecto y no tiene permisos de más', async () => {
    instance('SECRET_JIRA_PRJ=\'me@acme.com:s3cr3t-api-tk\'\n');
    const r = await runServerDoctor(deps([jiraWs()]));
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('workspace prj: jira: secret_ref aws-sm://jira-prj (SECRET_JIRA_PRJ en el .env)');
    expect(out()).toContain('acme.atlassian.net responde y el token ve el proyecto PRJ');
    expect(out()).toContain('el token no tiene permisos de escritura de más');
    expect(jiraCalls.every((u) => u.startsWith('https://acme.atlassian.net/rest/api/3/'))).toBe(true);
    expect(out()).not.toContain('s3cr3t-api-tk');
  });

  it('falla si falta la variable del secret_ref en el .env, y no llama a Jira', async () => {
    instance();
    const r = await runServerDoctor(deps([jiraWs()]));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('falta SECRET_JIRA_PRJ en el .env');
    expect(jiraCalls).toEqual([]);
  });

  it('falla si Jira rechaza el token o el proyecto no se ve', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    let r = await runServerDoctor(deps([jiraWs()], { myself: 401 }));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('Jira rechazó el token (401)');
    lines = [];
    r = await runServerDoctor(deps([jiraWs()], { project: 404 }));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('el token no ve el proyecto PRJ');
    lines = [];
    r = await runServerDoctor(deps([jiraWs()], { throws: true }));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('no pude conectar con acme.atlassian.net');
  });

  it('avisa (sin fallar) si el token puede escribir de más', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    const r = await runServerDoctor(deps([jiraWs()], { perms: { CREATE_ISSUES: true, EDIT_ISSUES: true } }));
    expect(r.exitCode, out()).toBe(0);
    expect(r.results.find((x) => x.name === 'workspace prj: jira permisos')?.status).toBe('warn');
    expect(out()).toContain('puede escribir (CREATE_ISSUES, EDIT_ISSUES)');
  });

  it('un site fuera de atlassian.net es falla y no se llama a Jira', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    const ws = jiraWs();
    ws.task_system!.settings!.site = 'evil.example.com';
    const r = await runServerDoctor(deps([ws]));
    expect(r.exitCode).toBe(2);
    expect(jiraCalls).toEqual([]);
  });

  it('ticket en flow_origins con component_map vacío es error con workspace y campo', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    const ws = jiraWs();
    ws.task_system!.settings!.component_map = {};
    const r = await runServerDoctor(deps([ws]));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('✗ workspace prj: component_map: task_system.settings.component_map: está vacío');
  });

  it('un destino de documentos que no resuelve es error con workspace y campo', async () => {
    instance('SECRET_GDRIVE_USER=x\n');
    const ws: WorkspaceRow = {
      project: 'platform',
      doc_store: [
        { kind: 'google-drive', secret_ref: 'aws-sm://gdrive-user', settings: {} },
        { kind: 'github-repo', secret_ref: 'aws-sm://github-token', settings: { owner: 'org', repo: 'platform' } },
      ],
    };
    const r = await runServerDoctor(deps([ws]));
    expect(r.exitCode).toBe(2);
    expect(out()).toContain('✗ workspace platform: doc_store[0]: doc_store[0]: hace falta exactamente uno de settings.sharedDriveId o settings.rootFolderId');
    expect(out()).toContain('✗ workspace platform: doc_store[1]: doc_store[1].secret_ref aws-sm://github-token: falta SECRET_GITHUB_TOKEN en el .env');
  });

  it('dos destinos de documentos que resuelven salen ok', async () => {
    instance('SECRET_GDRIVE_USER=x\nSECRET_GITHUB_TOKEN=y\n');
    const ws: WorkspaceRow = {
      project: 'platform',
      doc_store: [
        { kind: 'google-drive', secret_ref: 'aws-sm://gdrive-user', settings: { rootFolderId: 'root' } },
        { kind: 'github-repo', secret_ref: 'aws-sm://github-token', settings: { owner: 'org', repo: 'platform' } },
      ],
    };
    const r = await runServerDoctor(deps([ws]));
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('google-drive (principal) resuelve');
    expect(out()).toContain('github-repo resuelve');
  });

  it('una instancia sin configuración nueva da la misma salida que hoy', async () => {
    instance();
    const standard: WorkspaceRow = {
      project: 'platform',
      task_system: { kind: 'github', secret_ref: 'aws-sm://github-token', settings: { owner: 'o', repo: 'r' } },
      doc_store: { kind: 'google-drive', secret_ref: 'aws-sm://gdrive-user', settings: { rootFolderId: 'root' } },
    };
    const base = await runServerDoctor(deps([]));
    const withStandard = await runServerDoctor(deps([standard]));
    const failing = await runServerDoctor(deps('fail'));
    expect(base.results.map((x) => x.name)).toEqual([
      'docker', 'contenedores', 'health', 'versión', 'configuración', 'migraciones', 'https', 'permisos', 'backups', 'sdlc.config.yaml',
    ]);
    expect(withStandard.results).toEqual(base.results);
    expect(failing.results).toEqual(base.results);
    expect(jiraCalls).toEqual([]);
  });
});

describe('nombres de secretos de Jira (nit de #273)', () => {
  it('la variable del .env sale del secret_ref con la regla del resolver del server', () => {
    for (const ws of ['prj', 'Mi Proyecto', 'a_b', '-x', 'a--b']) {
      expect(jiraSecretKey(ws)).toBe(secretEnvName(jiraSecretRef(ws)));
    }
    expect(jiraSecretKey('prj')).toBe('SECRET_JIRA_PRJ');
    expect(secretEnvName('aws-sm://ado-pat#token')).toBe('SECRET_ADO_PAT');
  });
});

describe('sdlc server doctor: process.review (#387)', () => {
  it('muestra el nivel del workspace y el override del repo', async () => {
    instance();
    const r = await runServerDoctor(
      deps([{ project: 'prj', flow_repos: ['org/core'], process: { review: { enabled: true, level: 'standard', by_repo: { 'org/core': 'deep' } } } }]),
    );
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('workspace prj: review: standard (deep en org/core)');
    expect(out()).not.toContain('by_repo');
  });

  it('con enabled=false muestra off', async () => {
    instance();
    const r = await runServerDoctor(
      deps([{ project: 'prj', process: { review: { enabled: false, level: 'deep', by_repo: {} } } }]),
    );
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('workspace prj: review: off');
  });
});

describe('sdlc server doctor: salud del review (#472, cierra #399 y #414)', () => {
  const review = (by_repo: Record<string, string> = {}) => ({ review: { enabled: true, level: 'standard', by_repo } });

  it('avisa la clave de by_repo que no coincide con ningún repo de los flows', async () => {
    instance();
    await runServerDoctor(deps([{ project: 'prj', flow_repos: ['org/core'], process: review({ 'org/inexistente': 'deep', 'Org/Core': 'quick' }) }]));
    expect(out()).toMatch(/^! workspace prj: review by_repo: .*org\/inexistente/m);
    expect(out().match(/review by_repo/g)).toHaveLength(1);
  });

  it('muestra por workspace la tasa de publish_failed, el p95 por nivel y descartados sobre candidatos', async () => {
    instance();
    await runServerDoctor(
      deps([
        {
          project: 'prj',
          process: review(),
          review_day: {
            publish_failed: 1,
            firmas: 20,
            by_level: [
              { level: 'deep', reviews: 3, p95_ms: 1200000 },
              { level: 'standard', reviews: 17, p95_ms: 540000 },
            ],
            candidates: 40,
            discarded: 10,
          },
        },
      ]),
    );
    expect(out()).toContain('workspace prj: review último día');
    expect(out()).toContain('publish_failed 1/20 (5 %)');
    expect(out()).toContain('deep 20 min (3), standard 9 min (17)');
    expect(out()).toContain('descartados 10/40 (25 %)');
  });

  it('sin eventos de review no falla y dice que no hay datos del último día', async () => {
    instance();
    const r = await runServerDoctor(deps([{ project: 'prj', flow_repos: [], process: review(), review_day: null }]));
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('sin datos del último día');
  });

  it('con review apagado no suma el resumen', async () => {
    instance();
    await runServerDoctor(deps([{ project: 'prj', process: { review: { enabled: false } } }]));
    expect(out()).not.toContain('último día');
  });

  it('normaliza los repos de los componentes como el server: URL, scp, .git y Azure DevOps', async () => {
    instance();
    await runServerDoctor(
      deps([
        {
          project: 'prj',
          flow_repos: ['https://github.com/org/core', 'git@github.com:org/api.git', 'https://dev.azure.com/Acme/Proj/_git/Web'],
          process: review({ 'org/core': 'deep', 'org/api': 'deep', 'acme/proj/web': 'deep', 'org/inexistente': 'quick' }),
        },
      ]),
    );
    const warns = out().match(/review by_repo: .*/g) ?? [];
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('org/inexistente');
  });

  it('con review apagado no avisa by_repo', async () => {
    instance();
    await runServerDoctor(deps([{ project: 'prj', flow_repos: [], process: { review: { enabled: false, by_repo: { 'org/x': 'deep' } } } }]));
    expect(out()).not.toContain('by_repo');
  });

  it('si falla la consulta de review avisa y los demás chequeos del workspace siguen', async () => {
    instance();
    const d = deps([jiraWs({ process: { flow_origins: ['standard'], review: { enabled: true } } })]);
    const orig = d.docker.compose.bind(d.docker);
    d.docker.compose = async (dir: string, args: string[]) =>
      args[0] === 'exec' && String(args[args.length - 1]).includes('flow_repos') ? { code: 1, output: 'ERROR' } : orig(dir, args);
    await runServerDoctor(d);
    expect(out()).toContain('workspace prj: review último día: no pude leer');
    expect(out()).toContain('workspace prj: review: standard');
  });
});

describe('sdlc server doctor: workspaces unidos (#633)', () => {
  /** Docker que registra el SQL y falla las consultas que miran merged_into (base anterior a la 0024) si se pide. */
  function spyDeps(rows: WorkspaceRow[], oldSchema = false): { d: DoctorDeps; sqls: string[] } {
    const sqls: string[] = [];
    const base = deps(rows);
    const inner = base.docker;
    const docker = Object.create(inner) as DockerOps;
    docker.compose = async (dir: string, args: string[]) => {
      if (args[0] === 'exec') {
        const sql = args[args.length - 1]!;
        sqls.push(sql);
        if (oldSchema && sql.includes('merged_into')) return { code: 1, output: 'column "merged_into" does not exist' };
      }
      return inner.compose(dir, args);
    };
    return { d: { ...base, docker }, sqls };
  }

  it('las consultas dejan afuera los workspaces unidos: uno unido, sin integración, no sale como falla', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    const { d, sqls } = spyDeps([jiraWs()]);
    const r = await runServerDoctor(d);
    expect(r.exitCode, out()).toBe(0);
    expect(sqls.length).toBeGreaterThanOrEqual(2);
    for (const sql of sqls) expect(sql).toContain('w.merged_into is not null');
  });

  it('con una base anterior a la 0024 lee igual, sin el filtro', async () => {
    instance('SECRET_JIRA_PRJ=a:b\n');
    const { d, sqls } = spyDeps([jiraWs()], true);
    const r = await runServerDoctor(d);
    expect(r.exitCode, out()).toBe(0);
    expect(out()).toContain('workspace prj: jira');
    expect(sqls.some((s) => !s.includes('merged_into'))).toBe(true);
  });
});
