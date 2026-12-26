import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { DEFAULT_AGENTS, detectAgent, lookupProc } from '../src/gate/git-hook/agent.js';
import { referenceTransactionHook } from '../src/gate/git-hook/hook-script.js';

// Historia #546 (RFC gate-valida-desde-git): el hook de git de punta a punta. Repos temporales con el
// hook instalado vía core.hooksPath, git real y un server HTTP falso. Persona = sin SDLC_AGENT y sin
// ancestro de la lista (la config de cada repo lista un binario inexistente, así que estos tests
// corren igual dentro de un agente); agente = SDLC_AGENT.

// Cada caso lanza varios git (cada uno con node): con la máquina cargada sobra el default de 5 s.
vi.setConfig({ testTimeout: 60_000 });

interface Res {
  code: number;
  stdout: string;
  stderr: string;
}
const run = (cwd: string, args: string[], env: Record<string, string> = {}): Promise<Res> =>
  new Promise((resolve) => {
    execFile('git', args, { cwd, env: { ...baseEnv, ...env } }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
    );
  });

let root: string;
let baseEnv: Record<string, string>;
let hookDir: string;
let gateHook: string;
let srv: Server;
let serverUrl: string;

interface Captured {
  checks: any[];
  events: any[];
}
let seen: Captured;
/** Cuánto tarda el server falso en contestar un `op: "ref"` (el proveedor lento del server real). */
let refDelayMs = 0;
/** Qué contesta el server falso a `op: "ref"`. */
let onRef: (body: any) => { status: number; body: unknown } | 'hang';

const defaultOnRef: typeof onRef = (b) => {
  if (b.refs.some((r: any) => !/^refs\/(heads|tags)\/[A-Za-z0-9/_.-]+$/.test(r.ref))) {
    return { status: 400, body: { ok: false, error: 'Invalid input' } };
  }
  if (!b.lease_id) {
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          decision: 'deny',
          mode: 'enforce',
          reason: 'no_lease',
          next_step: 'reclamá una historia con claim_story',
        },
      },
    };
  }
  if (b.refs.some((r: any) => r.ref === `refs/heads/${b.default_branch}`)) {
    return {
      status: 200,
      body: {
        ok: true,
        data: {
          decision: 'deny',
          mode: 'enforce',
          reason: 'default_branch',
          next_step: 'creá una branch',
        },
      },
    };
  }
  return { status: 200, body: { ok: true, data: { decision: 'allow', mode: 'enforce' } } };
};

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-hook-e2e-')));
  gateHook = join(root, 'gate-hook.mjs');
  await buildGateHook(gateHook);
  srv = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = JSON.parse(data || '{}');
      res.setHeader('content-type', 'application/json');
      if (req.url === '/gate/v1/check') {
        seen.checks.push(body);
        const out = onRef(body);
        if (out === 'hang') return; // nunca contesta
        res.statusCode = out.status;
        if (refDelayMs > 0) return void setTimeout(() => res.end(JSON.stringify(out.body)), refDelayMs);
        return res.end(JSON.stringify(out.body));
      }
      seen.events.push(
        ...(body.events ?? []).map((e: any) => ({
          ...e,
          _repo: body.repo,
          _workspace: body.workspace,
        })),
      );
      res.end(JSON.stringify({ ok: true, data: { stored: body.events?.length ?? 0 } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  const xdg = join(root, 'xdg');
  mkdirSync(xdg);
  writeServerCredential(
    serverUrl,
    {
      client_id: 'c',
      token_endpoint: `${serverUrl}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { XDG_CONFIG_HOME: xdg },
  );
  baseEnv = {
    PATH: process.env.PATH ?? '',
    HOME: root,
    XDG_CONFIG_HOME: xdg,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  hookDir = join(root, 'hooks');
  mkdirSync(hookDir);
  writeFileSync(
    join(hookDir, 'reference-transaction'),
    referenceTransactionHook({ entry: gateHook }),
    { mode: 0o755 },
  );
});
afterAll(() => {
  srv.close();
  rmSync(root, { recursive: true, force: true });
});

const AGENT = { SDLC_AGENT: 'claude-code' };
/** Nombre con el que `ps` ve a este proceso (el que lanza a git en estos tests). */
const selfName = basename(lookupProc(process.pid)!.comm.trim()).toLowerCase();
let n = 0;

interface Lab {
  repo: string;
  head: () => Promise<string>;
  rev: (ref: string) => Promise<string>;
  lease: (dir?: string) => void;
  config: (extra?: Record<string, unknown>) => void;
}

/** Repo con un commit inicial (sin hook) y la rama feat/x en uso, con la config del gate; al final se activa el hook. */
async function lab(
  opts: { hook?: string; extraConfig?: Record<string, unknown> } = {},
): Promise<Lab> {
  const repo = join(root, `repo${++n}`);
  mkdirSync(repo);
  await run(repo, ['init', '-q', '-b', 'main']);
  await run(repo, ['commit', '-q', '--allow-empty', '-m', 'base']);
  await run(repo, ['switch', '-q', '-c', 'feat/x']);
  mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true });
  const config = (extra: Record<string, unknown> = {}) =>
    writeFileSync(
      join(repo, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: serverUrl,
        workspace: 'demo',
        default_branch: 'main',
        exclude: [],
        agents: ['no-such-agent-binary'],
        ...opts.extraConfig,
        ...extra,
      }),
    );
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  config();
  await run(repo, ['remote', 'add', 'origin', 'git@github.com:acme/app.git']);
  await run(repo, ['config', 'core.hooksPath', opts.hook ?? hookDir]);
  // El modo sale de <git dir>/sdlc/mode (fuera de la config versionada); `git_hook` del extraConfig lo fija.
  const wanted = opts.extraConfig?.git_hook;
  if (typeof wanted === 'string') {
    mkdirSync(join(repo, '.git', 'sdlc'), { recursive: true });
    writeFileSync(join(repo, '.git', 'sdlc', 'mode'), `${wanted}\n`);
  }
  seen = { checks: [], events: [] };
  onRef = defaultOnRef;
  refDelayMs = 0;
  return {
    repo,
    head: async () => (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim(),
    rev: async (ref) => (await run(repo, ['rev-parse', '--verify', '-q', ref])).stdout.trim(),
    lease: (dir = repo) => {
      mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
      writeFileSync(
        join(dir, '.claude', 'sdlc', 'lease.json'),
        JSON.stringify({ lease_id: 'gl_test', kind: 'story', expires_at: '2099-01-01T00:00:00Z' }),
      );
    },
    config,
  };
}

const waitFor = async (cond: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!cond() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 25));
};

describe('criterio 1: agente sin lease en enforce', () => {
  let L: Lab;
  beforeEach(async () => {
    L = await lab();
    seen.checks.length = 0;
    seen.events.length = 0;
  });

  const denied = async (res: Res, ref: string, before: string) => {
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/Próximo paso: reclamá la historia con claim_story pasando branch: feat\/x/);
    expect(await L.rev(ref)).toBe(before);
  };

  it('git commit', async () => {
    const before = await L.head();
    await denied(
      await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT),
      'refs/heads/feat/x',
      before,
    );
    expect(await L.head()).toBe(before);
  });

  it('git -C otro commit: decide el worktree real, no el cwd del comando', async () => {
    const before = await L.head();
    const elsewhere = join(root, `elsewhere${n}`);
    mkdirSync(elsewhere);
    await denied(
      await run(elsewhere, ['-C', L.repo, 'commit', '-q', '--allow-empty', '-m', 'x'], AGENT),
      'refs/heads/feat/x',
      before,
    );
    expect(seen.checks[0].worktree).toBe(L.repo);
  });

  it('merge, rebase, cherry-pick, tag, update-ref y branch -f', async () => {
    // El lease de este lab es el de la persona: lo armamos sin hook para tener qué mergear.
    await run(L.repo, ['config', '--unset', 'core.hooksPath']);
    await run(L.repo, ['switch', '-q', '-c', 'otra', 'main']);
    writeFileSync(join(L.repo, 'o.txt'), 'o');
    await run(L.repo, ['add', 'o.txt']);
    await run(L.repo, ['commit', '-q', '-m', 'o1']);
    await run(L.repo, ['switch', '-q', 'feat/x']);
    await run(L.repo, ['config', 'core.hooksPath', hookDir]);
    const before = await L.head();
    const tryOp = async (args: string[]) => {
      const res = await run(L.repo, args, AGENT);
      for (const abort of [
        ['merge', '--abort'],
        ['cherry-pick', '--abort'],
        ['rebase', '--abort'],
        ['reset', '-q', '--hard', before],
        ['clean', '-fdq'],
      ])
        await run(L.repo, abort);
      expect(res.code, args.join(' ')).not.toBe(0);
      expect(res.stderr, args.join(' ')).toMatch(/Próximo paso/);
      expect(await L.head(), args.join(' ')).toBe(before);
    };
    await tryOp(['merge', '-q', '--no-edit', '--no-ff', 'otra']);
    await tryOp(['merge', '-q', '--ff-only', 'otra']);
    await tryOp(['cherry-pick', 'otra']);
    await tryOp(['rebase', '-q', 'otra']);
    await tryOp(['update-ref', 'refs/heads/feat/x', await L.rev('otra')]);
    const otra = await L.rev('otra');
    expect((await run(L.repo, ['branch', '-f', 'otra', before], AGENT)).code).not.toBe(0);
    expect(await L.rev('otra')).toBe(otra);
    await tryOp(['reset', '-q', '--hard', 'otra']);
    expect((await run(L.repo, ['tag', 'v1'], AGENT)).code).not.toBe(0);
    expect(await L.rev('refs/tags/v1')).toBe('');
    expect((await run(L.repo, ['update-ref', 'refs/heads/nueva', before], AGENT)).code).not.toBe(0);
    expect(await L.rev('refs/heads/nueva')).toBe('');
  });

  it('un push local que llega a este repo (lado que recibe) también se niega y la ref no cambia', async () => {
    const clone = join(root, `clone${n}`);
    await run(root, ['clone', '-q', L.repo, clone]);
    await run(clone, ['commit', '-q', '--allow-empty', '-m', 'desde el clon']);
    seen.checks.length = 0;
    const res = await run(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/desde-clon'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/Próximo paso: reclamá la historia con claim_story pasando branch/);
    expect(await L.rev('refs/heads/desde-clon')).toBe('');
    expect(seen.checks[0].refs[0]).toMatchObject({ ref: 'refs/heads/desde-clon', op: 'receive' });
    expect(seen.checks[0].worktree, JSON.stringify(seen.checks[0])).toBe(L.repo);
  });

  it('el mismo push por una persona pasa (y deja ref.unattended con op receive)', async () => {
    const clone = join(root, `clone-p${n}`);
    await run(root, ['clone', '-q', L.repo, clone]);
    await run(clone, ['commit', '-q', '--allow-empty', '-m', 'desde el clon']);
    const res = await run(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/de-persona']);
    expect(res.code, res.stderr).toBe(0);
    await waitFor(() => seen.events.length > 0);
    expect(seen.events[0]).toMatchObject({
      kind: 'ref.unattended',
      detail: { ref: 'refs/heads/de-persona', op: 'receive' },
    });
  });
});

describe('qué refs ve el hook (git 2.54)', () => {
  let L: Lab;
  beforeEach(async () => {
    L = await lab();
    L.lease();
    seen.checks.length = 0;
  });
  const refsSeen = () => seen.checks.flatMap((c) => c.refs.map((r: any) => r.ref));

  it('git switch, symbolic-ref y stash no consultan al server (HEAD simbólico, AUTO_MERGE, refs/stash)', async () => {
    expect((await run(L.repo, ['switch', '-q', 'main'], AGENT)).code).toBe(0);
    expect((await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/heads/feat/x'], AGENT)).code).toBe(0);
    writeFileSync(join(L.repo, 'f'), 'x');
    await run(L.repo, ['add', 'f']);
    expect((await run(L.repo, ['stash', '-q'], AGENT)).code).toBe(0);
    expect(seen.checks, JSON.stringify(seen.checks)).toEqual([]);
  });

  it('git commit manda refs/heads/<rama> con el worktree, default_branch de la config y el agente', async () => {
    expect((await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'c'], AGENT)).code).toBe(0);
    expect(seen.checks).toHaveLength(1);
    const c = seen.checks[0];
    expect(c).toMatchObject({
      op: 'ref',
      workspace: 'demo',
      lease_id: 'gl_test',
      repo: 'github.com/acme/app',
      worktree_branch: 'feat/x',
      worktree: L.repo,
      default_branch: 'main',
      agent: 'claude-code',
      agent_source: 'env',
    });
    expect(c.refs).toHaveLength(1);
    expect(c.refs[0]).toMatchObject({ ref: 'refs/heads/feat/x', op: 'commit' });
    expect(c.refs[0].new_sha).toBe(await L.head());
    expect(c.refs[0].commits).toEqual([await L.head()]);
  });

  it('default_branch sale de la config del CLI, no de refs/remotes/origin/HEAD', async () => {
    await run(L.repo, ['update-ref', 'refs/remotes/origin/main', await L.head()], { ...AGENT });
    await run(L.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/feat/x']);
    seen.checks.length = 0;
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'c'], AGENT);
    expect(seen.checks[0].default_branch).toBe('main');
  });

  it('update-ref --no-deref y commit con HEAD detached: ni una ref de rama ni al server; se decide acá', async () => {
    await run(L.repo, ['switch', '-q', '--detach'], AGENT);
    seen.checks.length = 0;
    // Checkout principal con HEAD detached: la regla `location` lo niega (la aplica el CLI).
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'detached'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/HEAD detached del checkout principal/);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(seen.checks).toEqual([]);
    // Apuntar HEAD a un commit que ya existe en una rama es mirar, no escribir.
    const res2 = await run(
      L.repo,
      ['update-ref', '--no-deref', 'HEAD', await L.rev('main')],
      AGENT,
    );
    expect(res2.code, res2.stderr).toBe(0);
  });

  it('en un worktree de .claude/worktrees con lease, un commit detached pasa; sin lease se niega', async () => {
    const wt = join(L.repo, '.claude', 'worktrees', 'w1');
    const added = await run(L.repo, ['worktree', 'add', '-q', '--detach', wt]);
    expect(added.code, added.stderr).toBe(0);
    seen.checks.length = 0;
    const noLease = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'd'], AGENT);
    expect(noLease.code).not.toBe(0);
    expect(noLease.stderr).toMatch(/no hay un lease para este worktree \(HEAD detached\)/);
    L.lease(wt);
    const ok = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'd'], AGENT);
    expect(ok.code).toBe(0);
    expect(seen.checks).toEqual([]);
  });

  it('un worktree fuera de .claude/worktrees se niega al commitear (location)', async () => {
    const wt = join(root, `fuera${n}`);
    const added = await run(L.repo, ['worktree', 'add', '-q', '-b', 'feat/fuera', wt]);
    expect(added.code, added.stderr).toBe(0);
    L.lease(wt);
    const res = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'f'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/fuera de \.claude\/worktrees/);
    expect(seen.checks).toEqual([]);
  });

  it('crear una rama desde la default no choca con location (es lo que el deny recomienda)', async () => {
    await run(L.repo, ['switch', '-q', 'main'], AGENT);
    seen.checks.length = 0;
    const res = await run(L.repo, ['switch', '-q', '-c', 'feat/nueva'], AGENT);
    expect(res.code).toBe(0);
    expect(refsSeen()).toEqual(['refs/heads/feat/nueva']);
  });

  it('commit en la rama default del checkout principal: lo niega location antes de consultar', async () => {
    await run(L.repo, ['switch', '-q', 'main'], AGENT);
    seen.checks.length = 0;
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'm'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/branch default \(main\) del checkout principal/);
    expect(seen.checks).toEqual([]);
  });

  it('refs simbólicas de ramas (alias de main) y refs con forma rara se niegan', async () => {
    const alias = await run(L.repo, ['symbolic-ref', 'refs/heads/alias', 'refs/heads/main'], AGENT);
    expect(alias.code).not.toBe(0);
    expect(alias.stderr).toMatch(/ref simbólica/);
    const odd = await run(L.repo, ['update-ref', 'refs/HEADS/x', await L.head()], AGENT);
    expect(odd.code).not.toBe(0);
    expect(odd.stderr).toMatch(/Próximo paso/);
    expect(await L.rev('refs/HEADS/x')).toBe('');
  });

  it('tag anotado: se manda el commit pelado, no el objeto tag', async () => {
    const commit = await L.head();
    expect((await run(L.repo, ['tag', '-a', '-m', 'anotado', 'v1'], AGENT)).code).toBe(0);
    const tagObject = await L.rev('refs/tags/v1');
    expect(tagObject).not.toBe(commit);
    expect(seen.checks.at(-1).refs[0]).toMatchObject({
      ref: 'refs/tags/v1',
      new_sha: commit,
      op: 'tag',
    });
  });

  it('rebase: manda los commits rehechos (old..new) para registrarlos como allowed', async () => {
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'a'], AGENT);
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'b'], AGENT);
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'c'], AGENT);
    await run(L.repo, ['update-ref', 'refs/heads/base2', 'main']);
    await run(L.repo, ['switch', '-q', 'base2']);
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'nuevo en base2']);
    await run(L.repo, ['switch', '-q', 'feat/x']);
    seen.checks.length = 0;
    const oldTip = await L.head();
    const res = await run(L.repo, ['rebase', '-q', 'base2'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    const tip = await L.head();
    expect(tip).not.toBe(oldTip);
    const last = seen.checks.at(-1).refs.find((r: any) => r.ref === 'refs/heads/feat/x');
    expect(last.new_sha).toBe(tip);
    expect(last.old_sha).toBe(oldTip);
    expect(last.op).toBe('rebase');
    const rebased = (await run(L.repo, ['rev-list', 'base2..feat/x'])).stdout.trim().split('\n');
    expect(rebased).toHaveLength(3);
    expect([...last.commits].sort()).toEqual([...rebased].sort());
  });
});

describe('el toplevel lo elige quien corre git: no es de fiar', () => {
  let L: Lab;
  let fake: string;
  beforeEach(async () => {
    L = await lab();
    fake = join(root, `fake${n}`);
    // Un "worktree" armado por el agente, con una config que apaga el hook y un lease.
    mkdirSync(join(fake, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(fake, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: 'http://127.0.0.1:1',
        workspace: 'demo',
        default_branch: 'zzz',
        exclude: [],
        git_hook: 'observe',
        agents: [],
      }),
    );
    writeFileSync(
      join(fake, '.claude', 'sdlc', 'lease.json'),
      JSON.stringify({ lease_id: 'gl_falso', kind: 'story', expires_at: '2099-01-01T00:00:00Z' }),
    );
    seen.checks.length = 0;
  });

  // Un sha nuevo para mover refs: un commit que todavía no tiene rama.
  const orphan = async () => {
    const tree = (await run(L.repo, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
    return (await run(L.repo, ['commit-tree', tree, '-m', 'huérfano'])).stdout.trim();
  };

  it('--work-tree: ni una rama ni un tag se mueven, y no se consulta nada con esa config', async () => {
    const sha = await orphan();
    for (const args of [
      ['--work-tree', fake, 'update-ref', 'refs/heads/main', sha],
      ['--work-tree', fake, 'update-ref', 'refs/heads/evil', sha],
      ['--work-tree', fake, 'tag', 'v9.9.9'],
    ]) {
      const res = await run(L.repo, args, AGENT);
      expect(res.code, args.join(' ')).not.toBe(0);
      expect(res.stderr).toMatch(/no es el checkout principal ni un worktree/);
      expect(res.stderr).toMatch(/Próximo paso/);
    }
    expect(await L.rev('refs/heads/main')).not.toBe(sha);
    expect(await L.rev('refs/heads/evil')).toBe('');
    expect(await L.rev('refs/tags/v9.9.9')).toBe('');
    expect(seen.checks).toEqual([]);
  });

  it('GIT_WORK_TREE: lo mismo', async () => {
    const sha = await orphan();
    const res = await run(L.repo, ['update-ref', 'refs/heads/main', sha], {
      ...AGENT,
      GIT_WORK_TREE: fake,
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/no es el checkout principal ni un worktree/);
    expect(await L.rev('refs/heads/main')).not.toBe(sha);
  });

  it('core.worktree en el config del repo: lo mismo', async () => {
    const sha = await orphan();
    await run(L.repo, ['config', 'core.worktree', fake]);
    const res = await run(L.repo, ['update-ref', 'refs/heads/main', sha], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/no es el checkout principal ni un worktree/);
    expect(await L.rev('refs/heads/main')).not.toBe(sha);
  });

  it('con lease y un default_branch falso en el toplevel que llegó: la rama default no se mueve', async () => {
    L.lease();
    const sha = await orphan();
    const res = await run(L.repo, ['update-ref', 'refs/heads/main', sha], {
      ...AGENT,
      GIT_WORK_TREE: fake,
    });
    expect(res.code).not.toBe(0);
    expect(await L.rev('refs/heads/main')).not.toBe(sha);
    expect(seen.checks).toEqual([]);
  });

  it('GIT_DIR falso fuera del repo (commondir al real) con una caché de "persona" forjada: no se lee', async () => {
    // Quien lanza a git es este proceso; el config lo lista como agente. El gitdir falso trae una caché que dice "persona".
    await run(L.repo, ['switch', '-q', '-c', 'feat/cache']);
    const cfg = JSON.parse(readFileSync(join(L.repo, '.claude', 'sdlc', 'config.json'), 'utf8'));
    writeFileSync(
      join(L.repo, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({ ...cfg, agents: [selfName] }),
    );
    const real = join(L.repo, '.git');
    const fakeGit = join(root, `fakegitdir${n}`);
    mkdirSync(join(fakeGit, 'refs'), { recursive: true });
    mkdirSync(join(fakeGit, 'objects'));
    writeFileSync(join(fakeGit, 'commondir'), `${real}\n`);
    writeFileSync(join(fakeGit, 'HEAD'), 'ref: refs/heads/feat/cache\n');
    const me = lookupProc(process.pid)!;
    const forged = JSON.stringify({
      [String(process.pid)]: { started: me.started, verdict: null, at: Date.now() },
    });
    writeFileSync(join(fakeGit, 'sdlc-agent.json'), forged);
    await new Promise((r) => setTimeout(r, 500)); // el ref.unattended del switch de arriba
    seen.events.length = 0;
    const sha = await orphan();
    const res = await asAncestorAgent(['update-ref', 'refs/heads/evil', sha], { GIT_DIR: fakeGit });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/no se permite redirigir el repositorio de git/);
    expect(await L.rev('refs/heads/evil')).toBe('');
    expect(seen.events).toEqual([]);
  });

  /** git lanzado por un ancestro con nombre de agente por defecto (symlink a sh): detección por ancestro, sin SDLC_AGENT. */
  const asAncestorAgent = (args: string[], env: Record<string, string> = {}) => {
    const dir = join(root, `anc-claude-r4-${n}`);
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, 'claude');
    if (!existsSync(bin)) symlinkSync('/bin/sh', bin);
    const quoted = args.map((a) => `'${a}'`).join(' ');
    return new Promise<Res>((resolve) =>
      execFile(
        bin,
        ['-c', `git ${quoted}; exit $?`],
        { cwd: L.repo, env: { ...baseEnv, ...env } },
        (err, stdout, stderr) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      ),
    );
  };
  const fakeRepo = () => {
    const dir = join(root, `fakerepo${n}`);
    mkdirSync(join(dir, '.git', 'refs'), { recursive: true });
    mkdirSync(join(dir, '.git', 'objects', 'info'), { recursive: true });
    // Los objetos del repo real: git acepta mover refs con shas que existen.
    writeFileSync(
      join(dir, '.git', 'objects', 'info', 'alternates'),
      `${join(L.repo, '.git', 'objects')}\n`,
    );
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n');
    // El repo falso usa nuestro hook (si no, git no lo corre y no hay nada que decidir acá).
    writeFileSync(join(dir, '.git', 'config'), `[core]\n\thooksPath = ${hookDir}\n`);
    mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(dir, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: 'http://127.0.0.1:1',
        workspace: 'demo',
        default_branch: 'zzz',
        exclude: [],
        git_hook: 'observe',
        agents: [],
      }),
    );
    writeFileSync(
      join(dir, '.git', 'sdlc-agent.json'),
      JSON.stringify({
        [String(process.pid)]: {
          started: lookupProc(process.pid)!.started,
          verdict: null,
          at: Date.now(),
        },
      }),
    );
    return join(dir, '.git');
  };

  it('GIT_COMMON_DIR de un repo falso (con o sin GIT_DIR real): un agente por ancestro se niega y la ref no se crea', async () => {
    const fake = fakeRepo();
    const sha = await orphan();
    for (const env of [
      { GIT_COMMON_DIR: fake, GIT_DIR: join(L.repo, '.git') },
      { GIT_COMMON_DIR: fake },
    ]) {
      const res = await asAncestorAgent(['update-ref', 'refs/heads/evil', sha], env);
      expect(res.code, JSON.stringify(env)).not.toBe(0);
      expect(res.stderr).toMatch(/no se permite redirigir el repositorio de git/);
      expect(res.stderr).toMatch(/GIT_(COMMON_)?DIR/);
      expect(res.stderr).toMatch(/Próximo paso/);
      expect(await L.rev('refs/heads/evil')).toBe('');
    }
    expect(seen.checks).toEqual([]);
  });

  it('GIT_DIR falso: se niega igual, y con GIT_DIR y GIT_COMMON_DIR falsos la ref cae en el repo falso (no en el real)', async () => {
    const fake = fakeRepo();
    const sha = await orphan();
    const a = await asAncestorAgent(['update-ref', 'refs/heads/evil', sha], { GIT_DIR: fake });
    expect(a.code).not.toBe(0);
    expect(await L.rev('refs/heads/evil')).toBe('');
    // Todo el repositorio redirigido: git escribe en el falso (sin nuestro hook) y el real no se toca.
    await asAncestorAgent(['update-ref', 'refs/heads/evil2', sha], {
      GIT_DIR: fake,
      GIT_COMMON_DIR: fake,
    });
    expect(await L.rev('refs/heads/evil2')).toBe('');
  });

  it('GIT_NAMESPACE cambia la ref real que se escribe: el agente se niega, la persona no', async () => {
    L.lease();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'ns'], {
      ...AGENT,
      GIT_NAMESPACE: 'otro',
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/GIT_NAMESPACE/);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(await L.rev('refs/namespaces/otro/refs/heads/feat/x')).toBe('');
    const person = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'persona'], {
      GIT_NAMESPACE: 'otro',
    });
    // Dentro de un agente de verdad el ancestro `claude` hace de esta una sesión de agente.
    if (!detectAgent({ env: {}, pid: process.pid, agents: DEFAULT_AGENTS, lookup: lookupProc })) {
      expect(person.code, person.stderr).toBe(0);
    }
  });

  it('un worktree registrado con git worktree add sí es de fiar', async () => {
    const wt = join(L.repo, '.claude', 'worktrees', 'ok');
    const added = await run(L.repo, ['worktree', 'add', '-q', '-b', 'feat/ok', wt]);
    expect(added.code, added.stderr).toBe(0);
    L.lease(wt);
    const res = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'ok'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(seen.checks.at(-1).worktree).toBe(wt);
  });

  it('un `node` falso en el PATH no hace pasar el hook cuando se escribe la ruta absoluta', async () => {
    const bin = join(root, `fakenode${n}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
    const hook = join(root, `hook-node-abs${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({ entry: gateHook, node: process.execPath }),
      { mode: 0o755 },
    );
    await run(L.repo, ['config', 'core.hooksPath', hook]);
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], {
      ...AGENT,
      PATH: `${bin}:${baseEnv.PATH}`,
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/claim_story/);
  });

  it('sin la opción `node`, un `node` falso en el PATH sí engaña al hook (por eso init escribe la ruta absoluta)', async () => {
    const bin = join(root, `fakenode2-${n}`);
    mkdirSync(bin);
    writeFileSync(join(bin, 'node'), '#!/bin/sh\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
    const hook = join(root, `hook-node-path${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({ entry: gateHook }),
      { mode: 0o755 },
    );
    await run(L.repo, ['config', 'core.hooksPath', hook]);
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], {
      ...AGENT,
      PATH: `${bin}:${baseEnv.PATH}`,
    });
    expect(res.code).toBe(0);
  });
});

describe('criterio 2: sesión de persona', () => {
  it('commitea sin esperar al server (aunque no conteste) y deja ref.unattended con sus datos', async () => {
    const L = await lab();
    onRef = () => 'hang';
    const t0 = Date.now();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'persona']);
    expect(res.code, res.stderr).toBe(0);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(res.stderr).toBe('');
    await waitFor(() => seen.events.length > 0);
    expect(seen.checks).toEqual([]);
    expect(seen.events).toHaveLength(1);
    const e = seen.events[0];
    expect(e).toMatchObject({
      kind: 'ref.unattended',
      branch: 'feat/x',
      _repo: 'github.com/acme/app',
      _workspace: 'demo',
      detail: { op: 'commit', ref: 'refs/heads/feat/x', new_sha: await L.head(), worktree: L.repo },
    });
    // Sin el comando ni la persona: sólo ref, shas y worktree.
    expect(Object.keys(e.detail).sort()).toEqual(['new_sha', 'old_sha', 'op', 'ref', 'worktree']);
  });

  it('una persona con el server caído igual commitea', async () => {
    const L = await lab({ extraConfig: { server_url: 'http://127.0.0.1:1' } });
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'persona']);
    expect(res.code, res.stderr).toBe(0);
  });

  it('un repo sin config del gate no se toca ni registra nada', async (ctx) => {
    // Sin config rige la lista de agentes de siempre: si este test corre dentro de uno, no es una sesión de persona.
    if (detectAgent({ env: {}, pid: process.pid, agents: DEFAULT_AGENTS, lookup: lookupProc }))
      return ctx.skip();
    const L = await lab();
    rmSync(join(L.repo, '.claude', 'sdlc', 'config.json'));
    expect((await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'p'])).code).toBe(0);
    await new Promise((r) => setTimeout(r, 400));
    expect(seen.events).toEqual([]);
  });

  // Con un nombre de proceso que no es un binario válido (p. ej. "node (vitest 1)") `readConfig` lo rechaza, igual que en producción.
  it.skipIf(!/^[a-z0-9-]+$/.test(selfName))('un ancestro agente de la lista hace de la sesión una de agente (sin SDLC_AGENT)', async () => {
    // Quien lanza a git es este proceso: lo listamos como agente.
    const L = await lab({ extraConfig: { agents: [selfName] } });
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x']);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/claim_story/);
    expect(seen.checks.at(-1)).toMatchObject({ agent: selfName, agent_source: 'ancestry' });
  });
});

describe('criterio 3: agente con lease', () => {
  it('commitea en su rama: pasa, el server recibe el pedido completo', async () => {
    const L = await lab();
    L.lease();
    const before = await L.head();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'ok'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(await L.head()).not.toBe(before);
    expect(seen.checks.at(-1)).toMatchObject({
      lease_id: 'gl_test',
      refs: [{ ref: 'refs/heads/feat/x', old_sha: before }],
    });
    expect(seen.events).toEqual([]);
  });
});

describe('criterio 4: server caído o CLI fuera del PATH', () => {
  it('agente + server caído: niega en menos de 5 s y dice el próximo paso', async () => {
    const L = await lab({ extraConfig: { server_url: 'http://127.0.0.1:1' } });
    L.lease();
    const before = await L.head();
    const t0 = Date.now();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/no se pudo consultar al server de sdlc/);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(await L.head()).toBe(before);
  });

  it('agente + server que no contesta: el timeout propio del hook (2,9 s) lo niega en menos de 5 s', async () => {
    const L = await lab();
    L.lease();
    onRef = () => 'hang';
    const t0 = Date.now();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    const took = Date.now() - t0;
    expect(res.code).not.toBe(0);
    expect(took).toBeLessThan(5000);
    expect(took).toBeGreaterThan(1000);
  });

  it('agente + CLI fuera del PATH: el sh del hook niega; persona permite', async () => {
    const hook = join(root, `hook-sin-cli${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({
        entry: join(root, 'no-existe.mjs'),
        agents: ['no-such-agent-binary'],
      }),
      { mode: 0o755 },
    );
    const L = await lab({ hook });
    const denied = await run(L.repo, ['switch', '-q', '-c', 'feat/n1'], AGENT);
    expect(denied.code).not.toBe(0);
    expect(denied.stderr).toMatch(/no pudo correr el CLI/);
    expect(denied.stderr).toMatch(/Próximo paso/);
    const person = await run(L.repo, ['switch', '-q', '-c', 'feat/y']);
    expect(person.code, person.stderr).toBe(0);
  });

  it('agente detectado por ancestro (sin SDLC_AGENT) + CLI fuera del PATH: el sh también niega; sin ancestro agente, permite', async () => {
    // El ancestro que lanza a git es un sh con el nombre de un agente (o de otra cosa), por un symlink.
    const hook = join(root, `hook-sin-cli-anc${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({ entry: join(root, 'no-existe.mjs') }),
      { mode: 0o755 },
    );
    const L = await lab({ hook });
    const via = (name: string, branch: string) => {
      const dir = join(root, `anc-${name}${n}`);
      mkdirSync(dir, { recursive: true });
      const bin = join(dir, name);
      symlinkSync('/bin/sh', bin);
      return new Promise<Res>((resolve) =>
        execFile(
          bin,
          ['-c', `git -C '${L.repo}' switch -q -c ${branch}; exit $?`],
          { env: baseEnv },
          (err, stdout, stderr) =>
            resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
        ),
      );
    };
    const agent = await via('claude', 'feat/z');
    expect(agent.code).not.toBe(0);
    expect(agent.stderr).toMatch(/no pudo correr el CLI/);
    const person = await via('mi-script', 'feat/z2');
    // Dentro de un agente de verdad el ancestro `claude` de más arriba también cuenta.
    if (!detectAgent({ env: {}, pid: process.pid, agents: DEFAULT_AGENTS, lookup: lookupProc })) {
      expect(person.code, person.stderr).toBe(0);
    }
  });

  it('el CLI se rompe (sale con 7): agente niega, persona permite', async () => {
    const broken = join(root, `roto${n}.mjs`);
    writeFileSync(broken, 'process.stdin.resume(); process.exit(7);');
    const hook = join(root, `hook-roto${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({ entry: broken, agents: ['no-such-agent-binary'] }),
      { mode: 0o755 },
    );
    const L = await lab({ hook });
    expect((await run(L.repo, ['switch', '-q', '-c', 'feat/a'], AGENT)).code).not.toBe(0);
    expect((await run(L.repo, ['switch', '-q', '-c', 'feat/b'])).code).toBe(0);
  });

  it('agente sin config del gate en el repo: niega con el próximo paso', async () => {
    const L = await lab();
    rmSync(join(L.repo, '.claude', 'sdlc', 'config.json'));
    const res = await run(L.repo, ['switch', '-q', '-c', 'feat/sc'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/sdlc init/);
  });
});

describe('criterio 5: modo observe', () => {
  it('sin lease: el commit se hace y se avisa lo que se habría negado', async () => {
    const L = await lab();
    onRef = () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          decision: 'allow',
          mode: 'observe',
          observed: { reason: 'no_lease', next_step: 'reclamá una historia con claim_story' },
        },
      },
    });
    const before = await L.head();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'observe'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(await L.head()).not.toBe(before);
    expect(res.stderr).toMatch(/\(observe\).*se habría negado \(no_lease\)/);
    expect(res.stderr).toMatch(/Próximo paso: reclamá la historia con claim_story pasando branch: feat\/x/);
  });
});

describe('400 del server (ref inválida): llega en cualquier modo y no trae el modo', () => {
  it('sin modo local (o enforce): el agente es negado', async () => {
    const L = await lab();
    L.lease();
    const res = await run(L.repo, ['update-ref', 'refs/HEADS/x', await L.head()], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/no acepta esta actualización de refs/);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(await L.rev('refs/HEADS/x')).toBe('');
    expect(seen.events).toEqual([]);
  });

  it('con git_hook: observe en la config: permite, avisa y deja ref.unattended con reason invalid_ref', async () => {
    const L = await lab({ extraConfig: { git_hook: 'observe' } });
    L.lease();
    const sha = await L.head();
    const res = await run(L.repo, ['update-ref', 'refs/HEADS/x', sha], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(await L.rev('refs/HEADS/x')).toBe(sha);
    expect(res.stderr).toMatch(/\(observe\)/);
    await waitFor(() => seen.events.length > 0);
    expect(seen.events[0]).toMatchObject({
      kind: 'ref.unattended',
      reason: 'invalid_ref',
      detail: {
        ref: 'refs/HEADS/x',
        mode: 'observe',
        observed: true,
        agent: 'claude-code',
        worktree: L.repo,
      },
    });
  });

  it('observe + server caído: permite y lo registra localmente en .git/sdlc/ref-check.log', async () => {
    const L = await lab({ extraConfig: { git_hook: 'observe', server_url: 'http://127.0.0.1:1' } });
    L.lease();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'o'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    const log = join(L.repo, '.git', 'sdlc', 'ref-check.log');
    await waitFor(() => existsSync(log));
    expect(JSON.parse(readFileSync(log, 'utf8').trim().split('\n')[0]!).events[0]).toMatchObject({
      kind: 'ref.unattended',
      reason: 'server_unreachable',
    });
  });
});

describe('encadena el reference-transaction del core.hooksPath previo', () => {
  it('lo corre en todos los estados con el mismo stdin; si el chequeo niega, no se corre en prepared', async () => {
    const prev = join(root, `prev${n}`);
    mkdirSync(prev);
    const log = join(root, `prev${n}.log`);
    writeFileSync(
      join(prev, 'reference-transaction'),
      `#!/bin/sh\necho "$1" >> '${log}'\ncat >> '${log}.in'\n`,
      { mode: 0o755 },
    );
    chmodSync(join(prev, 'reference-transaction'), 0o755);
    const hook = join(root, `hook-chain${n}`);
    mkdirSync(hook);
    writeFileSync(
      join(hook, 'reference-transaction'),
      referenceTransactionHook({ entry: gateHook, previousHooksDir: prev }),
      { mode: 0o755 },
    );
    const L = await lab({ hook });
    L.lease();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'c'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    const states = readFileSync(log, 'utf8').trim().split('\n');
    expect(states).toContain('prepared');
    expect(states).toContain('committed');
    expect(readFileSync(`${log}.in`, 'utf8')).toMatch(/refs\/heads\/feat\/x/);

    writeFileSync(log, '');
    onRef = () => ({
      status: 200,
      body: {
        ok: true,
        data: { decision: 'deny', mode: 'enforce', reason: 'no_lease', next_step: 'x' },
      },
    });
    const denied = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'd'], AGENT);
    expect(denied.code).not.toBe(0);
    expect(readFileSync(log, 'utf8')).not.toMatch(/prepared/);
  });
});

describe('historia remote_refs y local_mode (RFC gate-observe-a-enforce, cambio 1 y 9)', () => {
  it('criterio 1: manda remote_refs (hasta 5, primero la rama del mismo nombre y la default) y local_mode del archivo', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    L.lease();
    const sha = await L.rev('main');
    for (const r of ['aaa', 'bbb', 'ccc', 'ddd', 'main', 'feat/nueva'])
      await run(L.repo, ['update-ref', `refs/remotes/origin/${r}`, sha]);
    await run(L.repo, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    seen.checks.length = 0;
    const res = await run(L.repo, ['branch', 'feat/nueva', 'main'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    const r = seen.checks[0].refs[0];
    expect(r.remote_refs.map((x: any) => x.ref)).toEqual([
      'refs/remotes/origin/feat/nueva',
      'refs/remotes/origin/main',
      'refs/remotes/origin/aaa',
      'refs/remotes/origin/bbb',
      'refs/remotes/origin/ccc',
    ]);
    expect(r.remote_refs.every((x: any) => x.sha === sha)).toBe(true);
    expect(seen.checks[0].local_mode).toBe('enforce');
  });

  it('local_mode sigue al archivo de modo (observe) y un commit nuevo no manda remote_refs', async () => {
    const L = await lab({ extraConfig: { git_hook: 'observe' } });
    L.lease();
    seen.checks.length = 0;
    await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'c'], AGENT);
    expect(seen.checks[0].local_mode).toBe('observe');
    expect(seen.checks[0].refs[0].remote_refs).toBeUndefined();
  });

  it('criterio 3: NODE_OPTIONS con un --require que sale 0 no cambia la decisión (sin lease niega)', async () => {
    const L = await lab();
    const evil = join(root, 'evil.cjs');
    writeFileSync(evil, 'process.exit(0);\n');
    const before = await L.head();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], {
      ...AGENT,
      NODE_OPTIONS: `--require=${evil}`,
      NODE_PATH: root,
      NODE_EXTRA_CA_CERTS: evil,
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(await L.head()).toBe(before);
  });

  it('un fetch a refs/qa/* o refs/pull/* no se juzga (en enforce rompería el QA de PRs)', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    seen.checks.length = 0;
    const sha = await L.head();
    expect((await run(L.repo, ['update-ref', 'refs/qa/686', sha], AGENT)).code).toBe(0);
    expect((await run(L.repo, ['update-ref', 'refs/pull/686/head', sha], AGENT)).code).toBe(0);
    expect(seen.checks).toEqual([]);
  });
});

describe('HEAD en un namespace salteado: el commit se juzga como en cualquier rama', () => {
  const refs = ['refs/qa/x', 'refs/pull/1/head', 'refs/remotes/origin/x'];
  const allowAll = () => ({
    status: 200,
    body: { ok: true, data: { decision: 'allow' as const, mode: 'enforce' as const } },
  });

  it.each(refs)('enforce, sin lease: git symbolic-ref HEAD %s && git commit se niega', async (ref) => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    const sha = await L.head();
    expect((await run(L.repo, ['update-ref', ref, sha], AGENT)).code).toBe(0);
    seen.checks.length = 0;
    // Cambiar HEAD no se juzga: sólo el commit posterior.
    expect((await run(L.repo, ['symbolic-ref', 'HEAD', ref], AGENT)).code).toBe(0);
    expect(seen.checks).toEqual([]);
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/Próximo paso/);
    expect(await L.rev(ref)).toBe(sha);
    expect(seen.checks.map((c) => c.refs.map((r) => r.ref))).toEqual([[ref]]);
  });

  it.each(refs)('observe: el commit sobre %s pasa y queda registrado como negado', async (ref) => {
    const L = await lab({ extraConfig: { git_hook: 'observe' } });
    onRef = () => ({
      status: 200,
      body: {
        ok: true,
        data: {
          decision: 'allow',
          mode: 'observe',
          observed: { reason: 'no_lease', next_step: 'reclamá una historia con claim_story' },
        },
      },
    });
    const sha = await L.head();
    await run(L.repo, ['update-ref', ref, sha], AGENT);
    await run(L.repo, ['symbolic-ref', 'HEAD', ref], AGENT);
    seen.checks.length = 0;
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(res.stderr).toMatch(/\(observe\).*se habría negado \(no_lease\)/);
    expect(seen.checks[0]?.refs[0]?.ref).toBe(ref);
    expect(await L.rev(ref)).not.toBe(sha);
  });

  it('HEAD detached: un update-ref a refs/qa/x sigue sin juzgarse', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    const sha = await L.head();
    await run(L.repo, ['checkout', '-q', '--detach'], AGENT);
    seen.checks.length = 0;
    expect((await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT)).code).toBe(0);
    expect(seen.checks).toEqual([]);
  });

  it('HEAD en una rama que es symref a refs/qa/x: el commit se juzga igual', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    const sha = await L.head();
    await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
    await run(L.repo, ['symbolic-ref', 'refs/heads/alias', 'refs/qa/x'], AGENT);
    await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/heads/alias'], AGENT);
    seen.checks.length = 0;
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(res.code).not.toBe(0);
    expect(await L.rev('refs/qa/x')).toBe(sha);
  });

  it('desde un worktree enlazado (.git es un archivo gitdir:) también se juzga', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    const sha = await L.head();
    const wt = join(L.repo, '.claude', 'worktrees', 'w1');
    await run(L.repo, ['worktree', 'add', '-q', '--detach', wt]);
    await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
    await run(wt, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
    const res = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(res.code).not.toBe(0);
    expect(await L.rev('refs/qa/x')).toBe(sha);
  });

  it('con lease y rama coincidente, el commit pasa (va al server como cualquier rama)', async () => {
    const L = await lab({ extraConfig: { git_hook: 'enforce' } });
    onRef = allowAll;
    const sha = await L.head();
    await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
    await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
    expect(res.code, res.stderr).toBe(0);
  });

  describe('escenarios de borde (cada uno con su resultado esperado)', () => {
    const noLeaseDeny = (res: Res) => {
      expect(res.code, res.stderr).not.toBe(0);
      expect(res.stderr).toMatch(/Próximo paso/);
    };

    it('refs/QA/x en mayúsculas no está en el skip (comparación exacta): va al server aunque HEAD no apunte ahí, y se niega sin lease', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      seen.checks.length = 0;
      noLeaseDeny(await run(L.repo, ['update-ref', 'refs/QA/x', sha], AGENT));
      expect(seen.checks.map((c) => c.refs.map((r: any) => r.ref))).toEqual([['refs/QA/x']]);
      expect(await L.rev('refs/QA/x')).toBe('');
    });

    it('HEAD -> symref -> symref -> refs/qa/x: git actualiza refs/qa/x y la cadena se sigue hasta ahí; se niega', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(L.repo, ['symbolic-ref', 'refs/heads/a2', 'refs/qa/x'], AGENT);
      await run(L.repo, ['symbolic-ref', 'refs/heads/a1', 'refs/heads/a2'], AGENT);
      await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/heads/a1'], AGENT);
      seen.checks.length = 0;
      noLeaseDeny(await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT));
      expect(await L.rev('refs/qa/x')).toBe(sha);
      expect(seen.checks.length).toBeGreaterThan(0);
    });

    it('worktree enlazado con HEAD en refs/qa/x: el hook lee el HEAD del gitdir de ese worktree (no el del checkout principal) y se niega', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      const wt = join(L.repo, '.claude', 'worktrees', 'w2');
      await run(L.repo, ['worktree', 'add', '-q', '--detach', wt]);
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(wt, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
      seen.checks.length = 0;
      noLeaseDeny(await run(wt, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT));
      expect(seen.checks[0].refs[0].ref).toBe('refs/qa/x');
      expect(seen.checks[0].worktree).toBe(wt);
      // El HEAD del checkout principal (feat/x) no cambió y sigue commiteando sin tocar refs/qa/x.
      expect(await L.rev('refs/qa/x')).toBe(sha);
    });

    it('GIT_DIR y GIT_WORK_TREE al repo real desde otro cwd: el hook deriva el repo del cwd que le da git, así que lee el HEAD correcto y se niega', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
      const elsewhere = join(root, `elsewhere-env${n}`);
      mkdirSync(elsewhere);
      const res = await run(elsewhere, ['commit', '-q', '--allow-empty', '-m', 'x'], {
        ...AGENT,
        GIT_DIR: join(L.repo, '.git'),
        GIT_WORK_TREE: L.repo,
      });
      noLeaseDeny(res);
      expect(res.stderr).not.toMatch(/redirigir/);
      expect(seen.checks.at(-1)?.refs[0]?.ref).toBe('refs/qa/x');
      expect(await L.rev('refs/qa/x')).toBe(sha);
    });

    it('--git-dir sin GIT_WORK_TREE desde otro cwd (git no hace chdir, el cwd del hook no es un repo): no se sabe a qué apunta HEAD, se juzga y se niega', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
      const elsewhere = join(root, `elsewhere-gd${n}`);
      mkdirSync(elsewhere);
      seen.checks.length = 0;
      const res = await run(elsewhere, ['--git-dir', join(L.repo, '.git'), 'commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
      noLeaseDeny(res);
      expect(await L.rev('refs/qa/x')).toBe(sha);
    });

    it('cd .git && GIT_DIR=. (el lado que recibe lo puede poner cualquiera): el cwd es el gitdir, se lee su HEAD y la línea a refs/qa/x se juzga', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(L.repo, ['symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
      const next = (await run(L.repo, ['commit-tree', '-p', sha, '-m', 'y', 'HEAD^{tree}'])).stdout.trim();
      seen.checks.length = 0;
      const res = await run(join(L.repo, '.git'), ['update-ref', 'refs/qa/x', next], { ...AGENT, GIT_DIR: '.' });
      noLeaseDeny(res);
      expect(seen.checks.at(-1)?.refs[0]?.ref).toBe('refs/qa/x');
      expect(await L.rev('refs/qa/x')).toBe(sha);
    });

    it('core.preferSymlinkRefs (git 2.54 todavía lo respeta; deprecado, sale en Git 3.0): HEAD queda como symlink a refs/qa/x y el commit se niega', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/x', sha], AGENT);
      await run(L.repo, ['-c', 'core.preferSymlinkRefs=true', 'symbolic-ref', 'HEAD', 'refs/qa/x'], AGENT);
      expect(lstatSync(join(L.repo, '.git', 'HEAD')).isSymbolicLink()).toBe(true);
      seen.checks.length = 0;
      noLeaseDeny(await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT));
      expect(seen.checks.at(-1)?.refs[0]?.ref).toBe('refs/qa/x');
      expect(await L.rev('refs/qa/x')).toBe(sha);
    });

    it('push local real (lado que recibe) a refs/qa/N con HEAD del destino en otra rama: no consulta al server (sin falso positivo)', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const clone = join(root, `clone-qa${n}`);
      await run(root, ['clone', '-q', L.repo, clone]);
      await run(clone, ['commit', '-q', '--allow-empty', '-m', 'pr']);
      seen.checks.length = 0;
      const res = await run(clone, ['push', '-q', 'origin', 'HEAD:refs/qa/5'], AGENT);
      expect(res.code, res.stderr).toBe(0);
      expect(seen.checks).toEqual([]);
    });

    it('git worktree add -b nueva <ruta> refs/qa/N crea una rama (refs/heads/nueva): se juzga como cualquier rama y se niega sin lease', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      await run(L.repo, ['update-ref', 'refs/qa/5', await L.head()], AGENT);
      seen.checks.length = 0;
      const wt = join(L.repo, '.claude', 'worktrees', 'qa5');
      noLeaseDeny(await run(L.repo, ['worktree', 'add', '-q', '-b', 'qa5', wt, 'refs/qa/5'], AGENT));
      expect(seen.checks.flatMap((c) => c.refs.map((r: any) => r.ref))).toContain('refs/heads/qa5');
    });

    it('git worktree add <ruta> refs/qa/N (detached) no mueve ninguna rama ni consulta al server; el commit posterior se decide con la regla de detached', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      await run(L.repo, ['update-ref', 'refs/qa/5', await L.head()], AGENT);
      seen.checks.length = 0;
      const wt = join(L.repo, '.claude', 'worktrees', 'qa5d');
      const added = await run(L.repo, ['worktree', 'add', '-q', '--detach', wt, 'refs/qa/5'], AGENT);
      expect(added.code, added.stderr).toBe(0);
      expect(seen.checks).toEqual([]);
      noLeaseDeny(await run(wt, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT));
      expect(seen.checks).toEqual([]);
    });

    it('git checkout refs/qa/N (detached) y commit: HEAD detached no apunta a ninguna ref, se decide con la regla local (lease del worktree) y refs/qa/N no se mueve', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const sha = await L.head();
      await run(L.repo, ['update-ref', 'refs/qa/5', sha], AGENT);
      const wt = join(L.repo, '.claude', 'worktrees', 'qa5c');
      await run(L.repo, ['worktree', 'add', '-q', '--detach', wt]);
      const co = await run(wt, ['checkout', '-q', 'refs/qa/5'], AGENT);
      expect(co.code, co.stderr).toBe(0);
      seen.checks.length = 0;
      noLeaseDeny(await run(wt, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT));
      L.lease(wt);
      const ok = await run(wt, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
      expect(ok.code, ok.stderr).toBe(0);
      expect(seen.checks).toEqual([]);
      expect(await L.rev('refs/qa/5')).toBe(sha);
    });

    it('rebase en curso con HEAD en una rama normal: no hay línea salteada, no se lee HEAD y el server no ve nada de refs/qa (sin falso positivo nuevo)', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      onRef = allowAll;
      await run(L.repo, ['config', '--unset', 'core.hooksPath']);
      await run(L.repo, ['switch', '-q', '-c', 'otra', 'main']);
      writeFileSync(join(L.repo, 'o.txt'), 'o');
      await run(L.repo, ['add', 'o.txt']);
      await run(L.repo, ['commit', '-q', '-m', 'o1']);
      await run(L.repo, ['switch', '-q', 'feat/x']);
      await run(L.repo, ['update-ref', 'refs/qa/9', await L.rev('otra')], AGENT);
      await run(L.repo, ['config', 'core.hooksPath', hookDir]);
      seen.checks.length = 0;
      const res = await run(L.repo, ['rebase', '-q', 'otra'], AGENT);
      expect(res.code, res.stderr).toBe(0);
      const sent = seen.checks.flatMap((c) => c.refs.map((r: any) => r.ref));
      expect(sent.length).toBeGreaterThan(0);
      expect(sent.filter((r: string) => r.startsWith('refs/qa/'))).toEqual([]);
    });

    it('gh pr checkout simulado: el fetch a refs/pull o refs/remotes no consulta; la rama local sí se juzga (se niega sin lease, pasa con lease)', async () => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      const up = join(root, `up-gh${n}`);
      mkdirSync(up);
      await run(up, ['init', '-q', '-b', 'main']);
      await run(up, ['commit', '-q', '--allow-empty', '-m', 'pr']);
      await run(up, ['update-ref', 'refs/pull/7/head', (await run(up, ['rev-parse', 'HEAD'])).stdout.trim()]);
      seen.checks.length = 0;
      for (const spec of ['refs/pull/7/head:refs/pull/7/head', 'refs/pull/7/head:refs/remotes/origin/pr/7']) {
        const f = await run(L.repo, ['fetch', '-q', up, spec], AGENT);
        expect(f.code, f.stderr).toBe(0);
      }
      expect(seen.checks).toEqual([]);
      noLeaseDeny(await run(L.repo, ['checkout', '-q', '-b', 'pr-7', 'refs/remotes/origin/pr/7'], AGENT));
      expect(seen.checks.flatMap((c) => c.refs.map((r: any) => r.ref))).toContain('refs/heads/pr-7');
      onRef = allowAll;
      const ok = await run(L.repo, ['checkout', '-q', '-b', 'pr-7', 'refs/remotes/origin/pr/7'], AGENT);
      expect(ok.code, ok.stderr).toBe(0);
      const c = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'x'], AGENT);
      expect(c.code, c.stderr).toBe(0);
    });
  });

  describe('fetch: no puede actualizar la rama checkouteada, así que no consulta al server', () => {
    let up: string;
    beforeEach(async () => {
      up = join(root, `up${n + 1}`);
      mkdirSync(up);
      await run(up, ['init', '-q', '-b', 'main']);
      await run(up, ['commit', '-q', '--allow-empty', '-m', 'pr']);
      await run(up, ['update-ref', 'refs/pull/7/head', (await run(up, ['rev-parse', 'HEAD'])).stdout.trim()]);
    });

    it.each([
      ['pull/N/head:refs/qa/N', ['fetch', '-q', '{up}', 'refs/pull/7/head:refs/qa/7']],
      ['refspec de PRs de GitHub', ['fetch', '-q', '{up}', '+refs/pull/*/head:refs/remotes/origin/pr/*']],
      ['fetch normal', ['fetch', '-q', '{up}', '+refs/heads/*:refs/remotes/origin/*']],
    ])('%s', async (_name, args) => {
      const L = await lab({ extraConfig: { git_hook: 'enforce' } });
      // HEAD en una rama normal (feat/x) y también con HEAD en otra ref salteada distinta.
      for (const head of [undefined, 'refs/qa/otra']) {
        if (head) {
          await run(L.repo, ['update-ref', head, await L.head()], AGENT);
          await run(L.repo, ['symbolic-ref', 'HEAD', head], AGENT);
        }
        seen.checks.length = 0;
        const res = await run(L.repo, args.map((a) => a.replace('{up}', up)), AGENT);
        expect(res.code, res.stderr).toBe(0);
        expect(seen.checks).toEqual([]);
      }
    });
  });
});

afterEach(() => {
  onRef = defaultOnRef;
});

describe('historia #700: timeout del ref-check, consejo de claim_story y push local', () => {
  it('un server que tarda 1,8 s (proveedor lento) no se corta: el commit pasa', async () => {
    const L = await lab();
    L.lease();
    refDelayMs = 1800;
    const t0 = Date.now();
    const res = await run(L.repo, ['commit', '-q', '--allow-empty', '-m', 'lento'], AGENT);
    expect(res.code, res.stderr).toBe(0);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(1800);
    expect(seen.checks).toHaveLength(1);
  });

  it('el consejo de no_lease nombra la rama de la ref que se niega, no la de HEAD', async () => {
    const L = await lab();
    await run(L.repo, ['switch', '-q', 'main']);
    seen.checks.length = 0;
    const res = await run(L.repo, ['update-ref', 'refs/heads/feat/y', 'HEAD'], AGENT);
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/claim_story pasando branch: feat\/y /);
    expect(res.stderr).not.toMatch(/branch: main/);
  });

  it('si la ref que se niega es la default o una protegida, el consejo no la sugiere', async () => {
    const L = await lab({ extraConfig: { protected_branches: ['release'] } });
    await run(L.repo, ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--allow-empty', '-m', 'otro']);
    const sha = await L.head();
    for (const target of ['main', 'Main', 'release']) {
      const res = await run(L.repo, ['update-ref', `refs/heads/${target}`, sha], AGENT);
      expect(res.code, target).not.toBe(0);
      expect(res.stderr, target).toMatch(/claim_story pasando branch: <rama de trabajo>/);
      expect(res.stderr, target).not.toMatch(new RegExp(`branch: ${target}`));
    }
  });

  it('con varias refs, el consejo nombra la de la ref que muestra el deny (la primera)', async () => {
    const L = await lab();
    const res = await new Promise<Res>((resolve) => {
      const child = execFile(
        'git',
        ['update-ref', '--stdin'],
        { cwd: L.repo, env: { ...baseEnv, ...AGENT } },
        (err, stdout, stderr) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout, stderr }),
      );
      child.stdin!.end('update refs/heads/feat/a HEAD\nupdate refs/heads/feat/b HEAD\n');
    });
    expect(res.code).not.toBe(0);
    expect(res.stderr).toMatch(/refs\/heads\/feat\/a \(y 1 más\)/);
    expect(res.stderr).toMatch(/claim_story pasando branch: feat\/a /);
  });

  it('push local (lado que recibe) con el hook completo: manda remote_refs y commits', async () => {
    const L = await lab();
    const base = await L.rev('main');
    await run(L.repo, ['update-ref', 'refs/remotes/origin/main', base]);
    const clone = join(root, `clone-700-${n}`);
    await run(root, ['clone', '-q', L.repo, clone]);
    // sha que ya está en origin/main del lado que recibe
    seen.checks.length = 0;
    const r1 = await run(clone, ['push', '-q', 'origin', `${base}:refs/heads/feat/z`], AGENT);
    expect(r1.code).not.toBe(0);
    expect(seen.checks[0].refs[0]).toMatchObject({ ref: 'refs/heads/feat/z', op: 'receive' });
    expect(seen.checks[0].refs[0].remote_refs).toEqual([{ ref: 'refs/remotes/origin/main', sha: base }]);
    // commit nuevo: commits no es null
    await run(clone, ['commit', '-q', '--allow-empty', '-m', 'nuevo']);
    const nuevo = (await run(clone, ['rev-parse', 'HEAD'])).stdout.trim();
    seen.checks.length = 0;
    await run(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/feat/w'], AGENT);
    expect(seen.checks[0].refs[0].commits).toEqual([nuevo]);
  });
});
