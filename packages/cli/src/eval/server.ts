import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { baseEnv } from './env.js';
import { killGroup } from './proc.js';

// Server en memoria para `sdlc eval` (RFC, API / Contracts, paso 2; Security): sin config ni base,
// escucha sólo en 127.0.0.1 y en un puerto libre, con un secreto de firma efímero por corrida y
// sin integraciones. El JWT se firma acá, igual que examples/lib/mint-token.mjs.

export const EVAL_WORKSPACE = 'eval';
export const EVAL_TENANT = 'default';
const ALL_ROLES = ['product-manager', 'tech-lead', 'pmo', 'developer', 'qa', 'reviewer'];

export function mintToken(opts: {
  secret: string;
  iss: string;
  sub?: string;
  tenant?: string;
  roles?: string[];
  workspaces?: string[];
  ttl?: number;
  now?: number;
}): string {
  const roles = opts.roles ?? ALL_ROLES;
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const iat = Math.floor((opts.now ?? Date.now()) / 1000);
  const head = b64({ alg: 'HS256', typ: 'JWT' });
  const body = b64({
    iss: opts.iss,
    aud: 'sdlc-mcp',
    sub: opts.sub ?? 'sdlc-eval',
    tenant_id: opts.tenant ?? EVAL_TENANT,
    roles,
    workspaces: Object.fromEntries((opts.workspaces ?? [EVAL_WORKSPACE]).map((w) => [w, roles])),
    iat,
    exp: iat + (opts.ttl ?? 3600),
  });
  const sig = createHmac('sha256', opts.secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

export interface MemoryServer {
  url: string; // http://127.0.0.1:PORT
  token: string;
  stop(): Promise<void>;
}

export async function startMemoryServer(opts: {
  cmd: string;
  cwd: string;
  timeoutMs?: number;
  // Corta la espera del arranque (Ctrl-C mientras levanta).
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<MemoryServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString('hex');
  const child = spawn(opts.cmd, {
    cwd: opts.cwd,
    shell: true,
    detached: true, // grupo propio: se mata el shell y el node que arrancó
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...baseEnv(),
      PORT: String(port),
      HOST: '127.0.0.1',
      PUBLIC_URL: url,
      OAUTH_SIGNING_SECRET: secret,
      TENANT_ID: EVAL_TENANT,
      LOG_LEVEL: 'warn',
    },
  });
  let stderr = '';
  child.stderr?.on('data', (b: Buffer) => {
    stderr = (stderr + b.toString()).slice(-600);
  });
  let exited = false;
  const exitP = new Promise<void>((r) => {
    child.on('exit', () => {
      exited = true;
      r();
    });
    child.on('error', () => {
      exited = true;
      r();
    });
  });

  const stop = async () => {
    if (!exited) killGroup(child, 'SIGTERM');
    const t = setTimeout(() => killGroup(child, 'SIGKILL'), 3000);
    await exitP;
    clearTimeout(t);
    killGroup(child, 'SIGKILL'); // lo que haya quedado en el grupo
  };

  const f = opts.fetchImpl ?? fetch;
  const deadline = Date.now() + (opts.timeoutMs ?? 30_000);
  for (;;) {
    if (opts.signal?.aborted) {
      await stop();
      throw new Error('arranque del server cancelado');
    }
    if (exited) {
      await stop();
      throw new Error(`el server en memoria terminó antes de estar listo: ${stderr.trim() || 'sin salida'}`);
    }
    try {
      const r = await f(`${url}/health`);
      if (r.ok) break;
    } catch {
      // todavía no escucha
    }
    if (Date.now() > deadline) {
      await stop();
      throw new Error(`el server en memoria no respondió /health en ${(opts.timeoutMs ?? 30_000) / 1000}s`);
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { url, token: mintToken({ secret, iss: url }), stop };
}

// Llamada de setup a una tool (superficie de debug `POST /mcp/tools/:name`).
export async function callTool(
  server: Pick<MemoryServer, 'url' | 'token'>,
  tool: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const r = await fetchImpl(`${server.url}/mcp/tools/${encodeURIComponent(tool)}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  });
  const body: unknown = await r.json().catch(() => undefined);
  const ok = typeof body === 'object' && body !== null && (body as { ok?: unknown }).ok === true;
  if (!r.ok || !ok) {
    throw new Error(`setup: ${tool} falló (${r.status}): ${JSON.stringify(body)?.slice(0, 300)}`);
  }
  return body;
}
