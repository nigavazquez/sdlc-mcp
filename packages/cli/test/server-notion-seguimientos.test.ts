import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { notionSecretKey, notionSecretRef } from '../src/server/credentials.js';
import { flagsOnlyPrompter, pickCredentialsPrompter } from '../src/server/credentials-prompter.js';
import { secretEnvName } from '../src/server/secrets.js';
import type { ServerPrompter } from '../src/server/types.js';

/** Historia #537: seguimientos de Notion (#535). Lo de doctor está en server-doctor-notion.test.ts. */

describe('#537: ejemplo de integraciones', () => {
  it('el secret_ref de Notion coincide con la variable que guarda `credentials notion` para ese workspace', () => {
    const ex = JSON.parse(readFileSync(new URL('../../../infra/integrations.example.json', import.meta.url), 'utf8')) as unknown;
    const rows: Array<{ project: string; task_system?: { kind: string; secret_ref?: string } }> = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') {
        const o = v as Record<string, unknown>;
        if (typeof o.project === 'string' && o.task_system) rows.push(o as never);
        Object.values(o).forEach(walk);
      }
    };
    walk(ex);
    const notion = rows.filter((r) => r.task_system?.kind === 'notion');
    expect(notion.length).toBeGreaterThan(0);
    for (const r of notion) {
      expect(r.task_system!.secret_ref).toBe(notionSecretRef(r.project));
      expect(secretEnvName(r.task_system!.secret_ref!)).toBe(notionSecretKey(r.project));
    }
  });
});

describe('#537: prompter de credentials con --token-stdin', () => {
  const terminal: ServerPrompter = { ask: async () => 'x', secret: async () => 'x', confirm: async () => true };
  const pick = (o: { unattended?: boolean; tokenStdin?: boolean; isTTY?: boolean }) =>
    pickCredentialsPrompter({ unattended: false, tokenStdin: false, isTTY: true, ...o, terminal: () => terminal });

  it('con TTY y sin --token-stdin usa el de la terminal', () => {
    expect(pick({})).toBe(terminal);
  });
  it('sin TTY no pregunta: falla con "falta un flag"', async () => {
    const p = pick({ isTTY: false });
    expect(p).toBe(flagsOnlyPrompter);
    await expect(p.ask('Sitio')).rejects.toThrow('falta un flag para: Sitio');
  });
  it('con --token-stdin no pregunta, aunque haya TTY', async () => {
    const p = pick({ tokenStdin: true });
    expect(p).toBe(flagsOnlyPrompter);
    await expect(p.secret('Token')).rejects.toThrow('falta un flag para: Token');
  });
  it('todo por flag: no pregunta', () => {
    expect(pick({ unattended: true })).toBe(flagsOnlyPrompter);
  });
});
