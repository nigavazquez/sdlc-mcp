import { describe, expect, it } from 'vitest';
import type { TaskItem } from '@sdlc/adapters-contracts';
import { verifyTickets } from '../src/shaping/ticket-verify.js';

/** Los mensajes nombran el sistema de tareas del workspace (#457): Notion no dice "Jira". */

const item = { external_id: 'k2', title: 'H', type: 'story', status: 'x', url: 'u', components: [] } as unknown as TaskItem;
const check = [{ key: 'k2', kind: 'story' as const, approvedSha: 'otro' }];
const base = { parent: 'k1', link_types: [], taken: new Set<string>() };

describe('verifyTickets: nombre del sistema en los mensajes', () => {
  it('con label Notion, ningún mensaje dice Jira', () => {
    const msgs = verifyTickets(check, new Map([['k2', item]]), { ...base, label: 'Notion' }).map((p) => p.message);
    expect(msgs).toHaveLength(3);
    expect(msgs.join('\n')).toContain('Notion');
    expect(msgs.join('\n')).not.toContain('Jira');
  });

  it('sin label (Jira) los mensajes quedan como antes', () => {
    const msgs = verifyTickets(check, new Map([['k2', item]]), base).map((p) => p.message);
    expect(msgs.join('\n')).toContain('colgalo en Jira');
    expect(msgs.join('\n')).toContain('asignale en Jira el Component');
    expect(msgs.join('\n')).toContain('cambió en Jira');
  });
});
