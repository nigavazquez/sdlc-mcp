import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Catalog } from '@sdlc/catalog';
import { ReviewLevel } from '../src/integrations/types.js';
import { assertReviewLevelsDeclared, reviewPlanOf } from '../src/review/plan.js';

/**
 * Fase de review del catálogo (historia #394, RFC reviewer-busca-bugs): finder de sólo lectura,
 * plan por nivel, presupuesto de la sesión principal y rama v1 sin cambios.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');
const read = (rel: string) => readFileSync(join(CATALOG_ROOT, rel), 'utf8');
const CHARS_PER_TOKEN = 3.5;

/** El número que captura la primera coincidencia de `near` en el texto. */
const num = (text: string, near: RegExp) => {
  const m = near.exec(text);
  if (!m) throw new Error(`no se encontró ${near}`);
  return Number(m[1]);
};

describe('#394 AC1: sdlc-review-finder', () => {
  const finder = read('agents/sdlc-review-finder.md');

  it('está en el catálogo y es de sólo lectura (mismo disallowedTools que el reviewer)', async () => {
    const snap = await (await Catalog.load(CATALOG_ROOT)).snapshot();
    expect(snap.manifest.entries.some((e) => e.kind === 'agent' && e.id === 'sdlc-review-finder')).toBe(true);
    const disallowed = (t: string) => /^disallowedTools: (.*)$/m.exec(t)![1];
    expect(disallowed(finder)).toBe('Edit, Write, NotebookEdit');
    expect(disallowed(finder)).toBe(disallowed(read('agents/sdlc-story-review.md')));
    expect(finder).not.toMatch(/^tools:/m);
  });

  it('manda sus candidatos con submit_review_candidates', () => {
    expect(finder).toMatch(/submit_review_candidates\(\{story_id, axis, pass, findings\}\)/);
  });
});

describe('#394 AC2: la fase de review v2', () => {
  const phase = read('roles/reviewer/phases/review.md');

  it('el server toma el plan de review_levels: no hay copia en plan.ts (#471)', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    expect(readFileSync(resolve(__dirname, '../src/review/plan.ts'), 'utf8')).not.toContain('REVIEW_PLANS');
    for (const level of ReviewLevel.options) {
      expect(reviewPlanOf(catalog, level)).toEqual(catalog.reviewLevels[level]);
    }
    expect(() => reviewPlanOf({ reviewLevels: {} }, 'deep')).toThrow(/review_levels/);
    expect(catalog.reviewLevels['standard']).toHaveLength(4);
    expect(catalog.reviewLevels['deep']).toHaveLength(6);
    // El mixto con Sonnet no llegó al 30 % de ahorro: docs/backlog/2026-12-26-review-deep-mixto.md
    expect(reviewPlanOf(catalog, 'deep').map((p) => p.model)).toEqual(Array(6).fill('opus'));
  });

  it('la suma de briefs y retornos de la sesión principal no pasa de 2 k tokens con standard (2,2 k con deep)', () => {
    const dev = read('agents/sdlc-story-dev.md');
    const review = read('agents/sdlc-story-review.md');
    const finder = read('agents/sdlc-review-finder.md');
    const brief = (t: string) => num(t, /brief de (\d+) caracteres/);
    const ret = (t: string) => num(t, /\*\*(\d+) caracteres como máximo\*\*/);
    // dev y QA comparten tope (400 + 1500); QA se lee de su propio agente.
    const qa = read('agents/sdlc-story-qa.md');

    const total = (finders: number) =>
      brief(dev) + ret(dev) + brief(qa) + ret(qa) + brief(review) + ret(review) + finders * (brief(finder) + ret(finder));
    expect(total(4) / CHARS_PER_TOKEN).toBeLessThanOrEqual(2000);
    expect(total(6) / CHARS_PER_TOKEN).toBeLessThanOrEqual(2200);
    expect(phase).toContain(`${total(4)} caracteres`);
    expect(phase).toContain(`${total(6)} caracteres`);
  });

  it('manda un finder por pasada en paralelo y el consolidador firma el v2 con lo descartado', () => {
    expect(phase).toMatch(/en paralelo un `sdlc-review-finder` por pasada/);
    expect(phase).toMatch(/firma el v2 con lo descartado y su motivo/);
    expect(read('skills/skill-review-verification.md')).toMatch(/refuted_because/);
  });

  it('la secuencia de la fase incluye submit_review_candidates antes de firmar', async () => {
    const actions = await (await Catalog.load(CATALOG_ROOT)).getNextActions('reviewer', 'review');
    expect(actions.indexOf('submit_review_candidates')).toBeGreaterThan(0);
    expect(actions.indexOf('submit_review_candidates')).toBeLessThan(actions.indexOf('submit_review_outcome'));
  });
});

describe('#394 AC3: sin review.enabled el review es de dos ejes y firma v1', () => {
  it('la fase y la skill conservan la rama v1 de hoy', () => {
    const phase = read('roles/reviewer/phases/review.md');
    expect(phase).toMatch(/`envelope: "v1"` \(workspace sin `process.review.enabled`\): review en \*\*dos ejes\*\*/);
    expect(phase).toMatch(/sdlc\.review\/v1/);
    const axes = read('skills/skill-review-axes.md');
    expect(axes).toMatch(/## Rama v1: dos ejes, `sdlc.review\/v1`/);
    expect(axes).toMatch(/primero \*\*standards\*\*/);
    expect(read('agents/sdlc-story-review.md')).toMatch(/\*\*Rama v1\*\*.*dos ejes de siempre/);
  });

  it('el id viejo skill-review-dos-ejes sigue existiendo como alias una versión', async () => {
    const snap = await (await Catalog.load(CATALOG_ROOT)).snapshot();
    expect(snap.manifest.entries.some((e) => e.kind === 'skill' && e.id === 'skill-review-dos-ejes')).toBe(true);
    expect(read('skills/skill-review-dos-ejes.md')).toMatch(/skill-review-axes/);
  });
});

describe('#471: un catálogo propio sin los tres niveles no arranca el server', () => {
  /** Copia del catálogo con `catalog.yaml` pasado por `edit`; devuelve el root a cargar. */
  const withYaml = (edit: (yaml: string) => string) => {
    const dir = mkdtempSync(join(tmpdir(), 'catalog-471-'));
    cpSync(CATALOG_ROOT, dir, { recursive: true, filter: (src) => !/node_modules|[/\\]dist/.test(src) });
    writeFileSync(join(dir, 'catalog.yaml'), edit(read('catalog.yaml')));
    return dir;
  };
  const dropFrom = (yaml: string, from: string, to: string) => {
    const a = yaml.indexOf(from);
    return yaml.slice(0, a) + yaml.slice(yaml.indexOf(to, a));
  };

  it('sin review_levels no arranca el server y dice qué falta', async () => {
    const dir = withYaml((y) => dropFrom(y, 'review_levels:', 'scenario_skills:'));
    try {
      const cat = await Catalog.load(dir); // el loader no exige review_levels
      expect(() => assertReviewLevelsDeclared(cat)).toThrow(/review_levels.*faltan: quick, standard, deep/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sin el nivel deep no arranca el server nombrando deep', async () => {
    const dir = withYaml((y) => dropFrom(y, '  deep:', 'scenario_skills:'));
    try {
      const cat = await Catalog.load(dir); // el loader no exige review_levels
      expect(() => assertReviewLevelsDeclared(cat)).toThrow(/falta: deep/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
