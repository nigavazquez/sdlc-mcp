import { InfraError, type AgentEvent, type ParseOptions } from './events.js';

// Parser de `claude -p --output-format stream-json --verbose` (Claude Code 2.1.x).
// Una línea JSON por mensaje: `assistant` (tool_use), `user` (tool_result) y `result` al final.
// Sin línea `result` el stream está truncado.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

// Las tools MCP llegan como `mcp__<server>__<tool>`.
function toolName(raw: string, opts: ParseOptions): string {
  const m = /^mcp__(.+?)__(.+)$/.exec(raw);
  if (!m) return raw;
  return opts.mcpServer === undefined || m[1] === opts.mcpServer ? m[2]! : raw;
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (isObj(b) && typeof b.text === 'string' ? b.text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

export function parseClaudeStream(text: string, opts: ParseOptions = {}): AgentEvent[] {
  const events: AgentEvent[] = [];
  const names = new Map<string, string>(); // tool_use id -> tool
  let result: Json | undefined;
  let recognized = 0;

  const lines = text.split('\n').filter((l) => l.trim() !== '');
  for (const [i, line] of lines.entries()) {
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      throw new InfraError(
        `claude-code: la línea ${i + 1} no es JSON (stream truncado o con otro formato)`,
      );
    }
    if (!isObj(o) || typeof o.type !== 'string') {
      throw new InfraError(`claude-code: la línea ${i + 1} no tiene el campo "type"`);
    }
    if (o.type === 'assistant' || o.type === 'user') {
      const content = isObj(o.message) ? o.message.content : undefined;
      if (!Array.isArray(content)) {
        throw new InfraError(`claude-code: la línea ${i + 1} (${o.type}) no trae message.content`);
      }
      recognized++;
      for (const b of content) {
        if (!isObj(b)) continue;
        if (b.type === 'tool_use' && typeof b.name === 'string') {
          const tool = toolName(b.name, opts);
          if (typeof b.id === 'string') names.set(b.id, tool);
          events.push({ kind: 'tool_use', tool, input: b.input ?? {} });
        } else if (b.type === 'tool_result') {
          const id = typeof b.tool_use_id === 'string' ? b.tool_use_id : '';
          events.push({
            kind: 'tool_result',
            tool: names.get(id) ?? 'unknown',
            is_error: b.is_error === true,
            text: resultText(b.content),
          });
        }
      }
    } else if (o.type === 'result') {
      recognized++;
      result = o;
    } else if (o.type === 'system' || o.type === 'rate_limit_event') {
      recognized++;
    }
    // Otros tipos se ignoran: Claude Code agrega eventos entre versiones.
  }

  if (recognized === 0) {
    throw new InfraError('claude-code: el stream no tiene ningún evento conocido');
  }
  if (!result) throw new InfraError('claude-code: el stream termina sin línea "result" (truncado)');

  const usage = isObj(result.usage) ? result.usage : {};
  const input =
    num(usage.input_tokens) +
    num(usage.cache_creation_input_tokens) +
    num(usage.cache_read_input_tokens);
  events.push({
    kind: 'usage',
    input_tokens: input,
    output_tokens: num(usage.output_tokens),
    ...(typeof result.total_cost_usd === 'number' ? { cost_usd: result.total_cost_usd } : {}),
  });

  const subtype = typeof result.subtype === 'string' ? result.subtype : '';
  if (subtype === 'success' && result.is_error !== true) {
    events.push({ kind: 'end', reason: 'done' });
  } else if (subtype === 'error_max_budget_usd' || subtype === 'error_max_turns') {
    events.push({ kind: 'end', reason: 'limit', detail: subtype });
  } else {
    events.push({
      kind: 'end',
      reason: 'error',
      detail: typeof result.result === 'string' && result.result !== '' ? result.result : subtype,
    });
  }
  return events;
}
