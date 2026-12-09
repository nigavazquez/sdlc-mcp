import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeServerCredential } from '../src/credentials.js';
import { installCatalog, parseManifest, writeCurrent } from '../src/catalog/store.js';
import { runDoctor } from '../src/doctor/doctor.js';
import { readLease, writeLease } from '../src/gate/session-files.js';
import { isUnattended, runInit, type InitFlags } from '../src/init/init.js';
import { planInstall } from '../src/init/plan.js';
import { planUninstall, runUninstall } from '../src/uninstall/uninstall.js';
import { SAMPLE_FILES, snapshotOf } from './helpers/catalog-server.js';

// Historia #157. Seams: `runInit`/`runUninstall`/`runDoctor` sobre un repo git temporal con
// un catálogo local (HOME inyectado) que trae subagentes.

const agentMd = (id: string, v = '0.1.0') =>
  `---\nname: ${id}\ndescription: "x"\nmodel: haiku\nsdlc_agent: ${id}\nsdlc_version: ${v}\n---\n\nCuerpo ${id} ${v}\n`;
const IDS = ['sdlc-explorer', 'sdlc-review-finder', 'sdlc-story-dev'];
const GATE_CONFIG = join('.claude', 'sdlc');

const SERVER = 'http://localhost:3100';
let repo: string;
let home: string;
let xdg: string;
const agentFile = (id: string) => join(repo, '.claude', 'agents', `${id}.md`);

function installAgents(v = '0.1.0', version = '0.18.1') {
  const files: Record<string, string> = { ...SAMPLE_FILES };
  for (const id of IDS) files[`agents/${id}.md`] = agentMd(id, v);
  const snap = snapshotOf(files, version);
  const manifest = parseManifest(snap.manifest)!;
  installCatalog(home, manifest, snap.files, new Date());
  writeCurrent(home, manifest.digest);
}

async function init(flags: InitFlags = {}, homeDir = home) {
  const lines: string[] = [];
  const res = await runInit({
    cwd: repo,
    prompter: { ask: async () => '', confirm: async () => true },
    log: (l) => lines.push(l),
    gateSource: '// gate\n',
    login: async () => {},
    listWorkspaces: async () => ['demo'],
    flags: { server: 'http://localhost:3100', workspace: 'demo', exclude: [], yes: true, ...flags },
    env: { XDG_CONFIG_HOME: xdg },
    home: homeDir,
  });
  return { res, lines };
}

async function uninstall(only?: 'agents' | 'catalog') {
  await runUninstall({
    cwd: repo,
    confirm: async () => true,
    log: () => {},
    ...(only ? { only } : {}),
  });
}

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-agents-')));
  repo = join(base, 'repo');
  home = join(base, 'home');
  xdg = join(base, 'xdg');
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
  mkdirSync(repo, { recursive: true });
  mkdirSync(home, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@example.org');
  git('config', 'user.name', 'T');
  writeFileSync(join(repo, 'README.md'), '# x\n');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  installAgents();
});

describe('sdlc init: subagentes', () => {
  it('instala los subagentes del catálogo local en .claude/agents/', async () => {
    const { res } = await init();
    for (const id of IDS) expect(readFileSync(agentFile(id), 'utf8')).toBe(agentMd(id));
    expect(res.written).toContain('.claude/agents/sdlc-explorer.md');
  });

  it('--no-agents no instala ninguno', async () => {
    await init({ noAgents: true });
    for (const id of IDS) expect(existsSync(agentFile(id))).toBe(false);
  });

  it('sin catálogo local con subagentes, init instala lo mismo que antes', async () => {
    const empty = join(home, 'vacio');
    mkdirSync(empty);
    const { res } = await init({}, empty);
    expect(res.written.some((p) => p.startsWith('.claude/agents/'))).toBe(false);
    expect(res.written).toContain('.claude/settings.json');
  });

  it('un archivo sin sdlc_agent no se pisa y se avisa', async () => {
    mkdirSync(join(repo, '.claude', 'agents'), { recursive: true });
    writeFileSync(agentFile('sdlc-explorer'), '---\nname: mio\n---\npropio\n');
    const { lines } = await init({ force: true });
    expect(readFileSync(agentFile('sdlc-explorer'), 'utf8')).toBe('---\nname: mio\n---\npropio\n');
    expect(lines.join('\n')).toMatch(/sdlc-explorer\.md ya existe y no es de sdlc/);
    expect(existsSync(agentFile('sdlc-story-dev'))).toBe(true);
  });

  it('un gestionado que difiere sólo se reescribe con --force', async () => {
    await init();
    installAgents('0.2.0', '0.18.2');
    const { lines } = await init();
    expect(readFileSync(agentFile('sdlc-explorer'), 'utf8')).toBe(agentMd('sdlc-explorer'));
    expect(lines.join('\n')).toMatch(/difiere del catálogo.*--force/);
    await init({ force: true });
    expect(readFileSync(agentFile('sdlc-explorer'), 'utf8')).toBe(
      agentMd('sdlc-explorer', '0.2.0'),
    );
  });

  it('--only agents escribe sólo los subagentes', async () => {
    const { res } = await init({ only: 'agents' });
    expect(res.written.sort()).toEqual([
      '.claude/agents/sdlc-explorer.md',
      '.claude/agents/sdlc-review-finder.md',
      '.claude/agents/sdlc-story-dev.md',
    ]);
    expect(existsSync(join(repo, GATE_CONFIG))).toBe(false);
  });

  it('planInstall sin agents no agrega nada', () => {
    const changes = planInstall({
      serverUrl: 'http://x',
      workspace: 'w',
      exclude: [],
      defaultBranch: 'main',
      installedFrom: 'abc',
      gateSource: '//',
      current: {},
    });
    expect(changes.some((c) => c.path.startsWith('.claude/agents/'))).toBe(false);
  });
});

describe('sdlc init: ids y avisos (#200)', () => {
  // El id del manifest va aparte de la ruta del archivo: un catálogo puede traer cualquiera.
  const installBadId = (badId: string) => {
    const snap = snapshotOf(
      { ...SAMPLE_FILES, 'agents/bad.md': agentMd('x'), 'agents/ok.md': agentMd('ok') },
      '0.19.0',
    );
    snap.manifest.entries.find((e) => e.path === 'agents/bad.md')!.id = badId;
    const manifest = parseManifest(snap.manifest)!;
    installCatalog(home, manifest, snap.files, new Date());
    writeCurrent(home, manifest.digest);
  };

  it.each(['../evil', 'a/b', 'Mayus'])('rechaza el id %s y no escribe nada', async (id) => {
    installBadId(id);
    await expect(init()).rejects.toThrow(/id de subagente inválido/);
    expect(existsSync(join(repo, '.claude'))).toBe(false);
    expect(existsSync(join(repo, 'evil.md'))).toBe(false);
    await expect(init({ only: 'agents' })).rejects.toThrow(/id de subagente inválido/);
    expect(existsSync(join(repo, '.claude'))).toBe(false);
  });

  it('--only agents pide confirmación sin --yes y con --yes no', async () => {
    expect(isUnattended({ only: 'agents' })).toBe(false);
    expect(isUnattended({ only: 'agents', yes: true })).toBe(true);
    const run = async (yes: boolean) => {
      const asked: string[] = [];
      const res = await runInit({
        cwd: repo,
        prompter: {
          ask: async () => '',
          confirm: async (q) => {
            asked.push(q);
            return false;
          },
        },
        log: () => {},
        gateSource: '//',
        login: async () => {},
        listWorkspaces: async () => ['demo'],
        flags: { only: 'agents', ...(yes ? { yes: true } : {}) },
        env: { XDG_CONFIG_HOME: xdg },
        home,
      });
      return { res, asked };
    };
    const sin = await run(false);
    expect(sin.asked).toHaveLength(1);
    expect(sin.res.applied).toBe(false);
    expect(existsSync(agentFile('sdlc-explorer'))).toBe(false);
    const con = await run(true);
    expect(con.asked).toHaveLength(0);
    expect(existsSync(agentFile('sdlc-explorer'))).toBe(true);
  });

  it('sin catálogo local avisa y no dice que está al día', async () => {
    const empty = join(home, 'vacio');
    mkdirSync(empty);
    const { res, lines } = await init({ only: 'agents' }, empty);
    const text = lines.join('\n');
    expect(text).toMatch(/Sin catálogo local/);
    expect(text).not.toMatch(/al día/);
    expect(res.written).toEqual([]);
  });
});

describe('sdlc uninstall: subagentes', () => {
  async function withOwn() {
    await init();
    writeFileSync(agentFile('propio'), '---\nname: propio\n---\nmio\n');
  }

  it('--only agents retira sólo los gestionados y deja el gate', async () => {
    await withOwn();
    await uninstall('agents');
    for (const id of IDS) expect(existsSync(agentFile(id))).toBe(false);
    expect(existsSync(agentFile('propio'))).toBe(true);
    expect(existsSync(join(repo, GATE_CONFIG))).toBe(true);
    expect(planUninstall(repo, 'agents').remove).toEqual([]);
  });

  it('el uninstall completo también retira los gestionados y no el propio', async () => {
    await withOwn();
    await uninstall();
    for (const id of IDS) expect(existsSync(agentFile(id))).toBe(false);
    expect(existsSync(agentFile('propio'))).toBe(true);
  });
});

describe('sdlc doctor: subagentes', () => {
  async function doctor(claudeVersion?: string) {
    const lines: string[] = [];
    const out = await runDoctor({
      cwd: repo,
      log: (l) => lines.push(l),
      bundledGate: '// gate\n',
      listWorkspaces: async () => ['demo'],
      home,
      env: { XDG_CONFIG_HOME: xdg },
      claudeVersion: () => claudeVersion,
    });
    return { out, text: lines.join('\n') };
  }

  it('lista faltantes y desactualizados como aviso, sin fallar por eso', async () => {
    await init();
    writeFileSync(agentFile('sdlc-story-dev'), agentMd('sdlc-story-dev', '0.0.1'));
    unlinkSync(agentFile('sdlc-explorer'));
    const { out, text } = await doctor();
    const check = out.checks.find((c) => c.name === 'subagentes')!;
    expect(check.advisory).toBe(true);
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(/faltan: sdlc-explorer/);
    expect(check.detail).toMatch(/desactualizados: sdlc-story-dev/);
    expect(text).toMatch(/! subagentes/);
  });

  it('#394: cuenta sdlc-review-finder y avisa si falta', async () => {
    await init();
    const ok = await doctor();
    expect(ok.out.checks.find((c) => c.name === 'subagentes')).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^3 en \.claude\/agents\//),
    });
    unlinkSync(agentFile('sdlc-review-finder'));
    const falta = await doctor();
    const check = falta.out.checks.find((c) => c.name === 'subagentes')!;
    expect(check.ok).toBe(false);
    expect(check.advisory).toBe(true);
    expect(check.detail).toMatch(/faltan: sdlc-review-finder/);
    expect(check.detail).toMatch(/sdlc init --only agents/);
  });

  it('un archivo propio con el mismo id se informa como propio, no desactualizado', async () => {
    await init();
    writeFileSync(agentFile('sdlc-explorer'), '---\nname: mio\n---\npropio\n');
    const { out } = await doctor();
    const check = out.checks.find((c) => c.name === 'subagentes')!;
    expect(check.ok).toBe(true);
    expect(check.detail).toMatch(/propio, no gestionado: sdlc-explorer/);
    expect(check.detail).not.toMatch(/desactualizados/);
  });

  it('avisa si Claude Code es menor que la mínima, y no si es igual o mayor', async () => {
    await init();
    const menor = await doctor('2.1.100');
    const c = menor.out.checks.find((x) => x.name === 'versión de Claude Code');
    expect(c?.advisory).toBe(true);
    const igual = await doctor('2.1.326');
    expect(igual.out.checks.some((x) => x.name === 'versión de Claude Code')).toBe(false);
  });
});

describe('gate: lease con árbol y sesión', () => {
  it('writeLease registra el árbol aunque no se pase', () => {
    writeLease(repo, { lease_id: 'gl_1', kind: 'bypass', expires_at: '2026-12-02T00:00:00Z' });
    expect(readLease(repo)?.tree).toBe(repo);
  });

  // La sesión del PostToolUse se cubre en gate-lease.test.ts.
});

describe('sdlc init --only agents: doctor acotado (#213)', () => {
  const doctorAgents = async () => {
    const lines: string[] = [];
    const out = await runDoctor({
      cwd: repo,
      log: (l) => lines.push(l),
      bundledGate: '// gate\n',
      listWorkspaces: async () => ['demo'],
      home,
      env: { XDG_CONFIG_HOME: xdg },
      claudeVersion: () => undefined,
      only: 'agents',
    });
    return { out, text: lines.join('\n') };
  };

  it('repo sin gate ni hooks: el doctor sólo informa los subagentes y sale con 0', async () => {
    installAgents();
    const { res } = await init({ only: 'agents' });
    expect(res.applied).toBe(true);
    const { out, text } = await doctorAgents();
    expect(out.exitCode).toBe(0);
    expect(out.checks.map((c) => c.name)).toEqual(['node', 'subagentes']);
    expect(text).not.toMatch(/gate|hooks|config/);
  });

  it('subagentes al día: applied (exit 0) y el mensaje lo dice', async () => {
    installAgents();
    await init({ only: 'agents' });
    const { res, lines } = await init({ only: 'agents' });
    expect(res.applied).toBe(true);
    expect(lines.join('\n')).toMatch(/al día/);
  });

  it('sin catálogo local: applied (exit 0) y el mensaje dice qué pasó', async () => {
    const empty = join(home, 'vacio');
    mkdirSync(empty);
    const { res, lines } = await init({ only: 'agents' }, empty);
    expect(res.applied).toBe(true);
    expect(lines.join('\n')).toMatch(/Sin catálogo local/);
  });
});
