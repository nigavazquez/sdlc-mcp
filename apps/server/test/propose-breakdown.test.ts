import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DraftCriterion } from '@sdlc/core';
import { proposeBreakdown } from '../src/shaping/propose.js';

/**
 * Historia B1 (#72): heurística v2 de propose_breakdown. Seam: `proposeBreakdown`
 * (pura) contra los RFCs reales de docs/rfc y RFCs armados para cada regla.
 */

const RFC_DIR = resolve(__dirname, '../../../docs/rfc');
const RFCS = readdirSync(RFC_DIR).filter((f) => f.endsWith('.md'));
const read = (f: string) => readFileSync(resolve(RFC_DIR, f), 'utf8');

function goalsOf(md: string): string[] {
  const m = /^## Goals\n([\s\S]*?)(?=^## )/m.exec(md);
  return (m?.[1] ?? '').split('\n').map((l) => /^[-*]\s+(.*\S)/.exec(l)?.[1]).filter((x): x is string => Boolean(x));
}

describe('proposeBreakdown v2 con los RFCs de docs/rfc', () => {
  it('hay RFCs para probar', () => {
    expect(RFCS.length).toBeGreaterThanOrEqual(5);
  });

  for (const f of RFCS) {
    it(`${f}: las historias salen de Design, no de los Goals`, () => {
      const md = read(f);
      const { suggested } = proposeBreakdown(md, 'Flow', `docs/rfc/${f}`);
      const goals = goalsOf(md);
      expect(goals.length, 'el RFC tiene Goals').toBeGreaterThan(0);
      for (const s of suggested.stories) {
        expect(s.title).toMatch(/^Implementar/);
        for (const g of goals) expect(s.title).not.toContain(g.slice(0, 40));
      }
      // Las transversales no son historias.
      expect(suggested.stories.map((s) => s.title)).not.toEqual(
        expect.arrayContaining([expect.stringMatching(/Security|Performance|Architecture overview/)]),
      );
    });

    it(`${f}: cada historia trae de 2 a 5 criterios en borrador, cada uno con su source`, () => {
      const { suggested, criteria_sources } = proposeBreakdown(read(f), 'Flow', f);
      expect(suggested.status).toBe('draft');
      expect(criteria_sources).toHaveLength(suggested.stories.length);
      suggested.stories.forEach((s, i) => {
        expect(s.acceptance_criteria.length).toBeGreaterThanOrEqual(2);
        expect(s.acceptance_criteria.length).toBeLessThanOrEqual(5);
        expect(criteria_sources[i]!.map((c) => c.text)).toEqual(s.acceptance_criteria);
        for (const c of criteria_sources[i]!) expect(DraftCriterion.safeParse(c).success).toBe(true);
      });
    });
  }

  it('cli-sdlc-server: una historia por comando listado y una por cada contrato', () => {
    const { suggested, criteria_sources } = proposeBreakdown(read('cli-sdlc-server.md'), 'sdlc server', 'x');
    expect(suggested.stories.map((s) => s.title)).toEqual([
      'Implementar `sdlc server init`',
      'Implementar `sdlc server upgrade`',
      'Implementar `sdlc server rollback`',
      'Implementar `sdlc server doctor`',
      'Implementar `sdlc server credentials google|drive|github`',
      'Implementar: Data model',
      'Implementar: API / Contracts',
    ]);
    // Data model y API / Contracts abren con el criterio de contrato.
    expect(criteria_sources[5]![0]).toEqual({ text: 'El contrato Data model está cubierto por tests', source: 'contract' });
    // upgrade toma el goal de upgrade/rollback y la mitigación de migraciones.
    expect(criteria_sources[1]!.map((c) => c.source)).toEqual(expect.arrayContaining(['goal', 'risk']));
    expect(criteria_sources[1]!.find((c) => c.source === 'risk')!.text).toMatch(/^Se cumple la mitigación: /);
  });
});

describe('reglas de la heurística', () => {
  const RFC = `# RFC: Pagos

## Goals
- Reintentos idempotentes del cobro con clave de idempotencia.
- Conciliación diaria de pagos con el banco.

## Design

### Architecture overview
Un servicio.

### Data model
Tabla \`payments\` con clave de idempotencia por cobro.

### Cobro con reintentos
Reintenta el cobro con backoff y clave de idempotencia.

\`\`\`md
### Esto no es una subsección
\`\`\`

### Security
Tokens.

### Performance
p95 < 200 ms.

## Risks

| Riesgo | Tipo | P | I | Mitigación |
|---|---|---|---|---|
| Cobro duplicado | data | M | H | Clave de idempotencia única por cobro y reintento |
| Conciliación tarde | ops | L | M | Alerta si la conciliación diaria con el banco no corre |

## Rollout
x
`;

  it('una historia por subsección de Design salvo las transversales; los headings dentro de código no cuentan', () => {
    const { suggested } = proposeBreakdown(RFC, 'Pagos', 'ref');
    expect(suggested.stories.map((s) => s.title)).toEqual(['Implementar: Data model', 'Implementar: Cobro con reintentos']);
  });

  it('criterios: contrato, goals y mitigaciones que comparten términos, con su source', () => {
    const { criteria_sources } = proposeBreakdown(RFC, 'Pagos', 'ref');
    expect(criteria_sources[1]).toEqual([
      { text: 'Reintentos idempotentes del cobro con clave de idempotencia', source: 'goal' },
      { text: 'Se cumple la mitigación: Clave de idempotencia única por cobro y reintento', source: 'risk' },
    ]);
    expect(criteria_sources[0]![0]).toEqual({ text: 'El contrato Data model está cubierto por tests', source: 'contract' });
    // La conciliación no comparte términos con el cobro: no entra.
    expect(criteria_sources[1]!.some((c) => /Conciliación|conciliación/.test(c.text))).toBe(false);
  });

  it('sin coincidencias completa con los criterios default hasta 2', () => {
    const { suggested, criteria_sources } = proposeBreakdown(
      '# RFC\n\n## Goals\n- Algo distinto.\n\n## Design\n\n### Exportar planillas\nCSV.\n',
      'T',
      'ref',
    );
    expect(suggested.stories).toHaveLength(1);
    expect(criteria_sources[0]).toEqual([
      { text: 'Cubierto por tests del seam de la historia', source: 'default' },
      { text: 'Documentado en el RFC o el runbook correspondiente', source: 'default' },
    ]);
  });

  it('nunca más de 5 criterios', () => {
    const goals = Array.from({ length: 8 }, (_, i) => `- Exportar planillas contables número ${i} completas.`).join('\n');
    const { criteria_sources } = proposeBreakdown(`# RFC\n\n## Goals\n${goals}\n\n## Design\n\n### Exportar planillas contables\nx\n`, 'T', 'r');
    expect(criteria_sources[0]).toHaveLength(5);
  });

  it('con un RFC mínimo produce una historia con el título del flow', () => {
    const { suggested } = proposeBreakdown('# RFC\n\n## Context\nsólo contexto', 'Mi flow', 'ref');
    expect(suggested.stories).toHaveLength(1);
    expect(suggested.stories[0]!.title).toBe('Mi flow');
    expect(suggested.stories[0]!.acceptance_criteria).toHaveLength(2);
  });

  it('es pura y determinista, y tarda menos de 50 ms para un RFC de 400 líneas', () => {
    const subs = Array.from({ length: 40 }, (_, i) =>
      [`### Componente ${i}`, `Procesa pedidos del componente ${i} con reintentos.`, `- \`op${i} --flag\`: hace algo`, '', 'Más texto del diseño.', '', '', '', '', ''].join('\n'),
    ).join('\n');
    const risks = Array.from({ length: 20 }, (_, i) => `| Riesgo ${i} | ops | M | M | Reintentos acotados del componente ${i} |`).join('\n');
    const big = `# RFC\n\n## Goals\n- Procesar pedidos con reintentos acotados.\n\n## Design\n\n${subs}\n\n## Risks\n\n| R | T | P | I | Mitigación |\n|---|---|---|---|---|\n${risks}\n`;
    expect(big.split('\n').length).toBeGreaterThanOrEqual(400);
    const t0 = performance.now();
    const a = proposeBreakdown(big, 'X', 'ref');
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(50);
    expect(proposeBreakdown(big, 'X', 'ref')).toEqual(a);
    expect(a.suggested.stories.length).toBe(40);
  });
});
