import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { resolveRelease } from '../src/gate/release.js';
import { scanRelease, tagMatches } from '../src/gate/release-cmd.js';
import {
  ServerUnavailableError,
  type GateEvent,
  type GateServer,
  type ReleaseCheckResponse,
} from '../src/gate/server.js';
import { dryRunGate } from '../src/doctor/dry-run.js';
import { buildGate } from '../scripts/build.mjs';

// Historia #431 (RFC playbook-metricas-evals-puertas). Seams: `decidePre` (detección de comandos de
// release contra un repo git real) y `resolveRelease` con un server falso.

let repo: string;
let wt: string;
let shaA: string;
let shaB: string;
const release = { tag_patterns: ['cli-v*', 'server-v*'] };
const withRelease: GateConfig = {
  version: 1,
  server_url: 'http://127.0.0.1:1',
  workspace: 'demo',
  default_branch: 'main',
  exclude: [],
  release,
};
const withoutRelease: GateConfig = { ...withRelease };
delete withoutRelease.release;

const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();

beforeAll(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-rel-'))), 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  shaA = git(repo, 'rev-parse', 'HEAD');
  wt = join(repo, '.claude', 'worktrees', 'feat-a');
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/a', wt);
  writeFileSync(join(wt, 'b.txt'), 'y');
  git(wt, 'add', '.');
  git(wt, 'commit', '-q', '-m', 'dos');
  shaB = git(wt, 'rev-parse', 'HEAD');
  git(wt, 'tag', 'cli-v0.2.0'); // en B
  git(repo, 'tag', 'cli-v0.1.0', shaA);
  git(wt, 'tag', 'otro-1');
});

const bash = (command: string, config = withRelease, cwd = wt): PreDecision =>
  decidePre({ tool_name: 'Bash', tool_input: { command }, cwd }, repo, config);

describe('detección de releases en decideBash', () => {
  it('git push de un tag que coincide sin historia → needs_release, sin lease', () => {
    const d = bash('git push origin cli-v0.2.0');
    expect(d).toMatchObject({ decision: 'needs_release', ops: [{ tag: 'cli-v0.2.0', via: 'push' }] });
    expect((d as { lease?: unknown }).lease).toBeUndefined();
  });

  it.each([
    'git push origin refs/tags/cli-v0.2.0',
    'git push origin +refs/tags/cli-v0.2.0:refs/tags/cli-v0.2.0',
    'git push origin tag cli-v0.2.0',
    'git push --tags',
    'git push origin --tags',
    'git tag server-v1.0.0',
    'git tag -a server-v1.0.0 -m "release"',
    'gh release create cli-v0.2.0 --title "v0.2.0" --notes "x"',
    'git push origin cli-v0.2.0 && echo listo',
  ])('%s → needs_release', (c) => {
    expect(bash(c).decision).toBe('needs_release');
  });

  it('push mixto (branch y tag) exige las dos cosas: needs_release con lease', () => {
    const d = bash('git push origin feat/a cli-v0.2.0');
    expect(d).toMatchObject({ decision: 'needs_release' });
    expect((d as { lease?: { decision: string } }).lease?.decision).toBe('needs_lease');
    // --follow-tags empuja además la branch.
    expect((bash('git push --follow-tags') as { lease?: unknown }).lease).toBeDefined();
  });

  it('push mixto en el checkout principal sobre main: deny por la branch, antes del release', () => {
    expect(bash('git push origin main cli-v0.2.0', withRelease, repo)).toMatchObject({
      decision: 'deny',
      reason: expect.stringMatching(/branch default/),
    });
  });

  it('un push de tags que no coinciden, listar o borrar tags no es un release', () => {
    expect(bash('git push origin otro-1').decision).toBe('needs_lease');
    expect(bash('git tag -l "cli-v*"').decision).toBe('allow');
    expect(bash('git tag -d cli-v0.2.0').decision).toBe('allow');
    expect(bash('git tag').decision).toBe('allow');
    expect(bash('git push origin :refs/tags/cli-v0.2.0').decision).toBe('needs_lease');
    expect(bash('git push origin feat/a').decision).toBe('needs_lease');
    expect(bash('git commit -m x').decision).toBe('needs_lease');
  });

  it('GIVEN un repo sin release THEN el comportamiento es el de hoy', () => {
    expect(bash('git tag cli-v9.9.9', withoutRelease).decision).toBe('allow');
    expect(bash('gh release create cli-v0.2.0', withoutRelease).decision).toBe('allow');
    // Hoy un push sin lease necesita lease aunque sea de un tag.
    expect(bash('git push origin cli-v0.2.0', withoutRelease).decision).toBe('needs_lease');
    expect(bash('git push --tags', withoutRelease).decision).toBe('needs_lease');
  });

  it('git -C <ruta> tag/push en la forma exacta usa ese repo', () => {
    const d = decidePre(
      { tool_name: 'Bash', tool_input: { command: `git -C ${wt} push origin cli-v0.2.0` }, cwd: tmpdir() },
      repo,
      withRelease,
    );
    expect(d.decision).toBe('needs_release');
  });

  it('scanRelease: --tags junta los tags locales que coinciden y tagMatches lee globs', () => {
    const scan = scanRelease('git push --tags', wt, release.tag_patterns);
    expect(scan.ops.map((o) => o.tag).sort()).toEqual(['cli-v0.1.0', 'cli-v0.2.0']);
    expect(scan.needsLease).toBe(false);
    expect(tagMatches('cli-v*', 'cli-v1')).toBe(true);
    expect(tagMatches('cli-v*', 'xcli-v1')).toBe(false);
  });
});

function fakeServer(over: {
  release?: (req: { tag: string; commit_sha: string }) => Promise<ReleaseCheckResponse>;
  eventsFail?: boolean;
}) {
  const events: GateEvent[] = [];
  const server: GateServer = {
    check: async () => ({ valid: true, kind: 'story', valid_until: new Date(Date.now() + 1e6).toISOString() }),
    releaseCheck: over.release ?? (async () => ({ valid: true })),
    events: async (req) => {
      if (over.eventsFail) throw new ServerUnavailableError('caído');
      events.push(...req.events);
    },
  };
  return { server, events };
}
const deps = (server: GateServer) => ({ server, config: withRelease, repo: 'acme/app' });
const needsRelease = () => bash('git push origin cli-v0.2.0') as Extract<PreDecision, { decision: 'needs_release' }>;

describe('resolveRelease', () => {
  it('GIVEN un tag sin aprobación THEN deny con el próximo paso y release.blocked', async () => {
    const { server, events } = fakeServer({
      release: async () => ({
        valid: false,
        reason: 'release_not_approved',
        next_step: 'Pedí la aprobación con request_release_approval(...)',
      }),
    });
    const out = await resolveRelease(needsRelease(), deps(server));
    expect(out).toMatchObject({ allow: false, next: expect.stringContaining('request_release_approval') });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'release.blocked',
      reason: 'release_not_approved',
      detail: { tag: 'cli-v0.2.0', commit_sha: shaB },
    });
  });

  it('GIVEN la aprobación para ese commit THEN allow sin historia y release.allowed', async () => {
    const seen: string[] = [];
    const { server, events } = fakeServer({
      release: async (r) => {
        seen.push(`${r.tag}@${r.commit_sha}`);
        return { valid: true, approved_by: 'tl@x.com', self_signed: false };
      },
    });
    expect(await resolveRelease(needsRelease(), deps(server))).toEqual({ allow: true });
    expect(seen).toEqual([`cli-v0.2.0@${shaB}`]); // el sha sale de <tag>^{commit}
    expect(events.map((e) => e.kind)).toEqual(['release.allowed']);
  });

  it('GIVEN el tag apuntando a otro commit THEN deny con release_sha_mismatch', async () => {
    const { server, events } = fakeServer({
      release: async (r) =>
        r.commit_sha === shaA
          ? { valid: true }
          : { valid: false, reason: 'release_sha_mismatch', next_step: 'pedí de nuevo' },
    });
    const out = await resolveRelease(needsRelease(), deps(server));
    expect(out).toMatchObject({ allow: false, reason: expect.stringContaining('release_sha_mismatch') });
    expect(events[0]?.kind).toBe('release.blocked');
  });

  it('GIVEN el server sin responder THEN deny (falla cerrado)', async () => {
    const { server } = fakeServer({
      release: async () => {
        throw new ServerUnavailableError('sin respuesta');
      },
    });
    const out = await resolveRelease(needsRelease(), deps(server));
    expect(out).toMatchObject({ allow: false, reason: expect.stringMatching(/no disponible/) });
  });

  it('si no se puede registrar release.allowed, deny', async () => {
    const { server } = fakeServer({ eventsFail: true });
    expect((await resolveRelease(needsRelease(), deps(server))).allow).toBe(false);
  });

  it('un tag que no existe en un push no tiene sha: deny', async () => {
    const d = bash('git push origin refs/tags/cli-v7.7.7') as Extract<PreDecision, { decision: 'needs_release' }>;
    const { server } = fakeServer({});
    expect(await resolveRelease(d, deps(server))).toMatchObject({ allow: false });
  });

  it('al crear (git tag) el sha es HEAD', async () => {
    const seen: string[] = [];
    const { server } = fakeServer({ release: async (r) => (seen.push(r.commit_sha), { valid: true }) });
    const d = bash('git tag server-v1.0.0') as Extract<PreDecision, { decision: 'needs_release' }>;
    await resolveRelease(d, deps(server));
    expect(seen).toEqual([shaB]);
  });
});

describe('sdlc doctor: dry-run de release', () => {
  let gatePath: string;
  beforeAll(async () => {
    gatePath = join(mkdtempSync(join(tmpdir(), 'sdlc-rel-gate-')), 'gate.mjs');
    await buildGate(gatePath);
  });
  afterAll(() => undefined);

  it('GIVEN un repo con release THEN el dry-run informa que el push de un tag sin aprobación se deniega', () => {
    const cases = dryRunGate(gatePath, [], { release });
    const c = cases.find((x) => /tag de release/.test(x.name));
    expect(c).toMatchObject({ expected: 'deny', got: 'deny', ok: true });
  });

  it('sin release no suma el caso', () => {
    expect(dryRunGate(gatePath).some((x) => /release/.test(x.name))).toBe(false);
  });
});
