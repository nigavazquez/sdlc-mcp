import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMPACT_TOOLS, shapeResponse } from '../src/mcp/shape/index.js';

/**
 * Historia #113 (épica #105, RFC optimizer-tokens): ninguna instrucción del catálogo le
 * pide al agente leer de una respuesta compacta un campo que el contrato compacto quita.
 *
 * Las respuestas de las tools que cambian estado son compactas por defecto (#107): un
 * prompt que dice "claim_story devuelve la story con sus AC" manda al agente a buscar algo
 * que no está, y el agente improvisa. Lo que el compacto quita se pide al `detail`
 * (`get_implementation_context` / `get_flow_state`) o con `verbose:true`.
 *
 * Qué se mira, sin juicio sobre la prosa: cada bloque del catálogo (un párrafo o un ítem
 * de lista con sus sub-ítems) que nombra una tool compacta y, entre backticks, un campo que
 * el compacto de esa tool quita, tiene que nombrar también `detail`, `verbose` o la tool
 * del `detail`. Los campos quitados no se escriben a mano: salen de pasar una respuesta
 * completa por `shapeResponse`, así que si el contrato cambia, el test lo sigue.
 *
 * Los argumentos de una llamada (`submit_qa_results({story_id, results, …})`) no cuentan:
 * son lo que el agente manda, no lo que lee.
 */

const REPO = resolve(__dirname, '../../..');
const CATALOG_ROOT = join(REPO, 'packages/catalog');

type Data = Record<string, unknown>;

const FLOW_ID = 't1:demo:compact';
const STORY_ID = `${FLOW_ID}::1`;

/** Una story con todos los campos que la respuesta completa puede traer. */
const STORY: Data = {
  story_id: STORY_ID,
  flow_id: FLOW_ID,
  external_id: '1',
  external_url: 'https://example.test/issues/1',
  title: 'Historia',
  acceptance_criteria: ['a', 'b'],
  status: 'in_review',
  assignee: 'dev@example.test',
  target_repo: 'https://github.com/owner/repo',
  component: 'app',
  component_kind: 'app',
  pr_url: 'https://github.com/owner/repo/pull/1',
  qa_plan: {
    cases: [{ case_id: 'AC-1', description: 'a', ac_ref: 'AC-1', type: 'ac' }],
    generated_at: '2026-11-30T00:00:00Z',
  },
  qa_verdict: 'blocked',
  qa_block_reason: 'falla',
  qa_results: [{ case_id: 'AC-1', status: 'failed', evidence_url: 'https://ci.example.test/1' }],
  qa_envelope: { schema: 'sdlc.qa-result/v1' },
  review_envelope: { schema: 'sdlc.review/v1' },
  criteria_confirmed_by: 'pm@example.test',
  criteria_confirmed_at: '2026-11-30T00:00:00Z',
  criteria_self_signed: false,
  created_at: '2026-11-30T00:00:00Z',
  updated_at: '2026-11-30T00:00:00Z',
};

const FLOW: Data = {
  flow_id: FLOW_ID,
  project: 'demo',
  status: 'review',
  current_phase: 'review',
  rfc_ref: { url: 'https://example.test/rfc' },
  prd_ref: { url: 'https://example.test/prd' },
  architecture_mode: 'reuse',
  codebase_status: 'existing',
};

/** Borrador de backlog del flow (lo que el compacto resume a conteos). */
const DRAFT: Data = {
  epic: { title: 'Épica', description: 'd' },
  stories: [{ title: 'Historia', description: 'd', acceptance_criteria: ['a', 'b'], component: 'app' }],
  sha256: 'f'.repeat(64),
  submitted_by: 'pmo@example.test',
  submitted_at: '2026-11-30T00:00:00Z',
};
const REF = { external_id: '1', url: 'https://example.test/issues/1', raw: { id: 1 } };

const SKILL = { id: 'skill-x', version: '0.1.0', markdown: '# x' };

/** La `data` completa (verbose) de cada tool compacta, con el shape de su handler. */
const VERBOSE: Record<string, { data: Data; input?: Data }> = {
  claim_story: {
    data: {
      story: STORY,
      rfc_ref: FLOW.rfc_ref,
      epic_external_id: '9',
      architecture_mode: 'reuse',
      codebase_status: 'existing',
      target_repo: STORY.target_repo,
      component: 'app',
      component_kind: 'app',
      skills: [SKILL],
      idempotent: true,
      gate_lease: { lease_id: 'gl_x', expires_at: '2026-12-07T00:00:00Z' },
    },
  },
  get_implementation_context: {
    data: {
      story: STORY,
      rfc_ref: FLOW.rfc_ref,
      architecture_mode: 'reuse',
      codebase_status: 'existing',
      target_repo: STORY.target_repo,
      component: 'app',
      component_kind: 'app',
      pr_url: STORY.pr_url,
      rfc_excerpt: null,
      skills: [SKILL],
    },
  },
  report_progress: { data: { story: STORY } },
  generate_qa_plan: { data: { story: STORY, qa_plan: STORY.qa_plan } },
  submit_qa_results: { data: { story: STORY, verdict: 'passed', envelope: STORY.qa_envelope } },
  request_code_review: { data: { story: STORY, flow: FLOW }, input: { reviewer_ids: ['r@example.test'] } },
  submit_review_outcome: { data: { story: STORY, flow: FLOW, stories_pending: 0 } },
  block_story: { data: { story: STORY } },
  discard_story: { data: { story: STORY } },
  create_epic: { data: { epic_ref: REF, flow: { ...FLOW, status: 'rfc_ready', backlog_draft: DRAFT } } },
  create_stories: {
    data: {
      story_refs: [REF, { ...REF, external_id: '2' }],
      criteria_confirmed: { by: 'pm@example.test', at: '2026-11-30T00:00:00Z', self_signed: false },
    },
  },
  sync_backlog: {
    data: {
      flow: { ...FLOW, status: 'backlog_ready', backlog_draft: DRAFT },
      backlog: { epic: REF, stories: [REF], subtasks: [REF] },
    },
  },
  submit_change_note: {
    data: {
      flow: FLOW,
      validation: { ok: true, issues: [], body: 'nota', repro: 'npm test' },
      published: true,
      epic_id: '1',
      story_refs: [REF],
    },
  },
  get_flow_state: {
    data: {
      flow: {
        ...FLOW,
        tenant_id: 't1',
        slug: 'compact',
        created_at: '2026-11-30T00:00:00Z',
        prd_ref: { url: 'https://example.test/prd', repo_path: 'docs/prd.md', sha256: 'a'.repeat(64), gdoc_id: 'g1', external_id: 'e1' },
        rfc_ref: { url: 'https://example.test/rfc', repo_path: 'docs/rfc.md', sha256: 'b'.repeat(64), gdoc_id: 'g2', external_id: 'e2' },
        backlog_draft: DRAFT,
      },
      workspace: { workspace_id: 'demo' },
      approvals: {
        prd: { sha256: 'a'.repeat(64), approved_by: 'pm', approved_at: '2026-11-30T00:00:00Z', self_signed: false, doc_status: { status: 'updated', attempts: 1, at: '2026-11-30T00:00:00Z' } },
        rfc: { sha256: 'b'.repeat(64), approved_by: 'pm', approved_at: '2026-11-30T00:00:00Z', self_signed: false, doc_status: { status: 'failed', attempts: 3, at: '2026-11-30T00:00:00Z', error: 'x' } },
      },
      pending_approval: null,
      recent_events: [{ type: 'story.claimed', ts: '2026-11-30T00:00:00Z', actor: 'dev', payload: { story_id: STORY_ID } }],
    },
  },
};

/**
 * Las claves de un valor hasta `depth` niveles: los campos de `data` y los de lo que
 * cuelga directo de ahí (`story.*`, `flow.*`, `recent_events[].*`). Más adentro están
 * los shapes de lo que el agente manda (`results[].evidence_url`, `review.schema`), que
 * el catálogo nombra para describir el input, no la respuesta.
 */
function keysOf(value: unknown, depth = 2, into = new Set<string>()): Set<string> {
  if (depth === 0) return into;
  if (Array.isArray(value)) {
    for (const v of value) keysOf(v, depth, into);
  } else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      into.add(k);
      keysOf(v, depth - 1, into);
    }
  }
  return into;
}

interface Contract {
  /** Campos que la respuesta completa trae y la compacta no. */
  removed: Set<string>;
  /** Lo que tiene que aparecer en el bloque para que la lectura apunte a otro lado. */
  pointers: string[];
}

function contracts(): Record<string, Contract> {
  return Object.fromEntries(
    COMPACT_TOOLS.map((tool) => {
      const fixture = VERBOSE[tool];
      if (!fixture) throw new Error(`Falta el fixture completo de ${tool} en este test`);
      const { response } = shapeResponse(tool, { ok: true, data: fixture.data, next_actions: [] }, { input: fixture.input });
      const compact = response as { data: Data; detail?: string };
      // Lo que el compacto conserva, a cualquier profundidad: un campo que sigue estando no se
      // marca aunque haya cambiado de lugar (`story.status` → `status`).
      const kept = keysOf(compact.data, Infinity);
      // get_flow_state (#609) quita campos un nivel más adentro (`flow.prd_ref.gdoc_id`, `approvals.*.doc_status`).
      const removed = new Set([...keysOf(fixture.data, tool === 'get_flow_state' ? 3 : 2)].filter((k) => !kept.has(k)));
      const pointers = ['`detail`', 'verbose'];
      if (tool === 'get_flow_state') {
        // Es su propio detail: no lo repite, ahí sólo vale `verbose`.
        expect(compact.detail, 'get_flow_state no trae detail').toBeUndefined();
      } else {
        const detailTool = compact.detail!.split('(')[0]!;
        if (detailTool !== tool) pointers.push(detailTool);
      }
      return [tool, { removed, pointers }];
    }),
  );
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith('.md') ? [path] : [];
  });
}

/** El markdown sin el frontmatter (ahí `next_actions` nombra tools, no campos). */
function body(text: string): { text: string; offset: number } {
  const m = /^---\n[\s\S]*?\n---\n/.exec(text);
  if (!m) return { text, offset: 0 };
  return { text: text.slice(m[0].length), offset: m[0].split('\n').length - 1 };
}

interface Block {
  line: number;
  text: string;
}

/**
 * Párrafos e ítems de lista de primer nivel, cada uno con sus líneas de continuación y
 * sus sub-ítems (lo indentado pertenece al ítem de arriba).
 */
function blocksOf(markdown: string, firstLine = 1): Block[] {
  const blocks: Block[] = [];
  let current: Block | undefined;
  markdown.split('\n').forEach((line, i) => {
    const starts = /^(?:\d+\.|[-*])\s/.test(line) || /^#/.test(line);
    if (!line.trim()) {
      current = undefined;
      return;
    }
    if (!current || starts) {
      current = { line: firstLine + i, text: line };
      blocks.push(current);
      return;
    }
    current.text += `\n${line}`;
  });
  return blocks;
}

const IDENT = /[A-Za-z_][A-Za-z0-9_]*/g;
const CALL = /[a-z][a-z0-9_]*\([^)]*\)/g;

/** Los campos que el bloque nombra entre backticks, sin los argumentos de las llamadas. */
function fieldsNamed(block: string): Set<string> {
  const out = new Set<string>();
  for (const m of block.matchAll(/`([^`]+)`/g)) {
    for (const id of m[1]!.replace(CALL, ' ').match(IDENT) ?? []) out.add(id);
  }
  return out;
}

function toolsNamed(block: string, tools: string[]): string[] {
  return tools.filter((t) => new RegExp(`\\b${t}\\b`).test(block));
}

/** Los problemas de un bloque: una línea por campo que se lee de donde no está. */
function readsRemovedField(block: string, byTool: Record<string, Contract>): string[] {
  const fields = fieldsNamed(block);
  return toolsNamed(block, Object.keys(byTool)).flatMap((tool) => {
    const { removed, pointers } = byTool[tool]!;
    if (pointers.some((p) => block.includes(p))) return [];
    return [...fields].filter((f) => removed.has(f)).map((f) => `${tool} no trae \`${f}\` en su respuesta compacta`);
  });
}

function catalogProblems(byTool: Record<string, Contract>): string[] {
  return walk(CATALOG_ROOT)
    .filter((f) => !f.includes('node_modules') && !f.includes('/dist/'))
    .flatMap((file) => {
      const { text, offset } = body(readFileSync(file, 'utf8'));
      return blocksOf(text, offset + 1).flatMap((b) =>
        readsRemovedField(b.text, byTool).map((p) => `${relative(REPO, file)}:${b.line} ${p}`),
      );
    });
}

describe('las instrucciones del catálogo leen de las respuestas compactas sólo lo que traen (#113)', () => {
  it('los contratos salen del proyector: cada tool compacta quita algo y sabe dónde está', () => {
    const byTool = contracts();
    expect(Object.keys(byTool).sort()).toEqual([...COMPACT_TOOLS].sort());
    expect([...byTool.claim_story!.removed]).toEqual(
      expect.arrayContaining(['story', 'acceptance_criteria', 'rfc_ref', 'architecture_mode', 'codebase_status']),
    );
    expect(byTool.claim_story!.removed.has('gate_lease')).toBe(false);
    expect(byTool.claim_story!.pointers).toContain('get_implementation_context');
    expect([...byTool.get_flow_state!.removed]).toEqual(
      expect.arrayContaining(['payload']),
    );
    expect(byTool.get_flow_state!.removed.has('backlog_draft')).toBe(false);
    // Planificación (#172): lo que el catálogo sigue leyendo está en el compacto.
    for (const tool of ['create_epic', 'create_stories', 'sync_backlog']) {
      expect(byTool[tool]!.pointers, tool).toEqual(expect.arrayContaining(['`detail`', 'verbose', 'get_flow_state']));
      for (const kept of ['external_id', 'url', 'flow_id', 'status', 'story_refs', 'epic_ref', 'story_count']) {
        expect(byTool[tool]!.removed.has(kept), `${tool} quita ${kept}`).toBe(false);
      }
    }
    expect([...byTool.sync_backlog!.removed]).toEqual(expect.arrayContaining(['backlog', 'subtasks']));
    expect(byTool.get_flow_state!.pointers).not.toContain('get_flow_state');
  });

  it('el chequeo agarra el prompt de implement anterior al contrato compacto', () => {
    const viejo = [
      '1. Llamá `claim_story({story_id, developer_id})`. El server devuelve:',
      '   - `story` completa (con AC) y `rfc_ref`, `epic_external_id`.',
      '   - `architecture_mode` y `codebase_status` del flow.',
    ].join('\n');
    const [block] = blocksOf(viejo);
    expect(readsRemovedField(block!.text, contracts())).toEqual(
      expect.arrayContaining([
        'claim_story no trae `story` en su respuesta compacta',
        'claim_story no trae `rfc_ref` en su respuesta compacta',
        'claim_story no trae `architecture_mode` en su respuesta compacta',
      ]),
    );
    // Con el puntero al detail, el mismo bloque pasa.
    expect(readsRemovedField(`${block!.text}\n   Lo pedís a \`get_implementation_context\`.`, contracts())).toEqual([]);
  });

  it('los argumentos de una llamada no cuentan como campos leídos', () => {
    const block = '7. `submit_qa_results({story_id, results, envelope, verdict:"passed"})` cierra el work item.';
    expect(readsRemovedField(block, contracts())).toEqual([]);
  });

  it('ningún bloque del catálogo lee de una respuesta compacta un campo que no trae', () => {
    expect(catalogProblems(contracts())).toEqual([]);
  });
});
