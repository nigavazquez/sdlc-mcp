#!/usr/bin/env node
// Medición de uso de tokens en transcripts de Claude Code.
// Sin dependencias, sin red; sólo lee ~/.claude/projects y escribe a stdout.
// Uso: node scripts/token-usage.mjs --from 2026-11-23 --to 2026-12-01 [--project nigav-sass] [--json] [--sessions] [--root DIR]
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

export const CHARS_PER_TOKEN = 3.5;
export const estTokens = (chars) => Math.round(chars / CHARS_PER_TOKEN);

export function parseArgs(argv) {
  const a = { from: null, to: null, project: null, only: null, json: false, sessions: false, root: join(homedir(), '.claude', 'projects') };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--from') a.from = argv[++i];
    else if (k === '--to') a.to = argv[++i];
    else if (k === '--project') a.project = argv[++i];
    else if (k === '--only') {
      const v = argv[++i];
      const ids = typeof v === 'string' && !v.startsWith('--') ? v.split(',').map((x) => x.trim()).filter(Boolean) : [];
      if (!ids.length) a.error = '--only necesita un valor: ids de sesión (o prefijos) separados por coma, por ejemplo --only 53404e27,06448fb6';
      else a.only = ids;
      if (typeof v === 'string' && v.startsWith('--')) i--;
    }
    else if (k === '--root') a.root = argv[++i];
    else if (k === '--json') a.json = true;
    else if (k === '--sessions') a.sessions = true;
    else if (k === '--help' || k === '-h') a.help = true;
  }
  return a;
}

const size = (v) => (v == null ? 0 : typeof v === 'string' ? v.length : JSON.stringify(v).length);
const resultSize = (c) =>
  typeof c === 'string'
    ? c.length
    : Array.isArray(c)
      ? c.reduce((s, b) => s + (b.type === 'text' ? size(b.text) : b.type === 'image' ? 0 : size(b)), 0)
      : size(c);

// Historia nombrada por un Agent/SendMessage: el story_id (`::N`) o, si no, el primer `#N`
// del summary/description y después del resto del input. Devuelve `#N` o null.
export function storyOfLaunch(input) {
  if (!input || typeof input !== 'object') return null;
  const whole = JSON.stringify(input);
  const sid = whole.match(/::(\d+)\b/);
  if (sid) return `#${sid[1]}`;
  for (const t of [input.summary, input.description, input.prompt, input.message, input.content, whole]) {
    const m = typeof t === 'string' ? t.match(/#(\d+)\b/) : null;
    if (m) return `#${m[1]}`;
  }
  return null;
}

// Analiza un transcript (texto jsonl): llamadas (una por message.id), tools y historias.
export function analyzeTranscript(text, range = {}) {
  const byId = new Map();
  const calls = [];
  const toolUses = new Map();
  const results = [];
  const stories = [];
  const launches = [];
  let curStory = null;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type === 'assistant' && o.message) {
      const day = (o.timestamp || '').slice(0, 10);
      if ((range.from && day < range.from) || (range.to && day > range.to)) continue;
      const m = o.message;
      let call = m.id ? byId.get(m.id) : null;
      if (!call) {
        call = { idx: calls.length, usage: null, story: curStory };
        calls.push(call);
        if (m.id) byId.set(m.id, call);
      }
      if (m.usage) call.usage = m.usage; // el último registro del mismo id es el final
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type !== 'tool_use') continue;
        if (b.name === 'mcp__sdlc__claim_story' && b.input?.story_id) {
          curStory = b.input.story_id;
          if (!stories.includes(curStory)) stories.push(curStory);
        }
        const tu = { name: b.name, inChars: size(b.input), callIdx: call.idx };
        if (b.name === 'Agent' || b.name === 'SendMessage') {
          const story = storyOfLaunch(b.input);
          if (story) launches.push((tu.launch = { story, callIdx: call.idx, chars: tu.inChars }));
        }
        toolUses.set(b.id, tu);
      }
    } else if (o.type === 'user' && Array.isArray(o.message?.content)) {
      for (const b of o.message.content) {
        if (b.type !== 'tool_result') continue;
        const tu = toolUses.get(b.tool_use_id);
        if (tu?.launch) tu.launch.chars += resultSize(b.content);
        if (tu) results.push({ name: tu.name, inChars: tu.inChars, outChars: resultSize(b.content), callIdx: tu.callIdx });
      }
    }
  }
  const withUsage = calls.filter((c) => c.usage);
  const n = calls.length;
  const u = (c, k) => c.usage?.[k] || 0;
  const ctx = (c) => u(c, 'input_tokens') + u(c, 'cache_read_input_tokens') + u(c, 'cache_creation_input_tokens');
  const total = { input: 0, cacheRead: 0, cacheCreate: 0, output: 0 };
  let maxCtx = 0;
  const perStory = {};
  for (const c of withUsage) {
    total.input += u(c, 'input_tokens');
    total.cacheRead += u(c, 'cache_read_input_tokens');
    total.cacheCreate += u(c, 'cache_creation_input_tokens');
    total.output += u(c, 'output_tokens');
    maxCtx = Math.max(maxCtx, ctx(c));
    const s = c.story || '(sin historia)';
    const p = (perStory[s] ||= { calls: 0, reread: 0, output: 0 });
    p.calls++;
    p.reread += u(c, 'cache_read_input_tokens');
    p.output += u(c, 'output_tokens');
  }
  const tools = {};
  for (const r of results) {
    const t = (tools[r.name] ||= { calls: 0, inChars: 0, outChars: 0, maxOutChars: 0, weight: 0 });
    t.calls++;
    t.inChars += r.inChars;
    t.outChars += r.outChars;
    t.maxOutChars = Math.max(t.maxOutChars, r.outChars);
    // peso en contexto: tamaño × llamadas que quedan en la sesión (sobreestima: ignora compactaciones)
    t.weight += estTokens(r.outChars + r.inChars) * Math.max(0, n - 1 - r.callIdx);
  }
  const meanCtx = withUsage.length ? Math.round(withUsage.reduce((s, c) => s + ctx(c), 0) / withUsage.length) : 0;
  // Atribución por Agent/SendMessage: llamadas, tokens directos y delta de contexto contra la llamada siguiente.
  // La llamada compartida por un lote paralelo se cuenta una vez en el total.
  const launchStories = {};
  const sharedCalls = new Set();
  const delta = (idx) => (calls[idx]?.usage && calls[idx + 1]?.usage ? ctx(calls[idx + 1]) - ctx(calls[idx]) : 0);
  const seen = {};
  for (const l of launches) {
    const x = (launchStories[l.story] ||= { calls: 0, directTokens: 0, deltaCtx: 0 });
    const k = (seen[l.story] ||= new Set());
    x.directTokens += estTokens(l.chars);
    if (!k.has(l.callIdx)) {
      k.add(l.callIdx);
      x.calls++; // llamadas a la API únicas: varios Agent/SendMessage en una misma llamada cuentan una vez
      x.deltaCtx += delta(l.callIdx);
    }
    sharedCalls.add(l.callIdx);
  }
  const launchTotal = {
    calls: sharedCalls.size,
    directTokens: launches.reduce((a, l) => a + estTokens(l.chars), 0),
    deltaCtx: [...sharedCalls].reduce((a, i) => a + delta(i), 0),
  };
  return { calls: n, usageCalls: withUsage.length, total, meanCtx, maxCtx, tools, perStory, stories, launchStories, launchTotal };
}

function walk(root, project) {
  const out = [];
  if (!existsSync(root)) return out;
  for (const proj of readdirSync(root)) {
    if (project && !proj.includes(project)) continue;
    const dir = join(root, proj);
    let ents;
    try {
      if (!statSync(dir).isDirectory()) continue;
      ents = readdirSync(dir);
    } catch {
      continue;
    }
    for (const e of ents) {
      if (e.endsWith('.jsonl')) out.push({ proj, session: basename(e, '.jsonl'), kind: 'main', file: join(dir, e) });
      else {
        const sub = join(dir, e, 'subagents');
        if (existsSync(sub)) for (const s of readdirSync(sub)) if (s.endsWith('.jsonl')) out.push({ proj, session: e, kind: 'subagent', file: join(sub, s) });
      }
    }
  }
  return out;
}

export function collect(args) {
  const rows = [];
  for (const f of walk(args.root, args.project)) {
    if (args.only && !args.only.some((p) => f.session.startsWith(p))) continue;
    const r = analyzeTranscript(readFileSync(f.file, 'utf8'), args);
    if (r.calls) rows.push({ ...f, ...r });
  }
  return rows;
}

export function merge(rows) {
  const a = { sessions: rows.length, calls: 0, input: 0, cacheRead: 0, cacheCreate: 0, output: 0, ctxSum: 0, usageCalls: 0, tools: {} };
  for (const r of rows) {
    a.calls += r.calls;
    a.input += r.total.input;
    a.cacheRead += r.total.cacheRead;
    a.cacheCreate += r.total.cacheCreate;
    a.output += r.total.output;
    a.ctxSum += r.meanCtx * r.usageCalls;
    a.usageCalls += r.usageCalls;
    for (const [k, t] of Object.entries(r.tools)) {
      const x = (a.tools[k] ||= { calls: 0, inChars: 0, outChars: 0, maxOutChars: 0, weight: 0 });
      x.calls += t.calls;
      x.inChars += t.inChars;
      x.outChars += t.outChars;
      x.weight += t.weight;
      x.maxOutChars = Math.max(x.maxOutChars, t.maxOutChars);
    }
  }
  a.meanCtx = a.usageCalls ? Math.round(a.ctxSum / a.usageCalls) : 0;
  return a;
}

const fmt = (n) => n.toLocaleString('es-AR');

function printGroup(title, rows, args) {
  const a = merge(rows);
  const lines = [
    `## ${title}`,
    `sesiones: ${a.sessions} | llamadas: ${fmt(a.calls)} | contexto medio por llamada: ${fmt(a.meanCtx)}`,
    `usage: input ${fmt(a.input)} | cache read ${fmt(a.cacheRead)} | cache creation ${fmt(a.cacheCreate)} | output ${fmt(a.output)}`,
  ];
  const tools = Object.entries(a.tools).sort((x, y) => y[1].weight - x[1].weight);
  const totalW = tools.reduce((s, [, t]) => s + t.weight, 0) || 1;
  lines.push('tool | llamadas | in tok | out tok | out medio (car) | out max (car) | peso ctx %');
  for (const [k, t] of tools.slice(0, 15))
    lines.push(
      `${k} | ${t.calls} | ${fmt(estTokens(t.inChars))} | ${fmt(estTokens(t.outChars))} | ${fmt(Math.round(t.outChars / t.calls))} | ${fmt(t.maxOutChars)} | ${((100 * t.weight) / totalW).toFixed(1)}`,
    );
  if (args.sessions) {
    lines.push('sesión | llamadas | ctx medio | ctx máx | input | cache read | cache creation | output');
    for (const r of [...rows].sort((x, y) => y.total.cacheRead - x.total.cacheRead))
      lines.push(
        `${r.session.slice(0, 8)}${r.kind === 'subagent' ? '(sub)' : ''} | ${r.calls} | ${fmt(r.meanCtx)} | ${fmt(r.maxCtx)} | ${fmt(r.total.input)} | ${fmt(r.total.cacheRead)} | ${fmt(r.total.cacheCreate)} | ${fmt(r.total.output)}`,
      );
  }
  return lines.join('\n');
}

export function report(rows, args) {
  const main = rows.filter((r) => r.kind === 'main');
  const sub = rows.filter((r) => r.kind === 'subagent');
  const out = [
    `# Uso de tokens ${args.from || '*'}..${args.to || '*'} (tokens ≈ caracteres/${CHARS_PER_TOKEN})`,
    printGroup('Sesiones principales', main, args),
    printGroup('Subagentes', sub, args),
  ];
  const per = {};
  for (const r of main)
    for (const [s, p] of Object.entries(r.perStory)) {
      if (s === '(sin historia)') continue;
      const x = (per[s] ||= { calls: 0, reread: 0, output: 0 });
      x.calls += p.calls;
      x.reread += p.reread;
      x.output += p.output;
    }
  const ps = Object.values(per).sort((x, y) => x.reread - y.reread);
  if (ps.length) {
    const sum = ps.reduce((s, p) => s + p.reread, 0);
    out.push(
      `## Releído por historia (sesión principal, entre claim_story)\nhistorias: ${ps.length} | media: ${fmt(Math.round(sum / ps.length))} | mediana: ${fmt(ps[Math.floor(ps.length / 2)].reread)} | máx: ${fmt(ps.at(-1).reread)}`,
    );
  }
  const ls = {};
  let lt = { calls: 0, directTokens: 0, deltaCtx: 0 };
  for (const r of main) {
    for (const [id, p] of Object.entries(r.launchStories || {})) {
      const x = (ls[id] ||= { calls: 0, directTokens: 0, deltaCtx: 0 });
      x.calls += p.calls;
      x.directTokens += p.directTokens;
      x.deltaCtx += p.deltaCtx;
    }
    if (r.launchTotal) for (const k of Object.keys(lt)) lt[k] += r.launchTotal[k];
  }
  const ids = Object.keys(ls).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  if (ids.length) {
    const lines = ['## Agent/SendMessage por historia (sesión principal)', 'historia | llamadas a la API únicas | directo (tok) | delta de contexto (tok)'];
    for (const id of ids) lines.push(`${id} | ${ls[id].calls} | ${fmt(ls[id].directTokens)} | ${fmt(ls[id].deltaCtx)}`);
    lines.push(`total (llamadas únicas, la compartida una vez) | ${lt.calls} | ${fmt(lt.directTokens)} | ${fmt(lt.deltaCtx)} | por historia: ${fmt(Math.round(lt.deltaCtx / ids.length))}`);
    out.push(lines.join('\n'));
  }
  return out.join('\n\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`Error: ${args.error}`);
    process.exit(2);
  }
  if (args.help) {
    console.log('node scripts/token-usage.mjs --from AAAA-MM-DD --to AAAA-MM-DD [--project texto] [--sessions] [--only id1,id2] [--json] [--root dir]');
    process.exit(0);
  }
  const rows = collect(args);
  if (args.json) console.log(JSON.stringify(rows.map(({ file, proj, ...r }) => r), null, 1));
  else console.log(report(rows, args));
}
