import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/theme.css', import.meta.url), 'utf8');

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

function parseColor(v: string): Rgba {
  const hex = v.trim().match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1] as string, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const m = v.trim().match(/^rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\s*\)$/);
  if (!m) throw new Error(`color no soportado: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

/** Token -> [claro, oscuro]. Un valor sin light-dark() vale para los dos modos. */
function tokens(): Record<string, [string, string]> {
  const out: Record<string, [string, string]> = {};
  const root = css.match(/:root\s*{([^}]*)}/)?.[1] ?? '';
  for (const m of root.matchAll(/--([\w-]+):\s*([^;]+);/g)) {
    const name = m[1] as string;
    const value = (m[2] as string).trim();
    const ld = value.match(/^light-dark\(\s*(.+?)\s*,\s*(rgba?\([^)]*\)|#[0-9a-fA-F]{6})\s*\)$/);
    out[name] = ld ? [ld[1] as string, ld[2] as string] : [value, value];
  }
  return out;
}

const T = tokens();

function over(fg: Rgba, bg: Rgb): Rgb {
  const a = fg[3];
  return [0, 1, 2].map((i) =>
    Math.round((fg[i] as number) * a + (bg[i] as number) * (1 - a)),
  ) as Rgb;
}

function luminance([r, g, b]: Rgb): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Color del token en un modo, componiendo los translúcidos sobre `base`. */
function resolve(token: string, mode: 0 | 1, base: Rgb): Rgb {
  const v = T[token];
  if (!v) throw new Error(`falta el token --${token}`);
  return over(parseColor(v[mode]), base);
}

const SURFACES = ['bg', 'surface', 'surface-2'] as const;

// Pares texto/fondo de la tabla de tokens del RFC. Cada uno debe dar >= 4.5:1 en claro y oscuro.
const PAIRS: {
  text: string;
  bg: (typeof SURFACES)[number] | { token: string; over: (typeof SURFACES)[number] };
}[] = [
  ...SURFACES.flatMap((s) => ['ink', 'muted', 'accent-fg'].map((text) => ({ text, bg: s }))),
  // Los colores de estado van sobre la página, las tarjetas o su propio fondo; no sobre --surface-2.
  ...(['bg', 'surface'] as const).flatMap((s) =>
    ['ok', 'warn', 'bad'].map((text) => ({ text, bg: s })),
  ),
  // Tags y avisos: texto de estado sobre su fondo translúcido, apoyado en la superficie.
  { text: 'accent-fg', bg: { token: 'accent-muted', over: 'surface' } },
  { text: 'ok', bg: { token: 'ok-bg', over: 'surface' } },
  { text: 'warn', bg: { token: 'warn-bg', over: 'surface' } },
  { text: 'bad', bg: { token: 'bad-bg', over: 'surface' } },
  { text: 'ink', bg: { token: 'warn-bg', over: 'surface' } },
  { text: 'ink', bg: { token: 'accent-muted', over: 'surface' } },
];

describe('theme.css', () => {
  it('define cada token de la tabla del RFC con light-dark()', () => {
    for (const name of [
      'bg',
      'surface',
      'surface-2',
      'border',
      'ink',
      'muted',
      'accent-fg',
      'ok',
      'warn',
      'bad',
    ]) {
      expect(css).toMatch(new RegExp(`--${name}:\\s*light-dark\\(`));
    }
    expect(T['accent']).toEqual(['#6366f1', '#6366f1']);
    expect(T['accent-strong']).toEqual(['#4f46e5', '#4f46e5']);
    expect(css).toMatch(/color-scheme:\s*light dark/);
  });

  it('sigue prefers-color-scheme y no fija el tema a mano', () => {
    expect(css).not.toMatch(/data-theme/);
  });

  for (const [label, mode] of [
    ['claro', 0],
    ['oscuro', 1],
  ] as const) {
    describe(`contraste AA (${label})`, () => {
      for (const p of PAIRS) {
        const name = typeof p.bg === 'string' ? p.bg : `${p.bg.token} sobre ${p.bg.over}`;
        it(`${p.text} sobre ${name} >= 4.5`, () => {
          const bg =
            typeof p.bg === 'string'
              ? resolve(p.bg, mode, [0, 0, 0])
              : resolve(p.bg.token, mode, resolve(p.bg.over, mode, [0, 0, 0]));
          expect(contrast(resolve(p.text, mode, bg), bg)).toBeGreaterThanOrEqual(4.5);
        });
      }

      it('texto blanco sobre accent-strong (botón principal) >= 4.5', () => {
        expect(
          contrast([255, 255, 255], resolve('accent-strong', mode, [0, 0, 0])),
        ).toBeGreaterThanOrEqual(4.5);
      });
    });
  }
});
