import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GateConfig } from '../src/gate/config.js';
import { decidePre, type PreDecision } from '../src/gate/decide.js';
import { resolveRelease } from '../src/gate/release.js';
import { lsRemoteEnv, releaseSha, scanRelease, tagMatches } from '../src/gate/release-cmd.js';
import {
  ServerUnavailableError,
  type GateEvent,
  type GateServer,
  type ReleaseCheckResponse,
} from '../src/gate/server.js';
import { leasePath, writeLease } from '../src/gate/session-files.js';
import { dryRunGate } from '../src/doctor/dry-run.js';
import { buildGate } from '../scripts/build.mjs';

// Historia #431 (RFC playbook-metricas-evals-puertas). Seams: `decidePre` (detección de comandos de
// release contra un repo git real) y `resolveRelease` con un server falso.

let repo: string;
let wt: string;
let shaA: string;
let shaB: string;
let remote: string;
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
  git(wt, 'tag', '-a', 'server-v0.5.0', '-m', 'Release 0.5.0'); // anotado, en B
  // Un remoto con main en A: `gh release create` crea el tag ahí si no se pasa --target.
  remote = join(dirname(repo), 'origin.git');
  git(dirname(repo), 'init', '-q', '--bare', remote);
  git(repo, 'remote', 'add', 'origin', remote);
  git(repo, 'push', '-q', 'origin', 'main');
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
    // --follow-tags empuja además la branch (sin upstream: los tags anotados alcanzables que coinciden).
    const f = bash('git push --follow-tags') as { ops?: Array<{ tag: string }>; lease?: unknown };
    expect(f.lease).toBeDefined();
    expect(f.ops?.map((o) => o.tag)).toEqual(['server-v0.5.0']);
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
    expect(scan.ops.map((o) => o.tag).sort()).toEqual(['cli-v0.1.0', 'cli-v0.2.0', 'server-v0.5.0']);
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
    // El evento sale en el outcome (run.ts lo registra como cualquier deny.event), no por server.events.
    expect(events).toHaveLength(0);
    expect((out as { event?: unknown }).event).toMatchObject({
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
    expect((out as { event?: { kind: string } }).event?.kind).toBe('release.blocked');
    expect(events).toHaveLength(0);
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

// ---- Ronda 2 del review (historia #431) ----

type NeedsRel = Extract<PreDecision, { decision: 'needs_release' }>;
const seenShas = async (d: PreDecision): Promise<string[]> => {
  const seen: string[] = [];
  const { server } = fakeServer({ release: async (r) => (seen.push(`${r.tag}@${r.commit_sha}`), { valid: true }) });
  await resolveRelease(d as NeedsRel, deps(server));
  return seen;
};
const tagsOf = (d: PreDecision): string[] =>
  d.decision === 'needs_release' ? d.ops.map((o) => o.tag).sort() : [];

describe('comando mixto: commit/push más tag (bloqueante 1)', () => {
  const protectedCfg: GateConfig = { ...withRelease, protected_paths: [{ path: 'b.txt', reason: 'congelado' }] };
  it('git commit -am x && git push origin <tag> aplica rutas protegidas (deny + evento)', () => {
    writeFileSync(join(wt, 'b.txt'), 'cambio');
    try {
      const d = bash('git commit -am x && git push origin cli-v0.2.0', protectedCfg);
      expect(d).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/ruta protegida: b\.txt/) });
      expect((d as { event?: { kind: string } }).event?.kind).toBe('protected.blocked');
      // Sin cambios en la ruta protegida: release + lease.
      git(wt, 'checkout', '--', 'b.txt');
      const ok = bash('git commit -am x && git push origin cli-v0.2.0', protectedCfg);
      expect(ok).toMatchObject({ decision: 'needs_release', lease: { decision: 'needs_lease' } });
    } finally {
      git(wt, 'checkout', '--', 'b.txt');
    }
  });

  it('con una ruta protegida y lease de bypass pasa a la confirmación del server (protected)', () => {
    writeFileSync(join(wt, 'b.txt'), 'cambio');
    writeLease(wt, { kind: 'bypass', lease_id: 'gl_x', expires_at: new Date(Date.now() + 1e6).toISOString() } as never);
    try {
      const d = bash('git add b.txt && git push origin feat/a cli-v0.2.0', protectedCfg) as NeedsRel;
      expect(d.decision).toBe('needs_release');
      expect(d.lease?.protected).toMatchObject({ path: 'b.txt' });
    } finally {
      rmSync(leasePath(wt), { force: true });
      git(wt, 'checkout', '--', 'b.txt');
    }
  });

  it('el lock del repro también aplica en el comando mixto', () => {
    git(wt, 'checkout', '-q', '-b', 'fix/r');
    try {
      writeLease(wt, { kind: 'story', lease_id: 'gl_s', repro_files: ['b.txt'] } as never);
      const cfg: GateConfig = { ...withRelease, lock_repro_tests: true };
      writeFileSync(join(wt, 'b.txt'), 'cambio');
      git(wt, 'commit', '-q', '-am', 'repro'); // b.txt ya commiteado en la branch
      writeFileSync(join(wt, 'b.txt'), 'otro');
      const d = bash('git commit -am x && git push origin cli-v0.2.0', cfg);
      expect(d).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/test del repro/) });
    } finally {
      rmSync(leasePath(wt), { force: true });
      git(wt, 'checkout', '-q', '-f', 'feat/a');
      git(wt, 'branch', '-q', '-D', 'fix/r');
    }
  });
});

describe('sha del refspec (bloqueante 2)', () => {
  it.each([
    ['git push origin HEAD:refs/tags/cli-v9.0.0', () => shaB],
    ['git push origin SHA_A:refs/tags/cli-v0.2.0', () => shaA], // el tag local apunta a B, se publica A
    ['git push origin SHA_A:cli-v0.2.0', () => shaA],
  ])('%s verifica el sha de src', async (cmd, expected) => {
    const d = bash(cmd.replace('SHA_A', shaA));
    expect(d.decision).toBe('needs_release');
    const seen = await seenShas(d);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.split('@')[1]).toBe(expected());
  });
});

describe('gh release create sobre un tag inexistente (bloqueante 3)', () => {
  it('sin --target: la punta de origin/<default>, no HEAD', async () => {
    const d = bash('gh release create cli-v8.0.0');
    expect(await seenShas(d)).toEqual([`cli-v8.0.0@${shaA}`]); // HEAD de wt es B
  });
  it('--target <sha> y --target <branch>', async () => {
    expect(await seenShas(bash(`gh release create cli-v8.0.0 --target ${shaB}`))).toEqual([`cli-v8.0.0@${shaB}`]);
    expect(await seenShas(bash('gh release create cli-v8.0.0 --target=main'))).toEqual([`cli-v8.0.0@${shaA}`]);
  });
  it('un tag que ya existe en el remoto: el sha del remoto', async () => {
    git(wt, 'push', '-q', 'origin', 'cli-v0.2.0');
    expect(await seenShas(bash('gh release create cli-v0.2.0'))).toEqual([`cli-v0.2.0@${shaB}`]);
  });
  it('sin forma de saberlo (sin remoto ni --target) falla cerrado', async () => {
    const lone = join(dirname(repo), 'lone');
    mkdirSync(lone);
    git(lone, 'init', '-q', '-b', 'main');
    const { server } = fakeServer({});
    const out = await resolveRelease(
      { decision: 'needs_release', ops: [{ tag: 'cli-v1.0.0', via: 'gh' }], dir: lone, branch: 'main' },
      deps(server),
    );
    expect(out).toMatchObject({ allow: false, reason: expect.stringMatching(/no puedo determinar/) });
  });
});

describe('formas que fallan cerrado (bloqueante 4)', () => {
  it('--mirror: todos los tags locales que coinciden, más la branch', () => {
    const d = bash('git push --mirror origin') as NeedsRel;
    expect(tagsOf(d)).toEqual(['cli-v0.1.0', 'cli-v0.2.0', 'server-v0.5.0']);
    expect(d.lease).toBeDefined();
  });

  it.each([
    ['git push origin "refs/tags/*"'],
    ['git push origin refs/tags/*:refs/tags/*'],
    ['git push origin "refs/tags/cli-v*"'],
    ['git push origin "cli-v*"'],
    ['git push origin "refs/*:refs/*"'],
  ])('refspec con glob: %s', (cmd) => {
    const d = bash(cmd);
    expect(d.decision).toBe('needs_release');
    expect(tagsOf(d)).toContain('cli-v0.2.0');
  });

  it('un glob que sólo toca branches no es un release', () => {
    expect(bash('git push origin "refs/heads/*:refs/heads/*"').decision).toBe('needs_lease');
  });

  it('push.followTags en la config del repo o en git -c', () => {
    expect(tagsOf(bash('git -c push.followTags=true push origin feat/a'))).toEqual(['server-v0.5.0']);
    git(repo, 'config', 'push.followTags', 'true');
    try {
      expect(tagsOf(bash('git push origin feat/a'))).toEqual(['server-v0.5.0']);
      // --no-follow-tags lo apaga.
      expect(bash('git push --no-follow-tags origin feat/a').decision).toBe('needs_lease');
      // -c lo apaga también.
      expect(bash('git -c push.followTags=false push origin feat/a').decision).toBe('needs_lease');
    } finally {
      git(repo, 'config', '--unset', 'push.followTags');
    }
  });

  it('remote.*.push en la config o en git -c (sin refspec en el comando)', () => {
    expect(tagsOf(bash('git -c remote.origin.push=refs/tags/cli-v0.2.0 push origin'))).toEqual(['cli-v0.2.0']);
    git(repo, 'config', '--add', 'remote.origin.push', 'refs/tags/*');
    try {
      expect(tagsOf(bash('git push origin'))).toEqual(['cli-v0.1.0', 'cli-v0.2.0', 'server-v0.5.0']);
      // Con un refspec explícito, git ignora remote.origin.push.
      expect(bash('git push origin feat/a').decision).toBe('needs_lease');
    } finally {
      git(repo, 'config', '--unset-all', 'remote.origin.push');
    }
  });

  it.each([
    ['sh -c "git push origin cli-v0.2.0"'],
    ["bash -c 'git tag server-v2.0.0'"],
    ['bash -lc "git push origin cli-v0.2.0"'],
    ['eval "git push origin cli-v0.2.0"'],
    ['eval git push origin cli-v0.2.0'],
    ['(git push origin cli-v0.2.0)'],
    ['echo hola; (cd . && git push origin cli-v0.2.0)'],
    ['command git push origin cli-v0.2.0'],
    ['/usr/bin/git push origin cli-v0.2.0'],
    ['env GIT_TRACE=1 /opt/homebrew/bin/git push origin cli-v0.2.0'],
    ['sudo git push origin cli-v0.2.0'],
    ['sh -c "bash -c \'git push origin cli-v0.2.0\'"'],
    ['echo x | xargs git push origin cli-v0.2.0'],
    ['command /usr/bin/git tag server-v2.0.0'],
  ])('wrapper: %s → exige release-check', (cmd) => {
    expect(bash(cmd).decision).toBe('needs_release');
  });

  it('un intérprete anidado con git que no se puede leer se deniega; uno legible y sin tag no', () => {
    expect(bash('sh -c "$CMD git"')).toMatchObject({
      decision: 'deny',
      reason: expect.stringMatching(/no puede leerlo/),
    });
    expect(bash('bash -c "git status"').decision).toBe('allow');
    expect(bash('bash -c "git commit -m x"').decision).toBe('needs_lease');
  });

  it('un comando mixto dentro de un wrapper también pasa por la rama de commit', () => {
    const cfg: GateConfig = { ...withRelease, protected_paths: [{ path: 'b.txt', reason: 'congelado' }] };
    writeFileSync(join(wt, 'b.txt'), 'cambio');
    try {
      expect(bash('bash -c "git commit -am x && git push origin cli-v0.2.0"', cfg).decision).toBe('deny');
    } finally {
      git(wt, 'checkout', '--', 'b.txt');
    }
  });
});

describe('advisories', () => {
  it('words() respeta comillas: el mensaje de git tag -a no se toma por el commit', () => {
    const scan = scanRelease('git tag -a server-v1.0.0 -m "Release 2.0.0"', wt, release.tag_patterns);
    expect(scan.ops).toEqual([{ tag: 'server-v1.0.0', via: 'tag' }]);
    expect(scanRelease("git tag -am 'Release 2.0.0' server-v1.0.0", wt, release.tag_patterns).ops).toEqual([
      { tag: 'server-v1.0.0', via: 'tag' },
    ]);
    // Con un commit explícito sí es el rev.
    expect(scanRelease('git tag -a server-v1.0.0 -m "x y" HEAD~1', wt, release.tag_patterns).ops).toEqual([
      { tag: 'server-v1.0.0', via: 'tag', rev: 'HEAD~1' },
    ]);
  });

  it('--follow-tags sin upstream mira los tags anotados alcanzables; con upstream, el rango', () => {
    const scan = scanRelease('git push --follow-tags', wt, release.tag_patterns);
    expect(scan.ops.map((o) => o.tag)).toEqual(['server-v0.5.0']); // cli-v0.2.0 es liviano: git no lo lleva
    // Con upstream en A, B queda dentro de @{u}..HEAD y se incluyen los tags de ese rango.
    git(wt, 'branch', '--set-upstream-to=origin/main');
    try {
      const withUp = scanRelease('git push --follow-tags', wt, release.tag_patterns);
      expect(withUp.ops.map((o) => o.tag).sort()).toEqual(['cli-v0.2.0', 'server-v0.5.0']);
    } finally {
      git(wt, 'branch', '--unset-upstream');
    }
  });

  it('--force-with-lease no se confunde con el remoto', () => {
    expect(bash('git push --force-with-lease origin cli-v0.2.0').decision).toBe('needs_release');
  });

  it('un release.blocked sale como event del outcome (un solo camino con deny.event)', async () => {
    const { server, events } = fakeServer({
      release: async () => ({ valid: false, reason: 'release_not_approved', next_step: 'pedí' }),
    });
    const out = await resolveRelease(needsRelease(), deps(server));
    expect(out).toMatchObject({
      allow: false,
      event: { kind: 'release.blocked', branch: 'feat/a', detail: { tag: 'cli-v0.2.0', via: 'push' } },
    });
    expect(events).toEqual([]);
  });
});

describe('ronda 3: formas no resueltas, mirror, gh y follow-tags', () => {
  it.each([
    ['timeout 60 git push origin cli-v1.0.0'],
    ['env -u X git push origin cli-v1.0.0'],
    ['sudo -u u git push origin cli-v1.0.0'],
    ['echo "$(git push origin cli-v1.0.0)"'],
    ['echo `git push origin cli-v1.0.0`'],
    ['timeout 60 gh release create cli-v1.0.0'],
    ['timeout 60 git push origin feat/a'],
  ])('comando no simple con git push o gh release: %s → deny que pide el comando simple', (cmd) => {
    expect(bash(cmd)).toMatchObject({ decision: 'deny', reason: expect.stringMatching(/no puede leerlo/) });
    expect((bash(cmd) as { next?: string }).next ?? JSON.stringify(bash(cmd))).toMatch(/comando simple/);
  });

  it('un git push de branch simple no cambia, ni sin la puerta configurada', () => {
    expect(bash('git push origin feat/a').decision).toBe('needs_lease');
    expect(bash('git push').decision).toBe('needs_lease');
    expect(bash('timeout 60 git push origin cli-v1.0.0', withoutRelease).decision).not.toBe('needs_release');
  });

  it('remote.<r>.mirror en la config o en git -c falla cerrado como --mirror', () => {
    const viaC = bash('git -c remote.origin.mirror=true push origin') as NeedsRel;
    expect(viaC.decision).toBe('needs_release');
    expect(tagsOf(viaC)).toEqual(['cli-v0.1.0', 'cli-v0.2.0', 'server-v0.5.0']);
    git(repo, 'config', 'remote.origin.mirror', 'true');
    try {
      const d = bash('git push origin') as NeedsRel;
      expect(tagsOf(d)).toEqual(['cli-v0.1.0', 'cli-v0.2.0', 'server-v0.5.0']);
      expect(d.lease).toBeDefined();
      expect(bash('git push').decision).toBe('needs_release');
      expect(bash('git -c remote.origin.mirror=false push origin feat/a').decision).toBe('needs_lease');
    } finally {
      git(repo, 'config', '--unset', 'remote.origin.mirror');
    }
    expect(bash('git push origin feat/a').decision).toBe('needs_lease');
  });

  it('gh release create: la punta real del remoto, no el origin/<default> local viejo', async () => {
    const stale = git(repo, 'rev-parse', 'refs/remotes/origin/main');
    // Avanza el remoto por otro camino: el tracking local queda viejo.
    const other = join(dirname(repo), 'otro');
    git(dirname(repo), 'clone', '-q', '-b', 'main', remote, other);
    git(other, 'config', 'user.email', 't@example.org');
    git(other, 'config', 'user.name', 'T');
    writeFileSync(join(other, 'n.txt'), 'n');
    git(other, 'add', '.');
    git(other, 'commit', '-q', '-m', 'nuevo');
    git(other, 'push', '-q', 'origin', 'main');
    const tip = git(other, 'rev-parse', 'HEAD');
    try {
      expect(git(repo, 'rev-parse', 'refs/remotes/origin/main')).toBe(stale);
      expect(releaseSha(repo, { tag: 'cli-v9.9.9', via: 'gh' })).toBe(tip);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('gh -R/--repo se guarda en la op y un repo distinto del config se deniega', async () => {
    const scan = scanRelease('gh release create cli-v3.0.0 -R otro/repo', wt, release.tag_patterns);
    expect(scan.ops).toEqual([{ tag: 'cli-v3.0.0', via: 'gh', repo: 'otro/repo' }]);
    const { server } = fakeServer({ release: async () => ({ valid: true, approved_by: 'x@y' }) });
    const mk = (repoOpt: string) =>
      resolveRelease(
        { decision: 'needs_release', ops: [{ tag: 'cli-v3.0.0', via: 'gh', target: shaA, repo: repoOpt }], dir: repo, branch: 'main' },
        deps(server),
      );
    expect(await mk('otro/repo')).toMatchObject({ allow: false, reason: expect.stringMatching(/repo distinto/) });
    expect((await mk('acme/app')).allow).toBe(true);
    expect((await mk('https://github.com/acme/app.git')).allow).toBe(true);
  });

  it('--follow-tags con upstream también incluye los anotados alcanzables que el upstream no tiene', () => {
    git(wt, 'branch', '--set-upstream-to=origin/main');
    // Un tag anotado en un commit viejo (A) que el upstream no conoce por no estar mergeado... se agrega en B.
    git(wt, 'tag', '-a', 'cli-v0.9.0', '-m', 'x', shaA);
    try {
      // A está en origin/main pero el remoto no tiene el tag: se incluye (junto con los de B).
      const tags = scanRelease('git push --follow-tags', wt, release.tag_patterns).ops.map((o) => o.tag);
      expect(tags).toContain('server-v0.5.0');
      expect(tags).toContain('cli-v0.9.0');
      // Con el tag ya en el remoto, deja de contar.
      git(wt, 'push', '-q', 'origin', 'refs/tags/cli-v0.9.0');
      const after = scanRelease('git push --follow-tags', wt, release.tag_patterns).ops.map((o) => o.tag);
      expect(after).not.toContain('cli-v0.9.0');
      expect(after).toContain('server-v0.5.0');
    } finally {
      git(wt, 'push', '-q', '--delete', 'origin', 'cli-v0.9.0');
      git(wt, 'branch', '--unset-upstream');
      git(wt, 'tag', '-d', 'cli-v0.9.0');
    }
  });
});

describe('#597: push --delete, -R pegado y GH_REPO', () => {
  it.each([
    ['git push --delete origin cli-v1.0.0'],
    ['git push -d origin cli-v1.0.0'],
    ['git push origin --delete refs/tags/cli-v1.0.0'],
    ['git push origin :refs/tags/cli-v1.0.0'],
  ])('%s no es publicación de tag', (cmd) => {
    expect(scanRelease(cmd, wt, release.tag_patterns).ops).toEqual([]);
    expect(bash(cmd).decision).not.toBe('needs_release');
  });

  it('push --delete de una branch sigue pidiendo lease', () => {
    expect(bash('git push --delete origin feat/a').decision).toBe('needs_lease');
  });

  it.each([
    ['gh release create cli-v3.0.0 -Rotro/repo', 'otro/repo'],
    ['gh release create cli-v3.0.0 --repo=otro/repo', 'otro/repo'],
    ['GH_REPO=otro/repo gh release create cli-v3.0.0', 'otro/repo'],
    ['env GH_REPO=otro/repo gh release create cli-v3.0.0', 'otro/repo'],
    ['GH_REPO=uno/x gh release create cli-v3.0.0 -R otro/repo', 'otro/repo'],
  ])('%s usa %s como destino', (cmd, repoName) => {
    expect(scanRelease(cmd, wt, release.tag_patterns).ops).toEqual([
      { tag: 'cli-v3.0.0', via: 'gh', repo: repoName },
    ]);
  });
});

describe('#597 review: remoto de push, -o con valor, ls-remote y último -R', () => {
  const tagsOf2 = (cmd: string) => scanRelease(cmd, wt, release.tag_patterns).ops.map((o) => o.tag);
  let other: string;

  const withOldTag = (fn: () => void) => {
    git(wt, 'branch', '--set-upstream-to=origin/main');
    git(wt, 'tag', '-a', 'cli-v0.8.0', '-m', 'x', shaA); // viejo: su commit ya está en origin/main
    try {
      fn();
    } finally {
      git(wt, 'branch', '--unset-upstream');
      git(wt, 'tag', '-d', 'cli-v0.8.0');
    }
  };

  beforeAll(() => {
    other = join(dirname(repo), 'otro-remoto.git');
    git(dirname(repo), 'init', '-q', '--bare', other);
    git(repo, 'remote', 'add', 'otro', other);
    git(repo, 'remote', 'add', 'muerto', join(dirname(repo), 'no-existe.git'));
    git(repo, 'tag', '-a', 'cli-v0.8.0', '-m', 'x', shaA);
    git(repo, 'push', '-q', 'otro', 'refs/tags/cli-v0.8.0');
    git(repo, 'tag', '-d', 'cli-v0.8.0');
  });

  it('branch.<b>.pushRemote y remote.pushDefault: el tag viejo se busca en el remoto al que empuja git', () => {
    withOldTag(() => {
      expect(tagsOf2('git push --follow-tags')).toContain('cli-v0.8.0'); // origin no lo tiene
      git(wt, 'config', 'remote.pushDefault', 'otro');
      try {
        expect(tagsOf2('git push --follow-tags')).not.toContain('cli-v0.8.0');
        git(wt, 'config', 'branch.feat/a.pushRemote', 'origin');
        expect(tagsOf2('git push --follow-tags')).toContain('cli-v0.8.0'); // pushRemote gana
        git(wt, 'config', '--unset', 'branch.feat/a.pushRemote');
        expect(tagsOf2('git push --follow-tags origin')).toContain('cli-v0.8.0'); // el de la línea gana
      } finally {
        git(wt, 'config', '--unset', 'remote.pushDefault');
      }
      expect(tagsOf2('git push --follow-tags --repo otro')).not.toContain('cli-v0.8.0');
    });
  });

  it('un remoto indeterminable (-c remote.pushDefault) o que falla cuenta el tag viejo como faltante', () => {
    withOldTag(() => {
      expect(tagsOf2('git -c remote.pushDefault=otro push --follow-tags')).toContain('cli-v0.8.0');
      expect(tagsOf2('git push --follow-tags muerto')).toContain('cli-v0.8.0'); // ls-remote falla
    });
  });

  it('el valor de -o no se toma por -d', () => {
    expect(tagsOf2('git push -o -d origin cli-v2.0.0')).toEqual(['cli-v2.0.0']);
    expect(tagsOf2('git push --push-option -d origin cli-v2.0.0')).toEqual(['cli-v2.0.0']);
    expect(tagsOf2('git push -od origin cli-v2.0.0')).toEqual(['cli-v2.0.0']);
    expect(tagsOf2('git push -fd origin cli-v2.0.0')).toEqual([]);
  });

  it('gh: con -R repetido gana el último', () => {
    const ops = scanRelease('gh release create cli-v3.0.0 -R uno/a -Rdos/b', wt, release.tag_patterns).ops;
    expect(ops).toEqual([{ tag: 'cli-v3.0.0', via: 'gh', repo: 'dos/b' }]);
  });

  it('ls-remote: ssh en BatchMode sin pisar core.sshCommand, GIT_SSH_COMMAND ni GIT_SSH', () => {
    const clean = { PATH: process.env.PATH };
    expect(lsRemoteEnv(wt, clean).GIT_SSH_COMMAND).toBe('ssh -o BatchMode=yes');
    expect(lsRemoteEnv(wt, { ...clean, GIT_SSH: '/x/ssh' }).GIT_SSH_COMMAND).toBeUndefined();
    expect(lsRemoteEnv(wt, { ...clean, GIT_SSH_COMMAND: 'ssh -i k' }).GIT_SSH_COMMAND).toBe('ssh -i k -o BatchMode=yes');
    expect(lsRemoteEnv(wt, clean).GIT_TERMINAL_PROMPT).toBe('0');
    git(wt, 'config', 'core.sshCommand', 'ssh -i /k/id');
    try {
      expect(lsRemoteEnv(wt, clean).GIT_SSH_COMMAND).toBe('ssh -i /k/id -o BatchMode=yes');
      // GIT_SSH_COMMAND del entorno gana sobre core.sshCommand, como en git.
      expect(lsRemoteEnv(wt, { ...clean, GIT_SSH_COMMAND: 'ssh -F c' }).GIT_SSH_COMMAND).toBe('ssh -F c -o BatchMode=yes');
      // Con GIT_SSH y core.sshCommand, se usa el de la config (git le da precedencia).
      expect(lsRemoteEnv(wt, { ...clean, GIT_SSH: '/x/ssh' }).GIT_SSH_COMMAND).toBe('ssh -i /k/id -o BatchMode=yes');
    } finally {
      git(wt, 'config', '--unset', 'core.sshCommand');
    }
  });

  it('url.*.pushInsteadOf cambia la URL del push: falla cerrado, el tag viejo cuenta', () => {
    withOldTag(() => {
      git(wt, 'config', 'remote.pushDefault', 'otro');
      try {
        expect(tagsOf2('git push --follow-tags')).not.toContain('cli-v0.8.0');
        git(wt, 'config', 'url.ssh://x/.pushInsteadOf', 'https://y/');
        expect(tagsOf2('git push --follow-tags')).toContain('cli-v0.8.0');
      } finally {
        git(wt, 'config', '--unset', 'url.ssh://x/.pushInsteadOf');
        git(wt, 'config', '--unset', 'remote.pushDefault');
      }
    });
  });

  it('gh: el valor de otra opción no se toma por -R', () => {
    const ops = scanRelease('gh release create cli-v3.0.0 --notes "-Rx/y"', wt, release.tag_patterns).ops;
    expect(ops).toEqual([{ tag: 'cli-v3.0.0', via: 'gh' }]);
  });
});
