import { InfraError, type AgentEvent, type ParseOptions } from './events.js';

// Parser de `opencode run --format json` (opencode 1.19.x). Una línea JSON por evento:
// `step_start`, `tool_use` (ya completado, con input y output), `text`, `step_finish` (tokens,
// costo y razón) y `error`. Sin un `step_finish` final con razón distinta de `tool-calls`,
// el stream está truncado.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const KNOWN = new Set(['step_start', 'step_finish', 'tool_use', 'text', 'reasoning', 'error']);

// opencode expone las tools MCP como `<server>_<tool>`.
function toolName(raw: string, opts: ParseOptions): string {
  const prefix = opts.mcpServer === undefined ? undefined : `${opts.mcpServer}_`;
  return prefix !== undefined && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
}

function errorText(e: unknown): string {
  if (typeof e === 'string') return e;
  if (isObj(e)) {
    const d = isObj(e.data) ? e.data : {};
    if (typeof d.message === 'string') return d.message;
    if (typeof e.message === 'string') return e.message;
    if (typeof e.name === 'string') return e.name;
  }
  return 'error desconocido';
}

export function parseOpencodeStream(text: string, opts: ParseOptions = {}): AgentEvent[] {
  const events: AgentEvent[] = [];
  let input = 0;
  let output = 0;
  let cost: number | undefined;
  let lastReason: string | undefined;
  let errored: string | undefined;
  let recognized = 0;

  const lines = text.split('\n').filter((l) => l.trim() !== '');
  for (const [i, line] of lines.entries()) {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      throw new InfraError(
        `opencode: la línea ${i + 1} no es JSON (stream truncado o con otro formato)`,
      );
    }
    if (!isObj(o) || typeof o.type !== 'string') {
      throw new InfraError(`opencode: la línea ${i + 1} no tiene el campo "type"`);
    }
    if (KNOWN.has(o.type)) recognized++;
    const part = isObj(o.part) ? o.part : {};
    if (o.type === 'tool_use') {
      const state = isObj(part.state) ? part.state : undefined;
      if (typeof part.tool !== 'string' || !state) {
        throw new InfraError(
          `opencode: la línea ${i + 1} (tool_use) no trae part.tool ni part.state`,
        );
      }
      const tool = toolName(part.tool, opts);
      events.push({ kind: 'tool_use', tool, input: state.input ?? {} });
      if (state.status === 'completed') {
        events.push({
          kind: 'tool_result',
          tool,
          is_error: false,
          text: typeof state.output === 'string' ? state.output : '',
        });
      } else if (state.status === 'error') {
        events.push({ kind: 'tool_result', tool, is_error: true, text: errorText(state.error) });
      }
      // pending/running: sin resultado; si el stream termina así, el caso queda sin tool_result.
    } else if (o.type === 'step_finish') {
      const tokens = isObj(part.tokens) ? part.tokens : {};
      const cache = isObj(tokens.cache) ? tokens.cache : {};
      input += num(tokens.input) + num(cache.read) + num(cache.write);
      output += num(tokens.output) + num(tokens.reasoning);
      if (typeof part.cost === 'number') cost = (cost ?? 0) + part.cost;
      if (typeof part.reason === 'string') lastReason = part.reason;
    } else if (o.type === 'error') {
      errored = errorText(o.error);
    }
  }

  if (recognized === 0) throw new InfraError('opencode: el stream no tiene ningún evento conocido');
  if (errored === undefined && (lastReason === undefined || lastReason === 'tool-calls')) {
    throw new InfraError('opencode: el stream termina sin un step_finish final (truncado)');
  }

  events.push({
    kind: 'usage',
    input_tokens: input,
    output_tokens: output,
    ...(cost !== undefined ? { cost_usd: cost } : {}),
  });
  if (errored !== undefined) events.push({ kind: 'end', reason: 'error', detail: errored });
  else if (lastReason === 'stop') events.push({ kind: 'end', reason: 'done' });
  else events.push({ kind: 'end', reason: 'limit', detail: lastReason ?? 'desconocido' });
  return events;
}
