import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate, buildGateHook } from '../scripts/build.mjs';
import { writeServerCredential } from '../src/credentials.js';
import { runDoctor } from '../src/doctor/doctor.js';
import { harnessTrustsGitHook, outdatedHookHint } from '../src/gate/hook-installed.js';
import { readConfig } from '../src/gate/config.js';
import { modeReport } from '../src/gate/git-hook/mode-report.js';
import { runGateStatus } from '../src/gate/status.js';
import { runInit, type InitDeps, type InitFlags, type Prompter } from '../src/init/init.js';
import { cliAgentSession } from '../src/gate/agent-session.js';
import { runUninstall } from '../src/uninstall/uninstall.js';

// Historia "CLI: modo e identidad del repo fuera del árbol de trabajo" (RFC gate-observe-a-enforce, cambios 1 y 7):
// el modo y la identidad viven en <git dir común>/sdlc/{mode,repo}, no en la config versionada.

vi.setConfig({ testTimeout: 60_000 });

const SERVER = 'http://127.0.0.1:9';
let base: string;
let gateHook: string;
let savedEnv: NodeJS.ProcessEnv;
let repo: string;
let xdg: string;

const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const common = () => join(realpathSync(join(repo, '.git')), 'sdlc');
const modeFile = () => join(common(), 'mode');

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-mode-')));
  gateHook = join(base, 'gate-hook.mjs');
  await buildGateHook(gateHook);
  savedEnv = { ...process.env };
  process.env.HOME = base;
  process.env.XDG_CONFIG_HOME = join(base, 'xdg-home');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  for (const k of ['SDLC_AGENT', 'GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_NAMESPACE']) delete process.env[k];
});
afterAll(() => {
  process.env = savedEnv;
  rmSync(base, { recursive: true, force: true });
});

const noPrompts: Prompter = {
  ask: async (q) => {
    throw new Error(`pregunta inesperada: ${q}`);
  },
  confirm: async () => true,
};

function init(flags: InitFlags = {}, isTTY?: boolean, agentSession?: string) {
  const lines: string[] = [];
  const d: InitDeps = {
    cwd: repo,
    prompter: noPrompts,
    log: (l) => lines.push(l),
    gateSource: '// gate\n',
    login: async () => undefined,
    listWorkspaces: async () => ['sdlc-mcp'],
    env: { XDG_CONFIG_HOME: xdg },
    home: join(xdg, 'sin-catalogo'),
    gitHookRuntime: { node: process.execPath, entry: gateHook },
    ...(isTTY === undefined ? {} : { isTTY }),
    ...(agentSession ? { agentSession } : {}),
    flags: { server: SERVER, workspace: 'sdlc-mcp', exclude: [], yes: true, noAgents: true, ...flags },
  };
  return runInit(d).then((r) => ({ ...r, lines }));
}

/** Commit de una sesión de agente (SDLC_AGENT) en `cwd`. */
function agentCommit(cwd: string) {
  const r = spawnSync('git', ['commit', '-q', '--allow-empty', '-m', 'agente'], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      SDLC_AGENT: 'claude-code',
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@x',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@x',
    },
  });
  return { ok: r.status === 0, stderr: r.stderr };
}

function setConfigMode(mode: string) {
  const p = join(repo, '.claude', 'sdlc', 'config.json');
  const c = JSON.parse(readFileSync(p, 'utf8'));
  c.git_hook = mode;
  writeFileSync(p, JSON.stringify(c));
}

beforeEach(() => {
  repo = join(realpathSync(mkdtempSync(join(base, 'repo-'))), 'repo');
  xdg = mkdtempSync(join(base, 'xdg-'));
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  git(repo, 'remote', 'add', 'origin', 'git@example.org:acme/widgets.git');
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({ version: 1, server_url: SERVER, workspace: 'sdlc-mcp', default_branch: 'main', exclude: [], agents: ['no-such-agent-binary'] }),
  );
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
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
});

describe('init escribe modo e identidad fuera del árbol', () => {
  it('sdlc/mode (una línea, 0644) y sdlc/repo con host/owner/repo', async () => {
    await init({ gitHook: 'enforce' });
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
    expect((statSync(modeFile()).mode & 0o777).toString(8)).toBe('644');
    expect(readFileSync(join(common(), 'repo'), 'utf8')).toBe('example.org/acme/widgets\n');
  });

  it('--git-hook off deja el modo en off y saca el hook', async () => {
    await init({ gitHook: 'observe' });
    await init({ gitHook: 'off' });
    expect(readFileSync(modeFile(), 'utf8')).toBe('off\n');
  });

  it('migración: un repo sin archivo de modo lo recibe desde el git_hook de la config', async () => {
    await init({ gitHook: 'observe' });
    rmSync(modeFile());
    await init();
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
  });
});

describe('criterio 1: la config versionada no baja el modo', () => {
  it('enforce en el archivo, observe en la config: el hook y el harness siguen en enforce, también en otro worktree', async () => {
    await init({ gitHook: 'enforce' });
    setConfigMode('observe');
    const wt = join(repo, '.claude', 'worktrees', 'w');
    git(repo, 'worktree', 'add', '-q', '-b', 'feat/w', wt);
    for (const dir of [repo, wt]) {
      const r = agentCommit(dir);
      expect(r.ok).toBe(false);
      expect(r.stderr).not.toContain('(observe)');
    }
    const cfg = readConfig(repo);
    expect(harnessTrustsGitHook(cfg, repo, realpathSync(join(repo, '.git')))).toBe(true);
  });

  it('observe en el archivo y enforce en la config: el hook deja pasar y avisa', async () => {
    await init({ gitHook: 'observe' });
    setConfigMode('enforce');
    const r = agentCommit(repo);
    expect(r.ok).toBe(true);
    expect(r.stderr).toContain('sdlc (observe)');
    expect(harnessTrustsGitHook(readConfig(repo), repo, realpathSync(join(repo, '.git')))).toBe(false);
  });
});

describe('criterio 2: archivo de modo borrado o ilegible', () => {
  it.each([
    ['borrado', () => rmSync(modeFile())],
    ['con basura', () => writeFileSync(modeFile(), 'permisivo\n')],
    ['de varias líneas', () => writeFileSync(modeFile(), 'observe\nenforce\n')],
    ['vacío', () => writeFileSync(modeFile(), '')],
  ])('%s: el agente que commitea recibe enforce', async (_n, tamper) => {
    await init({ gitHook: 'observe' });
    tamper();
    const r = agentCommit(repo);
    expect(r.ok).toBe(false);
    // El harness no confía en un modo que no puede leer: aplica su propio chequeo de lease.
    expect(harnessTrustsGitHook(readConfig(repo), repo, realpathSync(join(repo, '.git')))).toBe(false);
  });
});

describe('criterio 3: bajar el modo pide una terminal', () => {
  it('sin TTY: bajar de enforce a observe, --git-hook off y uninstall se niegan', async () => {
    await init({ gitHook: 'enforce' });
    await expect(init({ gitHook: 'observe' }, false)).rejects.toThrow(/terminal interactiva/);
    await expect(init({ gitHook: 'off' }, false)).rejects.toThrow(/terminal interactiva/);
    // Sin flag, con la config bajada a mano: manda el archivo, así que mantiene enforce (no baja nada).
    setConfigMode('observe');
    await init({}, false);
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
    expect(JSON.parse(readFileSync(join(repo, '.claude', 'sdlc', 'config.json'), 'utf8')).git_hook).toBe('enforce');
    await expect(runUninstall({ cwd: repo, confirm: async () => true, log: () => undefined, isTTY: false })).rejects.toThrow(
      /terminal interactiva/,
    );
  });

  it('un git que no es de fiar (versión que no se lee) baja el modo resuelto a off: sin TTY se niega y no toca nada', async () => {
    await init({ gitHook: 'observe' });
    const fake = join(base, 'fake-git-bin');
    mkdirSync(fake, { recursive: true });
    writeFileSync(join(fake, 'git'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version 2.10.0"; exit 0; fi\nexec /usr/bin/git "$@"\n', { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${fake}:${path}`;
    try {
      // Pedir enforce "sube", pero con git < 2.28 el modo resuelto es off: baja y pide terminal.
      await expect(init({ gitHook: 'enforce' }, false)).rejects.toThrow(/terminal interactiva/);
    } finally {
      process.env.PATH = path;
    }
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
    expect(git(repo, 'config', '--local', '--get', 'core.hooksPath')).toContain('sdlc/hooks');
  });

  it('sin TTY: subir el modo funciona; con TTY bajar también', async () => {
    await init({ gitHook: 'observe' });
    await init({ gitHook: 'enforce' }, false);
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
    await init({ gitHook: 'observe' }, true);
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
  });

  it('migración sin TTY: un repo observe sin archivo se reinstala en observe sin pedir terminal', async () => {
    await init({ gitHook: 'observe' });
    rmSync(modeFile());
    await init({ gitHook: 'observe' }, false);
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
  });
});

describe('criterio 4: identidad del repo', () => {
  it.each(['observe', 'enforce'] as const)('origin distinto al fijado por init: repo_mismatch en %s', async (mode) => {
    await init({ gitHook: mode });
    git(repo, 'remote', 'set-url', 'origin', 'git@example.org:evil/other.git');
    const r = agentCommit(repo);
    expect(r.ok).toBe(false);
    expect(r.stderr).toContain('repo_mismatch');
    // Una persona (sin la marca de agente) no se ve afectada.
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'persona'], {
      cwd: repo,
      stdio: 'pipe',
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' },
    });
  });

  it('un url.<base>.insteadOf legítimo no da repo_mismatch: init y el hook leen el origin crudo', async () => {
    git(repo, 'config', 'url.git@work-alias:.insteadOf', 'git@example.org:');
    await init({ gitHook: 'enforce' });
    expect(readFileSync(join(common(), 'repo'), 'utf8')).toBe('example.org/acme/widgets\n');
    expect(agentCommit(repo).stderr).not.toContain('repo_mismatch');
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    expect(out.join('\n')).toContain('identidad del repo (sdlc/repo): example.org/acme/widgets');
  });

  it('un pushurl distinto no cambia la identidad', async () => {
    git(repo, 'config', 'remote.origin.pushurl', 'git@mirror.example.net:otro/espejo.git');
    await init({ gitHook: 'observe' });
    expect(readFileSync(join(common(), 'repo'), 'utf8')).toBe('example.org/acme/widgets\n');
    expect(agentCommit(repo).stderr).not.toContain('repo_mismatch');
  });

  it('status avisa si el origin no coincide con la identidad fijada', async () => {
    await init({ gitHook: 'observe' });
    git(repo, 'remote', 'set-url', 'origin', 'git@example.org:evil/other.git');
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    expect(out.join('\n')).toContain('no coincide con la identidad fijada por init');
  });

  it('la misma identidad por otra URL (https) no es un mismatch', async () => {
    await init({ gitHook: 'observe' });
    git(repo, 'remote', 'set-url', 'origin', 'https://token@example.org/acme/widgets.git');
    expect(agentCommit(repo).stderr).not.toContain('repo_mismatch');
  });
});

describe('criterio 5: gate status y doctor', () => {
  it('muestran modo local, del workspace y efectivo, y avisan si el archivo difiere de la config', async () => {
    await init({ gitHook: 'enforce' });
    setConfigMode('observe');
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    const text = out.join('\n');
    expect(text).toContain('modo local (sdlc/mode, fuera del árbol de trabajo): enforce');
    expect(text).toContain('modo del workspace: no disponible acá');
    expect(text).toContain('modo efectivo (local): enforce');
    expect(text).toContain('difiere del git_hook de la config (observe)');

    const { checks } = await runDoctor({
      cwd: repo,
      log: () => undefined,
      bundledGate: '// gate\n',
      bundledGateHook: readFileSync(gateHook, 'utf8'),
      listWorkspaces: async () => ['sdlc-mcp'],
      skipGitHookDryRun: true,
    });
    const c = checks.find((x) => x.name === 'hook de git: modo');
    expect(c?.detail).toContain('modo efectivo (local): enforce');
    expect(c?.detail).toContain('difiere del git_hook');
  });

  it('con el hook instalado y sin archivo: dice que se aplica enforce', async () => {
    await init({ gitHook: 'observe' });
    rmSync(modeFile());
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    expect(out.join('\n')).toContain('sin archivo sdlc/mode con el hook instalado: se aplica enforce');
  });
});

describe('gate status lista el índice de leases', () => {
  it('muestra historia, rama y vencimiento de cada entrada y marca la que resuelve para este worktree', async () => {
    const { writeIndexEntry } = await import('../src/gate/lease-index.js');
    const dir = realpathSync(join(repo, '.git'));
    git(repo, 'switch', '-q', '-c', 'feat/a');
    const entry = (id: string, story: string, branch: string | null, expires: string) => ({
      lease_id: id,
      kind: 'story' as const,
      story_id: story,
      expires_at: expires,
      branch,
      claimed_at: '2026-12-22T10:00:00Z',
    });
    writeIndexEntry(dir, entry('gl_a', 'flow::a', 'feat/a', '2099-01-01T00:00:00Z'));
    writeIndexEntry(dir, entry('gl_b', 'flow::b', 'feat/b', '2099-01-01T00:00:00Z'));
    writeIndexEntry(dir, entry('gl_c', 'flow::c', null, '2000-01-01T00:00:00Z'));
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    const text = out.join('\n');
    expect(text).toContain('Índice de leases (3):');
    expect(text).toMatch(/flow::a · rama feat\/a · vence 2099-01-01T00:00:00Z ← el de este worktree/);
    expect(text).toMatch(/flow::b · rama feat\/b · vence 2099-01-01T00:00:00Z$/m);
    expect(text).toMatch(/flow::c · rama \(ninguna\) · vence 2000-01-01T00:00:00Z \(vencido\)/);
  });
});

describe('sesión de agente: bajar el modo se niega aunque haya TTY', () => {
  it('bajar, --git-hook off y uninstall completo se niegan con agente; subir y mantener pasan', async () => {
    await init({ gitHook: 'enforce' });
    await expect(init({ gitHook: 'observe' }, true, 'claude-code')).rejects.toThrow(/terminal fuera de la sesión del agente/);
    await expect(init({ gitHook: 'off' }, true, 'claude-code')).rejects.toThrow(/terminal fuera de la sesión del agente/);
    await expect(
      runUninstall({ cwd: repo, confirm: async () => true, log: () => undefined, isTTY: true, agentSession: 'claude-code' }),
    ).rejects.toThrow(/terminal fuera de la sesión del agente/);
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
    // Mantener y subir pasan.
    await init({ gitHook: 'enforce' }, true, 'claude-code');
    await init({ gitHook: 'observe' }, true);
    await init({ gitHook: 'enforce' }, true, 'claude-code');
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
  });

  it('uninstall --only catalog|agents no se niega con agente', async () => {
    await expect(
      runUninstall({ cwd: repo, only: 'agents', confirm: async () => true, log: () => undefined, isTTY: true, agentSession: 'claude-code' }),
    ).resolves.toBeDefined();
  });

  it('uninstall completo borra el modo y la identidad; un init posterior sin flag no hereda el modo viejo', async () => {
    await init({ gitHook: 'enforce' });
    expect(existsSync(modeFile())).toBe(true);
    await runUninstall({ cwd: repo, confirm: async () => true, log: () => undefined, isTTY: true });
    expect(existsSync(modeFile())).toBe(false);
    expect(existsSync(join(common(), 'repo'))).toBe(false);
    await init({});
    const after = existsSync(modeFile()) ? readFileSync(modeFile(), 'utf8').trim() : 'sin archivo';
    expect(after).not.toBe('enforce');
  });

  it('sin agente y con TTY, bajar pasa', async () => {
    await init({ gitHook: 'enforce' });
    await init({ gitHook: 'observe' }, true);
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
  });

  it('cliAgentSession ve SDLC_AGENT y no ve nada sin marca', () => {
    expect(cliAgentSession(repo, { SDLC_AGENT: 'claude-code' })).toBe('claude-code');
    expect(cliAgentSession(repo, {}, 1)).toBeUndefined();
  });
});

describe('sesión de agente: init no apunta el gate a otro server ni cambia la identidad', () => {
  it('refrescar con el mismo server y la misma identidad pasa; otro server se niega', async () => {
    await init({ gitHook: 'enforce' });
    await init({ gitHook: 'enforce' }, true, 'claude-code');
    await expect(init({ gitHook: 'enforce', server: 'http://127.0.0.1:10' }, true, 'claude-code')).rejects.toThrow(
      /URL del server.*terminal fuera de la sesión del agente/,
    );
    expect(JSON.parse(readFileSync(join(repo, '.claude', 'sdlc', 'config.json'), 'utf8')).server_url).toBe(SERVER);
    // Una persona (sin agente) sí puede cambiarlo.
    writeServerCredential(
      'http://127.0.0.1:10',
      {
        client_id: 'c',
        token_endpoint: 'http://127.0.0.1:10/oauth/token',
        access_token: 'at',
        refresh_token: 'rt',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { XDG_CONFIG_HOME: xdg },
    );
    await init({ gitHook: 'enforce', server: 'http://127.0.0.1:10' }, true);
  });

  it('con otra identidad en el origin, el agente no re-fija sdlc/repo; la persona sí', async () => {
    await init({ gitHook: 'observe' });
    git(repo, 'remote', 'set-url', 'origin', 'git@example.org:acme/otro.git');
    await expect(init({ gitHook: 'observe' }, true, 'claude-code')).rejects.toThrow(/identidad del repo.*terminal fuera/);
    expect(readFileSync(join(common(), 'repo'), 'utf8')).toBe('example.org/acme/widgets\n');
    await init({ gitHook: 'observe' }, true);
    expect(readFileSync(join(common(), 'repo'), 'utf8')).toBe('example.org/acme/otro\n');
  });

  it('sin --git-hook, un checkout de la config a observe no hace que un init dentro de una sesión de agente intente bajar el modo', async () => {
    await init({ gitHook: 'enforce' });
    setConfigMode('observe');
    await init({}, true, 'claude-code');
    expect(readFileSync(modeFile(), 'utf8')).toBe('enforce\n');
    expect(git(repo, 'config', '--local', '--get', 'core.hooksPath')).toContain('sdlc/hooks');
  });

  it('migración: sin archivo de modo, `init` en el modo de la config no cuenta como bajar, ni dentro de una sesión de agente', async () => {
    await init({ gitHook: 'observe' });
    rmSync(modeFile());
    await init({ gitHook: 'observe' }, true, 'claude-code');
    expect(readFileSync(modeFile(), 'utf8')).toBe('observe\n');
  });
});

describe('detección de agente: la config suma, no reemplaza', () => {
  it('agentNames une los de siempre con los de la config', async () => {
    const { agentNames } = await import('../src/gate/agent-session.js');
    const names = agentNames(repo);
    expect(names).toContain('claude');
    const p = join(repo, '.claude', 'sdlc', 'config.json');
    const c = JSON.parse(readFileSync(p, 'utf8'));
    c.agents = ['solo-este'];
    writeFileSync(p, JSON.stringify(c));
    expect(agentNames(repo)).toEqual(expect.arrayContaining(['claude', 'opencode', 'solo-este']));
  });
});

describe('doctor: identidad del repo', () => {
  it('marca un error si el origin no coincide con sdlc/repo', async () => {
    await init({ gitHook: 'observe' });
    git(repo, 'remote', 'set-url', 'origin', 'git@example.org:acme/otro.git');
    const { checks } = await runDoctor({
      cwd: repo,
      log: () => undefined,
      bundledGate: '// gate\n',
      bundledGateHook: readFileSync(gateHook, 'utf8'),
      listWorkspaces: async () => ['sdlc-mcp'],
      skipGitHookDryRun: true,
    });
    const c = checks.find((x) => x.name === 'hook de git: identidad del repo');
    expect(c?.ok).toBe(false);
  });
});

describe('hook de una versión anterior: el harness no confía y lo dice', () => {
  const hookPath = () => join(common(), 'hooks', 'reference-transaction');
  /** El prefijo de un formato anterior; el más viejo no tenía ninguno. */
  const ENV_U = '/usr/bin/env -u NODE_OPTIONS -u NODE_PATH -u NODE_EXTRA_CA_CERTS ';
  /** Cambia el prefijo de `env` de hoy por el de un formato anterior. */
  const downgrade = (prefix: string) => {
    expect(prefix).toBeTypeOf('string'); // los tests no pasan por tsc
    const text = readFileSync(hookPath(), 'utf8');
    const old = text.replace(/^\/usr\/bin\/env -i .*? (?=')/m, prefix);
    expect(old).not.toBe(text);
    writeFileSync(hookPath(), old);
  };
  const gitDir = () => realpathSync(join(repo, '.git'));
  const statusText = () => {
    const out: string[] = [];
    runGateStatus({ cwd: repo, log: (l) => out.push(l), env: {}, pid: 1 });
    return out.join('\n');
  };
  const gateDeny = async () => {
    const gatePath = join(base, `gate-${Date.now()}.mjs`);
    await buildGate(gatePath);
    const r = spawnSync(process.execPath, [gatePath, 'pre'], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: repo }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo, XDG_CONFIG_HOME: xdg },
    });
    return r.stdout;
  };

  it.each([
    ['sin env', ''],
    ['env -u', ENV_U],
  ])('formato anterior (%s): el deny del gate y gate status piden init con el modo de sdlc/mode', async (_name, prefix) => {
    await init({ gitHook: 'enforce' });
    downgrade(prefix);
    expect(harnessTrustsGitHook(readConfig(repo), repo, gitDir())).toBe(false);
    const hint = 'el hook de git de este repo es de una versión anterior: corré `sdlc init --git-hook enforce` desde una terminal';
    expect(outdatedHookHint(repo, gitDir())).toBe(hint);
    expect(statusText()).toContain(hint);
    const out = await gateDeny();
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(out).toContain('sdlc init --git-hook enforce');
  });

  describe('modo sugerido (el que ya tenía el repo)', () => {
    const hintFor = (cmd: string) =>
      `el hook de git de este repo es de una versión anterior: corré \`${cmd}\` desde una terminal`;
    const configPath = () => join(repo, '.claude', 'sdlc', 'config.json');
    const setConfigMode = (mode: string) => {
      const c = JSON.parse(readFileSync(configPath(), 'utf8'));
      c.git_hook = mode;
      writeFileSync(configPath(), JSON.stringify(c));
    };

    it('sin archivo de modo: el git_hook de la config', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      rmSync(join(common(), 'mode'));
      setConfigMode('observe');
      expect(outdatedHookHint(repo, gitDir())).toBe(hintFor('sdlc init --git-hook observe'));
    });

    it('sin archivo de modo y config en off: sdlc init sin la flag', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      rmSync(join(common(), 'mode'));
      setConfigMode('off');
      expect(outdatedHookHint(repo, gitDir())).toBe(hintFor('sdlc init'));
    });

    it('sin archivo de modo ni config: sdlc init sin la flag', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      rmSync(join(common(), 'mode'));
      rmSync(configPath());
      expect(outdatedHookHint(repo, gitDir())).toBe(hintFor('sdlc init'));
    });

    it('archivo en enforce: enforce aunque la config diga observe', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      setConfigMode('observe');
      expect(outdatedHookHint(repo, gitDir())).toBe(hintFor('sdlc init --git-hook enforce'));
    });

    it('archivo ilegible: enforce', async () => {
      await init({ gitHook: 'observe' });
      downgrade(ENV_U);
      writeFileSync(join(common(), 'mode'), 'cualquier cosa\n');
      expect(outdatedHookHint(repo, gitDir())).toBe(hintFor('sdlc init --git-hook enforce'));
    });
  });

  describe('reporte de modo (gate status y doctor) sin archivo de modo', () => {
    const configPath = () => join(repo, '.claude', 'sdlc', 'config.json');
    const setConfigMode = (mode: string) => {
      const c = JSON.parse(readFileSync(configPath(), 'utf8'));
      c.git_hook = mode;
      writeFileSync(configPath(), JSON.stringify(c));
    };
    const doctorModeDetail = async () => {
      const { checks } = await runDoctor({
        cwd: repo,
        log: () => undefined,
        bundledGate: '// gate\n',
        bundledGateHook: readFileSync(gateHook, 'utf8'),
        listWorkspaces: async () => ['sdlc-mcp'],
        skipGitHookDryRun: true,
      });
      return checks.find((x) => x.name === 'hook de git: modo')?.detail ?? '';
    };

    it('hook anterior, sin archivo y config en observe: observe, avisa que falta init y sugiere lo mismo que el aviso del hook', async () => {
      await init({ gitHook: 'observe' });
      downgrade(ENV_U);
      rmSync(join(common(), 'mode'));
      const r = modeReport(repo, readConfig(repo));
      expect(r.effective).toBe('observe');
      expect(r.differs).toBe(false);
      const text = r.lines.join('\n');
      expect(text).toContain('git_hook de la config (observe)');
      expect(text).toContain('Falta correr `sdlc init --git-hook observe`');
      expect(text).toContain('modo efectivo (local): observe');
      expect(text).not.toContain('enforce');
      expect(outdatedHookHint(repo, gitDir())).toContain('`sdlc init --git-hook observe`');
      expect(statusText()).toContain('modo efectivo (local): observe');
      const detail = await doctorModeDetail();
      expect(detail).toContain('Falta correr `sdlc init --git-hook observe`');
      expect(detail).not.toContain('enforce');
    });

    it('hook anterior, sin archivo y config en off: off y sdlc init a secas', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      rmSync(join(common(), 'mode'));
      setConfigMode('off');
      const r = modeReport(repo, readConfig(repo));
      expect(r.effective).toBe('off');
      expect(r.lines.join('\n')).toContain('Falta correr `sdlc init`');
    });

    it('hook nuevo y sin archivo: enforce', async () => {
      await init({ gitHook: 'observe' });
      rmSync(join(common(), 'mode'));
      const r = modeReport(repo, readConfig(repo));
      expect(r.effective).toBe('enforce');
      expect(r.lines.join('\n')).toContain('se aplica enforce');
    });

    it('archivo en enforce con hook anterior: enforce', async () => {
      await init({ gitHook: 'enforce' });
      downgrade(ENV_U);
      setConfigMode('observe');
      expect(modeReport(repo, readConfig(repo)).effective).toBe('enforce');
    });

    it('archivo ilegible con hook anterior: enforce', async () => {
      await init({ gitHook: 'observe' });
      downgrade(ENV_U);
      writeFileSync(join(common(), 'mode'), 'cualquier cosa\n');
      const r = modeReport(repo, readConfig(repo));
      expect(r.effective).toBe('enforce');
      expect(r.lines.join('\n')).toContain('no se puede leer');
    });
  });

  describe('hook en el formato de 0.2.1 (sin marca v2, sin env, shebang simple)', () => {
    const hookFile = () => join(common(), 'hooks', 'reference-transaction');
    const to021 = () => {
      const t = readFileSync(hookFile(), 'utf8')
        .replace(/^#!.*/, '#!/bin/sh')
        .replace(/^# sdlc gate: modo en sdlc\/mode \(v2\)\n/m, '')
        .replace(/^\/usr\/bin\/env -i .*? (?=')/m, '');
      expect(t).not.toContain('(v2)');
      expect(t).not.toContain('env -i');
      writeFileSync(hookFile(), t);
    };

    it.each(['observe', 'enforce'] as const)('init --git-hook %s lo deja en el formato nuevo y conserva el modo', async (mode) => {
      await init({ gitHook: mode });
      const current = readFileSync(hookFile(), 'utf8');
      to021();
      rmSync(join(common(), 'mode'));
      expect(harnessTrustsGitHook(readConfig(repo), repo, gitDir())).toBe(false);
      expect(outdatedHookHint(repo, gitDir())).toContain(`\`sdlc init --git-hook ${mode}\``);
      expect(modeReport(repo, readConfig(repo)).effective).toBe(mode);

      await init({ gitHook: mode });
      expect(readFileSync(hookFile(), 'utf8')).toBe(current);
      expect(readFileSync(join(common(), 'mode'), 'utf8').trim()).toBe(mode);
      expect(outdatedHookHint(repo, gitDir())).toBeUndefined();
    });
  });

  describe.each(['observe', 'enforce'] as const)('init --git-hook %s sobre un hook anterior', (mode) => {
    it.each([
      ['sin prefijo de env', '', true],
      ['con env -u', ENV_U, true],
      ['sin prefijo de env ni archivo de modo', '', false],
      ['con env -u y sin archivo de modo', ENV_U, false],
    ])('%s: queda en el formato nuevo, conserva el modo y no hay más aviso', async (_name, prefix, modeFile) => {
      await init({ gitHook: mode });
      const current = readFileSync(hookPath(), 'utf8');
      downgrade(prefix);
      writeFileSync(hookPath(), readFileSync(hookPath(), 'utf8').replace(/^#!.*/, '#!/bin/sh'));
      if (!modeFile) rmSync(join(common(), 'mode'));
      expect(harnessTrustsGitHook(readConfig(repo), repo, gitDir())).toBe(false);
      expect(outdatedHookHint(repo, gitDir())).toContain(`\`sdlc init --git-hook ${mode}\``);

      await init({ gitHook: mode });
      expect(readFileSync(hookPath(), 'utf8')).toBe(current);
      expect(readFileSync(join(common(), 'mode'), 'utf8').trim()).toBe(mode);
      expect(readConfig(repo).git_hook).toBe(mode);
      expect(outdatedHookHint(repo, gitDir())).toBeUndefined();
      expect(statusText()).not.toContain('versión anterior');
      expect(harnessTrustsGitHook(readConfig(repo), repo, gitDir())).toBe(mode === 'enforce');
    });
  });

  it('hook al día: sin aviso en gate status ni en el deny', async () => {
    await init({ gitHook: 'enforce' });
    expect(outdatedHookHint(repo, gitDir())).toBeUndefined();
    expect(statusText()).not.toContain('versión anterior');
    expect(await gateDeny()).not.toContain('versión anterior');
  });

  it('sin hook instalado: sin aviso', async () => {
    expect(outdatedHookHint(repo, gitDir())).toBeUndefined();
    expect(statusText()).not.toContain('versión anterior');
    expect(await gateDeny()).not.toContain('versión anterior');
  });
});
