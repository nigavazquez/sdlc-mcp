import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { renderReport, repoFilter, runGateReport, type RefReportRow } from '../src/gate/report.js';
import { writeServerCredential } from '../src/credentials.js';
import { CONFIG_PATH } from '../src/gate/config.js';

// Historia gate-observe-a-enforce: `sdlc gate report` (RFC, Cambio 8).

const SERVER = 'http://localhost:9999';
const ROWS: RefReportRow[] = [
  { repo: 'github.com/acme/app', reason: '', mode: 'observe', allowed: 5, would_deny: 0, denied: 0 },
  { repo: 'github.com/acme/app', reason: 'default_branch', mode: 'observe', allowed: 0, would_deny: 2, denied: 0 },
  { repo: 'github.com/acme/app', reason: 'no_new_work', mode: 'enforce', allowed: 11, would_deny: 0, denied: 0 },
];
let base: string;
let repo: string;
let env: Record<string, string>;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-report-')));
  repo = join(base, 'repo');
  mkdirSync(dirname(join(repo, CONFIG_PATH)), { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  writeFileSync(
    join(repo, CONFIG_PATH),
    JSON.stringify({ version: 1, server_url: SERVER, workspace: 'demo', default_branch: 'main', exclude: [] }),
  );
  env = { XDG_CONFIG_HOME: join(base, 'xdg'), HOME: base };
  writeServerCredential(
    SERVER,
    {
      client_id: 'c',
      token_endpoint: `${SERVER}/token`,
      access_token: 'tok',
      refresh_token: 'r',
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    },
    env,
  );
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function run(args: string[], payload: unknown = { ok: true, data: { ref_report: ROWS } }, status = 200) {
  const lines: string[] = [];
  const urls: string[] = [];
  const doFetch = (async (u: URL, init: RequestInit) => {
    urls.push(`${u.pathname}${u.search}|${(init.headers as Record<string, string>).authorization}`);
    return new Response(JSON.stringify(payload), { status });
  }) as unknown as typeof fetch;
  return runGateReport({ cwd: repo, args, log: (l) => lines.push(l), env, doFetch, now: () => new Date('2026-12-15T12:00:00Z') }).then((code) => ({
    code,
    lines,
    urls,
  }));
}

describe('sdlc gate report', () => {
  it('pide el summary con since (14d por default) y repo, y imprime la tabla', async () => {
    const r = await run(['--repo', 'acme/app']);
    expect(r.code).toBe(0);
    expect(r.urls[0]).toBe(
      '/gate/v1/workspaces/demo/summary?since=2026-12-01T12%3A00%3A00.000Z&repo=github.com%2Facme%2Fapp|Bearer tok',
    );
    expect(r.lines[0]).toMatch(/^repo\s+motivo\s+modo\s+permitidas\s+se habrian negado\s+negadas$/);
    expect(r.lines).toHaveLength(4);
    expect(r.lines[2]).toContain('default_branch');
    expect(r.lines[3]).toContain('no_new_work');
  });

  it('--json imprime las mismas filas', async () => {
    const r = await run(['--since', '7d', '--json']);
    expect(r.urls[0]).toContain('since=2026-12-08T12%3A00%3A00.000Z');
    expect(JSON.parse(r.lines.join('\n'))).toEqual(ROWS);
  });

  it('since inválido sale 2; server sin ref_report o con error sale 1', async () => {
    expect((await run(['--since', 'ayer'])).code).toBe(2);
    expect((await run(['--repo', '--json'])).code).toBe(2);
    expect((await run(['--foo'])).code).toBe(2);
    expect((await run(['--since'])).code).toBe(2);
    expect((await run([], { ok: true, data: {} })).code).toBe(1);
    expect((await run([], { ok: false, error: 'nope' }, 403)).code).toBe(1);
  });

  it('sin filas lo dice; repoFilter completa owner/name', () => {
    expect(renderReport([])).toEqual(['Sin eventos de refs en el período.']);
    expect(repoFilter('acme/app')).toBe('github.com/acme/app');
    expect(repoFilter('git.example.org/acme/app')).toBe('git.example.org/acme/app');
    expect(repoFilter('https://github.com/acme/app.git')).toBe('github.com/acme/app');
    expect(repoFilter('git@github.com:acme/app.git')).toBe('github.com/acme/app');
  });
});
