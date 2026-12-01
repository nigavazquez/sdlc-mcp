import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildGate } from '../scripts/build.mjs';
import { MAX_HAVE, preSdlcOutput } from '../src/catalog/pre-sdlc.js';
import { digestDir, installCatalog, parseManifest, writeCurrent } from '../src/catalog/store.js';
import { preSdlcCommand } from '../src/hooks.js';
import { planInstall } from '../src/init/plan.js';
import { snapshotOf } from './helpers/catalog-server.js';

// Historia #110 (épica #105). Seams: `preSdlcOutput` (lo que imprime el hook), el bundle
// real `sdlc-gate.mjs pre-sdlc` invocado con el comando que instala `init`, y `planInstall`.

/** Catálogo de 40 archivos como el 0.16.0 real (40 entradas), instalado como lo deja el sync. */
function catalogFiles(n = 40): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < n; i++)
    files[`skills/skill-${i}.md`] = `# Skill ${i}\n\n${'x'.repeat(2000)}\n`;
  return files;
}

function installed(n = 40) {
  const home = mkdtempSync(join(tmpdir(), 'sdlc-pre-home-'));
  const snap = snapshotOf(catalogFiles(n), '0.16.0');
  const manifest = parseManifest(snap.manifest)!;
  installCatalog(home, manifest, snap.files, new Date());
  writeCurrent(home, manifest.digest);
  return { home, manifest, dir: digestDir(home, manifest.digest) };
}

const event = (tool_name: string, tool_input: unknown = { story_id: 's::1' }) =>
  JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input });

describe('preSdlcOutput (AC1, AC2)', () => {
  it('con el catálogo verificado agrega catalog {digest, have} al input completo, sin decidir permisos', () => {
    const { home, manifest } = installed();
    const out = JSON.parse(
      preSdlcOutput(event('mcp__sdlc__claim_story', { story_id: 's::1', developer_id: 'd' }), home),
    );
    expect(out).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: {
          story_id: 's::1',
          developer_id: 'd',
          catalog: { digest: manifest.digest, have: manifest.entries.map((e) => e.sha256) },
        },
      },
    });
    expect(JSON.stringify(out)).not.toMatch(/permissionDecision/);
  });

  it('sin catálogo local no imprime nada (la tool corre con su input original)', () => {
    const home = mkdtempSync(join(tmpdir(), 'sdlc-pre-empty-'));
    expect(preSdlcOutput(event('mcp__sdlc__claim_story'), home)).toBe('');
  });

  it('un archivo modificado después de .verified no se declara; los demás sí', () => {
    const { home, manifest, dir } = installed();
    const touched = manifest.entries[3]!;
    const later = new Date(Date.now() + 60_000);
    appendFileSync(join(dir, touched.path), 'editado a mano\n');
    utimesSync(join(dir, touched.path), later, later);
    const have = JSON.parse(preSdlcOutput(event('mcp__sdlc__get_role_prompt'), home))
      .hookSpecificOutput.updatedInput.catalog.have as string[];
    expect(have).not.toContain(touched.sha256);
    expect(have).toHaveLength(manifest.entries.length - 1);
  });

  it('un .verified o un current corrupto equivalen a no tener catálogo', () => {
    const a = installed();
    writeFileSync(join(a.dir, '.verified'), '{roto');
    expect(preSdlcOutput(event('mcp__sdlc__claim_story'), a.home)).toBe('');
    const b = installed();
    writeFileSync(join(b.home, '.@nigav-sdlc-mcp', 'catalog', 'current'), 'sha256:nada\n');
    expect(preSdlcOutput(event('mcp__sdlc__claim_story'), b.home)).toBe('');
  });

  it('falla abierto ante un evento que no es de una tool sdlc o que no se entiende', () => {
    const { home } = installed();
    expect(preSdlcOutput(event('Bash', { command: 'ls' }), home)).toBe('');
    expect(preSdlcOutput(event('mcp__sdlc__claim_story', 'texto'), home)).toBe('');
    expect(preSdlcOutput('{no es json', home)).toBe('');
    expect(preSdlcOutput('', home)).toBe('');
  });

  it(`nunca declara más de ${MAX_HAVE} sha (el server rechazaría la tool)`, () => {
    const { home } = installed(MAX_HAVE + 3);
    const have = JSON.parse(preSdlcOutput(event('mcp__sdlc__whoami', {}), home)).hookSpecificOutput
      .updatedInput.catalog.have;
    expect(have).toHaveLength(MAX_HAVE);
  });
});

describe('sdlc init instala el hook PreToolUse del catálogo (AC1)', () => {
  const base = {
    serverUrl: 'http://localhost:3100',
    workspace: 'demo',
    exclude: [],
    defaultBranch: 'main',
    installedFrom: 'abc',
    gateSource: 'g',
  };
  const settingsOf = (current: Record<string, string | undefined>) => {
    const ch = planInstall({ ...base, current }).find((c) => c.path === '.claude/settings.json');
    return ch ? (JSON.parse(ch.after) as { hooks: Record<string, any[]> }) : undefined;
  };

  it('agrega mcp__sdlc__.* → sdlc-gate.mjs pre-sdlc sin pisar los hooks del usuario, y es idempotente', () => {
    const mine = { matcher: 'mcp__sdlc__.*', hooks: [{ type: 'command', command: 'echo mío' }] };
    const before = JSON.stringify({ hooks: { PreToolUse: [mine] } });
    const s = settingsOf({ '.claude/settings.json': before })!;
    expect(s.hooks.PreToolUse).toEqual([
      mine,
      expect.objectContaining({ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash' }),
      {
        matcher: 'mcp__sdlc__.*',
        hooks: [{ type: 'command', command: preSdlcCommand(), timeout: 5 }],
      },
    ]);
    const once = JSON.stringify(s, null, 2) + '\n';
    expect(settingsOf({ '.claude/settings.json': once })).toBeUndefined();
  });

  it('el comando no lleva `|| exit 2`: si node falta, la tool corre igual', () => {
    expect(preSdlcCommand()).toBe(
      'node "$CLAUDE_PROJECT_DIR/.claude/hooks/sdlc-gate.mjs" pre-sdlc',
    );
  });
});

describe('bundle real: sdlc-gate.mjs pre-sdlc (AC1, AC2)', () => {
  let project: string;
  let gate: string;

  beforeAll(async () => {
    project = mkdtempSync(join(tmpdir(), 'sdlc-pre-project-'));
    mkdirSync(join(project, '.claude', 'hooks'), { recursive: true });
    gate = join(project, '.claude', 'hooks', 'sdlc-gate.mjs');
    await buildGate(gate);
  });

  let home: string;
  let digest: string;
  let shas: string[];
  beforeEach(() => {
    const c = installed();
    home = c.home;
    digest = c.manifest.digest;
    shas = c.manifest.entries.map((e) => e.sha256);
  });

  // Asíncrono, como lo corre Claude Code: `sh -c <comando de init>` con HOME temporal.
  const runHook = (stdin: string, env: Record<string, string> = {}) =>
    new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', preSdlcCommand()], {
        env: { ...process.env, CLAUDE_PROJECT_DIR: project, HOME: home, ...env },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (b: Buffer) => (stdout += b.toString('utf8')));
      child.stderr.on('data', (b: Buffer) => (stderr += b.toString('utf8')));
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(stdin);
    });

  it('imprime updatedInput con el input original más catalog y sale con 0', async () => {
    const r = await runHook(event('mcp__sdlc__get_flow_state', { flow_id: 'f' }));
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        updatedInput: { flow_id: 'f', catalog: { digest, have: shas } },
      },
    });
  });

  it('sin catálogo o con stdin vacío sale con 0 sin imprimir nada', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'sdlc-pre-nohome-'));
    expect(await runHook(event('mcp__sdlc__get_flow_state'), { HOME: empty })).toEqual({
      status: 0,
      stdout: '',
      stderr: '',
    });
    expect(await runHook('')).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  it('los otros modos del gate siguen funcionando desde el mismo bundle', () => {
    const r = spawnSync(process.execPath, [gate, '--version'], { encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('tiempo por llamada: se mide y se reporta (presupuesto 30 ms en p95; no bloquea en CI)', () => {
    const input = event('mcp__sdlc__claim_story', { story_id: 's::1', developer_id: 'd' });
    const env = { ...process.env, HOME: home };
    const measure = (args: string[]) => {
      const ms: number[] = [];
      for (let i = 0; i < 45; i++) {
        const t = process.hrtime.bigint();
        const r = spawnSync(process.execPath, args, { input, env, encoding: 'utf8' });
        const dt = Number(process.hrtime.bigint() - t) / 1e6;
        if (i >= 5) ms.push(dt); // las primeras calientan la caché del disco
        if (args[0] === gate) expect(JSON.parse(r.stdout).hookSpecificOutput).toBeDefined();
      }
      ms.sort((a, b) => a - b);
      const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!;
      return { p50: at(0.5), p95: at(0.95), max: ms.at(-1)! };
    };
    const floor = measure(['-e', '']);
    const hook = measure([gate, 'pre-sdlc']);
    const fmt = (m: { p50: number; p95: number; max: number }) =>
      `p50 ${m.p50.toFixed(1)} ms, p95 ${m.p95.toFixed(1)} ms, máx ${m.max.toFixed(1)} ms`;
    const report =
      `pre-sdlc (bundle ${(readFileSync(gate).length / 1024).toFixed(0)} KB, 40 archivos): ${fmt(hook)}` +
      ` | node -e '' (piso): ${fmt(floor)}` +
      (hook.p95 > 30 ? ' | AVISO: p95 por encima del presupuesto de 30 ms' : '');
    console.log(report);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${report}\n`);
    // Sólo un tope grosero contra regresiones de orden de magnitud: los runners varían.
    expect(hook.p50).toBeLessThan(floor.p50 + 250);
  }, 60_000);
});
