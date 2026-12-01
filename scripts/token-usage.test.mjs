import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeTranscript, collect, merge, estTokens } from './token-usage.mjs';

const usage = (i, cr, cc, o) => ({ input_tokens: i, cache_read_input_tokens: cr, cache_creation_input_tokens: cc, output_tokens: o });
const asst = (ts, id, uid, name, input, u) => ({
  type: 'assistant', timestamp: ts,
  message: { id, usage: u, content: [{ type: 'tool_use', id: uid, name, input }] },
});
const res = (uid, content) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: uid, content }] } });
const jsonl = (xs) => xs.map((x) => JSON.stringify(x)).join('\n');

const sample = jsonl([
  asst('2026-11-25T10:00:00Z', 'm1', 't1', 'mcp__sdlc__claim_story', { story_id: 'S1' }, usage(1, 100, 50, 10)),
  asst('2026-11-25T10:00:01Z', 'm1', 't1', 'mcp__sdlc__claim_story', { story_id: 'S1' }, usage(1, 100, 50, 10)), // mismo id: no duplica
  res('t1', 'x'.repeat(700)),
  asst('2026-11-25T10:00:02Z', 'm2', 't2', 'Bash', { command: 'ls' }, usage(1, 200, 0, 5)),
  res('t2', [{ type: 'text', text: 'ok' }]),
  asst('2026-11-25T10:00:03Z', 'm3', 't3', 'Bash', { command: 'pwd' }, usage(1, 300, 0, 5)),
  asst('2026-12-05T10:00:00Z', 'm4', 't4', 'Bash', { command: 'fuera de rango' }, usage(9, 9, 9, 9)),
]);

test('usage por llamada, deduplicando por message.id y respetando el rango', () => {
  const r = analyzeTranscript(sample, { from: '2026-11-23', to: '2026-12-01' });
  assert.equal(r.calls, 3);
  assert.deepEqual(r.total, { input: 3, cacheRead: 600, cacheCreate: 50, output: 20 });
  assert.equal(r.maxCtx, 301);
});

test('tamaño por tool y peso en contexto', () => {
  const r = analyzeTranscript(sample, { from: '2026-11-23', to: '2026-12-01' });
  const claim = r.tools['mcp__sdlc__claim_story'];
  assert.equal(claim.outChars, 700);
  // llamada 0 de 3: quedan 2 llamadas
  assert.equal(claim.weight, estTokens(700 + JSON.stringify({ story_id: 'S1' }).length) * 2);
  assert.equal(r.tools.Bash.outChars, 2);
});

test('atribuye las llamadas a la historia reclamada', () => {
  const r = analyzeTranscript(sample, { from: '2026-11-23', to: '2026-12-01' });
  assert.equal(r.perStory.S1.calls, 2);
  assert.equal(r.perStory['(sin historia)'].calls, 1); // la propia llamada del claim es previa a la historia
  assert.equal(r.perStory.S1.reread, 500);
});

test('separa sesión principal y subagentes', () => {
  const root = mkdtempSync(join(tmpdir(), 'tokusage-'));
  mkdirSync(join(root, 'proj', 'sess1', 'subagents'), { recursive: true });
  writeFileSync(join(root, 'proj', 'sess1.jsonl'), sample);
  writeFileSync(join(root, 'proj', 'sess1', 'subagents', 'agent-a.jsonl'), sample);
  const rows = collect({ root, from: '2026-11-23', to: '2026-12-01' });
  assert.equal(rows.filter((r) => r.kind === 'main').length, 1);
  assert.equal(rows.filter((r) => r.kind === 'subagent').length, 1);
  assert.equal(merge(rows).calls, 6);
});

test('el contexto medio combinado pondera sólo por las llamadas con usage', () => {
  const a = jsonl([asst('2026-11-25T10:00:00Z', 'a1', 'u1', 'Bash', {}, usage(0, 1000, 0, 1))]);
  const b = jsonl([
    asst('2026-11-25T10:00:00Z', 'b1', 'v1', 'Bash', {}, usage(0, 100, 0, 1)),
    asst('2026-11-25T10:00:01Z', 'b2', 'v2', 'Bash', {}, undefined),
    asst('2026-11-25T10:00:02Z', 'b3', 'v3', 'Bash', {}, undefined),
  ]);
  const range = { from: '2026-11-23', to: '2026-12-01' };
  const rows = [analyzeTranscript(a, range), analyzeTranscript(b, range)];
  assert.equal(rows[1].calls, 3);
  assert.equal(rows[1].usageCalls, 1);
  assert.equal(merge(rows).meanCtx, 550); // (1000 + 100) / 2, no (1000 + 100*3) / 4
});
