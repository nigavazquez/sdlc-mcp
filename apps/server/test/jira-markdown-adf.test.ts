/**
 * Seam bajo test: `markdownToAdf`, el conversor del subconjunto de markdown que generan las
 * anotaciones del SDLC a ADF. Función pura, sin IO.
 */
import { describe, expect, it } from 'vitest';
import { markdownToAdf } from '../src/adapters/jira-markdown-adf.js';
import { renderSelfSignoffComment, safeUrl } from '../src/signoff/self-signoff-comment.js';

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

  const para = (md: string): any[] => (markdownToAdf(md).content[0] as any).content;
  const link = (text: string, href: string) => t(text, [{ type: 'link', attrs: { href } }]);

  it('safeUrl codifica paréntesis, espacios y ángulos', () => {
    expect(safeUrl('https://x.io/a (1)/<b>')).toBe('https://x.io/a%20%281%29/%3Cb%3E');
  });

  it('URL con paréntesis de punta a punta: link con %28/%29, sin markdown crudo', () => {
    const md = renderSelfSignoffComment({
      kind: 'qa',
      signer: 'a@b.c',
      story: { story_id: 's', external_id: '1', title: 'T', acceptance_criteria: [] },
      flow_id: 'f',
      signed_at: '2026-11-24T15:00:00Z',
      envelope: { test_command: 'echo `x`', test_exit_code: 0, test_output_hash: 'sha256:aa' },
      results: [
        {
          case_id: 'AC-1',
          status: 'passed',
          evidence_url: 'https://x.io/run (1)/a(b)',
          screenshots: ['https://x.io/img (2).png'],
        },
      ],
    } as any);
    const adf = JSON.stringify(markdownToAdf(md));
    expect(adf).toContain('"href":"https://x.io/run%20%281%29/a%28b%29"');
    expect(adf).toContain('"href":"https://x.io/img%20%282%29.png"');
    expect(adf).not.toContain('](');
    expect(adf).not.toContain('![');
    // el comando con backticks sale como code con el texto completo
    expect(adf).toContain('"text":"echo `x`","marks":[{"type":"code"}]');
    expect(hasEmptyText(JSON.parse(adf))).toBe(false);
  });

  it('código con delimitador de N backticks: nodo code con el comando completo', () => {
    expect(para('Comando: `` echo `x` `` fin')).toEqual([
      t('Comando: '),
      t('echo `x`', [{ type: 'code' }]),
      t(' fin'),
    ]);
    expect(para('`a`')).toEqual([t('a', [{ type: 'code' }])]);
  });

  it('captura ![alt](url): link con el alt y sin "!" suelto', () => {
    expect(para('![AC-1](https://x.io/a.png)')).toEqual([link('AC-1', 'https://x.io/a.png')]);
  });

  it('captura sin alt: el texto es la URL, nunca vacío', () => {
    const out = para('![ ](https://x.io/a.png)');
    expect(out).toEqual([link('https://x.io/a.png', 'https://x.io/a.png')]);
  });

  it('mailto: y HTTPS:// son link', () => {
    expect(para('[m](mailto:a@b.c)')).toEqual([link('m', 'mailto:a@b.c')]);
    expect(para('[u](HTTPS://x.io/a)')).toEqual([link('u', 'HTTPS://x.io/a')]);
  });

  it('data: queda como texto', () => {
    expect(para('[x](data:text/html,hola)')).toEqual([t('[x](data:text/html,hola)')]);
  });

  it('// queda como texto', () => {
    expect(para('[x](//evil.io/a)')).toEqual([t('[x](//evil.io/a)')]);
  });

  it('corrida larga de backticks: tiempo lineal', () => {
    const start = Date.now();
    para('`'.repeat(50_000));
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('muchos "![" sin cerrar: tiempo lineal', () => {
    const start = Date.now();
    para('!['.repeat(32768));
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('muchos "[" sin cerrar: tiempo lineal', () => {
    const start = Date.now();
    para('['.repeat(65536));
    expect(Date.now() - start).toBeLessThan(200);
  });

  it('"[a [b](url)": texto y link sólo para b, como CommonMark', () => {
    expect(para('[a [b](https://x.io/u)')).toEqual([t('[a '), link('b', 'https://x.io/u')]);
  });

  it('el código no arranca a mitad de una corrida de backticks', () => {
    const out = para('use `` and x `` `');
    expect(out).toEqual([t('use '), t('and x', [{ type: 'code' }]), t(' `')]);
  });

  it('captura con alt vacío ![](url): link con la URL como texto', () => {
    expect(para('![](https://x.io/a.png)')).toEqual([link('https://x.io/a.png', 'https://x.io/a.png')]);
  });

  it('comando con dos backticks seguidos: markdown y ADF con el comando completo', () => {
    const md = renderSelfSignoffComment({
      kind: 'qa',
      signer: 'a@b.c',
      story: { story_id: 's', external_id: '1', title: 'T', acceptance_criteria: [] },
      flow_id: 'f',
      signed_at: '2026-11-24T15:00:00Z',
      envelope: { test_command: 'echo a``b `c`', test_exit_code: 0, test_output_hash: 'sha256:aa' },
      results: [{ case_id: 'AC-1', status: 'passed' }],
    } as any);
    expect(md).toContain('``` echo a``b `c` ```');
    const adf = JSON.stringify(markdownToAdf(md));
    expect(adf).toContain('"text":"echo a``b `c`","marks":[{"type":"code"}]');
  });
});
