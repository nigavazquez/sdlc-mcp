import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import type { GateConfig } from '../src/gate/config.js';
import { scrubGitEnv } from '../src/gate/git-hook/main.js';
import { EXIT_ALLOW, EXIT_DENY, runRefCheck, type RefCheckDeps } from '../src/gate/git-hook/ref-check.js';
import type { HookTree } from '../src/gate/git-hook/tree.js';
import { ServerUnavailableError, type RefCheckResponse } from '../src/gate/server.js';

// Historia #547: seguimientos de H4. (a) el hook permite SÓLO con `allow`; (b) las evasiones niegan también en
// observe; (c) el job en segundo plano no lee config ni árbol del entorno de git de quien corrió el comando.

vi.setConfig({ testTimeout: 60_000 });

const S = 'a'.repeat(40);
const T = 'b'.repeat(40);
const STDIN = `${S} ${T} refs/heads/feat/x\n`;

const tree: HookTree = {
  top: '/w',
  commonDir: '/w/.git',
  mainRoot: '/w',
  branch: 'feat/x',
  gitDir: '/w/.git',
  registered: true,
};

function fake(opts: {
  mode?: GateConfig['git_hook'];
  respond?: () => unknown;
  redirect?: string;
  tree?: HookTree | undefined;
}): RefCheckDeps {
  const config: GateConfig = {
    version: 1,
    server_url: 'http://127.0.0.1:9',
    workspace: 'w',
    default_branch: 'main',
    exclude: [],
    ...(opts.mode ? { git_hook: opts.mode } : {}),
  };
  return {
    cwd: '/w',
    env: {},
    now: () => new Date('2026-12-15T00:00:00Z'),
    loadConfig: () => ({ config }),
    redirect: () => opts.redirect,
    agentsHint: () => [],
    headRefs: () => new Set<string>(),
    detect: () => ({ agent: 'claude-code', source: 'env' }),
    tree: () => ('tree' in opts ? opts.tree : tree),
    sequencer: () => ({ rebasing: false, merging: false }),
    repoId: () => 'github.com/acme/app',
    readMode: () => ({ kind: 'ok', mode: opts.mode ?? 'enforce' }),
    readRepo: () => undefined,
    peel: (_t, s) => s,
    commits: () => [],
    remoteRefs: () => [],
    dropLease: () => undefined,
    isNewCommit: () => false,
    readLease: () => ({ lease_id: 'gl_x', kind: 'story', expires_at: '2099-01-01T00:00:00Z' }),
    makeServer: () =>
      ({
        refCheck: async () => opts.respond?.() as RefCheckResponse,
        events: async () => undefined,
      }) as never,
    background: async () => undefined,
  };
}

describe('(a) el hook permite sólo con un allow explícito (falla cerrado)', () => {
  it.each([
    ['decision desconocido', { decision: 'maybe', mode: 'enforce' }],
    ['sin decision', { mode: 'enforce' }],
    ['decision en mayúsculas', { decision: 'ALLOW', mode: 'enforce' }],
    ['null', null],
    ['string', 'allow'],
  ])('%s: niega', async (_n, body) => {
    const r = await runRefCheck(STDIN, fake({ mode: 'enforce', respond: () => body }));
    expect(r.exit).toBe(EXIT_DENY);
    expect(r.stderr.join('\n')).toMatch(/Próximo paso:/);
  });

  it('también niega en observe: una respuesta rara no es un "se habría negado"', async () => {
    const r = await runRefCheck(STDIN, fake({ mode: 'observe', respond: () => ({ decision: 'quizás' }) }));
    expect(r.exit).toBe(EXIT_DENY);
  });

  it('un deny con motivo y próximo paso los muestra', async () => {
    const r = await runRefCheck(
      STDIN,
      fake({ mode: 'enforce', respond: () => ({ decision: 'deny', mode: 'enforce', reason: 'no_lease', next_step: 'reclamá una historia' }) }),
    );
    expect(r.exit).toBe(EXIT_DENY);
    expect(r.stderr.join('\n')).toContain('no_lease');
    expect(r.stderr.join('\n')).toContain('reclamá la historia con claim_story pasando branch: feat/x');
  });

  it('workspace unido (#631): un deny con un reason que el CLI no conoce niega, también en observe, y muestra el próximo paso', async () => {
    const deny = () => ({
      decision: 'deny',
      mode: 'enforce',
      reason: 'workspace_merged',
      next_step: 'corré `sdlc init --workspace nuevo` en este repo',
    });
    for (const mode of ['observe', 'enforce'] as const) {
      const r = await runRefCheck(STDIN, fake({ mode, respond: deny }));
      expect(r.exit, mode).toBe(EXIT_DENY);
      expect(r.stderr.join('\n'), mode).toContain('workspace_merged');
      expect(r.stderr.join('\n'), mode).toContain('sdlc init --workspace nuevo');
    }
  });

  it('un 403 del server (sin acceso al workspace) en enforce niega y muestra el motivo', async () => {
    const r = await runRefCheck(
      STDIN,
      fake({
        mode: 'enforce',
        respond: () => {
          throw new ServerUnavailableError('el server respondió 403: No tenés acceso al workspace "viejo"');
        },
      }),
    );
    expect(r.exit).toBe(EXIT_DENY);
    expect(r.stderr.join('\n')).toContain('403');
    expect(r.stderr.join('\n')).toMatch(/Próximo paso:/);
  });

  it('allow explícito permite', async () => {
    const r = await runRefCheck(STDIN, fake({ mode: 'enforce', respond: () => ({ decision: 'allow', mode: 'enforce' }) }));
    expect(r.exit).toBe(EXIT_ALLOW);
  });
});

describe('(b) las evasiones niegan en cualquier modo, observe incluido', () => {
  const allowAll = () => ({ decision: 'allow', mode: 'observe' });

  it('entorno que redirige el repo (GIT_DIR, GIT_COMMON_DIR, GIT_NAMESPACE)', async () => {
    for (const mode of ['observe', 'enforce'] as const) {
      const r = await runRefCheck(STDIN, fake({ mode, respond: allowAll, redirect: 'GIT_COMMON_DIR' }));
      expect(r.exit, mode).toBe(EXIT_DENY);
      expect(r.stderr.join('\n')).toContain('GIT_COMMON_DIR');
    }
  });

  it('árbol de trabajo que no es el checkout principal ni un worktree registrado', async () => {
    for (const mode of ['observe', 'enforce'] as const) {
      const r = await runRefCheck(STDIN, fake({ mode, respond: allowAll, tree: { ...tree, registered: false } }));
      expect(r.exit, mode).toBe(EXIT_DENY);
      expect(r.stderr.join('\n')).toContain('no es el checkout principal');
    }
  });

  it('sin árbol de trabajo (repo bare o gitdir suelto)', async () => {
    for (const mode of ['observe', 'enforce'] as const) {
      const r = await runRefCheck(STDIN, fake({ mode, respond: allowAll, tree: undefined }));
      expect(r.exit, mode).toBe(EXIT_DENY);
      expect(r.stderr.join('\n')).toContain('sin un worktree');
      // Es también lo que ve quien trabaja en un repo de otro usuario.
      expect(r.stderr.join('\n')).toMatch(/safe\.directory en la config global/);
    }
  });
});

describe('(c) el job en segundo plano usa el repo derivado del cwd, no el entorno de git', () => {
  it('scrubGitEnv saca las variables que mueven el repo y deja el resto', () => {
    const out = scrubGitEnv({
      PATH: '/usr/bin',
      HOME: '/h',
      GIT_DIR: '/fake/.git',
      GIT_COMMON_DIR: '/fake/.git',
      GIT_WORK_TREE: '/fake',
      GIT_NAMESPACE: 'x',
      GIT_INDEX_FILE: '/fake/idx',
      GIT_CONFIG_COUNT: '1',
      GIT_AUTHOR_NAME: 'ana',
      SDLC_AGENT: 'claude-code',
    });
    expect(Object.keys(out).sort()).toEqual(['GIT_AUTHOR_NAME', 'HOME', 'PATH', 'SDLC_AGENT']);
  });

  describe('--record con GIT_DIR y GIT_COMMON_DIR de un repo falso', () => {
    let base: string;
    let gateHook: string;
    let srv: Server;
    let serverUrl: string;
    const events: Array<{ workspace: string; repo: string; events: Array<{ kind: string }> }> = [];

    beforeAll(async () => {
      base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-h5-record-')));
      gateHook = join(base, 'gate-hook.mjs');
      await buildGateHook(gateHook);
      srv = createServer((req, res) => {
        let data = '';
        req.on('data', (c) => (data += c));
        req.on('end', () => {
          if (req.url === '/gate/v1/events') events.push(JSON.parse(data));
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ ok: true, data: {} }));
        });
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    });
    afterAll(() => {
      srv.close();
      rmSync(base, { recursive: true, force: true });
    });

    const git = (cwd: string, ...a: string[]) =>
      new Promise<void>((resolve, reject) =>
        execFile('git', a, { cwd, env: { PATH: process.env.PATH ?? '', HOME: base, GIT_CONFIG_NOSYSTEM: '1' } }, (e) => (e ? reject(e) : resolve())),
      );

    async function repo(name: string, workspace: string) {
      const dir = join(base, name);
      mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
      await git(dir, 'init', '-q', '-b', 'main');
      await git(dir, '-c', 'user.email=t@x', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base');
      await git(dir, 'switch', '-q', '-c', 'feat/x');
      writeFileSync(
        join(dir, '.claude', 'sdlc', 'config.json'),
        JSON.stringify({ version: 1, server_url: serverUrl, workspace, default_branch: 'main', exclude: [] }),
      );
      return dir;
    }

    it('registra ref.unattended con el workspace del repo real, no el del repo falso del entorno', async () => {
      const real = await repo('real', 'real-ws');
      const faked = await repo('faked', 'fake-ws');
      writeServerCredential(
        serverUrl,
        {
          client_id: 'c',
          token_endpoint: `${serverUrl}/oauth/token`,
          access_token: 'at',
          refresh_token: 'rt',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        },
        { XDG_CONFIG_HOME: join(base, 'xdg') },
      );
      const job = {
        kind: 'unattended',
        cwd: real,
        receiving: false,
        lines: [{ ref: 'refs/heads/feat/x', old: '0'.repeat(40), new: T }],
      };
      await new Promise<void>((resolve) => {
        const child = execFile(
          process.execPath,
          [gateHook, '--record'],
          {
            cwd: real,
            env: {
              PATH: process.env.PATH ?? '',
              HOME: base,
              XDG_CONFIG_HOME: join(base, 'xdg'),
              GIT_CONFIG_NOSYSTEM: '1',
              GIT_DIR: join(faked, '.git'),
              GIT_COMMON_DIR: join(faked, '.git'),
            },
          },
          () => resolve(),
        );
        child.stdin!.end(JSON.stringify(job));
      });
      expect(events.map((e) => e.workspace)).toEqual(['real-ws']);
      expect(events[0]!.events[0]!.kind).toBe('ref.unattended');
    });
  });
});

describe('historia remote_refs y local_mode: unidad', () => {
  it('criterio 2: si el cálculo de commits falla manda commits null, no una lista vacía', async () => {
    const deps = fake({ mode: 'enforce', respond: () => ({ decision: 'allow', mode: 'enforce' }) });
    let sent: any;
    deps.commits = () => null;
    deps.makeServer = () => ({ refCheck: async (r: unknown) => ((sent = r), { decision: 'allow', mode: 'enforce' }), events: async () => undefined }) as never;
    const r = await runRefCheck(STDIN, deps);
    expect(r.exit).toBe(EXIT_ALLOW);
    expect(sent.refs[0]).toHaveProperty('commits', null);
    expect(sent.local_mode).toBe('enforce');
  });

  it('expired y story_inactive borran el lease del índice; no_lease con lease también; un allow no', async () => {
    for (const [reason, dropped] of [['expired', true], ['story_inactive', true], ['no_lease', true], ['default_branch', false]] as const) {
      const deps = fake({ mode: 'enforce', respond: () => ({ decision: 'deny', mode: 'enforce', reason, next_step: 'x' }) });
      const drops: string[] = [];
      deps.dropLease = (_t, id) => void drops.push(id);
      const r = await runRefCheck(STDIN, deps);
      expect(r.exit).toBe(EXIT_DENY);
      expect(drops, reason).toEqual(dropped ? ['gl_x'] : []);
    }
    const ok = fake({ mode: 'enforce', respond: () => ({ decision: 'allow', mode: 'enforce' }) });
    const drops: string[] = [];
    ok.dropLease = (_t, id) => void drops.push(id);
    await runRefCheck(STDIN, ok);
    expect(drops).toEqual([]);
  });

  it('no_lease (del server o sin lease detached) da el hint de claim_story con branch', async () => {
    const deps = fake({ mode: 'enforce', respond: () => ({ decision: 'deny', mode: 'enforce', reason: 'no_lease', next_step: 'viejo' }) });
    const r = await runRefCheck(STDIN, deps);
    expect(r.stderr.join('\n')).toContain('claim_story pasando branch: feat/x');
    expect(r.stderr.join('\n')).not.toContain('viejo');
  });
});
