import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEvalCase } from '../src/eval/case.js';
import { EvalConfigError, parseEvalConfig } from '../src/eval/config.js';
import { claudeCodeAdapter, claudeSpec, opencodeAdapter, opencodeSpec } from '../src/eval/adapters.js';
import { runEvalCommand } from '../src/eval/command.js';
import type { AgentAdapter, AgentEvent } from '../src/eval/events.js';
import { runAgent, runEval, type SelectedCase } from '../src/eval/runner.js';
import { selectCases } from '../src/eval/select.js';
import { callTool, startMemoryServer } from '../src/eval/server.js';
import { verifyEvents } from '../src/eval/verify.js';

const tmp: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'sdlc-evtest-'));
  tmp.push(d);
  return d;
};
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

const caseYaml = (id: string, covers: string[] = [], extra = '') =>
  `schema: sdlc.eval/v1\nid: ${id}\nversion: 1\nrole: qa\nphase: qa\ncovers: ${JSON.stringify(covers)}\nprompt: hacelo\n${extra}checks:\n  - tool_called: foo\n`;
const sel = (id: string, covers: string[] = []): SelectedCase => ({
  file: `/x/${id}.yaml`,
  case: parseEvalCase(caseYaml(id, covers), `${id}.yaml`),
});

const CONFIG = `schema: sdlc.eval-config/v1
threshold: 0.9
limits: { timeout_s: 30, max_tokens: 1000, max_budget_usd: 0.5 }
targets:
  - id: claude
    agent: claude-code
    models: { opus: claude-opus, sonnet: claude-sonnet, haiku: claude-haiku }
    required: true
  - id: gpt
    agent: opencode
    models: { opus: openai/big, sonnet: openai/mid, haiku: openai/small }
    required: false
pricing:
  "openai/mid": { input: 1, output: 2 }
`;
const config = parseEvalConfig(CONFIG);

const pass: AgentEvent[] = [
  { kind: 'tool_use', tool: 'foo', input: {} },
  { kind: 'tool_result', tool: 'foo', is_error: false, text: 'ok' },
  { kind: 'usage', input_tokens: 100, output_tokens: 50, cost_usd: 0.01 },
  { kind: 'end', reason: 'done' },
];
const failEv: AgentEvent[] = [
  { kind: 'usage', input_tokens: 10, output_tokens: 5, cost_usd: 0.001 },
  { kind: 'end', reason: 'done' },
];
const fake = (script: (n: number, signal?: AbortSignal) => AsyncGenerator<AgentEvent>): AgentAdapter => {
  let n = 0;
  return {
    id: 'fake',
    prepare: async () => {},
    run: (input) => script(++n, input.signal),
  };
};
async function* of(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const e of events) yield e;
}
const server = { url: 'http://127.0.0.1:1', token: 't' };
const base = (adapter: AgentAdapter, cases: SelectedCase[], over: Record<string, unknown> = {}) => ({
  config,
  cases,
  server,
  targets: [config.targets[0]!],
  adapters: () => adapter,
  threshold: 0.9,
  limits: config.limits,
  retries: 1,
  ...over,
});

describe('config y selección', () => {
  it('parsea evals/config.yaml con destinos, modelos por nivel, límites y pricing', () => {
    expect(config.targets.map((t) => [t.id, t.agent, t.required])).toEqual([
      ['claude', 'claude-code', true],
      ['gpt', 'opencode', false],
    ]);
    expect(config.targets[1]!.models.sonnet).toBe('openai/mid');
    expect(config.limits).toEqual({ timeout_s: 30, max_tokens: 1000, max_budget_usd: 0.5 });
    expect(config.pricing['openai/mid']).toEqual({ input: 1, output: 2 });
  });

  it('rechaza campos desconocidos y niveles sin modelo', () => {
    expect(() => parseEvalConfig('schema: sdlc.eval-config/v1\nfoo: 1\ntargets: []')).toThrow(EvalConfigError);
    const bad = CONFIG.replace('haiku: claude-haiku', '');
    expect(() => parseEvalConfig(bad)).toThrow(/models\.haiku/);
  });

  it('criterio 1: un diff en roles/qa corre sólo los casos que lo cubren; CLAUDE.md corre todos', () => {
    const items = [sel('qa', ['packages/catalog/roles/qa/**']), sel('rfc', ['packages/catalog/roles/tech-lead/**'])];
    expect(selectCases(items, ['packages/catalog/roles/qa/role.md']).map((i) => i.case.id)).toEqual(['qa']);
    expect(selectCases(items, ['README.md'])).toEqual([]);
    expect(selectCases(items, ['packages/catalog/roles/qa/role.md', 'CLAUDE.md'])).toHaveLength(2);
    expect(selectCases(items, ['packages/catalog/catalog.yaml'])).toHaveLength(2);
  });

  it('un caso cuyo YAML cambió se selecciona; un cambio en evals/config.yaml corre todos', () => {
    const items = [sel('qa', ['packages/catalog/roles/qa/**']), sel('rfc', ['packages/catalog/roles/tech-lead/**'])];
    const opts = { root: '/x', configFile: '/x/evals/config.yaml' };
    expect(selectCases(items, ['qa.yaml'], opts).map((i) => i.case.id)).toEqual(['qa']);
    expect(selectCases(items, ['otro/qa.yaml'], opts)).toEqual([]);
    expect(selectCases(items, ['evals/config.yaml'], opts)).toHaveLength(2);
    expect(selectCases(items, ['evals/config.yaml'])).toEqual([]);
  });

  it('criterio 1: --changed-since lee el diff de git', async () => {
    const repo = mk();
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'a@b.c');
    git('config', 'user.name', 'x');
    mkdirSync(join(repo, 'evals'));
    writeFileSync(join(repo, 'evals/config.yaml'), CONFIG);
    writeFileSync(join(repo, 'evals/qa.yaml'), caseYaml('qa', ['packages/catalog/roles/qa/**']));
    writeFileSync(join(repo, 'evals/rfc.yaml'), caseYaml('rfc', ['packages/catalog/roles/tech-lead/**']));
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'pr');
    mkdirSync(join(repo, 'packages/catalog/roles/qa'), { recursive: true });
    writeFileSync(join(repo, 'packages/catalog/roles/qa/role.md'), 'x');
    git('add', '.');
    git('commit', '-qm', 'qa');
    const out: string[] = [];
    const code = await runEvalCommand({
      cwd: repo,
      args: ['--changed-since', 'main', '--target', 'claude', '--json', '--server-cmd', 'x'],
      log: (l) => out.push(l),
      err: () => {},
      adapters: () => fake(() => of(pass)),
      startServer: async () => ({ ...server, stop: async () => {} }),
    });
    expect(code).toBe(0);
    const report = JSON.parse(out.join('\n'));
    expect(report.targets[0].cases.map((c: { id: string }) => c.id)).toEqual(['qa']);
  });

  it('criterio 1 (#564): desde un subdirectorio con --dir, el YAML del caso y evals/config.yaml siguen seleccionando', async () => {
    const repo = mk();
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'a@b.c');
    git('config', 'user.name', 'x');
    mkdirSync(join(repo, 'evals'));
    mkdirSync(join(repo, 'packages/cli'), { recursive: true });
    writeFileSync(join(repo, 'evals/config.yaml'), CONFIG);
    writeFileSync(join(repo, 'evals/qa.yaml'), caseYaml('qa', ['packages/catalog/roles/qa/**']));
    writeFileSync(join(repo, 'evals/rfc.yaml'), caseYaml('rfc', ['packages/catalog/roles/tech-lead/**']));
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'pr');
    const run = async (): Promise<string[]> => {
      const out: string[] = [];
      const code = await runEvalCommand({
        cwd: join(repo, 'packages/cli'),
        args: ['--dir', '../../evals', '--changed-since', 'main', '--target', 'claude', '--json', '--server-cmd', 'x'],
        log: (l) => out.push(l),
        err: () => {},
        adapters: () => fake(() => of(pass)),
        startServer: async () => ({ ...server, stop: async () => {} }),
      });
      expect(code).toBe(0);
      return JSON.parse(out.join('\n')).targets[0].cases.map((c: { id: string }) => c.id);
    };
    writeFileSync(join(repo, 'evals/qa.yaml'), caseYaml('qa', ['packages/catalog/roles/qa/**']) + '\n# cambio\n');
    git('commit', '-qam', 'yaml del caso');
    expect(await run()).toEqual(['qa']);
    writeFileSync(join(repo, 'evals/config.yaml'), CONFIG + '\n# cambio\n');
    git('commit', '-qam', 'config');
    expect((await run()).sort()).toEqual(['qa', 'rfc']);
  });

  it('criterio 1 (#564): con la cwd entrando por un symlink (--dir por el link) compara rutas reales', async () => {
    const repo = mk();
    const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'a@b.c');
    git('config', 'user.name', 'x');
    mkdirSync(join(repo, 'evals'));
    mkdirSync(join(repo, 'packages/cli'), { recursive: true });
    writeFileSync(join(repo, 'evals/config.yaml'), CONFIG);
    writeFileSync(join(repo, 'evals/qa.yaml'), caseYaml('qa', ['packages/catalog/roles/qa/**']));
    writeFileSync(join(repo, 'evals/rfc.yaml'), caseYaml('rfc', ['packages/catalog/roles/tech-lead/**']));
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'pr');
    const link = join(mk(), 'link');
    symlinkSync(repo, link, 'dir');
    writeFileSync(join(repo, 'evals/qa.yaml'), caseYaml('qa', ['packages/catalog/roles/qa/**']) + '\n# cambio\n');
    git('commit', '-qam', 'yaml del caso');
    const out: string[] = [];
    const code = await runEvalCommand({
      cwd: join(link, 'packages/cli'),
      args: ['--dir', '../../evals', '--changed-since', 'main', '--target', 'claude', '--json', '--server-cmd', 'x'],
      log: (l) => out.push(l),
      err: () => {},
      adapters: () => fake(() => of(pass)),
      startServer: async () => ({ ...server, stop: async () => {} }),
    });
    expect(code).toBe(0);
    expect(JSON.parse(out.join('\n')).targets[0].cases.map((c: { id: string }) => c.id)).toEqual(['qa']);
  });
});

describe('runner', () => {
  it('criterio 3: falla una vez, pasa al reintento; la tasa usa el resultado final', async () => {
    const adapter = fake((n) => of(n === 1 ? failEv : pass));
    const r = await runEval(base(adapter, [sel('a')]));
    const c = r.targets[0]!.cases[0]!;
    expect(c.outcome).toBe('passed');
    expect(c.attempts).toBe(2);
    expect(c.input_tokens).toBe(110);
    expect(c.output_tokens).toBe(55);
    expect(c.cost_usd).toBeCloseTo(0.011);
    expect(c.duration_ms).toBeGreaterThanOrEqual(0);
    expect(r.targets[0]!.pass_rate).toBe(1);
    expect(r.exit_code).toBe(0);
  });

  it('no reintenta un error de infraestructura', async () => {
    let calls = 0;
    const adapter = fake(async function* () {
      calls++;
      throw new Error('stream roto');
      yield undefined as never;
    });
    const r = await runEval(base(adapter, [sel('a')]));
    expect(calls).toBe(1);
    expect(r.targets[0]!.cases[0]!.outcome).toBe('infra_error');
    expect(r.exit_code).toBe(2);
  });

  it('criterio 4: exit 1 bajo el umbral, 0 si pasa', async () => {
    const mixed = fake(async function* (n) {
      // el caso a pasa; el caso b falla las dos veces
      yield* of(n === 1 ? pass : failEv);
    });
    const r = await runEval(base(mixed, [sel('a'), sel('b')], { threshold: 0.9 }));
    expect(r.targets[0]!.pass_rate).toBe(0.5);
    expect(r.exit_code).toBe(1);
    const lax = await runEval(base(fake(() => of(failEv)), [sel('a')], { threshold: 0, retries: 0 }));
    expect(lax.exit_code).toBe(0);
  });

  it('#619: el umbral del destino manda sobre el global; otro destino sin umbral sigue con el global', async () => {
    const two = parseEvalConfig(
      CONFIG.replace('required: false', 'required: true\n    threshold: 0.4'),
    );
    expect(two.targets.map((t) => t.threshold)).toEqual([undefined, 0.4]);
    // el caso a pasa y el b falla: tasa 0.5 en cada destino
    const run = (targets: typeof two.targets) =>
      runEval({
        ...base(fake(() => of(pass)), [sel('a'), sel('b')], { retries: 0 }),
        targets,
        adapters: () => fake(async function* (n) { yield* of(n === 1 ? pass : failEv); }),
      } as never);
    const both = await run(two.targets);
    expect(both.targets.map((t) => [t.target, t.pass_rate, t.threshold])).toEqual([['claude', 0.5, 0.9], ['gpt', 0.5, 0.4]]);
    expect(both.exit_code).toBe(1);
    const onlyGpt = await run([two.targets[1]!]);
    expect(onlyGpt.exit_code).toBe(0);
  });

  it('#619: thresholdOverride (el flag) manda sobre el umbral del destino', async () => {
    const two = parseEvalConfig(CONFIG.replace('required: false', 'required: true\n    threshold: 0.4'));
    const r = await runEval({
      ...base(fake(async function* (n) { yield* of(n === 1 ? pass : failEv); }), [sel('a'), sel('b')], { retries: 0 }),
      targets: [two.targets[1]!],
      thresholdOverride: 0.9,
    } as never);
    expect(r.targets[0]!.threshold).toBe(0.9);
    expect(r.exit_code).toBe(1);
  });

  it('#619: un threshold de destino fuera de 0..1 o no numérico es error con la ruta del campo', () => {
    for (const bad of ['1.5', '-0.1', '"alto"']) {
      expect(() => parseEvalConfig(CONFIG.replace('required: false', `required: false\n    threshold: ${bad}`))).toThrow(
        /targets\[1\]\.threshold: debe ser un número entre 0 y 1/,
      );
    }
  });

  it('sólo los destinos required deciden el exit code', async () => {
    const adapters = (t: { id: string }) => fake(() => of(t.id === 'claude' ? pass : failEv));
    const r = await runEval({
      ...base(fake(() => of(pass)), [sel('a')], { retries: 0 }),
      targets: config.targets,
      adapters,
    } as never);
    expect(r.targets.map((t) => [t.target, t.pass_rate])).toEqual([['claude', 1], ['gpt', 0]]);
    expect(r.exit_code).toBe(0);
  });

  it('--model pisa el modelo de todas las fases; sin él, el nivel del destino', async () => {
    const seen: string[] = [];
    const adapter: AgentAdapter = {
      id: 'fake',
      prepare: async () => {},
      run: (i) => {
        seen.push(i.model);
        return of(pass);
      },
    };
    await runEval(base(adapter, [sel('a')]));
    await runEval(base(adapter, [sel('a')], { modelOverride: 'openai/otro' }));
    expect(seen).toEqual(['claude-sonnet', 'openai/otro']);
  });

  it('prepare escribe la config MCP en el directorio del caso y no queda ningún directorio temporal', async () => {
    const dirs: string[] = [];
    const adapter: AgentAdapter = {
      id: 'fake',
      prepare: async (dir) => {
        dirs.push(dir);
        writeFileSync(join(dir, 'mcp.json'), '{}');
      },
      run: () => of(pass),
    };
    await runEval(base(adapter, [sel('a')]));
    expect(dirs).toHaveLength(1);
    expect(existsSync(dirs[0]!)).toBe(false);
    expect(existsSync(join(dirs[0]!, '..', '..'))).toBe(false); // ni el directorio raíz de la corrida
  });
});

describe('topes aplicados por el runner a cualquier adaptador', () => {
  const limits = { timeout_s: 30, max_tokens: 100, max_budget_usd: 0.5 };
  const input = { caseDir: '/x', prompt: 'p', model: 'openai/mid', limits };

  it('max_tokens: corta el stream al pasarse y termina como limit', async () => {
    let finished = false;
    const adapter = fake(async function* () {
      try {
        yield { kind: 'usage', input_tokens: 80, output_tokens: 30 };
        yield { kind: 'usage', input_tokens: 1, output_tokens: 1 };
        yield { kind: 'end', reason: 'done' };
      } finally {
        finished = true;
      }
    });
    const r = await runAgent(adapter, input, {});
    expect(r.limited).toMatch(/max_tokens/);
    expect(r.events.at(-1)).toMatchObject({ kind: 'end', reason: 'limit' });
    expect(r.events.filter((e) => e.kind === 'usage')).toHaveLength(1);
    expect(finished).toBe(true);
  });

  it('timeout: aborta el adaptador y termina como limit', async () => {
    const adapter = fake(async function* (_n, signal) {
      await new Promise<void>((res) => signal?.addEventListener('abort', () => res()));
    });
    const r = await runAgent(adapter, { ...input, limits: { ...limits, timeout_s: 0.05 } }, {});
    expect(r.limited).toMatch(/timeout_s/);
    expect(r.events.at(-1)).toMatchObject({ kind: 'end', reason: 'limit' });
  });

  it('max_budget_usd con el costo que informa el agente', async () => {
    const adapter = fake(() => of([{ kind: 'usage', input_tokens: 1, output_tokens: 1, cost_usd: 0.9 }, { kind: 'end', reason: 'done' }]));
    const r = await runAgent(adapter, input, {});
    expect(r.limited).toMatch(/max_budget_usd/);
  });

  it('max_budget_usd con pricing si el agente no informa costo; sin ninguno el costo es desconocido', async () => {
    const usage: AgentEvent[] = [{ kind: 'usage', input_tokens: 40, output_tokens: 40 }, { kind: 'end', reason: 'done' }];
    const cheap = await runAgent(fake(() => of(usage)), { ...input, limits: { ...limits, max_budget_usd: 1 } }, {
      'openai/mid': { input: 1, output: 2 },
    });
    expect(cheap.cost_usd).toBeCloseTo((40 * 1 + 40 * 2) / 1e6);
    const pricey = await runAgent(fake(() => of(usage)), { ...input, limits: { ...limits, max_tokens: 1e6, max_budget_usd: 0.0001 } }, {
      'openai/mid': { input: 1000, output: 1000 },
    });
    expect(pricey.limited).toMatch(/max_budget_usd/);
    const unknown = await runAgent(fake(() => of(usage)), input, {});
    expect(unknown.cost_usd).toBeNull();
    expect(unknown.limited).toBeUndefined();
  });

  it('un caso cortado por tope cuenta como fallido', async () => {
    const adapter = fake(() => of([{ kind: 'tool_use', tool: 'foo', input: {} }, { kind: 'usage', input_tokens: 5000, output_tokens: 0 }, { kind: 'end', reason: 'done' }]));
    const r = await runEval(base(adapter, [sel('a')], { retries: 0 }));
    expect(r.targets[0]!.cases[0]!.outcome).toBe('failed');
    expect(r.targets[0]!.cases[0]!.detail).toMatch(/límite/);
  });
});

describe('--json y tabla', () => {
  const setupDir = (cases: string[]) => {
    const d = mk();
    writeFileSync(join(d, 'config.yaml'), CONFIG);
    for (const c of cases) writeFileSync(join(d, `${c}.yaml`), caseYaml(c));
    return d;
  };
  const run = async (args: string[], adapter: AgentAdapter, dir: string) => {
    const out: string[] = [];
    const code = await runEvalCommand({
      cwd: dir,
      args: ['--dir', dir, '--server-cmd', 'x', ...args],
      log: (l) => out.push(l),
      err: () => {},
      adapters: () => adapter,
      startServer: async () => ({ ...server, stop: async () => {} }),
    });
    return { code, out: out.join('\n') };
  };

  it('la tabla muestra intentos, duración, tokens y costo; --json imprime el mismo resultado', async () => {
    const dir = setupDir(['a']);
    const t = await run(['--target', 'claude'], fake((n) => of(n === 1 ? failEv : pass)), dir);
    expect(t.out).toMatch(/caso\s+veredicto\s+intentos\s+duración\s+tokens\s+costo/);
    expect(t.out).toMatch(/a\s+pasó\s+2\s+\S+s\s+165\s+\$0\.0110/);
    const j = await run(['--target', 'claude', '--json'], fake((n) => of(n === 1 ? failEv : pass)), dir);
    const report = JSON.parse(j.out);
    expect(report.targets[0].cases[0]).toMatchObject({ id: 'a', attempts: 2, input_tokens: 110, output_tokens: 55 });
    expect(report.exit_code).toBe(j.code);
  });

  it('exit codes 0, 1 y 2, y el mismo código en JSON', async () => {
    const dir = setupDir(['a']);
    expect((await run(['--target', 'claude'], fake(() => of(pass)), dir)).code).toBe(0);
    const low = await run(['--target', 'claude', '--threshold', '0.9', '--retries', '0', '--json'], fake(() => of(failEv)), dir);
    expect(low.code).toBe(1);
    expect(JSON.parse(low.out).exit_code).toBe(1);
    const infra = await run(['--target', 'claude', '--json'], fake(async function* () { throw new Error('boom'); yield undefined as never; }), dir);
    expect(infra.code).toBe(2);
    expect(JSON.parse(infra.out).exit_code).toBe(2);
  });

  it('#619: la tabla y --json muestran el umbral de cada destino; --threshold manda sobre ambos', async () => {
    const dir = mk();
    writeFileSync(join(dir, 'config.yaml'), CONFIG.replace('required: false', 'required: true\n    threshold: 0.4'));
    for (const c of ['a', 'b']) writeFileSync(join(dir, `${c}.yaml`), caseYaml(c));
    const exec = async (args: string[]) => {
      const out: string[] = [];
      const code = await runEvalCommand({
        cwd: dir,
        args: ['--dir', dir, '--server-cmd', 'x', '--retries', '0', ...args],
        log: (l) => out.push(l),
        err: () => {},
        adapters: () => fake(async function* (n) { yield* of(n === 1 ? pass : failEv); }),
        startServer: async () => ({ ...server, stop: async () => {} }),
      });
      return { code, out: out.join('\n') };
    };
    const own = await exec(['--target', 'gpt']);
    expect(own.code).toBe(0);
    expect(own.out).toMatch(/50% \(umbral 40%\)/);
    const flag = await exec(['--target', 'gpt', '--threshold', '0.9', '--json']);
    expect(flag.code).toBe(1);
    expect(JSON.parse(flag.out).targets[0].threshold).toBe(0.9);
    const global = await exec(['--target', 'claude']);
    expect(global.code).toBe(1);
    expect(global.out).toMatch(/umbral 90%/);
  });

  it('avisa por stderr cuando ningún destino es required', async () => {
    const dir = setupDir(['a']);
    const errs: string[] = [];
    const code = await runEvalCommand({
      cwd: dir,
      args: ['--dir', dir, '--server-cmd', 'x', '--target', 'gpt'],
      log: () => {},
      err: (l) => errs.push(l),
      adapters: () => fake(() => of(pass)),
      startServer: async () => ({ ...server, stop: async () => {} }),
    });
    expect(code).toBe(0);
    expect(errs.join('\n')).toMatch(/ningún destino es required/);
  });

  it('argumentos inválidos salen con 2', async () => {
    const dir = setupDir(['a']);
    expect((await run(['--nope'], fake(() => of(pass)), dir)).code).toBe(2);
    expect((await run(['--target', 'zzz'], fake(() => of(pass)), dir)).code).toBe(2);
  });
});

describe('hallazgos del review de la historia 6 (verify.ts)', () => {
  const cmdCase = (run: string, timeout = 10) =>
    parseEvalCase(
      `schema: sdlc.eval/v1\nid: c\nversion: 1\nrole: qa\nphase: qa\nprompt: p\nchecks:\n  - command: { run: ${JSON.stringify(run)}, timeout_s: ${timeout} }\n`,
      'c.yaml',
    );
  const done: AgentEvent[] = [{ kind: 'end', reason: 'done' }];

  it('el check command no ve el resto de process.env', async () => {
    process.env.SDLC_EVAL_SECRET_TEST = 'sí';
    try {
      const v = await verifyEvents(cmdCase('test -z "$SDLC_EVAL_SECRET_TEST" && test -n "$PATH" && test -n "$HOME"'), done, mk());
      expect(v.outcome).toBe('passed');
    } finally {
      delete process.env.SDLC_EVAL_SECRET_TEST;
    }
  });

  it('un comando que deja un proceso en segundo plano no se reporta como timeout', async () => {
    const t0 = Date.now();
    const v = await verifyEvents(cmdCase('sleep 5 & exit 0', 20), done, mk());
    expect(v.outcome).toBe('passed');
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it('y el proceso en segundo plano queda muerto', async () => {
    const d = mk();
    const v = await verifyEvents(cmdCase('sleep 30 & echo $! > pid; exit 0', 20), done, d);
    expect(v.outcome).toBe('passed');
    const pid = Number(readFileSync(join(d, 'pid'), 'utf8'));
    await new Promise((r) => setTimeout(r, 200));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it('el tail de un comando que falla incluye su última salida', async () => {
    const v = await verifyEvents(cmdCase('echo primera; echo ultima-linea >&2; exit 3', 10), done, mk());
    expect(v.outcome).toBe('failed');
    expect(v.results[0]!.reason).toMatch(/ultima-linea/);
  });
});

describe('adaptadores: entorno y comando', () => {
  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'a-key';
    process.env.OPENAI_API_KEY = 'o-key';
    process.env.XAI_API_KEY = 'x-key';
    process.env.AWS_SECRET_ACCESS_KEY = 'aws';
  });
  afterEach(() => {
    for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'AWS_SECRET_ACCESS_KEY']) delete process.env[k];
  });
  const input = { caseDir: '/work/case', prompt: 'hola', model: 'openai/m', limits: { timeout_s: 1, max_tokens: 1, max_budget_usd: 0.5 } };

  it('claude-code recibe su API key y lo mínimo, y sólo el MCP temporal', () => {
    const s = claudeSpec({ ...input, model: 'claude-sonnet' });
    expect(Object.keys(s.env).sort()).toEqual(
      ['ANTHROPIC_API_KEY', 'HOME', 'LANG', 'PATH', 'TMPDIR', 'CI'].filter((k) => k in s.env).sort(),
    );
    expect(s.env.OPENAI_API_KEY).toBeUndefined();
    expect(s.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(s.args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--mcp-config', '/work/case/.mcp.json', '--setting-sources', 'project', '--max-budget-usd', '0.5']));
  });

  it('claude-code recibe CLAUDE_CODE_OAUTH_TOKEN si está y no recibe variables no listadas', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-tok';
    process.env.GITHUB_TOKEN = 'gh-tok';
    try {
      const s = claudeSpec({ ...input, model: 'claude-sonnet' });
      expect(s.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-tok');
      expect(s.env.GITHUB_TOKEN).toBeUndefined();
      expect(s.env.OPENAI_API_KEY).toBeUndefined();
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('opencode no recibe CLAUDE_CODE_OAUTH_TOKEN', () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-tok';
    try {
      expect(opencodeSpec(input).env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    } finally {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  it('opencode recibe sólo la key de su proveedor', () => {
    const s = opencodeSpec(input);
    expect(s.env.OPENAI_API_KEY).toBe('o-key');
    expect(s.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(s.env.XAI_API_KEY).toBeUndefined();
    expect(s.env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(s.env.OPENCODE_CONFIG).toBe('/work/case/opencode.json');
    expect(s.args).toEqual(expect.arrayContaining(['run', '--format', 'json', '-m', 'openai/m']));
    expect(opencodeSpec({ ...input, model: 'xai/grok' }).env.XAI_API_KEY).toBe('x-key');
  });

  it('opencode: el modelo gratuito no recibe ninguna key; `env` del destino suma las suyas', () => {
    const s = opencodeSpec({ ...input, model: 'opencode/big-pickle' });
    expect(s.env.OPENAI_API_KEY).toBeUndefined();
    expect(s.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(opencodeSpec({ ...input, model: 'ollama/x' }, ['XAI_API_KEY']).env.XAI_API_KEY).toBe('x-key');
  });

  it('opencode prepare escribe una config con sólo el MCP temporal', async () => {
    const d = mk();
    await opencodeAdapter().prepare(d, { url: 'http://127.0.0.1:9', token: 'tok' });
    const cfg = JSON.parse(readFileSync(join(d, 'opencode.json'), 'utf8'));
    expect(Object.keys(cfg.mcp)).toEqual(['sdlc']);
    expect(cfg.mcp.sdlc.url).toBe('http://127.0.0.1:9/mcp');
  });

  it('opencode run con un binario falso: parsea el stream grabado y emite eventos normalizados', async () => {
    const bin = mk();
    const fixture = new URL('./fixtures/eval/opencode-tool.jsonl', import.meta.url).pathname;
    writeFileSync(join(bin, 'opencode'), `#!/bin/sh\ncat ${fixture}\n`);
    chmodSync(join(bin, 'opencode'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const events: AgentEvent[] = [];
      for await (const e of opencodeAdapter().run({ ...input, caseDir: mk(), model: 'opencode/big-pickle' })) events.push(e);
      expect(events.some((e) => e.kind === 'tool_use' && e.tool === 'read')).toBe(true);
      expect(events.at(-1)).toMatchObject({ kind: 'end', reason: 'done' });
      // el uso se emite una sola vez (en vivo), no también al final
      expect(events.filter((e) => e.kind === 'usage').length).toBeGreaterThan(0);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('claude-code corta por max_tokens con el uso de las líneas assistant, antes del result', async () => {
    const bin = mk();
    const line = (id: string, text: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { id, content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 30 } },
      });
    // m1 aparece dos veces (un bloque por línea): se cuenta una sola vez. Nunca llega el `result`.
    const lines = [line('m1', 'a'), line('m1', 'b'), line('m2', 'c'), line('m3', 'd'), line('m4', 'e')];
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat <<'EOF'\n${lines.join('\n')}\nEOF\nsleep 30\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const t0 = Date.now();
      const r = await runAgent(
        claudeCodeAdapter(),
        { caseDir: mk(), prompt: 'hola', model: 'claude-sonnet', limits: { timeout_s: 60, max_tokens: 100 } },
        {},
      );
      expect(r.limited).toMatch(/max_tokens/);
      expect(r.input_tokens + r.output_tokens).toBe(120); // m1..m3 (m1 una vez) = 3 x 40 supera 100
      expect(r.events.at(-1)).toMatchObject({ kind: 'end', reason: 'limit' });
      expect(Date.now() - t0).toBeLessThan(15_000);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('claude-code: el costo del result se suma sin duplicar los tokens ya contados', async () => {
    const bin = mk();
    const lines = [
      JSON.stringify({ type: 'assistant', message: { id: 'm1', content: [], usage: { input_tokens: 5, output_tokens: 7 } } }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 5, output_tokens: 7 }, total_cost_usd: 0.02 }),
    ];
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\ncat <<'EOF'\n${lines.join('\n')}\nEOF\n`);
    chmodSync(join(bin, 'claude'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const r = await runAgent(
        claudeCodeAdapter(),
        { caseDir: mk(), prompt: 'hola', model: 'claude-sonnet', limits: { timeout_s: 60, max_tokens: 1000 } },
        {},
      );
      expect([r.input_tokens, r.output_tokens, r.cost_usd]).toEqual([5, 7, 0.02]);
      expect(r.events.at(-1)).toMatchObject({ kind: 'end', reason: 'done' });
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('un agente que no emite nada es error de infraestructura', async () => {
    const bin = mk();
    writeFileSync(join(bin, 'opencode'), '#!/bin/sh\nexit 3\n');
    chmodSync(join(bin, 'opencode'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const run = async () => {
        for await (const e of opencodeAdapter().run({ ...input, caseDir: mk() })) void e;
      };
      await expect(run()).rejects.toThrow(/sin salida/);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe('server en memoria', () => {
  // Server falso: escucha en HOST:PORT del entorno y responde /health.
  const fakeServer = (dir: string) => {
    const f = join(dir, 'srv.mjs');
    writeFileSync(
      f,
      `import http from 'node:http';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'env.json'))}, JSON.stringify({ HOST: process.env.HOST, PORT: process.env.PORT, secret: !!process.env.OAUTH_SIGNING_SECRET, keys: Object.keys(process.env) }));
http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true })); }).listen(Number(process.env.PORT), process.env.HOST);
`,
    );
    return `node ${f}`;
  };

  it('criterio 2: escucha en 127.0.0.1 con puerto libre y secreto efímero; al parar no queda nada', async () => {
    const dir = mk();
    const s = await startMemoryServer({ cmd: fakeServer(dir), cwd: dir });
    const env = JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8'));
    expect(env.HOST).toBe('127.0.0.1');
    expect(s.url).toBe(`http://127.0.0.1:${env.PORT}`);
    expect(env.secret).toBe(true);
    expect(env.keys).not.toContain('AWS_SECRET_ACCESS_KEY');
    expect((await fetch(`${s.url}/health`)).ok).toBe(true);
    await s.stop();
    await expect(fetch(`${s.url}/health`)).rejects.toThrow();
  });

  it('dos servers reciben puertos y secretos distintos', async () => {
    const d1 = mk();
    const d2 = mk();
    const a = await startMemoryServer({ cmd: fakeServer(d1), cwd: d1 });
    const b = await startMemoryServer({ cmd: fakeServer(d2), cwd: d2 });
    expect(a.url).not.toBe(b.url);
    expect(a.token).not.toBe(b.token);
    await a.stop();
    await b.stop();
  });

  it('si el server muere antes de estar listo, el error trae su salida', async () => {
    const dir = mk();
    await expect(startMemoryServer({ cmd: 'echo roto >&2; exit 1', cwd: dir })).rejects.toThrow(/roto/);
  });

  const dist = new URL('../../../apps/server/dist/index.js', import.meta.url).pathname;
  it.skipIf(!existsSync(dist))('con el server real: el token firmado localmente autentica las tools', async () => {
    const root = new URL('../../..', import.meta.url).pathname;
    const s = await startMemoryServer({ cmd: 'node apps/server/dist/index.js', cwd: root });
    try {
      const who = (await callTool(s, 'whoami', {})) as { data: { user_id: string; roles: string[] } };
      expect(who.data.roles).toContain('qa');
    } finally {
      await s.stop();
    }
    await expect(fetch(`${s.url}/health`)).rejects.toThrow();
  }, 60_000);
});

describe('setup: variables {{flow_id}} y {{story_id}}', () => {
  it('create_stories deja {{story_id}} como <flow_id>::<clave>', async () => {
    const calls: string[] = [];
    const respond: Record<string, unknown> = {
      start_flow: { ok: true, data: { flow_id: 'default:eval:f' } },
      create_stories: { ok: true, data: { story_refs: [{ external_id: 'ADO-2' }, { external_id: 'ADO-3' }] } },
    };
    const bodies: string[] = [];
    const fetchImpl = (async (url: string, init?: { body?: string }) => {
      bodies.push(String(init?.body));
      const tool = String(url).split('/').pop()!;
      calls.push(tool);
      return new Response(JSON.stringify(respond[tool] ?? { ok: true, data: {} }), { status: 200 });
    }) as typeof fetch;
    const prompts: string[] = [];
    const adapter: AgentAdapter = {
      id: 'fake',
      prepare: async () => {},
      run: (input) => {
        prompts.push(input.prompt);
        return of(pass);
      },
    };
    const c = parseEvalCase(
      caseYaml(
        'vars',
        [],
        'setup:\n  - tool: start_flow\n    args: { slug: "c-{{run}}" }\n  - tool: create_stories\n    args: { flow_id: "{{flow_id}}" }\n',
      ).replace('prompt: hacelo', 'prompt: "historia {{story_id}} del flow {{flow_id}}"'),
      'vars.yaml',
    );
    await runEval(base(adapter, [{ file: '/x/vars.yaml', case: c }], { fetchImpl, retries: 0 }));
    expect(calls).toEqual(['start_flow', 'create_stories']);
    expect(JSON.parse(bodies[0]!).slug).toMatch(/^c-[0-9a-f]{8}$/);
    expect(prompts[0]).toBe('historia default:eval:f::ADO-2 del flow default:eval:f');
  });
});
