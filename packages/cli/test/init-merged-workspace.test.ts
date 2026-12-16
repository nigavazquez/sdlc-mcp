import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeServerCredential } from '../src/credentials.js';
import { CONFIG_PATH } from '../src/gate/config.js';
import { runInit, type InitDeps, type Prompter } from '../src/init/init.js';

// Historia #633: `sdlc init` avisa si el repo apunta a un workspace unido a otro, o si se lo piden con
// --workspace, y nombra el destino. Seam: `runInit` con el server inyectado, contra un repo git real.

const SERVER = 'http://localhost:3100';
const STEP =
  'el repo apunta al workspace "equipo-a", que se unió a "mi-org": corré `sdlc init --workspace mi-org` en este repo';
let repo: string;
let xdg: string;

const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe', encoding: 'utf8' }).trim();
const workspaceOfConfig = () => JSON.parse(readFileSync(join(repo, CONFIG_PATH), 'utf8')).workspace as string;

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

function prompter(answers: string[]): Prompter {
  return {
    ask: async (q, def) => {
      const a = answers.shift();
      if (a === undefined) throw new Error(`pregunta sin respuesta: ${q}`);
      return a === '' && def !== undefined ? def : a;
    },
    confirm: async () => true,
  };
}

const merged = (ws: string[]) => async (q: { workspace: string }) => (ws.includes(q.workspace) ? STEP : undefined);
const flags = (workspace?: string) => ({ server: SERVER, ...(workspace ? { workspace } : {}), exclude: [] as string[], yes: true });

function deps(answers: string[], extra: Partial<InitDeps> = {}): InitDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    cwd: repo,
    prompter: prompter(answers),
    log: (l) => lines.push(l),
    gateSource: '// gate\n',
    login: async () => loggedIn(),
    listWorkspaces: async () => ['mi-org'],
    mergedNextStep: async () => undefined,
    env: { XDG_CONFIG_HOME: xdg },
    home: join(xdg, 'sin-catalogo'),
    lines,
    ...extra,
  };
}

beforeEach(() => {
  repo = join(realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-init-merged-'))), 'repo');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  xdg = mkdtempSync(join(tmpdir(), 'sdlc-xdg-'));
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.org');
  git('config', 'user.name', 'T');
  writeFileSync(join(repo, 'CLAUDE.md'), '# Proyecto\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  loggedIn();
});

describe('sdlc init con workspaces unidos (#633)', () => {
  it('--workspace de un workspace unido frena, nombra el destino y no escribe nada', async () => {
    const d = deps([], { flags: flags('equipo-a'), mergedNextStep: merged(['equipo-a']) });
    await expect(runInit(d)).rejects.toThrow(/se unió a otro.*mi-org/);
    expect(existsSync(join(repo, CONFIG_PATH))).toBe(false);
  });

  it('--workspace del destino anda normal', async () => {
    const r = await runInit(deps([], { flags: flags('mi-org'), mergedNextStep: merged(['equipo-a']) }));
    expect(r.applied).toBe(true);
    expect(workspaceOfConfig()).toBe('mi-org');
  });

  it('un repo que ya apunta a un workspace unido avisa y deja elegir el destino', async () => {
    await runInit(deps([], { flags: flags('equipo-a'), listWorkspaces: async () => ['equipo-a'] }));
    expect(workspaceOfConfig()).toBe('equipo-a');
    const d = deps(['mi-org'], { flags: flags(), mergedNextStep: merged(['equipo-a']) });
    const r = await runInit(d);
    expect(d.lines.join('\n')).toMatch(/Atención: el workspace "equipo-a" se unió a otro.*mi-org/);
    expect(r.applied).toBe(true);
    expect(workspaceOfConfig()).toBe('mi-org');
  });

  it('elegir por pregunta un workspace unido también frena', async () => {
    const d = deps(['equipo-a'], {
      flags: flags(),
      listWorkspaces: async () => ['equipo-a', 'mi-org'],
      mergedNextStep: merged(['equipo-a']),
    });
    await expect(runInit(d)).rejects.toThrow(/se unió a otro.*mi-org/);
    expect(existsSync(join(repo, CONFIG_PATH))).toBe(false);
  });
});
