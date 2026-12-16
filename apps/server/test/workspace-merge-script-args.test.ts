import { describe, expect, it } from 'vitest';
import { parseArgs, runWorkspaces, type ScriptIo } from '../src/scripts/workspaces.js';

/** Uso del script (sin base): un argumento dudoso sale 2 antes de abrir la conexión. */
function harness() {
  const out: string[] = [];
  const err: string[] = [];
  let opened = 0;
  const io: ScriptIo = { out: (l) => out.push(l), err: (l) => err.push(l), env: {} };
  const open = () => {
    opened++;
    throw new Error('no debería abrir la base');
  };
  return { io, out, err, open, opened: () => opened };
}

const BASE = ['--from', 'a,b', '--into', 'c'];

describe('argumentos del script de unión', () => {
  const casos: [string, string[]][] = [
    ['flag desconocido (--dry-run)', ['--yes', '--dry-run']],
    ['typo de un flag (--copy-member)', ['--yes', '--copy-member']],
    ['flag repetido', ['--yes', '--json', '--json']],
    ['valor repetido', ['--from', 'x']],
    ['valor ausente al final', ['--tenant']],
    ['valor que empieza con --', ['--tenant', '--yes']],
    ['argumento suelto', ['sobra']],
  ];

  for (const cmd of ['plan', 'merge'] as const) {
    for (const [nombre, extra] of casos) {
      it(`${cmd}: ${nombre} sale 2 sin abrir la base`, async () => {
        const h = harness();
        const argv = [cmd, ...BASE, ...(cmd === 'merge' ? ['--yes'] : []), ...extra.filter((x) => !(cmd === 'merge' && x === '--yes'))];
        expect(await runWorkspaces(argv, h.io, h.open)).toBe(2);
        expect(h.opened()).toBe(0);
        expect(h.err.length).toBeGreaterThan(0);
      });
    }
  }

  it('plan no acepta --yes y merge sin --yes sale 2', async () => {
    const a = harness();
    expect(await runWorkspaces(['plan', ...BASE, '--yes'], a.io, a.open)).toBe(2);
    const b = harness();
    expect(await runWorkspaces(['merge', ...BASE], b.io, b.open)).toBe(2);
    expect(a.opened() + b.opened()).toBe(0);
  });

  it('parseArgs acepta los flags del contrato', () => {
    const r = parseArgs('merge', ['--from', 'a', '--into', 'c', '--copy-members', '--json', '--yes', '--tenant', 't']);
    expect(r).toMatchObject({ values: { '--from': 'a', '--into': 'c', '--tenant': 't' } });
  });

  it('con --json, una excepción al abrir la conexión escribe un solo objeto sin datos y sale 1', async () => {
    const h = harness();
    const open = () => ({
      sql: new Proxy({}, { get: () => { throw Object.assign(new Error('password=secreto host=interno'), { code: '55P03' }); } }) as never,
      close: async () => {},
    });
    for (const cmd of ['plan', 'merge'] as const) {
      h.out.length = 0;
      expect(await runWorkspaces([cmd, ...BASE, ...(cmd === 'merge' ? ['--yes'] : []), '--json'], h.io, open)).toBe(1);
      expect(h.out).toHaveLength(1);
      const o = JSON.parse(h.out[0]!);
      expect(o).toMatchObject({ command: cmd, ok: false, error: 'Error (55P03)', problems: [] });
      expect(typeof o.duration_ms).toBe('number');
      expect(h.out[0]).not.toContain('secreto');
    }
  });
});
