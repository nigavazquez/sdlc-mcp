import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeSpec, opencodeSpec } from '../src/eval/adapters.js';
import { runEvalCommand, formatTable } from '../src/eval/command.js';
import { loadEvalConfig } from '../src/eval/config.js';
import type { AgentAdapter, AgentEvent, RunLimits } from '../src/eval/events.js';
import type { EvalReport } from '../src/eval/runner.js';

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

const input = {
  caseDir: '/work/case',
  prompt: 'hola',
  model: 'claude-sonnet',
  limits: { timeout_s: 1, max_tokens: 1, max_budget_usd: 0.5 } as RunLimits,
};

describe('--effort: adapter', () => {
  it('claude agrega --effort antes de `--`; sin effort los args no cambian', () => {
    const sin = claudeSpec(input).args;
    expect(sin).not.toContain('--effort');
    const con = claudeSpec({ ...input, effort: 'high' }).args;
    expect(con).toEqual([...sin.slice(0, -2), '--effort', 'high', '--', 'hola']);
  });
  it('opencode ignora el effort', () => {
    expect(opencodeSpec({ ...input, model: 'x/y', effort: 'high' }).args).toEqual(
      opencodeSpec({ ...input, model: 'x/y' }).args,
    );
  });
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
`;
const pass: AgentEvent[] = [
  { kind: 'tool_use', tool: 'foo', input: {} },
  { kind: 'tool_result', tool: 'foo', is_error: false, text: 'ok' },
  { kind: 'usage', input_tokens: 1, output_tokens: 1, cost_usd: 0.01 },
  { kind: 'end', reason: 'done' },
];
function setup() {
  const repo = mkdtempSync(join(tmpdir(), 'sdlc-effort-'));
  tmp.push(repo);
  mkdirSync(join(repo, 'evals'));
  writeFileSync(join(repo, 'evals/config.yaml'), CONFIG);
  writeFileSync(
    join(repo, 'evals/c.yaml'),
    'schema: sdlc.eval/v1\nid: c\nversion: 1\nrole: qa\nphase: qa\nprompt: hacelo\nchecks:\n  - tool_called: foo\n',
  );
  return repo;
}

describe('--effort: comando', () => {
  it('valor inválido: código 2 y mensaje exacto', async () => {
    const err: string[] = [];
    const code = await runEvalCommand({
      cwd: setup(),
      args: ['--effort', 'enorme'],
      log: () => {},
      err: (l) => err.push(l),
    });
    expect(code).toBe(2);
    expect(err.join('\n')).toContain('--effort espera low, medium, high, xhigh o max, no "enorme"');
  });

  it('se propaga a RunInput.effort sólo en claude y el encabezado lo muestra', async () => {
    const seen: Array<{ agent: string; effort: string | undefined }> = [];
    const out: string[] = [];
    const mk = (agent: string): AgentAdapter => ({
      id: agent,
      prepare: async () => {},
      async *run(i) {
        seen.push({ agent, effort: i.effort });
        for (const e of pass) yield e;
      },
    });
    const code = await runEvalCommand({
      cwd: setup(),
      args: ['--effort', 'xhigh', '--server-cmd', 'x'],
      log: (l) => out.push(l),
      err: () => {},
      adapters: (agent) => mk(agent),
      startServer: async () => ({ url: 'http://127.0.0.1:1', token: 't', stop: async () => {} }) as never,
    });
    expect(code).toBe(0);
    expect(seen).toEqual([
      { agent: 'claude-code', effort: 'xhigh' },
      { agent: 'opencode', effort: undefined },
    ]);
    const text = out.join('\n');
    expect(text).toMatch(/modelo: claude-sonnet · effort: xhigh/);
    expect(text).toMatch(/modelo: openai\/mid · effort: no se aplica a opencode/);
  });
});

describe('--effort: reporte', () => {
  const report: EvalReport = {
    threshold: 0.9,
    exit_code: 0,
    targets: [
      { target: 'claude', agent: 'claude-code', required: true, threshold: 0.9, pass_rate: 1, passed: 0, total: 0, infra_errors: 0, cases: [] },
    ],
  };
  it('sin --effort el encabezado no cambia', () => {
    expect(formatTable(report)).not.toContain('effort');
    expect(formatTable(report, 'low')).toContain('effort: low');
  });
});

describe('configs con modelos fijados', () => {
  const load = (n: string) => loadEvalConfig(new URL(`../../../evals/config.${n}.yaml`, import.meta.url).pathname);
  const cases: Array<[string, string, string]> = [
    ['claude-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5'],
    ['claude-5-6', 'claude-opus-5-6', 'claude-sonnet-5-6'],
  ];
  it.each(cases)('%s carga con el loader y fija los modelos', (n, opus, sonnet) => {
    const c = load(n);
    expect(c.threshold).toBe(0.9);
    expect(c.limits).toEqual({ timeout_s: 600, max_tokens: 400000, max_budget_usd: 0.5 });
    expect(c.targets).toHaveLength(1);
    expect(c.targets[0]).toMatchObject({
      id: 'claude',
      agent: 'claude-code',
      required: true,
      models: { opus, sonnet, haiku: 'claude-haiku-5-5' },
    });
  });
});

describe('configs alternativas junto a los casos', () => {
  it('loadEvalCases no toma config.*.yaml como casos', async () => {
    const { loadEvalCases } = await import('../src/eval/case.js');
    expect(() => loadEvalCases(new URL('../../../evals', import.meta.url).pathname)).not.toThrow();
  });
});
