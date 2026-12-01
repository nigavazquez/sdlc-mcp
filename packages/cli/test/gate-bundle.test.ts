import { beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { hookCommand, sessionStartCommand } from '../src/hooks.js';
import { writeServerCredential } from '../src/credentials.js';
import { startCatalogServer, TOKEN } from './helpers/catalog-server.js';

// Seam: el archivo que `init` copia a `.claude/hooks/sdlc-gate.mjs` y el comando con
// el que Claude Code lo invoca. Se prueba el bundle, no los módulos sueltos.
let outDir: string;
let gate: string;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'sdlc-gate-'));
  gate = join(outDir, 'gate.mjs');
  await buildGate(gate);
});

function runGate(mode: string, stdin: string) {
  return spawnSync(process.execPath, [gate, mode], { input: stdin, encoding: 'utf8' });
}

function runHook(mode: 'pre' | 'post', projectDir: string, stdin: string) {
  return spawnSync('sh', ['-c', hookCommand(mode)], {
    input: stdin,
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
  });
}

describe('bundle del gate', () => {
  it('es un único archivo sin imports fuera de los módulos de node', () => {
    expect(readdirSync(outDir)).toEqual(['gate.mjs']);
    const code = readFileSync(gate, 'utf8');
    const specifiers = [...code.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
      (m) => m[1],
    );
    expect(specifiers.length).toBeGreaterThan(0);
    for (const s of specifiers) expect(s).toMatch(/^node:/);
  });

  it('arranca con node y, en un repo con config, decide: excluido pasa y la branch default no', () => {
    const repo = mkdtempSync(join(tmpdir(), 'sdlc-gate-repo-'));
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
    writeFileSync(
      join(repo, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: 'http://localhost:3100',
        workspace: 'demo',
        default_branch: 'main',
        exclude: [],
      }),
    );
    const run = (file_path: string) =>
      spawnSync(process.execPath, [gate, 'pre'], {
        input: JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Edit',
          tool_input: { file_path },
          cwd: repo,
        }),
        encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: repo },
      });

    const excluded = run(join(repo, 'CLAUDE.md'));
    expect(excluded.status).toBe(0);
    expect(excluded.stdout).toBe('');

    const onMain = run(join(repo, 'src', 'x.ts'));
    expect(onMain.status).toBe(0);
    expect(JSON.parse(onMain.stdout).hookSpecificOutput.permissionDecisionReason).toMatch(
      /branch default/,
    );
  });

  it('sin config.json deniega', () => {
    const r = spawnSync(process.execPath, [gate, 'pre'], {
      input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: '/x' } }),
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_PROJECT_DIR: outDir },
    });
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('ante un error interno deniega por stdout con exit 0', () => {
    const r = runGate('pre', 'no es json');
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });
    expect(out.hookSpecificOutput.permissionDecisionReason).toMatch(/^Gate SDLC: /);
  });

  it('con un modo desconocido deniega', () => {
    const r = runGate('otro', '{}');
    expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });
});

describe('comando del hook', () => {
  it('sale con 2 (bloqueo en Claude Code) si el gate no se puede cargar', () => {
    const r = runHook('pre', join(outDir, 'no-existe'), '{}');
    expect(r.status).toBe(2);
  });

  it('sale con 2 si falta node en el PATH', () => {
    const r = spawnSync('/bin/sh', ['-c', hookCommand('pre')], {
      input: '{}',
      encoding: 'utf8',
      env: { PATH: '/nonexistent', CLAUDE_PROJECT_DIR: outDir },
    });
    expect(r.status).toBe(2);
  });

  it('apunta a .claude/hooks/sdlc-gate.mjs bajo CLAUDE_PROJECT_DIR', () => {
    expect(hookCommand('post')).toBe(
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/sdlc-gate.mjs" post || exit 2',
    );
  });
});

describe('hook SessionStart del bundle (historia #109)', () => {
  function project(serverUrl: string) {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-ss-'));
    const home = mkdtempSync(join(tmpdir(), 'sdlc-ss-home-'));
    const xdg = mkdtempSync(join(tmpdir(), 'sdlc-ss-xdg-'));
    mkdirSync(join(dir, '.claude', 'sdlc'), { recursive: true });
    mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'hooks', 'sdlc-gate.mjs'), readFileSync(gate));
    writeFileSync(
      join(dir, '.claude', 'sdlc', 'config.json'),
      JSON.stringify({
        version: 1,
        server_url: serverUrl,
        workspace: 'demo',
        default_branch: 'main',
        exclude: [],
      }),
    );
    writeServerCredential(
      serverUrl,
      {
        client_id: 'c',
        token_endpoint: `${serverUrl}/oauth/token`,
        access_token: TOKEN,
        refresh_token: 'rt',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { XDG_CONFIG_HOME: xdg },
    );
    // Asíncrono: el server de prueba corre en este mismo proceso y tiene que poder responder.
    const run = () =>
      new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn('/bin/sh', ['-c', sessionStartCommand()], {
          env: { ...process.env, CLAUDE_PROJECT_DIR: dir, HOME: home, XDG_CONFIG_HOME: xdg },
        });
        let stdout = '';
        child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout }));
        child.stdin.end(JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }));
      });
    return { home, run };
  }

  it('con el server arriba baja el catálogo a ~/.@nigav-sdlc-mcp y no imprime nada', async () => {
    const server = await startCatalogServer();
    try {
      const { home, run } = project(server.url);
      const r = await run();
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      const current = readFileSync(join(home, '.@nigav-sdlc-mcp', 'catalog', 'current'), 'utf8');
      expect(current.trim()).toBe(server.digest);
      expect((await run()).stdout).toBe('');
      expect(server.downloads).toBe(1);
      // Historia #131: cada SessionStart declara el catálogo de la sesión.
      expect(server.requests.filter((r) => r === 'PUT /catalog/claim')).toHaveLength(2);
      expect(server.claims.at(-1)).toMatchObject({ digest: server.digest });
      expect(server.claims.at(-1)!.have).toHaveLength(4);
    } finally {
      await server.close();
    }
  });

  it('sin red sale con 0 y avisa por systemMessage', async () => {
    const { run } = project('http://127.0.0.1:9');
    const r = await run();
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout).systemMessage).toMatch(/^sdlc: no se pudo sincronizar/);
  });
});

describe('modo pre-sdlc retirado (historia #131)', () => {
  it('sale con 0 sin imprimir nada: un settings viejo no cambia el input de la tool', () => {
    const event = JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__sdlc__get_flow_state',
      tool_input: { flow_id: 'f' },
    });
    const home = mkdtempSync(join(tmpdir(), 'sdlc-pre-retired-'));
    for (const stdin of [event, '']) {
      const r = spawnSync(process.execPath, [gate, 'pre-sdlc'], {
        input: stdin,
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
      expect(r.stderr).toBe('');
    }
  });
});
