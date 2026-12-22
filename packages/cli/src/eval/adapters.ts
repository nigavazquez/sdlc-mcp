import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { baseEnv, pick } from './env.js';
import {
  InfraError,
  type AgentAdapter,
  type AgentEvent,
  type ParseOptions,
  type RunLimits,
} from './events.js';
import { parseClaudeStream } from './parse-claude.js';
import { parseOpencodeStream } from './parse-opencode.js';
import { killGroup } from './proc.js';

// Adaptadores de agente (ADR 0001, decisión 2): `claude-code` y `opencode`. Cada uno arma su
// comando, su config MCP y su entorno mínimo; el parser de su formato está aislado en parse-*.ts.

export const MCP_NAME = 'sdlc';
const PARSE_OPTS: ParseOptions = { mcpServer: MCP_NAME };

export interface RunInput {
  caseDir: string;
  prompt: string;
  model: string;
  // `--effort` de `claude -p`; el destino opencode lo ignora.
  effort?: string;
  limits: RunLimits;
  // El runner aborta para cortar por tiempo o por tope; el adaptador mata el proceso.
  signal?: AbortSignal;
}

export interface ProcessSpec {
  cmd: string;
  args: string[];
  env: Record<string, string>;
}

type Usage = Extract<AgentEvent, { kind: 'usage' }>;

interface Flavor {
  id: string;
  spec(input: RunInput, extraEnv: string[]): ProcessSpec;
  parse(text: string, opts: ParseOptions): AgentEvent[];
  // Uso informado a medida que llega el stream (para cortar antes de que termine). Es una fábrica:
  // cada corrida tiene su propio estado (por ejemplo, los mensajes ya contados).
  liveUsage?(): (line: string) => Usage | undefined;
  // El uso en vivo ya trae los tokens, pero el costo sólo llega en el cierre: se emite aparte.
  finalCostOnly?: boolean;
}

function makeAdapter(flavor: Flavor, mcpConfig: AgentAdapter['prepare'], extraEnv: string[]): AgentAdapter {
  return {
    id: flavor.id,
    prepare: mcpConfig,
    async *run(input: RunInput): AsyncGenerator<AgentEvent> {
      const spec = flavor.spec(input, extraEnv);
      const child = spawn(spec.cmd, spec.args, {
        cwd: input.caseDir,
        env: spec.env,
        detached: true, // grupo propio: al cortar se mata el agente y lo que haya lanzado
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let spawnError: Error | undefined;
      let stderr = '';
      child.stderr?.on('data', (b: Buffer) => {
        stderr = (stderr + b.toString()).slice(-400);
      });
      const closed = new Promise<number | null>((done) => {
        child.on('error', (e) => {
          spawnError = e;
          done(null);
        });
        child.on('close', (code) => done(code));
      });
      const onAbort = () => killGroup(child);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      if (input.signal?.aborted) onAbort();
      try {
        let text = '';
        let pending = '';
        let sawLive = false;
        const live = flavor.liveUsage?.();
        for await (const chunk of child.stdout!) {
          const s = String(chunk);
          text += s;
          pending += s;
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const line of lines) {
            const u = live?.(line);
            if (u) {
              sawLive = true;
              yield u;
            }
          }
        }
        // La última línea puede no terminar en salto de línea: se procesa igual.
        if (pending.trim() !== '') {
          const u = live?.(pending);
          if (u) {
            sawLive = true;
            yield u;
          }
        }
        killGroup(child); // lo que quede en segundo plano
        const code = await closed;
        if (input.signal?.aborted) return;
        if (spawnError) {
          throw new InfraError(`${flavor.id}: no se pudo lanzar ${spec.cmd}: ${spawnError.message}`);
        }
        if (text.trim() === '') {
          throw new InfraError(
            `${flavor.id}: sin salida (exit ${code ?? 'n/a'})${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
          );
        }
        for (const ev of flavor.parse(text, PARSE_OPTS)) {
          if (ev.kind === 'usage' && sawLive) {
            // Los tokens ya se emitieron a medida que llegaban.
            if (flavor.finalCostOnly && ev.cost_usd !== undefined) {
              yield { kind: 'usage', input_tokens: 0, output_tokens: 0, cost_usd: ev.cost_usd };
            }
            continue;
          }
          yield ev;
        }
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
        killGroup(child);
      }
    },
  };
}

// ---------- claude-code ----------

// API key o token de suscripción (`claude setup-token`): el agente usa el que reciba.
const CLAUDE_ENV = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];
// Herramientas permitidas en modo no interactivo: el MCP temporal y lo mínimo para trabajar en el
// directorio del caso. Lo que no está acá se deniega (no hay quien conteste un permiso).
const CLAUDE_TOOLS = [`mcp__${MCP_NAME}`, 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'];

export function claudeSpec(input: RunInput, extraEnv: string[] = []): ProcessSpec {
  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--strict-mcp-config',
    '--mcp-config',
    join(input.caseDir, '.mcp.json'),
    '--setting-sources',
    'project',
    '--allowedTools',
    CLAUDE_TOOLS.join(','),
    '--model',
    input.model,
  ];
  if (input.limits.max_budget_usd !== undefined) {
    args.push('--max-budget-usd', String(input.limits.max_budget_usd));
  }
  if (input.effort !== undefined) args.push('--effort', input.effort);
  args.push('--', input.prompt);
  return { cmd: 'claude', args, env: { ...baseEnv(), ...pick([...CLAUDE_ENV, ...extraEnv]) } };
}

// Las líneas `assistant` del stream-json traen `message.usage`; un mismo mensaje puede repetirse
// (una línea por bloque de contenido) con un uso que puede crecer: se guarda el último de cada
// `message.id` y se suma sólo la diferencia.
export function claudeLiveUsage(): (line: string) => Usage | undefined {
  const seen = new Map<string, { input: number; output: number }>();
  return (line) => {
    if (!line.includes('"assistant"')) return undefined;
    try {
      const o = JSON.parse(line) as {
        type?: string;
        message?: { id?: unknown; usage?: Record<string, unknown> };
      };
      if (o.type !== 'assistant') return undefined;
      const id = o.message?.id;
      const u = o.message?.usage;
      if (typeof id !== 'string' || !u) return undefined;
      const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
      const input = n(u.input_tokens) + n(u.cache_creation_input_tokens) + n(u.cache_read_input_tokens);
      const output = n(u.output_tokens);
      const prev = seen.get(id) ?? { input: 0, output: 0 };
      const dIn = Math.max(0, input - prev.input);
      const dOut = Math.max(0, output - prev.output);
      seen.set(id, { input: Math.max(input, prev.input), output: Math.max(output, prev.output) });
      if (dIn === 0 && dOut === 0) return undefined;
      return { kind: 'usage', input_tokens: dIn, output_tokens: dOut };
    } catch {
      return undefined;
    }
  };
}

export function claudeCodeAdapter(extraEnv: string[] = []): AgentAdapter {
  return makeAdapter(
    {
      id: 'claude-code',
      spec: claudeSpec,
      parse: parseClaudeStream,
      liveUsage: claudeLiveUsage,
      finalCostOnly: true,
    },
    async (caseDir, mcp) => {
      writeFileSync(
        join(caseDir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            [MCP_NAME]: { type: 'http', url: `${mcp.url}/mcp`, headers: { Authorization: `Bearer ${mcp.token}` } },
          },
        }),
        { mode: 0o600 },
      );
    },
    extraEnv,
  );
}

// ---------- opencode ----------

// Variable de API por proveedor (el prefijo de `provider/model`). `opencode/` (modelos gratuitos)
// no necesita ninguna.
const OPENCODE_PROVIDER_ENV: Record<string, string[]> = {
  anthropic: ['ANTHROPIC_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google: ['GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY'],
  xai: ['XAI_API_KEY'],
  openrouter: ['OPENROUTER_API_KEY'],
  opencode: ['OPENCODE_API_KEY'],
};

export function opencodeEnvNames(model: string, extraEnv: string[] = []): string[] {
  const provider = model.split('/')[0] ?? '';
  return [...(OPENCODE_PROVIDER_ENV[provider] ?? []), ...extraEnv];
}

export function opencodeSpec(input: RunInput, extraEnv: string[] = []): ProcessSpec {
  return {
    cmd: 'opencode',
    args: ['run', '--format', 'json', '-m', input.model, '--pure', '--', input.prompt],
    env: {
      ...baseEnv(),
      ...pick(opencodeEnvNames(input.model, extraEnv)),
      // La config del caso es la única: ni la global del usuario ni la del repo.
      OPENCODE_CONFIG: join(input.caseDir, 'opencode.json'),
      OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    },
  };
}

function opencodeLiveUsage(line: string): Usage | undefined {
  if (!line.includes('"step_finish"')) return undefined;
  try {
    const o = JSON.parse(line) as { type?: string; part?: { tokens?: Record<string, unknown>; cost?: unknown } };
    if (o.type !== 'step_finish') return undefined;
    const t = o.part?.tokens ?? {};
    const cache = (t.cache ?? {}) as Record<string, unknown>;
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    return {
      kind: 'usage',
      input_tokens: n(t.input) + n(cache.read) + n(cache.write),
      output_tokens: n(t.output) + n(t.reasoning),
      ...(typeof o.part?.cost === 'number' ? { cost_usd: o.part.cost } : {}),
    };
  } catch {
    return undefined;
  }
}

export function opencodeAdapter(extraEnv: string[] = []): AgentAdapter {
  return makeAdapter(
    { id: 'opencode', spec: opencodeSpec, parse: parseOpencodeStream, liveUsage: () => opencodeLiveUsage },
    async (caseDir, mcp) => {
      mkdirSync(caseDir, { recursive: true });
      writeFileSync(
        join(caseDir, 'opencode.json'),
        JSON.stringify({
          $schema: 'https://opencode.ai/config.json',
          mcp: {
            [MCP_NAME]: {
              type: 'remote',
              url: `${mcp.url}/mcp`,
              enabled: true,
              headers: { Authorization: `Bearer ${mcp.token}` },
            },
          },
          permission: { '*': 'allow' },
        }),
        { mode: 0o600 },
      );
    },
    extraEnv,
  );
}

export function createAdapter(agent: string, extraEnv: string[] = []): AgentAdapter | undefined {
  if (agent === 'claude-code') return claudeCodeAdapter(extraEnv);
  if (agent === 'opencode') return opencodeAdapter(extraEnv);
  return undefined;
}
