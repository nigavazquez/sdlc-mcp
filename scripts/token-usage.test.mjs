import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeTranscript, collect, merge, estTokens, report, storyOfLaunch, parseArgs } from './token-usage.mjs';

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

// Atribución por Agent/SendMessage (#236)
const SID = (n) => `default:sdlc-mcp:flow::${n}`;
const batch = jsonl([
  // un lote paralelo: dos Agent en la misma llamada (mismo message.id)
  asst('2026-12-01T10:00:00Z', 'a1', 'u1', 'Agent', { subagent_type: 'sdlc-story-dev', prompt: `story_id ${SID(10)}` }, usage(1, 1000, 0, 5)),
  asst('2026-12-01T10:00:01Z', 'a1', 'u2', 'Agent', { subagent_type: 'sdlc-story-dev', prompt: `story_id ${SID(11)}` }, usage(1, 1000, 0, 5)),
  res('u1', 'y'.repeat(350)),
  res('u2', 'y'.repeat(350)),
  asst('2026-12-01T10:01:00Z', 'a2', 'u3', 'SendMessage', { to: 'abc', summary: 'QA de #10', message: 'pasá #11 y #12' }, usage(1, 1500, 500, 5)),
  res('u3', 'ok'),
  asst('2026-12-01T10:02:00Z', 'a3', 'u4', 'Bash', { command: 'ls' }, usage(1, 2000, 0, 5)),
]);

test('storyOfLaunch: story_id, luego summary, luego #N; sin historia da null', () => {
  assert.equal(storyOfLaunch({ prompt: SID(7) }), '#7');
  assert.equal(storyOfLaunch({ summary: 'listo #3', message: '#9' }), '#3');
  assert.equal(storyOfLaunch({ message: 'sin números' }), null);
});

test('Agent/SendMessage se atribuyen a la historia que nombran', () => {
  const r = analyzeTranscript(batch);
  assert.equal(r.launchStories['#10'].calls, 2); // Agent + SendMessage (summary #10)
  assert.equal(r.launchStories['#11'].calls, 1);
  assert.equal(r.launchStories['#12'], undefined);
  assert.ok(r.launchStories['#10'].directTokens > 0);
});

test('lote paralelo: delta por historia completo, total con la llamada compartida una sola vez', () => {
  const r = analyzeTranscript(batch);
  // llamada 0 (ctx 1001) -> llamada 1 (ctx 2001): 1000; llamada 1 -> 2 (ctx 2001): 0
  assert.equal(r.launchStories['#11'].deltaCtx, 1000);
  assert.equal(r.launchStories['#10'].deltaCtx, 1000);
  assert.equal(r.launchTotal.deltaCtx, 1000);
  assert.equal(r.launchTotal.calls, 2); // llamadas a la API únicas (a1 y a2), no 3 Agent/SendMessage
});

test('sesión sin subagentes: sin atribución por Agent y claim_story sigue funcionando', () => {
  const r = analyzeTranscript(sample, { from: '2026-11-23', to: '2026-12-01' });
  assert.deepEqual(r.launchStories, {});
  assert.deepEqual(r.stories, ['S1']);
  assert.equal(r.perStory.S1.calls, 2); // desde la llamada siguiente al claim
});

test('el reporte sólo trae cifras e ids de historia, no contenido', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tu-'));
  mkdirSync(join(dir, 'proj'));
  writeFileSync(join(dir, 'proj', 'sess1.jsonl'), batch.replace('QA de #10', 'SECRETO-CONFIDENCIAL #10'));
  const text = report(collect({ root: dir }), {});
  assert.match(text, /#10 \| 2 \|/);
  assert.doesNotMatch(text, /SECRETO|prompt|story_id/);
});

test('el total por historia cuenta llamadas a la API únicas, no cada Agent/SendMessage', () => {
  const two = jsonl([
    // dos Agent de la misma historia en una sola llamada (mismo message.id): una llamada
    asst('2026-12-01T10:00:00Z', 'b1', 'v1', 'Agent', { prompt: `story_id ${SID(20)}` }, usage(1, 1000, 0, 5)),
    asst('2026-12-01T10:00:01Z', 'b1', 'v2', 'Agent', { prompt: `story_id ${SID(20)}` }, usage(1, 1000, 0, 5)),
    asst('2026-12-01T10:01:00Z', 'b2', 'v3', 'SendMessage', { message: `story_id ${SID(20)}` }, usage(1, 1500, 0, 5)),
  ]);
  const r = analyzeTranscript(two);
  assert.equal(r.launchStories['#20'].calls, 2);
  assert.equal(r.launchTotal.calls, 2);
  assert.match(report([{ kind: 'main', session: 's', proj: 'p', ...r }], {}), /llamadas a la API únicas/);
});

test('--only sin valor: error claro y exit distinto de 0, sin TypeError', () => {
  assert.match(parseArgs(['--only']).error, /--only necesita un valor/);
  assert.match(parseArgs(['--only', '--json']).error, /--only necesita un valor/);
  assert.deepEqual(parseArgs(['--only', 'a1,b2']).only, ['a1', 'b2']);
  const script = fileURLToPath(new URL('./token-usage.mjs', import.meta.url));
  const r = spawnSync(process.execPath, [script, '--only'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--only necesita un valor/);
  assert.doesNotMatch(r.stderr, /TypeError/);
});
