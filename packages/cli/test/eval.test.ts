import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EvalCaseError, parseEvalCase, loadEvalCases } from '../src/eval/case.js';
import { InfraError, type AgentEvent } from '../src/eval/events.js';
import { parseClaudeStream } from '../src/eval/parse-claude.js';
import { parseOpencodeStream } from '../src/eval/parse-opencode.js';
import { verifyEvents, verifyStream } from '../src/eval/verify.js';

// Fixtures grabados con claude 2.1.332 y opencode 1.19.6, anonimizados (ver fixtures/eval).
const fx = (name: string) =>
  readFileSync(new URL(`./fixtures/eval/${name}`, import.meta.url), 'utf8');

const caseWith = (checks: string) =>
  parseEvalCase(
    `schema: sdlc.eval/v1\nid: caso\nversion: 1\nrole: qa\nphase: qa\nprompt: hola\nchecks:\n${checks}`,
    'evals/caso.yaml',
  );

const dir = () => mkdtempSync(join(tmpdir(), 'sdlc-eval-'));

describe('parsers: fixtures reales', () => {
  it('claude-code: corrida trivial', () => {
    const ev = parseClaudeStream(fx('claude-trivial.jsonl'));
    expect(ev.map((e) => e.kind)).toEqual(['usage', 'end']);
    expect(ev.at(-1)).toEqual({ kind: 'end', reason: 'done' });
    const usage = ev[0] as Extract<AgentEvent, { kind: 'usage' }>;
    expect(usage.output_tokens).toBeGreaterThan(0);
    expect(usage.cost_usd).toBeGreaterThan(0);
  });

  it('claude-code: corrida con una tool, une tool_result con su tool_use', () => {
    const ev = parseClaudeStream(fx('claude-tool.jsonl'));
    expect(ev[0]).toEqual({
      kind: 'tool_use',
      tool: 'Read',
      input: { file_path: '/work/case/nota.txt' },
    });
    expect(ev[1]).toMatchObject({ kind: 'tool_result', tool: 'Read', is_error: false });
    expect(ev.at(-1)).toEqual({ kind: 'end', reason: 'done' });
  });

  it('opencode: corrida trivial', () => {
    const ev = parseOpencodeStream(fx('opencode-trivial.jsonl'));
    expect(ev.map((e) => e.kind)).toEqual(['usage', 'end']);
    expect(ev.at(-1)).toEqual({ kind: 'end', reason: 'done' });
  });

  it('opencode: corrida con una tool', () => {
    const ev = parseOpencodeStream(fx('opencode-tool.jsonl'));
    expect(ev[0]).toMatchObject({ kind: 'tool_use', tool: 'read' });
    expect(ev[1]).toMatchObject({ kind: 'tool_result', tool: 'read', is_error: false });
    expect(ev.at(-1)).toEqual({ kind: 'end', reason: 'done' });
  });

  it('saca el prefijo de las tools MCP del server', () => {
    const line = (name: string) =>
      JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'a', name, input: {} }] },
      });
    const result = JSON.stringify({ type: 'result', subtype: 'success', usage: {} });
    const ev = parseClaudeStream(`${line('mcp__sdlc__submit_rfc')}\n${result}`, {
      mcpServer: 'sdlc',
    });
    expect(ev[0]).toMatchObject({ tool: 'submit_rfc' });
    const oc = [
      {
        type: 'tool_use',
        part: { tool: 'sdlc_submit_rfc', state: { status: 'error', input: {}, error: 'boom' } },
      },
      { type: 'step_finish', part: { reason: 'stop', tokens: {} } },
    ]
      .map((o) => JSON.stringify(o))
      .join('\n');
    expect(parseOpencodeStream(oc, { mcpServer: 'sdlc' }).slice(0, 2)).toEqual([
      { kind: 'tool_use', tool: 'submit_rfc', input: {} },
      { kind: 'tool_result', tool: 'submit_rfc', is_error: true, text: 'boom' },
    ]);
  });
});

describe('AC1: carga del caso YAML', () => {
  const base = 'schema: sdlc.eval/v1\nid: c1\nversion: 1\nrole: qa\nphase: qa\nprompt: hola\n';

  it('acepta un caso válido', () => {
    const c = parseEvalCase(
      `${base}checks:\n  - tool_called: a\n  - tool_input: { tool: a, path: x.y, equals: 1 }\n  - command: { run: "true", exit: 0 }\n`,
      'a.yaml',
    );
    expect(c.checks).toHaveLength(3);
  });

  it('rechaza un campo desconocido con archivo y campo', () => {
    const run = () =>
      parseEvalCase(`${base}checks:\n  - tool_called: a\nmodelo: x\n`, 'evals/a.yaml');
    expect(run).toThrow(EvalCaseError);
    expect(run).toThrow('evals/a.yaml: modelo: campo desconocido');
  });

  it('rechaza un caso sin checks', () => {
    expect(() => parseEvalCase(base, 'evals/a.yaml')).toThrow('evals/a.yaml: checks:');
    expect(() => parseEvalCase(`${base}checks: []\n`, 'evals/a.yaml')).toThrow(
      'evals/a.yaml: checks:',
    );
  });

  it.each([
    [
      'tool_input sin equals ni matches',
      '  - tool_input: { tool: a, path: x }',
      'checks[0].tool_input',
    ],
    [
      'tool_input con campo desconocido',
      '  - tool_input: { tool: a, path: x, equals: 1, otro: 2 }',
      'checks[0].tool_input.otro',
    ],
    ['check desconocido', '  - tool_llamada: a', 'checks[0].tool_llamada'],
    ['dos claves en un check', '  - { tool_called: a, tool_not_called: b }', 'checks[0]'],
    ['command sin run', '  - command: { exit: 0 }', 'checks[0].command.run'],
    ['command con exit negativo', '  - command: { run: ls, exit: -1 }', 'checks[0].command.exit'],
    [
      'regex inválida',
      '  - file_contains: { path: a.txt, matches: "(" }',
      'checks[0].file_contains.matches',
    ],
    ['path que sale del caso', '  - file_exists: ../secreto', 'checks[0].file_exists'],
    ['no_tool_error en false', '  - no_tool_error: false', 'checks[0].no_tool_error'],
  ])('rechaza un check mal formado: %s', (_n, check, field) => {
    expect(() => parseEvalCase(`${base}checks:\n${check}\n`, 'evals/a.yaml')).toThrow(
      `evals/a.yaml: ${field}`,
    );
  });

  it('rechaza YAML roto y schema equivocado', () => {
    expect(() => parseEvalCase('a: [', 'evals/a.yaml')).toThrow('evals/a.yaml: (yaml)');
    expect(() =>
      parseEvalCase(base.replace('v1', 'v9') + 'checks:\n  - tool_called: a\n', 'e.yaml'),
    ).toThrow('e.yaml: schema');
  });

  it('loadEvalCases exige ids únicos y junta los errores de todos los archivos', () => {
    const d = dir();
    const ok = `${base}checks:\n  - tool_called: a\n`;
    writeFileSync(join(d, 'a.yaml'), ok);
    writeFileSync(join(d, 'b.yaml'), ok);
    writeFileSync(join(d, 'c.yaml'), `${base}extra: 1\nchecks:\n  - tool_called: a\n`);
    try {
      loadEvalCases(d);
      expect.unreachable();
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('b.yaml: id: duplicado');
      expect(msg).toContain('c.yaml: extra: campo desconocido');
    }
  });
});

describe('AC2: checks sobre streams grabados (pasa o falla, con motivo)', () => {
  const claude = parseClaudeStream(fx('claude-tool.jsonl'));
  const opencode = parseOpencodeStream(fx('opencode-tool.jsonl'));

  it('un caso que cumple pasa, con los dos agentes', async () => {
    const c = caseWith(
      '  - tool_called: Read\n  - tool_not_called: Write\n  - tool_input: { tool: Read, path: file_path, matches: "nota\\\\.txt$" }\n  - no_tool_error: true\n',
    );
    const v = await verifyEvents(c, claude, dir());
    expect(v.outcome).toBe('passed');
    expect(v.results.every((r) => r.passed)).toBe(true);
    const oc = caseWith('  - tool_called: read\n  - no_tool_error: true\n');
    expect((await verifyEvents(oc, opencode, dir())).outcome).toBe('passed');
  });

  it('un caso que no cumple falla y dice la tool que faltó', async () => {
    const c = caseWith('  - tool_called: submit_qa_results\n  - tool_called: Read\n');
    const v = await verifyEvents(c, claude, dir());
    expect(v.outcome).toBe('failed');
    expect(v.results[0]).toMatchObject({ passed: false });
    expect(v.results[0]!.reason).toContain('faltó la tool submit_qa_results');
    expect(v.results[1]).toMatchObject({ passed: true });
  });

  it('tool_input dice el valor que no coincidió', async () => {
    const c = caseWith('  - tool_input: { tool: Read, path: file_path, equals: otro.txt }\n');
    const v = await verifyEvents(c, claude, dir());
    expect(v.outcome).toBe('failed');
    expect(v.results[0]!.reason).toContain(
      'Read.file_path esperaba "otro.txt" y vino "/work/case/nota.txt"',
    );
  });

  it('tool_not_called, tool_rejected y no_tool_error', async () => {
    const ev: AgentEvent[] = [
      { kind: 'tool_use', tool: 'submit_rfc', input: {} },
      {
        kind: 'tool_result',
        tool: 'submit_rfc',
        is_error: true,
        text: 'RFC inválido: falta Design',
      },
      { kind: 'end', reason: 'done' },
    ];
    const c = caseWith(
      '  - tool_not_called: submit_rfc\n  - tool_rejected: { tool: submit_rfc, text: falta Design }\n  - tool_rejected: { tool: submit_rfc, text: otra cosa }\n  - no_tool_error: true\n',
    );
    const v = await verifyEvents(c, ev, dir());
    expect(v.results.map((r) => r.passed)).toEqual([false, true, false, false]);
    expect(v.results[2]!.reason).toContain('no contiene "otra cosa"');
    expect(v.results[3]!.reason).toContain('submit_rfc');
  });

  it('file_exists y file_contains miran el directorio del caso', async () => {
    const d = dir();
    writeFileSync(join(d, 'out.txt'), 'hola mundo');
    const c = caseWith(
      '  - file_exists: out.txt\n  - file_exists: no.txt\n  - file_contains: { path: out.txt, contains: mundo }\n  - file_contains: { path: out.txt, matches: "^chau" }\n',
    );
    const v = await verifyEvents(c, claude, d);
    expect(v.results.map((r) => r.passed)).toEqual([true, false, true, false]);
  });

  it('pasarse del límite cuenta como fallido', async () => {
    const c = caseWith('  - tool_called: Read\n');
    const v = await verifyEvents(
      c,
      [
        { kind: 'tool_use', tool: 'Read', input: {} },
        { kind: 'end', reason: 'limit', detail: 'max_tokens' },
      ],
      dir(),
    );
    expect(v.outcome).toBe('failed');
    expect(v.detail).toContain('max_tokens');
  });
});

describe('AC3: stream truncado o irreconocible es error de infraestructura', () => {
  const c = caseWith('  - tool_called: Read\n');

  it('claude: sin línea result (truncado)', async () => {
    const lines = fx('claude-tool.jsonl').trim().split('\n');
    const v = await verifyStream(c, 'claude-code', lines.slice(0, -1).join('\n'), dir());
    expect(v.outcome).toBe('infra_error');
    expect(v.detail).toContain('result');
  });

  it('claude: última línea cortada a la mitad', async () => {
    const raw = fx('claude-tool.jsonl').trim();
    const v = await verifyStream(c, 'claude-code', raw.slice(0, raw.length - 40), dir());
    expect(v.outcome).toBe('infra_error');
  });

  it('opencode: sin step_finish final', async () => {
    const lines = fx('opencode-tool.jsonl').trim().split('\n');
    const v = await verifyStream(c, 'opencode', lines.slice(0, 3).join('\n'), dir());
    expect(v.outcome).toBe('infra_error');
    expect(v.detail).toContain('truncado');
  });

  it('formato desconocido y stream vacío', async () => {
    for (const agent of ['claude-code', 'opencode']) {
      expect((await verifyStream(c, agent, '<html>nope</html>', dir())).outcome).toBe(
        'infra_error',
      );
      expect((await verifyStream(c, agent, '{"foo":1}', dir())).outcome).toBe('infra_error');
      expect((await verifyStream(c, agent, '', dir())).outcome).toBe('infra_error');
    }
    expect((await verifyStream(c, 'otro', '', dir())).outcome).toBe('infra_error');
  });

  it('un stream de claude leído con el parser de opencode no se confunde con un caso fallido', async () => {
    expect((await verifyStream(c, 'opencode', fx('claude-tool.jsonl'), dir())).outcome).toBe(
      'infra_error',
    );
  });

  it('el agente que termina con error es infra, no fallo', async () => {
    const v = await verifyEvents(c, [{ kind: 'end', reason: 'error', detail: 'sin red' }], dir());
    expect(v.outcome).toBe('infra_error');
    expect(v.detail).toContain('sin red');
  });

  it('events sin end es infra', async () => {
    expect((await verifyEvents(c, [], dir())).outcome).toBe('infra_error');
  });

  it('los parsers lanzan InfraError', () => {
    expect(() => parseClaudeStream('x')).toThrow(InfraError);
    expect(() => parseOpencodeStream('x')).toThrow(InfraError);
  });
});

describe('AC4: check command', () => {
  const end: AgentEvent[] = [{ kind: 'end', reason: 'done' }];

  it('corre en el directorio del caso y compara el exit code', async () => {
    const d = dir();
    writeFileSync(join(d, 'marca.txt'), 'x');
    const c = caseWith(
      '  - command: { run: "test -f marca.txt", exit: 0 }\n  - command: { run: "exit 3", exit: 3 }\n  - command: { run: "exit 3" }\n',
    );
    const v = await verifyEvents(c, end, d);
    expect(v.results.map((r) => r.passed)).toEqual([true, true, false]);
    expect(v.results[2]!.reason).toContain('salió con 3, se esperaba 0');
    expect(v.outcome).toBe('failed');
  });

  it('corta el comando al pasar el timeout', async () => {
    const c = caseWith('  - command: { run: "sleep 5", exit: 0, timeout_s: 0.3 }\n');
    const t = Date.now();
    const v = await verifyEvents(c, end, dir());
    expect(Date.now() - t).toBeLessThan(3000);
    expect(v.outcome).toBe('failed');
    expect(v.results[0]!.reason).toContain('timeout');
  });
});
