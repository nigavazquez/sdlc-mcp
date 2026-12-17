import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const SERVER_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Historia #660: el server stdio también loguea `flow.search` (a stderr), sin el texto buscado. */
describe('find_flows por stdio', () => {
  it('loguea flow.search en stderr, sólo con números', async () => {
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(([k, v]) => v !== undefined && k !== 'DATABASE_URL' && k !== 'TEST_DATABASE_URL'),
    ) as Record<string, string>;
    const transport = new StdioClientTransport({
      command: resolve(SERVER_DIR, 'node_modules/.bin/tsx'),
      args: ['src/mcp-stdio.ts'],
      cwd: SERVER_DIR,
      env: { ...env, SDLC_WORKSPACES: 'local', SDLC_USER_ROLES: 'developer' },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (c: Buffer) => (stderr += c.toString()));
    const client = new Client({ name: 'test', version: '0' });
    try {
      await client.connect(transport);
      const res = await client.callTool({ name: 'find_flows', arguments: { query: 'texto-secreto-buscado' } });
      expect(res.isError).toBeFalsy();
      await new Promise((r) => setTimeout(r, 200));
    } finally {
      await client.close();
    }
    const line = stderr.split('\n').find((l) => l.includes('"evt":"flow.search"'));
    expect(line).toBeDefined();
    expect(JSON.parse(line!)).toMatchObject({ evt: 'flow.search', results: 0, has_more: false, workspaces_count: 1, duration_ms: expect.any(Number) });
    expect(stderr.split('\n').filter((l) => l.includes('flow.search')).join('\n')).not.toContain('texto-secreto-buscado');
  }, 60_000);
});
