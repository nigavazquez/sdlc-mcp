import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { runDoctor, type DoctorCheck } from '../src/doctor/doctor.js';
import { runGateStatus } from '../src/gate/status.js';
import { runInit, type InitDeps, type InitFlags, type Prompter } from '../src/init/init.js';
import { PREVIOUS_KEY } from '../src/init/git-hook.js';

// Historia #547 (RFC gate-valida-desde-git): `sdlc init --git-hook/--agent`, `sdlc gate status` y `sdlc doctor` del
// hook de git, contra repos temporales reales (con husky, con hooks sueltos en .git/hooks) y el bundle gate-hook.mjs.

vi.setConfig({ testTimeout: 60_000 });

// Un puerto sin nadie: lo que el hook registre en segundo plano no llega a ningún server real.
const SERVER = 'http://127.0.0.1:9';

let base: string;
let gateHook: string;
let savedEnv: NodeJS.ProcessEnv;
let repo: string;
let xdg: string;

const git = (...a: string[]) =>
  execFileSync('git', a, { cwd: repo, stdio: 'pipe', encoding: 'utf8' }).trim();
const gitOr = (...a: string[]) => {
  try {
    return git(...a);
  } catch {
    return undefined;
  }
};
const read = (p: string) => readFileSync(join(repo, p), 'utf8');

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-h5-')));
  gateHook = join(base, 'gate-hook.mjs');
  await buildGateHook(gateHook);
  // Aislado de la config de git de quien corre los tests, y de un agente que los lance.
  savedEnv = { ...process.env };
  process.env.HOME = base;
  process.env.XDG_CONFIG_HOME = join(base, 'xdg-home');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const k of ['SDLC_AGENT', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_NAMESPACE'])
    delete process.env[k];
});
afterAll(() => {
  process.env = savedEnv;
  rmSync(base, { recursive: true, force: true });
});

function loggedIn() {
  writeServerCredential(
    SERVER,
    {
      client_id: 'c',
      token_endpoint: `${SERVER}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    { XDG_CONFIG_HOME: xdg },
  );
}

const noPrompts: Prompter = {
  ask: async (q) => {
    throw new Error(`pregunta inesperada: ${q}`);
  },
  confirm: async () => true,
};

function init(flags: InitFlags = {}) {
  const lines: string[] = [];
  const d: InitDeps = {
    cwd: repo,
    prompter: noPrompts,
    log: (l) => lines.push(l),
    gateSource: '// gate\n',
    login: async () => loggedIn(),
    listWorkspaces: async () => ['sdlc-mcp'],
    env: { XDG_CONFIG_HOME: xdg },
    home: join(xdg, 'sin-catalogo'),
    gitHookRuntime: { node: process.execPath, entry: gateHook },
    flags: { server: SERVER, workspace: 'sdlc-mcp', exclude: [], yes: true, noAgents: true, ...flags },
  };
  return runInit(d).then((r) => ({ ...r, lines }));
}

/** `git commit` de una persona: sin `SDLC_AGENT` y con una config que no lista ningún agente real. */
function personCommit(msg: string) {
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', msg], {
    cwd: repo,
    stdio: 'pipe',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
  });
}

function sh(path: string, body: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

beforeEach(() => {
  repo = join(realpathSync(mkdtempSync(join(base, 'repo-'))), 'repo');
  xdg = mkdtempSync(join(base, 'xdg-'));
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.org');
  git('config', 'user.name', 'T');
  // Config previa: la lista de agentes no tiene a nadie, así los commits de estos tests son de "persona" aunque corran dentro de un agente.
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({
      version: 1,
      server_url: SERVER,
      workspace: 'sdlc-mcp',
      default_branch: 'main',
      exclude: [],
      agents: ['no-such-agent-binary'],
    }),
  );
  git('commit', '-q', '--allow-empty', '-m', 'init');
  loggedIn();
});

/** Husky v8: hooks en `.husky` y `core.hooksPath` relativo. */
function withHusky() {
  sh(join(repo, '.husky', 'pre-commit'), 'echo ran >> "$PWD/husky-pre-commit.log"');
  sh(join(repo, '.husky', 'reference-transaction'), 'echo "$1" >> "$PWD/husky-ref.log"; cat >/dev/null');
  git('config', '--local', 'core.hooksPath', '.husky');
}

describe('criterio 1: sdlc init --git-hook observe con husky', () => {
  it('el hooks path apunta al hook del gate, guarda .husky y los hooks de husky siguen corriendo', async () => {
    withHusky();
    await init({ gitHook: 'observe' });

    const hooksDir = join(realpathSync(join(repo, '.git')), 'sdlc', 'hooks');
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe(hooksDir);
    expect(git('config', '--local', '--get', PREVIOUS_KEY)).toBe('.husky');
    expect(existsSync(join(hooksDir, 'reference-transaction'))).toBe(true);

    personCommit('con husky');
    expect(read('husky-pre-commit.log')).toContain('ran');
    // El reference-transaction de husky también corre, encadenado después del chequeo del gate.
    expect(read('husky-ref.log')).toContain('committed');
  });

  it('escribe git_hook y default_branch en la config local, y el hook con rutas absolutas de node y del bundle', async () => {
    await init({ gitHook: 'enforce' });
    const config = JSON.parse(read('.claude/sdlc/config.json'));
    expect(config.git_hook).toBe('enforce');
    expect(config.default_branch).toBe('main');
    expect(config.agents).toEqual(['no-such-agent-binary']);
    const hook = read('.git/sdlc/hooks/reference-transaction');
    // El bundle se copia a .git/sdlc: no depende de nvm, Homebrew o la caché de npx.
    const copy = join(repo, '.git', 'sdlc', 'gate-hook.mjs');
    expect(hook).toContain(`'${process.execPath}' '${copy}' --stdin`);
    expect(readFileSync(copy, 'utf8')).toBe(readFileSync(gateHook, 'utf8'));
  });

  it('correrlo otra vez no guarda el hook del gate como previo', async () => {
    withHusky();
    await init({ gitHook: 'observe' });
    await init({ gitHook: 'observe' });
    expect(git('config', '--local', '--get', PREVIOUS_KEY)).toBe('.husky');
    personCommit('otra vez');
    expect(read('husky-pre-commit.log')).toContain('ran');
  });

  it('hooks sueltos en .git/hooks (como lefthook) siguen corriendo y no se guarda un previo', async () => {
    sh(join(repo, '.git', 'hooks', 'pre-commit'), 'echo lefthook >> "$PWD/lefthook.log"');
    await init({ gitHook: 'observe' });
    expect(gitOr('config', '--local', '--get', PREVIOUS_KEY)).toBeUndefined();
    personCommit('con lefthook');
    expect(read('lefthook.log')).toContain('lefthook');
  });

  it('gitTooOld: menor a 2.28 (o sin git) es viejo; init lo deja en off', async () => {
    const mod = await import('../src/init/git-hook.js');
    expect(mod.gitTooOld('2.27.9')).toBe(true);
    expect(mod.gitTooOld('2.28')).toBe(false);
    expect(mod.gitTooOld('2.54.0')).toBe(false);
    expect(mod.gitTooOld(undefined)).toBe(true);
  });
});

describe('criterio 2: sdlc init --git-hook off', () => {
  it('restaura el hooks path previo (.husky) y saca el hook', async () => {
    withHusky();
    await init({ gitHook: 'observe' });
    const { lines } = await init({ gitHook: 'off' });
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('.husky');
    expect(gitOr('config', '--local', '--get', PREVIOUS_KEY)).toBeUndefined();
    expect(existsSync(join(repo, '.git', 'sdlc', 'hooks'))).toBe(false);
    expect(lines.join('\n')).toContain('volvió a .husky');
    expect(JSON.parse(read('.claude/sdlc/config.json')).git_hook).toBe('off');
    personCommit('después de off');
    expect(read('husky-pre-commit.log')).toContain('ran');
  });

  it('sin hooks path previo lo deja sin definir', async () => {
    await init({ gitHook: 'enforce' });
    expect(git('config', '--local', '--get', 'core.hooksPath')).not.toBe('');
    await init({ gitHook: 'off' });
    expect(gitOr('config', '--local', '--get', 'core.hooksPath')).toBeUndefined();
    expect(gitOr('config', '--local', '--get', PREVIOUS_KEY)).toBeUndefined();
  });

  it('un hooks path que cambió una persona después no se pisa', async () => {
    await init({ gitHook: 'observe' });
    git('config', '--local', 'core.hooksPath', '/otro/lado');
    await init({ gitHook: 'off' });
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('/otro/lado');
  });
});

describe('criterio 3: sdlc init --agent claude y gate status', () => {
  it('escribe env.SDLC_AGENT en .claude/settings.json sin pisar el resto del env', async () => {
    mkdirSync(join(repo, '.claude'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({ env: { FOO: 'bar' } }));
    await init({ gitHook: 'observe', agents: ['claude'] });
    const settings = JSON.parse(read('.claude/settings.json'));
    expect(settings.env).toEqual({ FOO: 'bar', SDLC_AGENT: 'claude-code' });
    expect(JSON.parse(read('.claude/sdlc/config.json')).agent_marks).toEqual(['claude']);
  });

  it('sin --agent la marca es la de claude', async () => {
    await init({});
    expect(JSON.parse(read('.claude/settings.json')).env.SDLC_AGENT).toBe('claude-code');
  });

  it('--agent opencode manda al lanzador `sdlc agent run opencode` y no escribe env en settings.json', async () => {
    const { lines } = await init({ agents: ['opencode'] });
    expect(lines.join('\n')).toMatch(/opencode:.*sdlc agent run opencode.*SDLC_AGENT=opencode/);
    expect(JSON.parse(read('.claude/sdlc/config.json')).agent_marks).toEqual(['opencode']);
    expect(existsSync(join(repo, '.claude', 'settings.json')) ? (JSON.parse(read('.claude/settings.json')).env ?? {}).SDLC_AGENT : undefined).toBeUndefined();
  });

  it('gate status muestra el modo, el hooks path, el hook encadenado y la marca detectada', async () => {
    withHusky();
    await init({ gitHook: 'enforce', agents: ['claude'] });
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: { SDLC_AGENT: 'claude-code' } });
    const text = out.join('\n');
    expect(text).toContain('Hook de git: enforce');
    expect(text).toContain('(el del gate)');
    expect(text).toContain('hook encadenado (sdlc.previousHooksPath): .husky');
    expect(text).toContain('Marca de agente en esta sesión: claude-code (SDLC_AGENT)');

    const person: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => person.push(l), env: {}, pid: 1 });
    expect(person.join('\n')).toContain('Marca de agente en esta sesión: ninguna');
  });
});

describe('instalación atómica y config inválida (review r1)', () => {
  it('un nombre de agente inválido no rompe lo instalado: el hook y los wrappers siguen', async () => {
    withHusky();
    await init({ gitHook: 'enforce' });
    const dir = join(repo, '.git', 'sdlc', 'hooks');
    const before = readFileSync(join(dir, 'reference-transaction'), 'utf8');
    const { installGitHook } = await import('../src/init/git-hook.js');
    expect(() =>
      installGitHook({ root: repo, node: process.execPath, entry: gateHook, agents: ['Claude'] }),
    ).toThrow(/agente inválido/);
    expect(readFileSync(join(dir, 'reference-transaction'), 'utf8')).toBe(before);
    expect(existsSync(join(dir, 'pre-commit'))).toBe(true);
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe(dir);
    expect(existsSync(`${dir}.new-${process.pid}`)).toBe(false);
  });

  it('readConfig rechaza agents con nombres que no sean minúsculas, números y guiones', async () => {
    const { readConfig } = await import('../src/gate/config.js');
    const cfg = join(repo, '.claude', 'sdlc', 'config.json');
    const base = JSON.parse(readFileSync(cfg, 'utf8'));
    writeFileSync(cfg, JSON.stringify({ ...base, agents: ['Claude'] }));
    expect(() => readConfig(repo)).toThrow(/agents tiene que ser una lista de binarios en minúsculas/);
    writeFileSync(cfg, JSON.stringify({ ...base, agents: ['x; rm'] }));
    expect(() => readConfig(repo)).toThrow(/agents/);
    writeFileSync(cfg, JSON.stringify({ ...base, agents: ['claude', 'cursor-agent'] }));
    expect(readConfig(repo).agents).toEqual(['claude', 'cursor-agent']);
  });

  it('doctor con agents inválido en la config lo reporta como error con el comando, sin tirar', async () => {
    await init({ gitHook: 'observe' });
    const cfg = join(repo, '.claude', 'sdlc', 'config.json');
    writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, 'utf8')), agents: ['Claude'] }));
    const { checks } = await runDoctor({
      cwd: repo,
      log: () => undefined,
      bundledGate: '// gate\n',
      listWorkspaces: async () => [],
      env: { XDG_CONFIG_HOME: xdg },
      home: join(xdg, 'sin-catalogo'),
      skipGitHookDryRun: true,
      fetch: (async () => {
        throw new Error('sin red');
      }) as unknown as typeof fetch,
    });
    const c = checks.find((x) => x.name === 'config')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('agents');
    expect(c.detail).toContain('sdlc init');
  });

  it('doctor con el hook generado a partir de una config que ya no es válida no se cae (hook instalado con otro agents)', async () => {
    await init({ gitHook: 'observe' });
    const { gitHookChecks } = await import('../src/doctor/git-hook-checks.js');
    const out: Array<[string, boolean, string]> = [];
    await gitHookChecks(
      { skipGitHookDryRun: true },
      repo,
      { version: 1, server_url: SERVER, workspace: 'w', default_branch: 'main', exclude: [], git_hook: 'observe', agents: ['Claude'] },
      (n, ok, d) => out.push([n, ok, d]),
    );
    const c = out.find(([n]) => n === 'hook de git: sha del hook')!;
    expect(c[1]).toBe(false);
    expect(c[2]).toContain('sdlc init --git-hook observe');
  });

  it('un .husky relativo en un worktree enlazado encadena los hooks de ESE worktree', async () => {
    withHusky();
    git('add', '-A');
    git('commit', '-q', '-m', 'husky', '--no-verify');
    await init({ gitHook: 'observe' });
    const wt = join(repo, '..', 'wt');
    git('worktree', 'add', '-q', '-b', 'feat/wt', wt);
    writeFileSync(join(wt, '.husky', 'pre-commit'), '#!/bin/sh\necho wt >> "$PWD/who.log"\n');
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'en wt'], {
      cwd: wt,
      stdio: 'pipe',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
    });
    expect(readFileSync(join(wt, 'who.log'), 'utf8')).toContain('wt');
    expect(existsSync(join(repo, 'who.log'))).toBe(false);
  });

  it('un hook encadenado que se borró después de init no rompe el commit de una persona, y doctor avisa (warn)', async () => {
    withHusky();
    await init({ gitHook: 'observe' });
    rmSync(join(repo, '.husky', 'pre-commit'));
    personCommit('sin el hook de husky');
    const { checks } = await runDoctor({
      cwd: repo,
      log: () => undefined,
      bundledGate: '// gate\n',
      listWorkspaces: async () => [],
      env: { XDG_CONFIG_HOME: xdg },
      home: join(xdg, 'sin-catalogo'),
      skipGitHookDryRun: true,
      fetch: (async () => {
        throw new Error('sin red');
      }) as unknown as typeof fetch,
    });
    const c = checks.find((x) => x.name === 'hook de git: hooks encadenados que faltan')!;
    expect(c.ok).toBe(false);
    expect(c.advisory).toBe(true);
    expect(c.detail).toContain('pre-commit');
  });

  it('husky v9 sin `husky install` en un worktree nuevo (.husky/_ ignorado): el commit de una persona pasa', async () => {
    sh(join(repo, '.husky', '_', 'pre-commit'), 'echo v9 >> "$PWD/v9.log"');
    writeFileSync(join(repo, '.gitignore'), '.husky/_\n');
    git('config', '--local', 'core.hooksPath', '.husky/_');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'gitignore', '--no-verify');
    await init({ gitHook: 'observe' });
    personCommit('en el principal');
    expect(read('v9.log')).toContain('v9');
    const wt = join(repo, '..', 'wt-v9');
    git('worktree', 'add', '-q', '-b', 'feat/v9', wt);
    expect(existsSync(join(wt, '.husky', '_'))).toBe(false);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'en el worktree'], {
      cwd: wt,
      stdio: 'pipe',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
    });
    expect(git('log', '-1', '--format=%s', 'feat/v9')).toBe('en el worktree');
  });

  it('husky v9 reescribe el hooks path en cada install: doctor lo detecta y init --git-hook lo repara', async () => {
    withHusky();
    await init({ gitHook: 'enforce' });
    git('config', '--local', 'core.hooksPath', '.husky/_');
    const run = async () =>
      (
        await runDoctor({
          cwd: repo,
          log: () => undefined,
          bundledGate: '// gate\n',
          listWorkspaces: async () => [],
          env: { XDG_CONFIG_HOME: xdg },
          home: join(xdg, 'sin-catalogo'),
          skipGitHookDryRun: true,
          fetch: (async () => {
            throw new Error('sin red');
          }) as unknown as typeof fetch,
        })
      ).checks.find((c) => c.name === 'hook de git: hooks path')!;
    const bad = await run();
    expect(bad.ok).toBe(false);
    expect(bad.detail).toContain('sdlc init --git-hook enforce');
    await init({ gitHook: 'enforce' });
    expect((await run()).ok).toBe(true);
    expect(git('config', '--local', '--get', PREVIOUS_KEY)).toBe('.husky/_');
  });
});

describe('sdlc uninstall', () => {
  it('saca también el hook de git (sin la config del gate el hook negaría a los agentes) y la marca SDLC_AGENT', async () => {
    withHusky();
    await init({ gitHook: 'enforce', agents: ['claude'] });
    const { runUninstall } = await import('../src/uninstall/uninstall.js');
    const { applied } = await runUninstall({ cwd: repo, confirm: async () => true, log: () => undefined });
    expect(applied).toBe(true);
    expect(git('config', '--local', '--get', 'core.hooksPath')).toBe('.husky');
    expect(gitOr('config', '--local', '--get', PREVIOUS_KEY)).toBeUndefined();
    expect(existsSync(join(repo, '.git', 'sdlc', 'hooks'))).toBe(false);
    expect(JSON.parse(read('.claude/settings.json')).env).toBeUndefined();
  });
});

describe('criterio 4: sdlc doctor', () => {
  async function doctor(extra: Record<string, unknown> = {}): Promise<DoctorCheck[]> {
    const { checks } = await runDoctor({
      cwd: repo,
      log: () => undefined,
      bundledGate: '// gate\n',
      bundledGateHook: readFileSync(gateHook, 'utf8'),
      listWorkspaces: async () => [],
      env: { XDG_CONFIG_HOME: xdg },
      home: join(xdg, 'sin-catalogo'),
      skipGitHookDryRun: true,
      fetch: (async () => {
        throw new Error('sin red');
      }) as unknown as typeof fetch,
      ...extra,
    });
    return checks;
  }
  const get = (checks: DoctorCheck[], name: string) => checks.find((c) => c.name === name);
  const hookChecks = (checks: DoctorCheck[]) =>
    checks.filter((c) => c.name.startsWith('hook de git') || c.name === 'git ≥ 2.28' || c.name.startsWith('SDLC_AGENT'));

  it('instalado y al día: todos los chequeos del hook de git pasan', async () => {
    withHusky();
    await init({ gitHook: 'observe', agents: ['claude'] });
    const checks = await doctor();
    const failed = hookChecks(checks).filter((c) => !c.ok);
    expect(failed).toEqual([]);
    expect(hookChecks(checks).map((c) => c.name)).toEqual(
      expect.arrayContaining([
        'git ≥ 2.28',
        'hook de git: hooks path',
        'hook de git: sha del hook',
        'hook de git: node y bundle',
        'hook de git: versión del bundle',
        'SDLC_AGENT de claude',
      ]),
    );
  });

  it('hook ausente: error con el comando para arreglarlo', async () => {
    await init({ gitHook: 'enforce' });
    rmSync(join(repo, '.git', 'sdlc', 'hooks', 'reference-transaction'));
    const c = get(await doctor(), 'hook de git: archivo')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('sdlc init --git-hook enforce');
  });

  it('hook con otro sha: error con el comando para arreglarlo', async () => {
    await init({ gitHook: 'observe' });
    const f = join(repo, '.git', 'sdlc', 'hooks', 'reference-transaction');
    writeFileSync(f, `${readFileSync(f, 'utf8')}\n# editado a mano\n`);
    const c = get(await doctor(), 'hook de git: sha del hook')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('sdlc init --git-hook observe');
  });

  it('hook con un formato anterior: lee sus rutas y pide reinstalarlo', async () => {
    await init({ gitHook: 'observe' });
    const f = join(repo, '.git', 'sdlc', 'hooks', 'reference-transaction');
    const text = readFileSync(f, 'utf8');
    const old = text.replace(/^\/usr\/bin\/env -i .*? (?=')/m, '/usr/bin/env -u NODE_OPTIONS -u NODE_PATH -u NODE_EXTRA_CA_CERTS ');
    expect(old).not.toBe(text);
    writeFileSync(f, old);
    const checks = await doctor();
    expect(get(checks, 'hook de git: archivo')).toBeUndefined();
    expect(get(checks, 'hook de git: node y bundle')!.ok).toBe(true);
    const c = get(checks, 'hook de git: sha del hook')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('sdlc init --git-hook observe');
  });

  it('hooks path que no es el del gate: error', async () => {
    await init({ gitHook: 'observe' });
    git('config', '--local', 'core.hooksPath', '/otro/lado');
    const c = get(await doctor(), 'hook de git: hooks path')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('sdlc init --git-hook observe');
  });

  it('git menor a 2.28: error con el comando para arreglarlo', async () => {
    await init({ gitHook: 'observe' });
    const c = get(await doctor({ gitVersion: () => '2.27.1' }), 'git ≥ 2.28')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('2.27.1');
    expect(c.detail).toContain('sdlc init --git-hook observe');
  });

  it('bundle del hook distinto del de este CLI: error', async () => {
    await init({ gitHook: 'observe' });
    const c = get(await doctor({ bundledGateHook: '// otro bundle\n' }), 'hook de git: versión del bundle')!;
    expect(c.ok).toBe(false);
  });

  it('falta env.SDLC_AGENT de un agente declarado: error con el comando', async () => {
    await init({ gitHook: 'observe', agents: ['claude'] });
    writeFileSync(join(repo, '.claude', 'settings.json'), JSON.stringify({}));
    const c = get(await doctor(), 'SDLC_AGENT de claude')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('sdlc init --agent claude');
  });

  it('opencode declarado: pasa con el binario instalado y opencode en la lista de agentes', async () => {
    await init({ gitHook: 'observe', agents: ['opencode'] });
    const f = join(repo, '.claude', 'sdlc', 'config.json');
    writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), agents: ['opencode'] }));
    const c = get(await doctor({ findOpencode: () => '/opt/oc/opencode' }), 'SDLC_AGENT de opencode')!;
    expect(c.ok).toBe(true);
    expect(c.detail).toContain('sdlc agent run opencode');
    expect(c.detail).toContain('/opt/oc/opencode');
  });

  it('opencode declarado sin binario: avisa (sin fallar) cómo instalarlo', async () => {
    await init({ gitHook: 'observe', agents: ['opencode'] });
    const c = get(await doctor({ findOpencode: () => undefined }), 'SDLC_AGENT de opencode')!;
    expect(c.ok).toBe(false);
    expect(c.advisory).toBe(true);
    expect(c.detail).toContain('instalalo');
  });

  it('opencode fuera de process.gate.agents: avisa que sin la marca queda ref.unattended', async () => {
    await init({ gitHook: 'observe', agents: ['opencode'] });
    const f = join(repo, '.claude', 'sdlc', 'config.json');
    const cfg = JSON.parse(readFileSync(f, 'utf8'));
    writeFileSync(f, JSON.stringify({ ...cfg, agents: ['claude'] }));
    const c = get(await doctor({ findOpencode: () => '/opt/oc/opencode' }), 'SDLC_AGENT de opencode')!;
    expect(c.ok).toBe(false);
    expect(c.advisory).toBe(true);
    expect(c.detail).toContain('ref.unattended');
  });

  it('un hook de un directorio previo que apareció después queda sin enlazar: error', async () => {
    withHusky();
    await init({ gitHook: 'observe' });
    sh(join(repo, '.husky', 'commit-msg'), 'exit 0');
    const c = get(await doctor(), 'hook de git: hooks encadenados')!;
    expect(c.ok).toBe(false);
    expect(c.detail).toContain('commit-msg');
  });

  it('con el hook apagado no falla: avisa cómo activarlo', async () => {
    await init({});
    const c = get(await doctor(), 'hook de git')!;
    expect(c.ok).toBe(true);
    expect(c.advisory).toBe(true);
    expect(c.detail).toContain('sdlc init --git-hook observe');
  });

  it('dry-run en un repo temporal: con la marca sin lease deny, sin la marca allow y registra; la capa harness queda pendiente', async () => {
    await init({ gitHook: 'enforce', agents: ['claude'] });
    const checks = await doctor({ skipGitHookDryRun: false });
    const dry = checks.filter((c) => c.name.startsWith('dry-run del hook de git'));
    expect(dry.map((c) => [c.name.replace('dry-run del hook de git: ', ''), c.ok, Boolean(c.advisory)])).toEqual([
      ['commit sin lease con la marca de agente', true, false],
      ['commit sin la marca de agente', true, false],
      ['desactivar el hook con la config de la línea de comandos (capa harness)', true, true],
    ]);
    expect(dry[2]!.detail).toContain('H6');
  });
});
