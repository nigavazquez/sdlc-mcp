import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeServerCredential } from '../src/credentials.js';
import { parseEvalCase } from '../src/eval/case.js';
import { runEvalNew } from '../src/eval/new.js';

// Historia #426 (RFC playbook-metricas-evals-puertas): `sdlc eval new --from-flow`.
// Se corre contra un server HTTP falso que contesta `get_flow_state` por la debug surface.

const NOTE = {
  type: 'change_note.submitted',
  payload: { repro: { kind: 'repro', value: 'pnpm test -- bug.test.ts' }, repro_files: ['test/bug.test.ts'] },
};
const NO_REPRO = { type: 'change_note.submitted', payload: { repro: { kind: 'no_repro', value: 'intermitente' } } };
const QA_FAILED = {
  type: 'qa.results.submitted',
  payload: {
    story_id: 'demo:f::7',
    verdict: 'blocked',
    results: [
      { case_id: 'AC-1', status: 'passed' },
      { case_id: 'AC-2', status: 'failed', notes: 'el total sale\nen negativo' },
    ],
  },
};
const FLOWS: Record<string, unknown[]> = {
  'demo:f:fix': [NOTE],
  'demo:f:qa': [QA_FAILED],
  'demo:f:norepro': [NO_REPRO],
  'demo:f:vacio': [],
};

let srv: Server;
let serverUrl: string;
const requests: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  srv = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = JSON.parse(data || '{}') as { flow_id?: string };
      requests.push(body);
      const events = FLOWS[body.flow_id ?? ''];
      res.setHeader('content-type', 'application/json');
      if (req.url !== '/mcp/tools/get_flow_state' || !events) {
        res.statusCode = 200;
        return res.end(JSON.stringify({ ok: false, error: 'Flow not found or access denied' }));
      }
      res.end(JSON.stringify({ ok: true, data: { recent_events: events } }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
});
afterAll(() => srv.close());

let repo: string;
let env: Record<string, string>;

beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-evnew-')));
  repo = join(base, 'repo');
  env = { XDG_CONFIG_HOME: join(base, 'xdg') };
  mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(
    join(repo, '.claude', 'sdlc', 'config.json'),
    JSON.stringify({ version: 1, server_url: serverUrl, workspace: 'demo', default_branch: 'main' }),
  );
  writeServerCredential(
    serverUrl,
    {
      client_id: 'c',
      token_endpoint: `${serverUrl}/oauth/token`,
      access_token: 'at',
      refresh_token: 'rt',
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    },
    env,
  );
  requests.length = 0;
});

const run = (flowId: string, storyId?: string) =>
  runEvalNew({ cwd: repo, flowId, ...(storyId ? { storyId } : {}), log: () => {}, env });

describe('sdlc eval new --from-flow', () => {
  it('flow fix con nota de cambio: YAML válido con el repro como command y covers vacío', async () => {
    const file = await run('demo:f:fix');
    expect(requests[0]).toMatchObject({ flow_id: 'demo:f:fix', event_types: expect.any(Array) });
    const text = readFileSync(file, 'utf8');
    const c = parseEvalCase(text, file);
    expect(c.covers).toEqual([]);
    expect(c.checks[0]).toEqual({ command: { run: 'pnpm test -- bug.test.ts', exit: 0, timeout_s: 120 } });
    // repro_files, si el evento lo trae, sale como file_exists
    expect(c.checks[1]).toEqual({ file_exists: 'test/bug.test.ts' });
  });

  it('con --story: un check por caso fallido, con su descripción como comentario', async () => {
    const file = await run('demo:f:qa', 'demo:f::7');
    const text = readFileSync(file, 'utf8');
    const c = parseEvalCase(text, file);
    expect(c.checks).toHaveLength(1);
    expect(text).toContain('# QA fallido, caso AC-2: el total sale en negativo');
    expect(text).not.toContain('AC-1');
  });

  it('sin nota de cambio ni QA fallido: error que dice qué falta y no escribe archivos', async () => {
    await expect(run('demo:f:vacio')).rejects.toThrow(/nota de cambio/);
    await expect(run('demo:f:norepro')).rejects.toThrow(/no_repro/);
    await expect(run('demo:f:qa', 'demo:f::99')).rejects.toThrow(/QA fallido/);
    expect(existsSync(join(repo, 'evals'))).toBe(false);
  });

  it('sin acceso al flow: error y no escribe archivos', async () => {
    await expect(run('demo:otro:flow')).rejects.toThrow(/acceso/);
    expect(existsSync(join(repo, 'evals'))).toBe(false);
  });

  it('no pisa un archivo existente', async () => {
    await run('demo:f:fix');
    await expect(run('demo:f:fix')).rejects.toThrow(/ya existe/);
  });
});
