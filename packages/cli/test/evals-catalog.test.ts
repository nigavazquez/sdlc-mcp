import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { loadEvalCases } from '../src/eval/case.js';
import { loadEvalConfig } from '../src/eval/config.js';
import { selectCases } from '../src/eval/select.js';

const ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const catalogRoot = join(ROOT, 'packages/catalog');

describe('set inicial de evals del catálogo (evals/)', () => {
  const cases = loadEvalCases(join(ROOT, 'evals'));
  const config = loadEvalConfig(join(ROOT, 'evals/config.yaml'));
  const ids = cases.map((c) => c.case.id);

  it('cubre un caso por arreglo de la evidencia y uno por fase', () => {
    for (const id of [
      'qa-claim-solo-con-lease', // #156
      'implement-qa-bloqueo-sin-flow-state', // #113
      'implement-presupuesto-tokens', // #247
      'shaping-export-backlog-sin-confirmacion', // #277
      'ticket-sync-backlog-por-rol', // #277
      'rfc-diagrama-vertical', // diagramas de Drive
    ]) {
      expect(ids).toContain(id);
    }
    const phases = new Set(cases.map((c) => c.case.phase));
    for (const p of ['prd-draft', 'rfc-draft', 'shaping', 'implement', 'review']) {
      expect(phases.has(p)).toBe(true);
    }
  });

  it('cada caso apunta a una fase real del catálogo y tiene covers que existen', () => {
    for (const { case: c } of cases) {
      expect(existsSync(join(catalogRoot, 'roles', c.role, 'phases', `${c.phase}.md`)), c.id).toBe(true);
      expect(c.covers.length, c.id).toBeGreaterThan(0);
      // Los covers de packages/catalog/** deben tocar algo que existe hoy.
      for (const g of c.covers.filter((x) => x.startsWith('packages/catalog/') && !x.includes('*'))) {
        expect(existsSync(join(ROOT, g)), `${c.id}: ${g}`).toBe(true);
      }
    }
  });

  it('config: claude es required, opencode es required con umbral propio 0,8, tope 0,5 USD y umbral global 0,9', () => {
    const claude = config.targets.find((t) => t.agent === 'claude-code');
    const oc = config.targets.find((t) => t.agent === 'opencode');
    expect(claude?.required).toBe(true);
    expect(oc?.required).toBe(true);
    expect(oc?.threshold).toBe(0.8);
    expect(claude?.threshold).toBeUndefined();
    expect(Object.values(oc!.models)).toContain('opencode/big-pickle');
    expect(config.limits.max_budget_usd).toBe(0.5);
    expect(config.threshold).toBe(0.9);
  });

  it('un diff en el catálogo selecciona sólo los casos afectados', () => {
    const only = selectCases(cases, ['packages/catalog/roles/pmo/phases/shaping.md']).map((c) => c.case.id);
    expect(only).toContain('shaping-export-backlog-sin-confirmacion');
    expect(only).not.toContain('prd-envia-el-prd');
    expect(selectCases(cases, ['README.md'])).toEqual([]);
  });
});

describe('workflow de evals', () => {
  const wf = parse(readFileSync(join(ROOT, '.github/workflows/evals.yml'), 'utf8')) as {
    on: { pull_request: { paths: string[] }; workflow_dispatch?: unknown; schedule: Array<{ cron: string }> };
    jobs: { evals: { if: string; strategy: { matrix: { include: Array<{ target: string; secret: string; alt_secret: string }> } } } };
  };
  const text = readFileSync(join(ROOT, '.github/workflows/evals.yml'), 'utf8');

  it('corre en PRs que tocan catálogo, instrucciones o evals/, y no en otros', () => {
    expect(wf.on.pull_request.paths).toEqual([
      'packages/catalog/**',
      'CLAUDE.md',
      'AGENTS.md',
      '.claude/skills/**',
      '.claude/agents/**',
      'evals/**',
    ]);
  });

  it('PR: --changed-since origin/<base> y tope 0,5, sin --threshold fijo; semanal y manual: set completo', () => {
    expect(text).toContain('--changed-since "origin/$BASE_REF"');
    expect(text).toContain('trigger=pr');
    expect(text).toContain('trigger=schedule');
    expect(text).toContain('--report --trigger "$trigger"');
    expect(text).toContain('--max-budget-usd 0.5');
    expect(text).not.toContain('--threshold');
    expect(text).toContain('trigger=manual');
    expect(wf.on).toHaveProperty('workflow_dispatch');
    expect(wf.on.schedule[0]!.cron).toBe('0 6 * * 1');
  });

  it('no corre en forks y cada destino lee sólo su secret', () => {
    expect(wf.jobs.evals.if).toContain('github.event.pull_request.head.repo.full_name == github.repository');
    expect(wf.jobs.evals.strategy.matrix.include).toEqual([
      { target: 'claude', secret: 'ANTHROPIC_API_KEY', alt_secret: 'CLAUDE_CODE_OAUTH_TOKEN' },
      { target: 'opencode', secret: '', alt_secret: '' },
    ]);
    expect(text).toContain("matrix.target == 'claude' && secrets.ANTHROPIC_API_KEY");
    expect(text).toContain("matrix.target == 'claude' && secrets.CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).toContain('secrets[matrix.alt_secret]');
    expect(text).toContain('::warning title=Destino $TARGET salteado');
  });
});

describe('ejemplo para clientes (examples/evals/)', () => {
  it('la config y los casos del ejemplo son válidos y hay destinos de varios proveedores', () => {
    const cfg = loadEvalConfig(join(ROOT, 'examples/evals/config.yaml'));
    const providers = new Set(
      cfg.targets.flatMap((t) => Object.values(t.models).map((m) => m.split('/')[0] ?? m)),
    );
    expect(providers.has('openai')).toBe(true);
    expect(providers.has('google')).toBe(true);
    expect(providers.has('opencode')).toBe(true);
    expect(loadEvalCases(join(ROOT, 'examples/evals/catalog')).length).toBeGreaterThan(0);
    const wf = parse(readFileSync(join(ROOT, 'examples/evals/workflow.yml'), 'utf8')) as { on: unknown };
    expect(wf.on).toBeTruthy();
  });
});
