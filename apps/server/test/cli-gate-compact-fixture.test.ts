import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCAL_CATALOG_ROOT, serializeResponse, shapeResponse } from '../src/mcp/shape/index.js';

/**
 * Historia #113: el fixture compacto de `claim_story` con el que el CLI prueba su hook
 * PostToolUse (`packages/cli/test/fixtures/post-tool-use-claim-story-compact.json`) tiene
 * que ser lo que este server manda. Si el contrato compacto cambia, este test avisa que
 * el fixture del gate quedó viejo, en vez de que el gate pase sus tests contra un shape
 * que ya no existe.
 */

const FIXTURE = resolve(__dirname, '../../../packages/cli/test/fixtures/post-tool-use-claim-story-compact.json');

describe('fixture compacto de claim_story del gate del CLI (#113)', () => {
  it('es la proyección compacta de una respuesta completa de claim_story', () => {
    const event = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
      tool_response: Array<{ type: string; text: string }>;
    };
    const text = event.tool_response[0]!.text;
    const compact = JSON.parse(text) as { data: Record<string, unknown>; next_actions: string[] };
    const { story_id, status, ...rest } = compact.data;

    const full = {
      ok: true,
      data: {
        story: { story_id, status, title: 'S', acceptance_criteria: ['a'], flow_id: 't1:demo:x' },
        rfc_ref: null,
        epic_external_id: null,
        architecture_mode: 'reuse',
        codebase_status: 'existing',
        component: 'app',
        ...rest,
      },
      next_actions: compact.next_actions,
    };
    const { response, mode } = shapeResponse('claim_story', full);
    expect(mode).toBe('compact');
    // Mismo JSON, con el mismo serializador del transporte (sin indentar).
    expect(serializeResponse(response)).toBe(text);
  });

  it('sus refs tienen el shape de catalog-refs: {id, version, summary} y base_path una vez (#112)', () => {
    const event = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
      tool_response: Array<{ type: string; text: string }>;
    };
    const data = (JSON.parse(event.tool_response[0]!.text) as { data: { skills: Array<Record<string, unknown>>; base_path?: string } }).data;
    const refs = data.skills.filter((s) => !('markdown' in s));
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(Object.keys(r).sort()).toEqual(['id', 'summary', 'version']);
    expect(data.base_path).toMatch(new RegExp(`^${LOCAL_CATALOG_ROOT.replace(/[.@~/]/g, '\\$&')}/[0-9a-f]{64}/$`));
  });
});
