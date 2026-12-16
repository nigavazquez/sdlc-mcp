import { afterEach, describe, expect, it, vi } from 'vitest';
import { main, openPostgres, parseArgs, runWorkspaces, type ScriptIo } from '../src/scripts/workspaces.js';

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

describe('--json sin base utilizable escribe igual un objeto', () => {
  afterEach(() => vi.restoreAllMocks());

  it('DATABASE_URL ausente: un objeto con error, ok=false y salida 1', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((l: string) => void lines.push(l));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['plan', ...BASE, '--json'])).toBe(1);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ command: 'plan', ok: false, error: 'DATABASE_URL ausente', problems: [] });
  });

  it('DATABASE_URL ausente sin --json: nada en stdout', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['plan', ...BASE])).toBe(1);
    } finally {
      if (saved !== undefined) process.env.DATABASE_URL = saved;
    }
    expect(log).not.toHaveBeenCalled();
  });

  it('DATABASE_URL inválida: un objeto con error, sin la URL, y salida 1', async () => {
    const out: string[] = [];
    const io: ScriptIo = { out: (l) => out.push(l), err: () => {}, env: {} };
    const code = await runWorkspaces(['merge', ...BASE, '--yes', '--json'], io, () => openPostgres('esto no es una url://secreto', io));
    expect(code).toBe(1);
    expect(out).toHaveLength(1);
    const o = JSON.parse(out[0]!);
    expect(o).toMatchObject({ command: 'merge', ok: false, merged: false });
    expect(typeof o.error).toBe('string');
    expect(out[0]).not.toContain('secreto');
    expect(o.counts).toBeUndefined();
  });
});
