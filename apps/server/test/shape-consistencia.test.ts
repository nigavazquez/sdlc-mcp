import { describe, expect, it } from 'vitest';
import { shapeResponse } from '../src/mcp/shape/index.js';

/** Historia #214: respuestas compactas consistentes. */

const story = { story_id: 's1', status: 'in_review', pr_url: 'https://x/pr/1' };
const flowBase = { flow_id: 'f1', status: 'implementation' };
const draft = { epic: { title: 'E' }, stories: [{ title: 'a', acceptance_criteria: ['x'] }], sha256: 'f', submitted_at: 't' };

describe('tool de historia con verbose:true (#214)', () => {
  const run = (flow: Record<string, unknown>) =>
    shapeResponse('report_progress', { ok: true, data: { story, flow }, next_actions: [] }, { verbose: true }).response as {
      data: { flow: Record<string, unknown> };
      detail?: string;
    };

  it('misma forma y mismo detail con o sin backlog_draft en el flow', () => {
    const con = run({ ...flowBase, backlog_draft: draft });
    const sin = run(flowBase);
    expect(con).toEqual(sin);
    expect(sin.detail).toBe('get_flow_state');
    expect(JSON.stringify(con)).not.toContain('backlog_draft');
  });
});

describe('submit_change_note (#214)', () => {
  const result = {
    ok: true,
    data: { flow: flowBase, validation: { ok: true, issues: [], body: 'la nota entera', repro: 'npm test' }, published: true },
    next_actions: ['claim_story'],
  };

  it('compacto: la validación no trae body y el resto queda', () => {
    const { response, mode } = shapeResponse('submit_change_note', result);
    const data = (response as { data: any }).data;
    expect(mode).toBe('compact');
    expect(data.validation).toEqual({ ok: true, issues: [], repro: 'npm test' });
    expect(data.published).toBe(true);
    expect(data.flow).toEqual(flowBase);
    expect(JSON.stringify(response)).not.toContain('la nota entera');
  });

  it('verbose: trae validation.body', () => {
    const { response } = shapeResponse('submit_change_note', result, { verbose: true });
    expect((response as { data: any }).data.validation.body).toBe('la nota entera');
  });

  it('un rechazo pasa tal cual', () => {
    const rej = { ok: false, error: 'mal', data: { validation: { body: 'x' } } };
    expect(shapeResponse('submit_change_note', rej).response).toBe(rej);
  });
});
