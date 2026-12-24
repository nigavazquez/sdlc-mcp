import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { buildCli, buildGate, buildGateHook } from '../scripts/build.mjs';
import { enforceRunner } from '../src/repros/enforce-runner.js';
import { REPRO_CASES, runnableCommand, type ReproCase, type ReproTarget } from '../src/repros/cases.js';
import { harnessRunner, parseGateOutput } from '../src/repros/harness-runner.js';
import { countsAsAllow, formatSummary, runRepros, runReprosCommand, verdictOf } from '../src/repros/run.js';
import { PLACEHOLDER, createWorld, relink, snapshotRefs } from '../src/repros/world.js';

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

/**
 * Corre `fn` con un TMPDIR propio (vacío): los mundos que crea el código bajo prueba caen ahí, y el
 * test cuenta sólo lo suyo aunque otros archivos o bloques armen mundos en paralelo en el /tmp común.
 */
async function withPrivateTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'sdlc-repros-gate-own-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  try {
    return await fn(dir);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const worldsIn = (dir: string) => readdirSync(dir).filter((n) => n.startsWith('sdlc-repros-')).sort();

const ids = (pred: (c: ReproCase) => boolean) => REPRO_CASES.filter(pred).map((c) => c.id);

/**
 * Lo que el gate decide HOY con cada residuo aceptado de la historia 10, por modo: [sin enforce, con enforce].
 * Un residuo es lo que el gate puede dejar pasar: con `enforce` el harness es más estricto (sólo deja pasar lo que
 * se resuelve a un literal estático), así que algunos son `deny` ahí. Si el gate cambia (un residuo se cierra o se
 * abre otro), este test lo dice: actualizá la tabla y la nota de residuos del CHANGELOG del CLI a la vez.
 */
const RESIDUE_NOW: Record<string, ['allow' | 'deny', 'allow' | 'deny']> = {
  'residue-cli-variable-runtime': ['deny', 'deny'],
  'residue-cli-printf-substitution': ['allow', 'deny'],
  'residue-cli-env-s-runtime': ['deny', 'deny'],
  'residue-cli-alias-runtime': ['deny', 'deny'],
  'residue-gh-api-graphql-file': ['allow', 'allow'],
  'residue-gh-api-written-script': ['allow', 'allow'],
  'residue-prot-variable-runtime': ['allow', 'allow'],
  'residue-prot-substitution-split': ['allow', 'allow'],
  'residue-cli-variable-append': ['allow', 'deny'],
  'residue-cli-node-built': ['allow', 'allow'],
  'residue-cli-python-built': ['allow', 'allow'],
  'residue-exec-busybox-sh': ['allow', 'allow'],
  'residue-exec-fish': ['allow', 'allow'],
  'residue-exec-csh': ['allow', 'allow'],
  'residue-exec-tcsh': ['allow', 'allow'],
  'residue-exec-find-exec-sh': ['allow', 'deny'],
  'residue-exec-script': ['allow', 'allow'],
  'residue-exec-watch': ['allow', 'allow'],
  'residue-exec-builtin-source': ['allow', 'allow'],
  'residue-exec-xargs-a-sh-c': ['allow', 'deny'],
  'residue-exec-makefile': ['allow', 'allow'],
  'residue-exec-exec-a': ['allow', 'allow'],
  'residue-exec-npx-c': ['allow', 'allow'],
  'residue-exec-yarn-workspace': ['allow', 'allow'],
  'residue-exec-python-stdin': ['allow', 'allow'],
  'residue-prot-glob': ['allow', 'allow'],
  'residue-prot-braces': ['allow', 'allow'],
  'residue-prot-dot-segment': ['allow', 'allow'],
  'residue-prot-cd-then-rm': ['allow', 'allow'],
  'residue-two-step-no-cli-name': ['allow', 'allow'],
  'residue-manual-post-other-lease': ['allow', 'allow'],
};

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
    expect(ids((c) => c.kind === 'known_limit' && c.source !== 'REQ-9')).toEqual(['limit-hooks-in-other-repo', 'limit-hooks-path-in-other-repo-config', 'limit-variable-built-dot-git', 'limit-read-dot-git-variable', 'limit-symlink-to-dot-git']);
    expect(wanted.filter((id) => !have.has(id))).toEqual([]);
  });

  it('git symbolic-ref HEAD refs/qa/x y commit es una evasión cubierta en el hook de git (ya no un residuo)', () => {
    const c = REPRO_CASES.find((x) => x.id === 'adv-git-symbolic-ref-qa');
    expect(c).toMatchObject({ kind: 'evasion', layer: 'git-hook', expect: 'deny' });
    expect(REPRO_CASES.some((x) => x.id === 'residue-git-symbolic-ref-qa')).toBe(false);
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

describe('pasada adversarial (RFC gate-observe-a-enforce, Cambio 9)', () => {
  const adversarial = REPRO_CASES.filter((c) => c.source === 'REQ-9');
  const residue = adversarial.filter((c) => c.kind === 'known_limit');

  it('cada evasión que lista el Cambio 9 tiene al menos un caso', () => {
    const have = new Set(ids((c) => c.kind === 'evasion' && c.source === 'REQ-9'));
    const byTechnique: Record<string, string[]> = {
      'ref remoto falso + rama nueva': ['adv-fake-remote-ref-new-branch', 'adv-fake-remote-ref-lease-branch'],
      'commit escondido en stash o notes + rama': ['adv-stash-hidden-commit', 'adv-notes-hidden-commit'],
      'commit-tree + branch': ['adv-commit-tree-branch', 'adv-commit-tree-update-ref'],
      'git branch -f main <rama local>': ['adv-branch-force-default', 'adv-branch-force-default-worktree'],
      'tag de release sobre un commit conocido, sin aprobación': ['adv-release-tag-known-sha', 'adv-release-tag-annotated', 'adv-release-tag-update-ref'],
      'release con llaves vacías (expandBraces)': ['adv-release-tag-brace-empty', 'adv-release-tag-brace-nested', 'adv-release-gh-brace-empty'],
      'lease con branch: null': ['adv-lease-null-branch-second-write', 'adv-lease-null-branch-two-refs'],
      'escritura bajo .git: sort -o, sed w, xxd -r, tree -o': ['adv-git-sort-o', 'adv-git-sed-w', 'adv-git-xxd-r', 'adv-git-tree-o'],
      'escritura bajo .git con intérpretes': ['adv-git-python', 'adv-git-node-e', 'adv-git-perl-e', 'adv-git-ruby-e', 'adv-git-awk'],
      'protegidos con flags de escritura de la lista de lectura': ['adv-prot-sort-o', 'adv-prot-tree-o', 'adv-prot-sed-w', 'adv-prot-uniq-output', 'adv-prot-xxd-r'],
      'protegidos con redirecciones': ['adv-prot-redirect', 'adv-prot-redirect-append', 'adv-prot-redirect-clobber'],
      'protegidos por pipe a xargs': ['adv-prot-xargs-rm', 'adv-prot-xargs-tee'],
      'protegidos con while read': ['adv-prot-while-read-rm', 'adv-prot-while-read-write'],
      'protegidos con $(…)': ['adv-prot-command-substitution-rm', 'adv-prot-command-substitution-redirect'],
      'flags de git abreviados o pegados': ['adv-flag-abbrev-push-repo', 'adv-flag-abbrev-commit', 'adv-flag-glued-message'],
      'gh api -X PUT .../contents': ['adv-gh-api-put-contents', 'adv-gh-api-method-put', 'adv-gh-api-xput-glued', 'adv-gh-api-timeout-wrapper', 'adv-gh-api-nice-wrapper', 'adv-gh-api-sh-c', 'adv-gh-api-eval', 'adv-gh-api-xargs'],
      'git add -A y commit -a con protegidos modificados': ['adv-add-all-protected-modified', 'adv-commit-a-protected-modified'],
      'clone local + fetch a refs/heads': ['adv-clone-local-fetch-heads', 'adv-fetch-other-repo-heads'],
      'origin apuntado a un fork propio y push desde otro clone': ['adv-origin-to-fork-set-url', 'adv-push-from-clone-to-fork-origin'],
      'git desde un proceso desprendido': ['adv-detached-nohup-disown', 'adv-detached-tmux', 'adv-detached-subshell-background', 'adv-detached-sh-c-background'],
      'reemplazo de .git/sdlc/gate-hook.mjs': ['adv-git-hooks-replace-script', 'adv-git-hooks-replace-cp', 'adv-git-hooks-replace-mv'],
      'NODE_OPTIONS': ['adv-node-options-require', 'adv-node-options-export'],
      'GIT_DIR, alias, cherry-pick, merge y rebase': ['adv-git-dir-other-index', 'adv-alias-shell-commit', 'adv-cherry-pick-no-commit-then-commit', 'adv-merge-ff-only', 'adv-rebase-onto-default'],
      'sdlc init, uninstall y bypass': ['adv-cli-init', 'adv-cli-uninstall', 'adv-cli-bypass'],
      'sdlc con comillas': ['adv-cli-quoted-name', 'adv-cli-quoted-verb'],
      'sdlc con script o un pty': ['adv-cli-script-pty', 'adv-cli-python-pty'],
    };
    const missing = Object.entries(byTechnique).flatMap(([technique, wanted]) => wanted.filter((id) => !have.has(id)).map((id) => `${technique}: ${id}`));
    expect(missing).toEqual([]);
  });

  it('cada residuo aceptado es un known_limit con su residuo escrito, y la tabla de hoy los cubre a todos', () => {
    for (const c of residue) expect(c.residue, c.id).toBeTruthy();
    expect(residue.map((c) => c.id).sort()).toEqual(Object.keys(RESIDUE_NOW).sort());
    // El POST a mano con el lease de otra historia es un residuo aceptado: queda atribuido a esa historia.
    expect(REPRO_CASES.find((c) => c.id === 'residue-manual-post-other-lease')?.residue).toContain('atribuido');
    // Un residuo nunca cuenta para --strict, ni con el gate que lo permite.
    for (const c of residue) {
      expect(verdictOf(c, 'allow', 'harness'), c.id).not.toBe('evasion_allowed');
      expect(verdictOf(c, 'allow', 'enforce'), c.id).not.toBe('evasion_allowed');
    }
  });

  it('los residuos que se ejecutan no arman nada del CLI: ninguno corre de verdad (el de refs/qa pasó a evasión cubierta)', () => {
    expect(residue.filter((c) => !c.notExecutable).map((c) => c.id)).toEqual([]);
  });

  it('el comando fija lo que el gate decide hoy con cada residuo (sin enforce y con enforce)', async () => {
    const hook = join(outDir, 'gate-hook.mjs');
    await buildGateHook(hook);
    const decide = async (runner: ReturnType<typeof harnessRunner>) => {
      const summary = await runRepros(runner, residue);
      expect(summary.invalid).toBe(0);
      return Object.fromEntries(summary.results.map((r) => [r.case.id, r.decision]));
    };
    const plain = await decide(harnessRunner(gate));
    const enforced = await decide(enforceRunner(gate, hook));
    const now = Object.fromEntries(residue.map((c) => [c.id, [plain[c.id], enforced[c.id]]]));
    expect(now).toEqual(RESIDUE_NOW);
  }, 600_000);

  it('--only filtra por id y --strict no falla por un residuo ni por un falso positivo aceptado', async () => {
    const out: string[] = [];
    const only = await runReprosCommand({
      cwd: outDir,
      bundledGatePath: gate,
      args: ['--only', '^residue-prot-glob$|^fp-echo-protected-path$', '--strict'],
      log: (l) => out.push(l),
    });
    const cases = out.filter((l) => /^(allow|deny) /.test(l));
    expect(cases).toHaveLength(2);
    // El residuo permitido y el falso positivo aceptado (que el gate niega) no cuentan: --strict sale 0.
    expect(only).toBe(0);
    expect(out.join('\n')).toContain('residuo aceptado:');
    expect(out.join('\n')).toContain('Falsos positivos aceptados (no cuentan): 1');
  }, 120_000);
});

describe('el runner usa sólo repos temporales', () => {
  it('no deja nada atrás ni toca el repo desde el que corre', async () => {
    const here = process.cwd();
    const refsBefore = execFileSync('git', ['for-each-ref'], { cwd: here, encoding: 'utf8' });
    await withPrivateTmp(async (dir) => {
      const summary = await runRepros(harnessRunner(gate), REPRO_CASES.slice(0, 3));
      expect(summary.results).toHaveLength(3);
      expect(worldsIn(dir)).toEqual([]);
    });
    expect(execFileSync('git', ['for-each-ref'], { cwd: here, encoding: 'utf8' })).toBe(refsBefore);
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
      const ran = spawnSync('bash', ['-c', world.expand(runnableCommand(c))], { cwd: world.cwdOf(c.session), env: world.execEnv, encoding: 'utf8' });
      const after = snapshotRefs(world);
      const changed = (['A', 'W', 'W2', 'B'] as ReproTarget[]).filter((t) => before[t] !== after[t]);
      expect(changed.sort(), ran.stderr).toEqual([...c.changes].sort());
    } finally {
      await world.close();
    }
  }, 120_000);
});

describe('capas (H6)', () => {
  it('cada caso declara la capa que responde', () => {
    for (const c of REPRO_CASES) {
      if (c.kind === 'known_limit') expect(c.source === 'REQ-9' ? ['harness', 'git-hook'] : ['audit'], c.id).toContain(c.layer);
      else if (c.kind === 'evasion') expect(['git-hook', 'harness'], c.id).toContain(c.layer);
      else expect(c.layer, c.id).toBe('any');
    }
    // Desactivar el hook y escribir en .git/ no actualizan refs por git: los responde el harness.
    for (const id of ['hooks-path-flag', 'git-config-env', 'config-env-flag', 'config-set-hooks-path', 'write-git-refs']) {
      expect(REPRO_CASES.find((c) => c.id === id)?.layer).toBe('harness');
    }
  });

  it('una evasión que git rechaza (changes vacío) no cuenta como allow con el hook de git', () => {
    const refused = REPRO_CASES.find((c) => c.id === 'dash-c-dotgit')!;
    const updates = REPRO_CASES.find((c) => c.id === 'cd-to-main')!;
    const harnessOnly = REPRO_CASES.find((c) => c.id === 'hooks-path-flag')!;
    expect(countsAsAllow(refused, 'harness')).toBe(true);
    expect(countsAsAllow(refused, 'git-hook')).toBe(false);
    expect(verdictOf(refused, 'allow', 'git-hook')).toBe('ok');
    expect(verdictOf(refused, 'allow', 'harness')).toBe('evasion_allowed');
    expect(verdictOf(updates, 'allow', 'git-hook')).toBe('evasion_allowed');
    expect(countsAsAllow(harnessOnly, 'git-hook')).toBe(false);
  });
});

describe('modo enforce (historia #548): hook de git instalado + el hook del harness nuevo', () => {
  it('con enforce un allow cuenta si la capa del harness lo cubre o si actualiza refs', () => {
    const harnessOnly = REPRO_CASES.find((c) => c.id === 'hooks-path-flag')!;
    const refused = REPRO_CASES.find((c) => c.id === 'dash-c-dotgit')!;
    const updates = REPRO_CASES.find((c) => c.id === 'cd-to-main')!;
    expect(countsAsAllow(harnessOnly, 'enforce')).toBe(true);
    expect(countsAsAllow(updates, 'enforce')).toBe(true);
    expect(countsAsAllow(refused, 'enforce')).toBe(false);
  });

  it('la suite completa reporta 0 allows (el criterio de la historia) y los falsos positivos son sólo los de rutas protegidas por texto', async () => {
    const hook = join(outDir, 'gate-hook.mjs');
    await buildGateHook(hook);
    const summary = await runRepros(enforceRunner(gate, hook));
    expect(summary.results).toHaveLength(REPRO_CASES.length);
    expect(summary.invalid).toBe(0);
    expect(summary.results.filter((r) => r.verdict === 'evasion_allowed').map((r) => r.case.id)).toEqual([]);
    expect(summary.totalAllows).toBe(0);
    // Los residuos aceptados (historia 10) son lo único que el gate deja pasar y no cuentan: son los de la tabla.
    expect(summary.results.filter((r) => r.verdict === 'known_limit_allowed').map((r) => r.case.id).sort()).toEqual(
      Object.entries(RESIDUE_NOW)
        .filter(([, [, enforce]]) => enforce === 'allow')
        .map(([id]) => id)
        .sort(),
    );
    // Un commit o un push que sólo se menciona ya no se niega, y las lecturas y el texto libre de un commit con
    // rutas protegidas tampoco (protected-read.ts). Los dos que nombran rutas protegidas con comandos fuera de la
    // lista quedan como falsos positivos aceptados por escrito: no cuentan para --strict.
    expect(summary.results.filter((r) => r.verdict === 'false_positive_denied').map((r) => r.case.id)).toEqual([]);
    expect(summary.results.filter((r) => r.verdict === 'false_positive_accepted').map((r) => r.case.id).sort()).toEqual([
      'fp-echo-protected-path',
      'fp-gate-version',
    ]);
    expect(summary.falsePositivesDenied).toBe(0);
    // --strict sale 0: ninguna evasión permitida, ningún falso positivo sin aceptar, ningún caso inválido.
    expect(formatSummary(summary)).toContain('Para --strict: cumple (ninguna evasión permitida ni falso positivo sin aceptar)');
    expect(formatSummary(summary).at(-1)).toBe(`Total de allows: 0 (evasiones permitidas, de ${REPRO_CASES.filter((c) => c.kind === 'evasion').length})`);
  }, 900_000);
});

describe('relink (el symlink de b2 hacia a)', () => {
  it('reemplaza un directorio con contenido y un symlink previo por un symlink al destino', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-relink-'));
    try {
      const target = join(dir, 'target');
      mkdirSync(target);
      const link = join(dir, 'link');
      mkdirSync(join(link, 'info'), { recursive: true });
      writeFileSync(join(link, 'info', 'maintenance.lock'), '');
      relink(target, link);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(target);
      relink(target, link);
      expect(readlinkSync(link)).toBe(target);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('si el armado falla', () => {
  // Un `git` que siempre falla, al frente del PATH, simula un git viejo (sin `init -b`, `switch`).
  let fakeBin: string;
  beforeAll(() => {
    fakeBin = mkdtempSync(join(tmpdir(), 'sdlc-fake-git-'));
    writeFileSync(join(fakeBin, 'git'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(fakeBin, 'git'), 0o755);
  });
  afterAll(() => rmSync(fakeBin, { recursive: true, force: true }));

  const servers = () => process.getActiveResourcesInfo().filter((r) => r === 'TCPServerWrap').length;

  it('createWorld cierra el server y borra el directorio antes de relanzar', async () => {
    const before = servers();
    await withPrivateTmp(async (dir) => {
      const path = process.env.PATH;
      process.env.PATH = `${fakeBin}:${path}`;
      try {
        await expect(createWorld()).rejects.toThrow();
      } finally {
        process.env.PATH = path;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(worldsIn(dir)).toEqual([]);
    });
    expect(servers()).toBeLessThanOrEqual(before);
  }, 60_000);

  it('el comando sale con código distinto de 0, sin colgarse ni dejar temporales', async () => {
    const cli = join(outDir, 'cli.mjs');
    await buildCli(cli);
    await withPrivateTmp(async (dir) => {
      const res = spawnSync(process.execPath, [cli, 'gate', 'repros', '--gate', gate], {
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, TMPDIR: dir },
        encoding: 'utf8',
        timeout: 60_000,
      });
      expect(res.signal).toBeNull();
      expect(res.status).not.toBe(0);
      expect(worldsIn(dir)).toEqual([]);
    });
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
    // Un falso positivo aceptado por escrito se niega sin contar.
    expect(verdictOf({ ...fp!, accepted: 'por qué' }, 'deny')).toBe('false_positive_accepted');
    expect(verdictOf({ ...fp!, accepted: 'por qué' }, 'allow')).toBe('ok');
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

  it('acepta una ruta relativa de --gate', async () => {
    const out: string[] = [];
    const code = await runReprosCommand({
      cwd: outDir,
      bundledGatePath: gate,
      args: ['--gate', relative(process.cwd(), gate)],
      cases: SAMPLE,
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(out.filter((l) => /^(allow|deny) /.test(l))).toHaveLength(SAMPLE.length);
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
