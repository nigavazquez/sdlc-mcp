/**
 * Seam bajo test: `markdownToAdf`, el conversor del subconjunto de markdown que generan las
 * anotaciones del SDLC a ADF. Función pura, sin IO.
 */
import { describe, expect, it } from 'vitest';
import { markdownToAdf } from '../src/adapters/jira-markdown-adf.js';

const t = (text: string, marks?: unknown[]) => ({ type: 'text', text, ...(marks ? { marks } : {}) });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });

/** Recorre el ADF y devuelve true si hay un nodo text con texto vacío. */
function hasEmptyText(node: any): boolean {
  if (node?.type === 'text' && node.text === '') return true;
  return Array.isArray(node?.content) && node.content.some(hasEmptyText);
}

describe('markdownToAdf', () => {
  it('texto sin markdown: un párrafo por bloque, igual que antes', () => {
    expect(markdownToAdf('QA ok\n\nsegundo párrafo')).toEqual(doc(p(t('QA ok')), p(t('segundo párrafo'))));
  });

  it('vacío o sólo espacios: un párrafo con un texto por defecto, nunca texto vacío', () => {
    expect(markdownToAdf('\n \n')).toEqual(doc(p(t('Anotación del SDLC'))));
  });

  it('encabezados # a ######: nodo heading con attrs.level', () => {
    for (let level = 1; level <= 6; level++) {
      expect(markdownToAdf(`${'#'.repeat(level)} Título`)).toEqual(
        doc({ type: 'heading', attrs: { level }, content: [t('Título')] }),
      );
    }
  });

  it('siete # o # sin texto no son encabezado', () => {
    expect(markdownToAdf('####### x')).toEqual(doc(p(t('####### x'))));
    expect(markdownToAdf('#sinespacio')).toEqual(doc(p(t('#sinespacio'))));
    expect(markdownToAdf('# ')).toEqual(doc(p(t('#'))));
  });

  it('un encabezado corta el párrafo anterior aunque no haya línea en blanco', () => {
    expect(markdownToAdf('antes\n## Título\ndespués')).toEqual(
      doc(p(t('antes')), { type: 'heading', attrs: { level: 2 }, content: [t('Título')] }, p(t('después'))),
    );
  });

  it('líneas del mismo párrafo separadas con hardBreak, sin texto vacío', () => {
    const d = markdownToAdf('uno\ndos  \n   \ntres');
    expect(d).toEqual(doc(p(t('uno'), { type: 'hardBreak' }, t('dos')), p(t('tres'))));
    expect(hasEmptyText(d)).toBe(false);
  });

  it('link [texto](url): texto con marca link', () => {
    expect(markdownToAdf('ver [evidencia](https://ci.acme.dev/runs/1) ahora')).toEqual(
      doc(p(t('ver '), t('evidencia', [{ type: 'link', attrs: { href: 'https://ci.acme.dev/runs/1' } }]), t(' ahora'))),
    );
  });

  it('link con esquema no permitido queda como texto', () => {
    expect(markdownToAdf('[x](javascript:alert)')).toEqual(doc(p(t('[x](javascript:alert)'))));
  });

  it('negrita y código en línea: marcas strong y code', () => {
    expect(markdownToAdf('a **fuerte** y `cmd --x` fin')).toEqual(
      doc(p(t('a '), t('fuerte', [{ type: 'strong' }]), t(' y '), t('cmd --x', [{ type: 'code' }]), t(' fin'))),
    );
  });

  it('marcas sin cerrar o vacías quedan como texto', () => {
    expect(markdownToAdf('**abierta y `abierto')).toEqual(doc(p(t('**abierta y `abierto'))));
    expect(hasEmptyText(markdownToAdf('a **** b []() c'))).toBe(false);
  });

  it('tabla GFM: primera fila tableHeader, resto tableCell, sin la fila separadora', () => {
    const md = '| Caso | Resultado |\n|---|---|\n| AC1 | pass |\n| AC2 | fail |';
    const cell = (type: string, text: string) => ({ type, content: [p(t(text))] });
    expect(markdownToAdf(md)).toEqual(
      doc({
        type: 'table',
        attrs: { isNumberColumnEnabled: false, layout: 'default' },
        content: [
          { type: 'tableRow', content: [cell('tableHeader', 'Caso'), cell('tableHeader', 'Resultado')] },
          { type: 'tableRow', content: [cell('tableCell', 'AC1'), cell('tableCell', 'pass')] },
          { type: 'tableRow', content: [cell('tableCell', 'AC2'), cell('tableCell', 'fail')] },
        ],
      }),
    );
  });

  it('link dentro de una celda, pipe escapado y celda vacía sin texto vacío', () => {
    const md = '| Caso | Evidencia |\n| :--- | ---: |\n| a \\| b | [evidencia](https://x.dev/1) |\n| c | |';
    const d: any = markdownToAdf(md);
    const rows = d.content[0].content;
    expect(rows).toHaveLength(3);
    expect(rows[1].content[0].content[0]).toEqual(p(t('a | b')));
    expect(rows[1].content[1].content[0]).toEqual(
      p(t('evidencia', [{ type: 'link', attrs: { href: 'https://x.dev/1' } }])),
    );
    expect(rows[2].content[1].content[0]).toEqual({ type: 'paragraph', content: [] });
    expect(hasEmptyText(d)).toBe(false);
  });

  it('filas con más o menos celdas que el encabezado se normalizan', () => {
    const d: any = markdownToAdf('| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |');
    expect(d.content[0].content.map((r: any) => r.content.length)).toEqual([2, 2, 2]);
  });

  it('una línea con pipes sin fila separadora no es tabla', () => {
    expect(markdownToAdf('| a | b |')).toEqual(doc(p(t('| a | b |'))));
  });

  it('comentario de QA completo: encabezado, párrafo y tabla', () => {
    const md = [
      '### QA: pass (Mi historia)',
      '',
      'Ambiente: staging',
      'Módulo: server',
      '',
      '| Caso | Resultado | Evidencia |',
      '|---|---|---|',
      '| AC1 | pass | [evidencia](https://ci.acme.dev/1) |',
      '',
    ].join('\n');
    const d: any = markdownToAdf(md);
    expect(d.content.map((n: any) => n.type)).toEqual(['heading', 'paragraph', 'table']);
    expect(d.content[1].content).toEqual([t('Ambiente: staging'), { type: 'hardBreak' }, t('Módulo: server')]);
    expect(hasEmptyText(d)).toBe(false);
  });
});
