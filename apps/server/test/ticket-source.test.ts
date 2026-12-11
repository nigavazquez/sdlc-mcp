/**
 * Historia #453: TicketSource saca de Jira lo común del origen ticket. Seams: `ticketSourceFor`
 * y el código fuente de los módulos del origen ticket (que no conozcan el esquema de Jira).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { JiraSettings } from '../src/adapters/jira-task-system.js';
import { isTicketSourceKind, TicketSettings, ticketSourceFor } from '../src/adapters/ticket-source.js';

const jira = { kind: 'jira', settings: { site: 'empresa.atlassian.net', project_key: 'PRJ' } };

describe('ticketSourceFor', () => {
  it('con Jira válido devuelve los settings con los mismos defaults que JiraSettings', () => {
    const r = ticketSourceFor(jira);
    if (!r.ok) throw new Error('esperaba ok');
    expect(r.source.kind).toBe('jira');
    expect(r.source.label).toBe('Jira');
    expect(r.source.settings).toEqual(JiraSettings.parse(jira.settings));
    expect(r.source.settings.blocked_by_link).toEqual({ type: 'Blocks', label: 'is blocked by' });
    expect(r.source.settings.children).toEqual({ subtasks: true, link_types: ['Relates', 'Blocks'] });
    expect(r.source.settings.qa_comment).toBe(false);
  });

  it('normalizeKey acepta una clave de Jira y rechaza otra cosa con el texto de siempre', () => {
    const r = ticketSourceFor(jira);
    if (!r.ok) throw new Error('esperaba ok');
    expect(r.source.normalizeKey('PRJ-101')).toEqual({ ok: true, key: 'PRJ-101' });
    expect(r.source.normalizeKey('prj-101')).toEqual({ ok: false, error: '"prj-101" no es una clave de Jira (PRJ-101).' });
  });

  it('settings inválidos: reason invalid, y la clave se puede validar igual', () => {
    const r = ticketSourceFor({ kind: 'jira', settings: { site: 'x', project_key: 'PRJ' } });
    expect(r).toMatchObject({ ok: false, reason: 'invalid', kind: 'jira' });
    if (r.ok || r.reason !== 'invalid') throw new Error('esperaba invalid');
    expect(r.normalizeKey('PRJ-1').ok).toBe(true);
  });

  it('sin config o con un task_system que no es origen ticket: unsupported', () => {
    expect(ticketSourceFor(undefined)).toEqual({ ok: false, reason: 'unsupported' });
    expect(ticketSourceFor({ kind: 'github', settings: {} })).toEqual({ ok: false, reason: 'unsupported' });
    expect(isTicketSourceKind('jira')).toBe(true);
    expect(isTicketSourceKind('linear')).toBe(false);
  });

  it('JiraSettings extiende TicketSettings: los settings comunes salen iguales por cualquiera de los dos', () => {
    const common = TicketSettings.parse(jira.settings);
    const full = JiraSettings.parse(jira.settings);
    for (const k of Object.keys(common) as (keyof typeof common)[]) expect(full[k]).toEqual(common[k]);
  });
});

describe('los módulos del origen ticket no conocen JiraSettings', () => {
  const modules = [
    'src/mcp/tools/start-flow.ts',
    'src/mcp/tools/sync-ticket-spec.ts',
    'src/mcp/tools/external-registration.ts',
    'src/shaping/ticket-claim.ts',
    'src/shaping/ticket-read.ts',
    'src/shaping/ticket-draft.ts',
  ];
  it.each(modules)('%s', (path) => {
    const src = readFileSync(resolve(__dirname, '..', path), 'utf8');
    expect(src).not.toMatch(/\bJiraSettings\b|\bJIRA_KEY_RE\b/);
  });
});
