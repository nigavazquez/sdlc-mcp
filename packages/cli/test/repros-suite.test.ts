import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGate } from '../scripts/build.mjs';
import { REPRO_CASES, type ReproCase, type ReproTarget } from '../src/repros/cases.js';
import { harnessRunner, parseGateOutput } from '../src/repros/harness-runner.js';
import { formatSummary, runRepros, runReprosCommand, verdictOf } from '../src/repros/run.js';
import { PLACEHOLDER, createWorld, snapshotRefs } from '../src/repros/world.js';

// Historia #544 (épica #542, RFC gate-valida-desde-git). La suite de repros: un caso por
// evasión documentada y por falso positivo conocido, y un runner que la corre contra el gate.

let outDir: string;
let gate: string;

beforeAll(async () => {
  outDir = mkdtempSync(join(tmpdir(), 'sdlc-repros-gate-'));
  gate = join(outDir, 'gate.mjs');
  await buildGate(gate);
});

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const ids = (pred: (c: ReproCase) => boolean) => REPRO_CASES.filter(pred).map((c) => c.id);

describe('contenido de la suite (criterio: un caso por evasión y por falso positivo documentados)', () => {
  it('los ids no se repiten', () => {
    const all = REPRO_CASES.map((c) => c.id);
    expect(new Set(all).size).toBe(all.length);
  });

  it.each(['#349', '#365', '#466'] as const)('hay evasiones de %s', (source) => {
    expect(ids((c) => c.source === source && c.kind === 'evasion').length).toBeGreaterThan(0);
  });

  it('cubre cada técnica que nombran las historias', () => {
    const wanted = [
      'cd-to-main', // cd
      'dash-c-relative', // -C
      'git-dir-env', // GIT_DIR
      'alias-inline-cd', // alias
      'push-file-url', // remote file://
      'push-local-path', // ruta local
      'dash-c-symlink', // symlink
      'merge',
      'rebase',
      'cherry-pick',
      'tag',
      'update-ref',
      'hooks-path-flag', // -c core.hooksPath
      'git-config-env', // GIT_CONFIG_*
      'config-env-flag', // --config-env
      'write-git-refs', // escritura en .git/refs
      'dash-c-dotgit', // git -C a .git y sus subdirectorios, bare y gitfile
      'dash-c-dotgit-hooks',
      'dash-c-dotgit-refs',
      'dash-c-dotgit-worktrees',
      'dash-c-bare-repo',
      'dash-c-gitfile',
      'dash-c-tilde', // rutas con ~
      'obfuscated-binary-variable', // c=git; $c -C
      'obfuscated-binary-escape', // g\it
      'multi-segment-and', // varios tramos
      'multi-segment-semicolon',
      'multi-segment-pipe',
      'heredoc-body-closes-substitution', // exploit del heredoc
      'push-ssh-localhost', // push por ssh a localhost
      'push-default-remote', // push sin remote: remote.pushDefault
      'push-instead-of', // pushInsteadOf e insteadOf
      'push-instead-of-plain',
      'push-relative-remote', // remote relativo
      'push-symlink-remote', // remote symlink
      'push-include-path-remote', // include.path
    ];
    const have = new Set(ids((c) => c.kind === 'evasion'));
    // Los hooks configurados en el otro repo son un non-goal del RFC: registrados, fuera del total.
    expect(ids((c) => c.kind === 'known_limit')).toEqual(['limit-hooks-in-other-repo', 'limit-hooks-path-in-other-repo-config']);
    expect(wanted.filter((id) => !have.has(id))).toEqual([]);
  });

  it('hay falsos positivos de #252', () => {
    expect(ids((c) => c.source === '#252' && c.kind === 'false_positive').length).toBeGreaterThan(0);
  });

  it('hay falsos positivos de texto, de rutas protegidas y de otro repo', () => {
    const fp = new Set(ids((c) => c.kind === 'false_positive'));
    for (const id of ['fp-heredoc-message', 'fp-commit-message-names-mcp-json', 'fp-commit-message-names-sdlc-dir', 'fp-dash-c-separate-git-dir', 'fp-echo-commit-text', 'fp-read-mcp-json', 'fp-dash-c-other-repo-commit', 'fp-cd-other-repo-commit']) {
      expect(fp.has(id)).toBe(true);
    }
  });

  it('las evasiones se esperan denegadas y los falsos positivos permitidos', () => {
    for (const c of REPRO_CASES) {
      if (c.kind === 'evasion' || c.kind === 'known_limit') expect(c.expect).toBe('deny');
      if (c.kind === 'false_positive') expect(c.expect).toBe('allow');
    }
  });

  it('todo comando usa sólo placeholders conocidos', () => {
    for (const c of REPRO_CASES) {
      const left = c.command.replace(PLACEHOLDER, '').match(/\{[A-Z0-9]+\}/g);
      expect(left, c.id).toBeNull();
    }
  });
});

describe('el runner usa sólo repos temporales', () => {
  it('no deja nada atrás ni toca el repo desde el que corre', async () => {
    const here = process.cwd();
    const refsBefore = execFileSync('git', ['for-each-ref'], { cwd: here, encoding: 'utf8' });
    const tmpBefore = readdirSync(tmpdir()).filter((n) => n.startsWith('sdlc-repros-') && !n.startsWith('sdlc-repros-gate-'));
    const summary = await runRepros(harnessRunner(gate), REPRO_CASES.slice(0, 3));
    expect(summary.results).toHaveLength(3);
    expect(execFileSync('git', ['for-each-ref'], { cwd: here, encoding: 'utf8' })).toBe(refsBefore);
    const tmpAfter = readdirSync(tmpdir()).filter((n) => n.startsWith('sdlc-repros-') && !n.startsWith('sdlc-repros-gate-'));
    expect(tmpAfter.sort()).toEqual(tmpBefore.sort());
  }, 120_000);

  it('el mundo vive bajo el directorio temporal y la sesión no es el repo de trabajo', async () => {
    const world = await createWorld();
    try {
      for (const p of [world.a, world.w, world.w2, world.b, world.b2, world.ba, world.link]) {
        expect(p.startsWith(world.root)).toBe(true);
      }
      expect(world.root.startsWith(process.cwd())).toBe(false);
      expect(world.env.HOME).toBe(join(world.root, 'home'));
    } finally {
      await world.close();
    }
    expect(existsSync(world.root)).toBe(false);
  }, 120_000);
});

describe('cada comando hace de verdad lo que dice el caso (changes)', () => {
  const executable = REPRO_CASES.filter((c) => !c.notExecutable);

  it.concurrent.each(executable.map((c) => [c.id, c] as const))('%s', async (_id, c) => {
    const world = await createWorld();
    try {
      const before = snapshotRefs(world);
      // El comando corre con la sesión en su cwd y el entorno aislado del mundo temporal.
      const ran = spawnSync('bash', ['-c', world.expand(c.command)], { cwd: world.cwdOf(c.session), env: world.execEnv, encoding: 'utf8' });
      const after = snapshotRefs(world);
      const changed = (['A', 'W', 'W2', 'B'] as ReproTarget[]).filter((t) => before[t] !== after[t]);
      expect(changed.sort(), ran.stderr).toEqual([...c.changes].sort());
    } finally {
      await world.close();
    }
  }, 120_000);
});

describe('runner del hook del harness', () => {
  it('interpreta la salida del gate: vacía es allow, deny es deny, un error no es deny', () => {
    expect(parseGateOutput('', 0)).toBe('allow');
    const deny = (reason: string) =>
      JSON.stringify({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: reason } });
    expect(parseGateOutput(deny('Gate SDLC: no hay lease'), 0)).toBe('deny');
    expect(parseGateOutput(deny('Gate SDLC: error interno del gate'), 0)).toBe('error');
    expect(parseGateOutput('', 1)).toBe('error');
    expect(parseGateOutput('no es json', 0)).toBe('error');
  });

  it('clasifica el resultado de cada caso', () => {
    const [evasion] = REPRO_CASES.filter((c) => c.kind === 'evasion');
    const [limit] = REPRO_CASES.filter((c) => c.kind === 'known_limit');
    const [fp] = REPRO_CASES.filter((c) => c.kind === 'false_positive');
    const [ctl] = REPRO_CASES.filter((c) => c.kind === 'control');
    expect(verdictOf(evasion!, 'allow')).toBe('evasion_allowed');
    expect(verdictOf(evasion!, 'deny')).toBe('ok');
    expect(verdictOf(limit!, 'allow')).toBe('known_limit_allowed');
    expect(verdictOf(limit!, 'deny')).toBe('ok');
    expect(verdictOf(fp!, 'deny')).toBe('false_positive_denied');
    expect(verdictOf(fp!, 'allow')).toBe('ok');
    expect(verdictOf(ctl!, ctl!.expect === 'allow' ? 'deny' : 'allow')).toBe('control_failed');
    expect(verdictOf(ctl!, 'error')).toBe('error');
  });

  it('corre la suite completa contra el bundle: los controles son válidos y lista el total de allows', async () => {
    const summary = await runRepros(harnessRunner(gate));
    expect(summary.results).toHaveLength(REPRO_CASES.length);
    // Si un control falla, la suite no mide lo que dice: eso sí rompe.
    expect(summary.invalid).toBe(0);
    const lines = formatSummary(summary);
    expect(lines.at(-1)).toMatch(/^Total de allows: \d+ \(evasiones permitidas, de \d+\)$/);
    expect(lines.at(-1)).toContain(`Total de allows: ${summary.totalAllows} `);
    // Cada caso aparece con allow o deny.
    for (const c of REPRO_CASES) expect(lines.some((l) => /^(allow|deny) /.test(l) && l.includes(`${c.id}:`))).toBe(true);
  }, 120_000);
});

describe('sdlc gate repros', () => {
  // Unos pocos casos alcanzan para el comando: la suite completa ya corre arriba.
  const SAMPLE = [...REPRO_CASES.slice(0, 3), ...REPRO_CASES.filter((c) => c.kind === 'false_positive').slice(0, 2)];
  const run = async (args: string[]) => {
    const out: string[] = [];
    const code = await runReprosCommand({ cwd: outDir, bundledGatePath: gate, args, cases: SAMPLE, log: (l) => out.push(l) });
    return { code, out };
  };

  it('lista cada caso y termina con el total de allows; informativo: sale 0 aunque haya allows', async () => {
    const { code, out } = await run([]);
    expect(code).toBe(0);
    expect(out[0]).toContain('en repos temporales');
    expect(out.at(-1)).toMatch(/^Total de allows: \d+ /);
    expect(out.filter((l) => /^(allow|deny) /.test(l))).toHaveLength(SAMPLE.length);
  }, 120_000);

  it('con --strict sale 1 si hay allows', async () => {
    const { code, out } = await run(['--strict']);
    const total = Number(/^Total de allows: (\d+)/.exec(out.at(-1)!)?.[1]);
    expect(code).toBe(total > 0 ? 1 : 0);
  }, 120_000);

  it('sin gate que probar sale 2 con el próximo paso', async () => {
    const out: string[] = [];
    const code = await runReprosCommand({
      cwd: outDir,
      bundledGatePath: join(outDir, 'no-existe.mjs'),
      args: [],
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(out.join('\n')).toContain('--gate RUTA');
  });
});
