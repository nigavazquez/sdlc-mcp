import { resolve } from 'node:path';
import { writeFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Flow } from '@sdlc/core';
import type { TenantCtx, PullRequestAdapter } from '@sdlc/adapters-contracts';
import { Catalog, type CatalogSnapshot } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import { ConfigBackedTaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { InMemoryIntegrationConfigStore } from '../src/integrations/in-memory.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { buildToolRegistry, type ToolRegistry } from '../src/mcp/tools/index.js';
import { buildMcpServer } from '../src/mcp/server.js';
import { catalogRefSourceFrom, InMemoryCatalogClaims } from '../src/mcp/shape/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { reviewOk } from './helpers/review-envelope.js';
import { seedFlowStatus } from './helpers/flow-status.js';

/**
 * Test de presupuesto de tokens (historia #112, épica #105, RFC optimizer-tokens § Observability).
 * Sucesor de la medición descartable `zz-measure-tokens`.
 *
 * Seam: el borde MCP (`buildMcpServer` con `catalogRefs`) con un cliente MCP real sobre un
 * transport en memoria. Se mide el texto que recibe Claude Code con el catálogo declarado
 * (digest vigente y todos los sha) de dos formas: en `catalog` en cada llamada, y por
 * claim de sesión (`PUT /catalog/claim`, historia #131) con las llamadas sin `catalog`,
 * que es como lo declara hoy el CLI.
 *
 * Conversión: **3,5 bytes por token**, la misma de la medición que fijó el baseline del PRD
 * (21,6k tokens). Se cuentan bytes UTF-8 y no caracteres: con acentos el byte es más que el
 * carácter, así que la estimación queda del lado conservador. Los topes por tool van en
 * bytes, que es determinístico (Open Question del RFC).
 *
 * `TOKEN_BUDGET_OUT=/ruta.json` escribe el reporte completo.
 */

const CATALOG_ROOT = resolve(__dirname, '../../../packages/catalog');

/** North Star del PRD: tokens de respuesta por historia completa. */
const STORY_BUDGET_TOKENS = 3_000;
/**
 * Las dos llamadas que #587 suma a la historia de referencia: el contexto que lee el QA
 * (in_review, con plan) y el que lee el review (qa_passed, con resultados).
 */
const CONTEXT_EXTRA_KEYS = ['get_implementation_context (QA)', 'get_implementation_context (review)'] as const;
/**
 * Tope de la historia con esas dos llamadas. Las 13 de antes ya llegaban a 2.992 tokens, así
 * que lo que entra con las dos lecturas nuevas sólo cabe si otra cosa baja: este tope queda
 * explícito hasta que el seguimiento del #575 recorte el resto (get_flow_state, role prompts).
 */
const STORY_WITH_CONTEXTS_BUDGET_TOKENS = 4_074;
/**
 * get_flow_state compacto de la historia de referencia (#609). Antes pesaba 1.322 B; el tope
 * fijo es el 70 % de eso (al menos 30 % menos). Medido: 916 B. El tope de las 15 llamadas
 * (4.074 tokens) es lo medido tras el recorte (3.994) más 2 %.
 */
const FLOW_STATE_BEFORE_BYTES = 1_322;
const FLOW_STATE_CAP_BYTES = 925;
const BYTES_PER_TOKEN = 3.5;
const tokensOf = (bytes: number) => Math.ceil(bytes / BYTES_PER_TOKEN);

/**
 * Baseline de cada tool que cambia estado en la historia de referencia, en bytes:
 * resultado crudo del handler con `JSON.stringify(result, null, 2)`, el shape que viajaba
 * por MCP antes de la épica (catálogo 0.14.2, gate prendido). Lo recalcula el propio test
 * en `baseline` y falla si el baseline vivo se aleja: así el tope no queda fijado contra
 * un número que ya no describe nada.
 *
 * Los topes son constantes explícitas en `CAP_BYTES`, NO se derivan de este baseline: si se
 * calcularan (10%) al subir el baseline el tope subiría solo y un crecimiento de la respuesta
 * pasaría sin que nadie lo decida. Subir un tope es una decisión explícita: se edita
 * `CAP_BYTES` a propósito, en el PR que hace crecer la respuesta. El baseline sólo se
 * contrasta con el shape vivo (±15%): si deriva, el test falla y obliga a volver a medir y
 * actualizar este baseline; los topes `CAP_BYTES` no se mueven con él.
 */
const BASELINE_BYTES: Record<string, number> = {
  claim_story: 13_688,
  'report_progress in_progress': 1_239,
  'report_progress in_review': 1_304,
  generate_qa_plan: 4_457,
  submit_qa_results: 4_735,
  request_code_review: 5_292,
  submit_review_outcome: 5_564,
  // #587: get_implementation_context en dev (claimed), QA (in_review con plan) y review (qa_passed con resultados).
  get_implementation_context: 10_156,
  'get_implementation_context (QA)': 11_887,
  'get_implementation_context (review)': 13_336,
};
/**
 * Topes por tool en bytes. Valores de antes del PR #234 (10% del baseline de entonces, con
 * piso de 256 B decidido en la historia #112); claim_story queda en 1.141 B.
 */
const CAP_BYTES: Readonly<Record<string, number>> = {
  claim_story: 1_141,
  'report_progress in_progress': 256,
  'report_progress in_review': 256,
  generate_qa_plan: 445,
  submit_qa_results: 473,
  request_code_review: 529,
  submit_review_outcome: 556,
  get_implementation_context: 1_600,
  'get_implementation_context (QA)': 1_950,
  'get_implementation_context (review)': 2_750,
};
const capOf = (key: string) => CAP_BYTES[key]!;

/** Llamadas de la historia de referencia: las 13 de antes más el contexto del QA y el del review (#587). Un compacto que obliga a más consultas, falla. */
const MAX_CALLS = 15;

/** Fases de planificación: el prompt de rol se pide una vez por flow. */
const PLANNING_PHASES = [
  ['product-manager', 'prd-draft'],
  ['product-manager', 'prd-validate'],
  ['tech-lead', 'rfc-draft'],
  ['tech-lead', 'rfc-validate'],
  ['pmo', 'shaping'],
  ['product-manager', 'acceptance-review'],
] as const;

const base = { tenantId: 't1', workspaces: ['demo'] } as const;
const pm = (): TenantCtx => testCtx({ ...base, userId: 'pam', roles: ['product-manager', 'tech-lead', 'pmo'] });
const dev = (): TenantCtx => testCtx({ ...base, userId: 'alice', roles: ['developer'] });
const qa = (): TenantCtx => testCtx({ ...base, userId: 'quincy', roles: ['qa'] });
const rev = (): TenantCtx => testCtx({ ...base, userId: 'lead', roles: ['tech-lead', 'reviewer'] });

const RFC = `---
architecture_mode: hybrid
codebase_status: existing
components:
  - name: web
    kind: app
    repo: https://github.com/acme/web
---

# RFC: Galería de casos

## Context
Implementa el feature del PRD sobre la web existente.

## Architecture context

### Architecture mode
Hybrid: extendemos la web existente.

### Existing components reused
- src/components/Navigation

### Codebase context
Astro + TS, convenciones kebab-case.

### Integration points
- Navegación principal.

## Goals
- Galería navegable, LCP < 2.5s.

## Non-goals
- CMS.

## Design
Páginas estáticas por caso con imágenes optimizadas.
Componente de galería reutilizable.
Rutas por slug.

## Risks
Peso de imágenes: M/M, mitigado con formatos modernos.
SEO: L/M, mitigado con metadatos.
Accesibilidad: M/M, mitigado con test de contraste.

## Rollout
Deploy directo, sin flag.

## Rollback
Revertir el PR.
`;
const PRD = `# PRD: Galería de casos

## Problem
Los visitantes no pueden ver casos de éxito porque la web no los muestra.

## Users
- Prospecto B2B evaluando proveedores.

## Success Metrics
| Métrica | Baseline | Target | Plazo |
|---|---|---|---|
| Leads desde casos | 0 | 10/mes | 60 días |

## Scope
- Galería de casos.

## Out of Scope
- Blog.

## Risks
| Riesgo | Probabilidad | Impacto | Mitigación |
| Peso | M | M | WebP |
`;

/** La historia de referencia: 5 criterios con el largo típico de una historia real. */
const ACS = [
  'Dado un visitante en la home, cuando hace click en "Casos", entonces ve la galería con al menos 3 casos y su miniatura.',
  'Dado un caso publicado, cuando se abre su página, entonces se muestran título, cliente anonimizado, problema, solución y resultados.',
  'Las imágenes se sirven en formato moderno con ancho máximo de 1440px y texto alternativo descriptivo.',
  'El contraste de texto sobre fondo cumple WCAG AA (4.5:1) en todos los componentes nuevos.',
  'La navegación principal marca el ítem activo y funciona con teclado.',
];
const DESC =
  'Como prospecto B2B quiero ver casos de éxito anonimizados con capturas reales para evaluar la calidad del trabajo antes de contactar. La página de cada caso sigue la estructura problema → solución → resultados y enlaza a la galería. '.repeat(
    2,
  );
const PR_URL = 'https://github.com/acme/web/pull/7';

const fakePr: PullRequestAdapter = {
  kind: 'github',
  parsePrUrl: (url: string) => {
    const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url)!;
    return { url, pr_id: m[3]!, _parsed: { owner: m[1]!, repo: m[2]!, number: m[3]! } };
  },
  requestReview: async () => {},
  submitOutcome: async () => {},
  getPullRequest: async (ref) => ({ pr_id: ref.pr_id, url: ref.url, title: 'PR', status: 'open', created_by: 'alice' }),
  getFileAtRef: async () => null,
  getChangedLines: async () => new Map(),
  publishReview: async () => ({ published_inline: 0, already_open: 0 }),
  resolveFindingThreads: async () => ({ resolved: 0 }),
};

interface Row {
  /** Tool y, si hace falta distinguir, el paso (`report_progress in_review`). */
  key: string;
  bytes: number;
  tokens: number;
}

interface Report {
  catalog_version: string;
  /** La misma historia con verbose:true en cada llamada (el shape completo, medido en la misma corrida). */
  verbose_rows: Row[];
  /** La misma historia con el catálogo declarado por claim de sesión (historia #131). */
  claim: { story: Row[]; story_bytes: number; story_tokens: number; logs: Array<Record<string, unknown>> };
  story: Row[];
  story_bytes: number;
  story_tokens: number;
  calls: number;
  baseline: Row[];
  baseline_tokens: number;
  caps: Array<{ key: string; bytes: number; cap: number; baseline_live: number }>;
  read_first: Array<{ phase: string; read_first_tokens: number; bundle_tokens: number; saving: number }>;
  logs: Array<Record<string, unknown>>;
}

/** Flow con PRD, RFC, épica y una historia lista para implementar (no se mide). */
async function seedFlow(reg: ToolRegistry, store: InMemoryFlowStore): Promise<{ flowId: string; sid: string }> {
  const h = (name: string, input: unknown, ctx: TenantCtx) => reg.get(name)!.handler(input as never, ctx) as Promise<any>;
  const started = await h('start_flow', { project: 'demo', title: 'Galería', initiative_type: 'feature' }, pm());
  const flowId = (started.data as Flow).flow_id;
  await h('submit_prd', { flow_id: flowId, prd_markdown: PRD, repo_path: 'docs/prd.md' }, pm());
  await h('submit_rfc', { flow_id: flowId, rfc_markdown: RFC, repo_path: 'docs/rfc.md' }, pm());
  await h('create_epic', { flow_id: flowId, epic: { title: 'Galería', description: 'epic' } }, pm());
  const epicId = (await store.getFlow(flowId))!.epic_external_id!;
  await h(
    'create_stories',
    {
      flow_id: flowId,
      epic_id: epicId,
      stories: [{ title: 'Galería de casos', description: DESC, acceptance_criteria: ACS, component: 'web' }],
    },
    pm(),
  );
  const sid = (await store.listStoriesByFlow(flowId))[0]!.story_id;
  return { flowId, sid };
}

/** Un paso de la historia de referencia: quién llama, qué tool y con qué input. */
type Step = { key: string; tool: string; as: () => TenantCtx; input: (s: StoryState) => Record<string, unknown> };
interface StoryState {
  flowId: string;
  sid: string;
  cases: string[];
}

/** claim → QA → review → merge, como la lleva el agente. */
const STORY: Step[] = [
  { key: 'get_flow_state', tool: 'get_flow_state', as: dev, input: (s) => ({ flow_id: s.flowId }) },
  {
    key: 'get_role_prompt developer/implement',
    tool: 'get_role_prompt',
    as: dev,
    input: (s) => ({ role: 'developer', phase: 'implement', flow_id: s.flowId }),
  },
  { key: 'claim_story', tool: 'claim_story', as: dev, input: (s) => ({ story_id: s.sid, developer_id: 'alice' }) },
  { key: 'get_implementation_context', tool: 'get_implementation_context', as: dev, input: (s) => ({ story_id: s.sid }) },
  {
    key: 'report_progress in_progress',
    tool: 'report_progress',
    as: dev,
    input: (s) => ({ story_id: s.sid, status: 'in_progress' }),
  },
  {
    key: 'report_progress in_review',
    tool: 'report_progress',
    as: dev,
    input: (s) => ({ story_id: s.sid, status: 'in_review', pr_url: PR_URL }),
  },
  {
    key: 'get_role_prompt qa/qa',
    tool: 'get_role_prompt',
    as: qa,
    input: (s) => ({ role: 'qa', phase: 'qa', flow_id: s.flowId }),
  },
  { key: 'generate_qa_plan', tool: 'generate_qa_plan', as: qa, input: (s) => ({ story_id: s.sid }) },
  // El QA lee el contexto con la historia en in_review y el plan generado (#587).
  { key: 'get_implementation_context (QA)', tool: 'get_implementation_context', as: qa, input: (s) => ({ story_id: s.sid }) },
  {
    key: 'submit_qa_results',
    tool: 'submit_qa_results',
    as: qa,
    input: (s) => ({
      story_id: s.sid,
      results: s.cases.map((id) => ({
        case_id: id,
        status: 'passed',
        evidence_url: `https://ci.acme-corp.dev/runs/${id.toLowerCase()}`,
      })),
      envelope: {
        schema: 'sdlc.qa-result/v1',
        test_command: 'pnpm test',
        test_exit_code: 0,
        test_output_hash: `sha256:${'a'.repeat(64)}`,
        acceptance_criteria: `${ACS.length}/${ACS.length}`,
      },
      verdict: 'passed',
    }),
  },
  {
    key: 'request_code_review',
    tool: 'request_code_review',
    as: qa,
    input: (s) => ({ story_id: s.sid, reviewer_ids: ['rob'] }),
  },
  // El reviewer lo lee con la historia en qa_passed y los resultados cargados (#587).
  { key: 'get_implementation_context (review)', tool: 'get_implementation_context', as: rev, input: (s) => ({ story_id: s.sid }) },
  {
    key: 'get_role_prompt reviewer/review',
    tool: 'get_role_prompt',
    as: rev,
    input: (s) => ({ role: 'reviewer', phase: 'review', flow_id: s.flowId }),
  },
  {
    key: 'submit_review_outcome',
    tool: 'submit_review_outcome',
    as: rev,
    input: (s) => ({ story_id: s.sid, outcome: 'approved', review: reviewOk() }),
  },
  { key: 'get_flow_state (cierre)', tool: 'get_flow_state', as: rev, input: (s) => ({ flow_id: s.flowId }) },
];

/** Un borrador de backlog de tamaño real (decenas de KB): lo que no tiene que viajar en las tools de historia. */
function bigBacklogDraft() {
  const stories = Array.from({ length: 12 }, (_, i) => ({
    title: `Historia ${i + 1} del backlog`,
    description: DESC,
    acceptance_criteria: ACS,
    component: 'web',
  }));
  return {
    epic: { title: 'Galería', description: DESC },
    stories,
    sha256: 'f'.repeat(64),
    submitted_by: 'pam',
    submitted_at: '2026-12-01T00:00:00.000Z',
  } as never;
}

function newRegistry(catalog: Catalog) {
  const store = new InMemoryFlowStore();
  const registry = buildToolRegistry({
    catalog,
    store,
    taskSystemProvider: new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: new InMemoryTaskSystemAdapter(),
    }),
    pullRequestProvider: { resolve: async () => fakePr },
    // Como en producción: claim_story emite gate_lease, y el compacto lo conserva.
    gate: { store: new InMemoryGateStore(), enabled: true },
  });
  return { store, registry };
}

/**
 * La historia por el borde MCP con el catálogo declarado: `input` lo pone en `catalog` en
 * cada llamada; `claim` lo guarda una vez por usuario (como el SessionStart del CLI) y las
 * llamadas no lo traen.
 */
async function runOverMcp(
  catalog: Catalog,
  snapshot: CatalogSnapshot,
  via: 'input' | 'claim' = 'input',
  opts: { verbose?: boolean; backlogDraft?: boolean } = {},
) {
  const { store, registry } = newRegistry(catalog);
  const { flowId, sid } = await seedFlow(registry, store);
  if (opts.backlogDraft) await store.updateFlow(flowId, { backlog_draft: bigBacklogDraft() });
  let as: () => TenantCtx = dev;
  const logs: Array<Record<string, unknown>> = [];
  const declared = { digest: snapshot.manifest.digest, have: snapshot.manifest.entries.map((e) => e.sha256) };
  const claims = new InMemoryCatalogClaims();
  if (via === 'claim') for (const who of [dev, qa, rev]) claims.put(who(), declared);
  const server = buildMcpServer({
    registry,
    resolveCtx: () => as(),
    catalogRefs: catalogRefSourceFrom(catalog),
    catalogClaims: claims,
    logger: { info: (obj) => logs.push(obj), warn: (obj) => logs.push(obj) },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'token-budget', version: '0' });
  await client.connect(clientTransport);

  const state: StoryState = { flowId, sid, cases: [] };
  const rows: Row[] = [];
  const bodies: Array<[string, string]> = [];
  for (const step of STORY) {
    as = step.as;
    const args = {
      ...(via === 'input' ? { ...step.input(state), catalog: declared } : step.input(state)),
      ...(opts.verbose ? { verbose: true } : {}),
    };
    const res = await client.callTool({ name: step.tool, arguments: args });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    const body = JSON.parse(text) as { ok: boolean; error?: string; data?: any };
    if (!body.ok) throw new Error(`${step.key}: ${body.error}`);
    if (step.tool === 'generate_qa_plan') state.cases = body.data.qa_plan.cases.map((c: { case_id: string }) => c.case_id);
    const bytes = Buffer.byteLength(text, 'utf8');
    rows.push({ key: step.key, bytes, tokens: tokensOf(bytes) });
    bodies.push([step.tool, text]);
  }
  await client.close();
  return { rows, logs, bodies };
}

/** La misma historia contra el handler crudo, serializada como antes de la épica. */
async function runBaseline(catalog: Catalog): Promise<Row[]> {
  const { store, registry } = newRegistry(catalog);
  const { flowId, sid } = await seedFlow(registry, store);
  const state: StoryState = { flowId, sid, cases: [] };
  const rows: Row[] = [];
  for (const step of STORY) {
    const out = (await registry.get(step.tool)!.handler(step.input(state) as never, step.as())) as any;
    if (!out.ok) throw new Error(`${step.key}: ${out.error}`);
    if (step.tool === 'generate_qa_plan') state.cases = out.data.qa_plan.cases.map((c: { case_id: string }) => c.case_id);
    const bytes = Buffer.byteLength(JSON.stringify(out, null, 2), 'utf8');
    rows.push({ key: step.key, bytes, tokens: tokensOf(bytes) });
  }
  return rows;
}

/** KPI 5 del PRD: tokens de `read_first` (rol + fase) frente al bundle completo, por fase. */
async function readFirstKpi(catalog: Catalog, snapshot: CatalogSnapshot) {
  const { store, registry } = newRegistry(catalog);
  const { flowId } = await seedFlow(registry, store);
  const out: Report['read_first'] = [];
  for (const [role, phase] of PLANNING_PHASES) {
    const bundle = (await registry.get('get_role_prompt')!.handler({ role, phase, flow_id: flowId } as never, pm())) as any;
    if (!bundle.ok) throw new Error(`get_role_prompt ${role}/${phase}: ${bundle.error}`);
    // El bundle completo de hoy, como viaja sin catálogo local (sin indentación).
    const bundleBytes = Buffer.byteLength(JSON.stringify(bundle), 'utf8');
    const files = [`roles/${role}/role.md`, `roles/${role}/phases/${phase}.md`];
    let readFirstBytes = 0;
    for (const f of files) {
      const content = snapshot.files[f];
      if (content === undefined) throw new Error(`falta ${f} en el snapshot del catálogo`);
      readFirstBytes += Buffer.byteLength(content, 'utf8');
    }
    const read_first_tokens = tokensOf(readFirstBytes);
    const bundle_tokens = tokensOf(bundleBytes);
    out.push({
      phase: `${role}/${phase}`,
      read_first_tokens,
      bundle_tokens,
      saving: Math.round((1 - read_first_tokens / bundle_tokens) * 1000) / 1000,
    });
  }
  return out;
}

describe('presupuesto de tokens de la historia de referencia (#112)', () => {
  let report: Report;

  beforeAll(async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const snapshot = await catalog.snapshot();
    const [{ rows, logs }, byClaim, baseline, readFirst, verbose] = await Promise.all([
      runOverMcp(catalog, snapshot),
      runOverMcp(catalog, snapshot, 'claim'),
      runBaseline(catalog),
      readFirstKpi(catalog, snapshot),
      runOverMcp(catalog, snapshot, 'input', { verbose: true }),
    ]);
    const storyBytes = rows.reduce((a, r) => a + r.bytes, 0);
    const claimBytes = byClaim.rows.reduce((a, r) => a + r.bytes, 0);
    report = {
      catalog_version: snapshot.manifest.version,
      verbose_rows: verbose.rows,
      claim: { story: byClaim.rows, story_bytes: claimBytes, story_tokens: tokensOf(claimBytes), logs: byClaim.logs },
      story: rows,
      story_bytes: storyBytes,
      story_tokens: tokensOf(storyBytes),
      calls: rows.length,
      baseline,
      baseline_tokens: tokensOf(baseline.reduce((a, r) => a + r.bytes, 0)),
      caps: Object.keys(BASELINE_BYTES).map((key) => ({
        key,
        bytes: rows.find((r) => r.key === key)!.bytes,
        cap: capOf(key),
        baseline_live: baseline.find((r) => r.key === key)!.bytes,
      })),
      read_first: readFirst,
      logs,
    };

    // El reporte es la salida del test: se lee en el log de CI.
    const lines = [
      `catálogo ${report.catalog_version} · ${BYTES_PER_TOKEN} bytes/token`,
      `historia de referencia: ${report.story_tokens} tokens (${report.story_bytes} B) en ${report.calls} llamadas · baseline ${report.baseline_tokens} tokens · presupuesto ${STORY_BUDGET_TOKENS}`,
      ...rows.map((r) => `  ${r.key.padEnd(38)} ${String(r.bytes).padStart(6)} B ${String(r.tokens).padStart(5)} tok`),
      `con el catálogo declarado por claim de sesión (#131): ${report.claim.story_tokens} tokens (${report.claim.story_bytes} B)`,
      'topes por tool (bytes, constantes explícitas):',
      ...report.caps.map((c) => `  ${c.key.padEnd(38)} ${String(c.bytes).padStart(6)} / ${c.cap} (baseline ${c.baseline_live})`),
      'read_first vs bundle completo (KPI 5):',
      ...readFirst.map(
        (k) => `  ${k.phase.padEnd(38)} ${String(k.read_first_tokens).padStart(5)} / ${k.bundle_tokens} tok (−${(k.saving * 100).toFixed(1)}%)`,
      ),
    ];
    console.log(`[token-budget]\n${lines.join('\n')}`);
    if (process.env.TOKEN_BUDGET_OUT) writeFileSync(process.env.TOKEN_BUDGET_OUT, JSON.stringify(report, null, 2));
  });

  const withoutExtra = (rows: Row[]) => tokensOf(rows.filter((r) => !CONTEXT_EXTRA_KEYS.includes(r.key as never)).reduce((a, r) => a + r.bytes, 0));

  it(`el total de la historia con catalog declarado no supera ${STORY_BUDGET_TOKENS} tokens estimados (AC1)`, () => {
    // Las llamadas de siempre, con get_implementation_context del dev ya compacto.
    expect(withoutExtra(report.story)).toBeLessThanOrEqual(STORY_BUDGET_TOKENS);
  });

  it(`con el contexto del QA (in_review, con plan) y el del review (qa_passed, con resultados) la historia no supera ${STORY_WITH_CONTEXTS_BUDGET_TOKENS} tokens (#587)`, () => {
    for (const key of CONTEXT_EXTRA_KEYS) expect(report.story.map((r) => r.key), key).toContain(key);
    expect(report.story_tokens).toBeLessThanOrEqual(STORY_WITH_CONTEXTS_BUDGET_TOKENS);
  });

  it(`con el catálogo declarado por claim de sesión, la historia tampoco supera ${STORY_BUDGET_TOKENS} tokens (#131)`, () => {
    expect(withoutExtra(report.claim.story)).toBeLessThanOrEqual(STORY_BUDGET_TOKENS);
    expect(report.claim.story_tokens).toBeLessThanOrEqual(STORY_WITH_CONTEXTS_BUDGET_TOKENS);
    // Por claim viaja lo mismo que declarándolo en cada llamada: el input no se mide.
    expect(report.claim.story.map((r) => r.bytes)).toEqual(report.story.map((r) => r.bytes));
    const withCatalog = report.claim.logs.filter(
      (l) => l.evt === 'response' && ['claim_story', 'get_implementation_context', 'get_role_prompt'].includes(l.tool as string),
    );
    expect(withCatalog.length).toBeGreaterThan(0);
    for (const l of withCatalog) expect(l, l.tool as string).toMatchObject({ catalog_hit: true, catalog_source: 'claim' });
  });

  it('get_implementation_context del QA y del review pesan al menos 25 % menos que con verbose:true (#587)', () => {
    for (const key of CONTEXT_EXTRA_KEYS) {
      const compact = report.story.find((r) => r.key === key)!.bytes;
      const full = report.verbose_rows.find((r) => r.key === key)!.bytes;
      console.log(`[token-budget] ${key}: ${compact} B compacto vs ${full} B verbose (${((compact / full) * 100).toFixed(1)} %, tope 75 %)`);
      expect(compact, `${key}: ${compact} B compacto vs ${full} B verbose`).toBeLessThanOrEqual(full * 0.75);
    }
  });

  it('get_flow_state de la historia de referencia pesa al menos 30 % menos que 1.322 B y tiene tope fijo (#609)', () => {
    expect(FLOW_STATE_CAP_BYTES).toBeLessThanOrEqual(Math.floor(FLOW_STATE_BEFORE_BYTES * 0.7));
    const rows = report.story.filter((r) => r.key.startsWith('get_flow_state'));
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.bytes, r.key).toBeLessThanOrEqual(FLOW_STATE_CAP_BYTES);
  });

  it('cada tool que cambia estado queda en su tope fijo en bytes (AC2)', () => {
    const over = report.caps.filter((c) => c.bytes > c.cap).map((c) => `${c.key}: ${c.bytes} B > ${c.cap} B`);
    expect(over).toEqual([]);
  });

  it('el baseline de los topes sigue describiendo el shape crudo de hoy (±15%)', () => {
    // La deriva del shape vivo obliga a volver a medir y actualizar BASELINE_BYTES a propósito;
    // los topes CAP_BYTES no se mueven con el baseline.
    for (const c of report.caps) {
      expect(c.baseline_live, c.key).toBeGreaterThan(BASELINE_BYTES[c.key]! * 0.85);
      expect(c.baseline_live, c.key).toBeLessThan(BASELINE_BYTES[c.key]! * 1.15);
    }
  });

  it('el tope no depende de BASELINE_BYTES: cambiar el baseline no mueve el tope', () => {
    const before = Object.keys(CAP_BYTES).map((k) => capOf(k));
    const saved = { ...BASELINE_BYTES };
    try {
      for (const k of Object.keys(BASELINE_BYTES)) BASELINE_BYTES[k] = BASELINE_BYTES[k]! * 10;
      expect(Object.keys(CAP_BYTES).map((k) => capOf(k))).toEqual(before);
    } finally {
      Object.assign(BASELINE_BYTES, saved);
    }
    expect(Object.keys(CAP_BYTES).sort()).toEqual(Object.keys(BASELINE_BYTES).sort());
    expect(CAP_BYTES.claim_story).toBe(1_141);
  });

  it(`la historia de referencia se completa en ≤ ${MAX_CALLS} llamadas (AC2)`, () => {
    expect(report.calls).toBeLessThanOrEqual(MAX_CALLS);
  });

  it('reporta read_first frente al bundle completo en cada fase de planificación (AC3)', () => {
    expect(report.read_first.map((k) => k.phase)).toEqual(PLANNING_PHASES.map(([r, p]) => `${r}/${p}`));
    for (const k of report.read_first) {
      expect(k.read_first_tokens, k.phase).toBeGreaterThan(0);
      expect(k.read_first_tokens, k.phase).toBeLessThan(k.bundle_tokens);
    }
  });

  it('cada llamada deja su evt:"response" con los bytes que viajaron y catalog_hit (AC4)', () => {
    const responses = report.logs.filter((l) => l.evt === 'response');
    expect(responses).toHaveLength(report.calls);
    responses.forEach((l, i) => {
      expect(l.tool).toBe(STORY[i]!.tool);
      expect(l.bytes).toBe(report.story[i]!.bytes);
      expect(l.workspace).toBe('demo');
      expect(l.mode).toBe('compact');
    });
    const withCatalog = responses.filter((l) => ['claim_story', 'get_implementation_context', 'get_role_prompt'].includes(l.tool as string));
    expect(withCatalog.length).toBeGreaterThan(0);
    for (const l of withCatalog) expect(l.catalog_hit, l.tool as string).toBe(true);
  });

  it('las 8 tools de historia no traen backlog_draft, ni verbose ni compacto (#155)', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const snapshot = await catalog.snapshot();
    const draftBytes = Buffer.byteLength(JSON.stringify(bigBacklogDraft()), 'utf8');
    expect(draftBytes).toBeGreaterThan(10_000);
    const tools = new Set(['claim_story', 'report_progress', 'generate_qa_plan', 'submit_qa_results', 'request_code_review', 'submit_review_outcome']);
    for (const verbose of [true, false]) {
      const { bodies } = await runBodies(catalog, snapshot, verbose);
      for (const [tool, text] of bodies) {
        if (!tools.has(tool)) continue;
        expect(text, `${tool} verbose=${verbose}`).not.toContain('backlog_draft');
        expect(text, `${tool} verbose=${verbose}`).not.toContain('Historia 12 del backlog');
      }
    }
  });

  it('submit_review_outcome verbose de la historia de referencia pesa ≤ 11k caracteres con backlog_draft en el flow (#155)', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const snapshot = await catalog.snapshot();
    const { bodies } = await runBodies(catalog, snapshot, true);
    const text = bodies.find(([tool]) => tool === 'submit_review_outcome')![1];
    expect(text.length).toBeLessThanOrEqual(11_000);
  });
});

/** Los textos crudos que recibe el cliente, por tool, con el flow que ya tiene backlog_draft. */
function runBodies(catalog: Catalog, snapshot: CatalogSnapshot, verbose: boolean) {
  return runOverMcp(catalog, snapshot, 'input', { verbose, backlogDraft: true });
}

/** Tope de las tools de planificación (#172): get_flow_state con borrador y create_epic/create_stories/sync_backlog. */
const PLANNING_FLOW_STATE_CAP_BYTES = 3_000;
const PLANNING_TOOL_CAP_BYTES = 1_000;

describe('presupuesto de las tools de planificación con un backlog de 9 historias (#172)', () => {
  const sizes = new Map<string, number>();
  const verboseSizes = new Map<string, number>();

  async function planning(verbose: boolean, into: Map<string, number>) {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const { store, registry } = newRegistry(catalog);
    const h = (name: string, input: unknown, ctx: TenantCtx) => registry.get(name)!.handler(input as never, ctx) as Promise<any>;
    const started = await h('start_flow', { project: 'demo', title: 'Galería', initiative_type: 'feature' }, pm());
    const flowId = (started.data as Flow).flow_id;
    await h('submit_prd', { flow_id: flowId, prd_markdown: PRD, repo_path: 'docs/prd.md' }, pm());
    await h('submit_rfc', { flow_id: flowId, rfc_markdown: RFC, repo_path: 'docs/rfc.md' }, pm());
    const stories = Array.from({ length: 9 }, (_, i) => ({
      title: `Historia ${i + 1} del backlog`,
      description: DESC,
      acceptance_criteria: ACS,
      component: 'web',
    }));
    await store.updateFlow(flowId, {
      backlog_draft: { epic: { title: 'Galería', description: DESC }, stories, sha256: 'f'.repeat(64), submitted_by: 'pam', submitted_at: '2026-12-01T00:00:00.000Z' } as never,
    });

    const server = buildMcpServer({ registry, resolveCtx: () => pm(), catalogClaims: new InMemoryCatalogClaims() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'planning-budget', version: '0' });
    await client.connect(clientTransport);
    const call = async (key: string, name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: { ...args, ...(verbose ? { verbose: true } : {}) } });
      const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      const body = JSON.parse(text) as { ok: boolean; error?: string };
      if (!body.ok) throw new Error(`${key}: ${body.error}`);
      into.set(key, Buffer.byteLength(text, 'utf8'));
    };
    await call('get_flow_state', 'get_flow_state', { flow_id: flowId });
    await call('create_epic', 'create_epic', { flow_id: flowId, epic: { title: 'Galería', description: 'epic' } });
    const epicId = (await store.getFlow(flowId))!.epic_external_id!;
    await call('create_stories', 'create_stories', { flow_id: flowId, epic_id: epicId, stories });
    await call('sync_backlog', 'sync_backlog', { flow_id: flowId });
    await client.close();
  }

  beforeAll(async () => {
    await planning(false, sizes);
    await planning(true, verboseSizes);
    // eslint-disable-next-line no-console
    console.log(
      `planificación (9 historias), bytes compacto/verbose: ${[...sizes].map(([k, v]) => `${k} ${v}/${verboseSizes.get(k)}`).join(' · ')}`,
    );
  });

  it(`get_flow_state con borrador no supera ${PLANNING_FLOW_STATE_CAP_BYTES} B`, () => {
    expect(sizes.get('get_flow_state')!).toBeLessThanOrEqual(PLANNING_FLOW_STATE_CAP_BYTES);
  });

  for (const tool of ['create_epic', 'create_stories', 'sync_backlog']) {
    it(`${tool} compacto no supera ${PLANNING_TOOL_CAP_BYTES} B`, () => {
      expect(sizes.get(tool)!).toBeLessThanOrEqual(PLANNING_TOOL_CAP_BYTES);
    });
  }

  it('el verbose sigue siendo el shape completo, bastante más grande', () => {
    expect(verboseSizes.get('get_flow_state')!).toBeGreaterThan(PLANNING_FLOW_STATE_CAP_BYTES);
    expect(verboseSizes.get('sync_backlog')!).toBeGreaterThan(sizes.get('sync_backlog')!);
  });
});

describe('get_flow_state con 12 historias registradas y borrador (#578)', () => {
  it(`compacto con story_status no supera ${PLANNING_FLOW_STATE_CAP_BYTES} B y stories sigue siendo la lista de ids`, async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const { store, registry } = newRegistry(catalog);
    const h = (name: string, input: unknown, ctx: TenantCtx) => registry.get(name)!.handler(input as never, ctx) as Promise<any>;
    const started = await h('start_flow', { project: 'demo', title: 'Galería', initiative_type: 'feature' }, pm());
    const flowId = (started.data as Flow).flow_id;
    const drafted = Array.from({ length: 12 }, (_, i) => ({
      title: `Historia ${i + 1} del backlog`,
      description: DESC,
      acceptance_criteria: ACS,
      component: 'web',
    }));
    await store.updateFlow(flowId, {
      backlog_draft: { epic: { title: 'Galería', description: DESC }, stories: drafted, sha256: 'f'.repeat(64), submitted_by: 'pam', submitted_at: '2026-12-01T00:00:00.000Z' } as never,
    });
    for (let i = 1; i <= 12; i++) {
      await store.createStory({ flow_id: flowId, external_id: String(100 + i), external_url: `https://x/${i}`, title: `Historia ${i}`, acceptance_criteria: ['a'], target_repo: 'https://github.com/o/r' });
    }
    const server = buildMcpServer({ registry, resolveCtx: () => pm(), catalogClaims: new InMemoryCatalogClaims() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'flow-state-12', version: '0' });
    await client.connect(clientTransport);
    const res = await client.callTool({ name: 'get_flow_state', arguments: { flow_id: flowId } });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    await client.close();
    const body = JSON.parse(text);
    // eslint-disable-next-line no-console
    console.log(`get_flow_state con 12 historias y borrador: ${Buffer.byteLength(text, 'utf8')} B`);
    expect(Object.keys(body.data.story_status)).toHaveLength(12);
    expect(body.data.stories).toHaveLength(12);
    expect(body.data.stories[0]).toBe(`${flowId}::101`);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(PLANNING_FLOW_STATE_CAP_BYTES);
  });
});

/**
 * Topes de las tools del review en v2 (RFC reviewer-busca-bugs, historia #390), en bytes sobre
 * el texto que recibe el cliente MCP. El bloque for:"review" lo leen sólo subagentes: tiene
 * tope propio y no suma al presupuesto de la sesión principal.
 */
const REVIEW_CAP_BYTES = {
  submit_review_candidates: 200,
  'get_implementation_context review_plan': 600,
} as const;
const REVIEW_BLOCK_CAP_BYTES = 40 * 1024;

describe('presupuesto de las tools del review v2 (#390)', () => {
  const sizes = new Map<string, number>();
  let reviewBlockBytes = 0;
  let worstReview: any;
  let worstText = '';

  beforeAll(async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const store = new InMemoryFlowStore();
    const configs = new InMemoryIntegrationConfigStore();
    configs.seed('t1', '', {
      task_system: { kind: 'in-memory', settings: {} },
      process: { review: { enabled: true, level: 'deep' } } as never,
    } as never);
    const registry = buildToolRegistry({
      catalog,
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: new InMemoryTaskSystemAdapter(),
      }),
      pullRequestProvider: { resolve: async () => fakePr },
      integrationConfig: configs,
    });
    const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
    await seedFlowStatus(store, flow.flow_id, {
      status: 'qa_passed', current_phase: 'qa', epic_external_id: 'E-1',
      architecture_mode: 'new', codebase_status: 'greenfield',
    });
    const story = await store.createStory({
      flow_id: flow.flow_id, external_id: 'S-1', external_url: 'https://x', title: 'S',
      acceptance_criteria: ['a'], target_repo: 'https://github.com/acme/web',
    });
    await store.updateStory(story.story_id, { status: 'qa_passed', pr_url: PR_URL });
    const rr = (await registry.get('request_code_review')!.handler(
      { story_id: story.story_id, reviewer_ids: ['rob'] } as never,
      qa(),
    )) as any;
    if (!rr.ok) throw new Error(rr.error);
    await store.updateStory(story.story_id, { status: 'qa_passed' });

    const server = buildMcpServer({ registry, resolveCtx: () => rev(), catalogClaims: new InMemoryCatalogClaims() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'review-budget', version: '0' });
    await client.connect(clientTransport);
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
      const body = JSON.parse(text) as { ok: boolean; error?: string };
      if (!body.ok) throw new Error(`${name}: ${body.error}`);
      return Buffer.byteLength(text, 'utf8');
    };
    // 30 hallazgos por pasada de ~300 caracteres: el tamaño de la respuesta no depende de lo enviado.
    const findings = Array.from({ length: 30 }, (_, i) => ({ file: `src/f${i}.ts`, line: i + 1, severity: 'important', why: 'x'.repeat(300) }));
    sizes.set('submit_review_candidates', await call('submit_review_candidates', { story_id: story.story_id, axis: 'correctness', pass: 'logic', findings }));
    // Peor caso (#403): las 6 pasadas de deep con 30 hallazgos de 2000 caracteres cada una.
    const worst = Array.from({ length: 30 }, (_, i) => ({ file: `src/f${i}.ts`, line: i + 1, severity: 'important', why: 'y'.repeat(2000) }));
    for (const [axis, pass] of [['standards', 'conventions'], ['spec', 'rfc'], ['correctness', 'logic'], ['correctness', 'errors-security'], ['correctness', 'contracts-data'], ['correctness', 'tests-regression']]) {
      await call('submit_review_candidates', { story_id: story.story_id, axis, pass, findings: worst });
    }
    const raw = await client.callTool({ name: 'get_implementation_context', arguments: { story_id: story.story_id, for: 'review' } });
    worstText = (raw.content as Array<{ text: string }>)[0]!.text;
    worstReview = JSON.parse(worstText).data.review;
    sizes.set('get_implementation_context review_plan', await call('get_implementation_context', { story_id: story.story_id, for: 'review_plan' }));
    reviewBlockBytes = await call('get_implementation_context', { story_id: story.story_id, for: 'review' });
    await client.close();
  });

  for (const [key, cap] of Object.entries(REVIEW_CAP_BYTES)) {
    it(`${key} no supera ${cap} B`, () => {
      expect(sizes.get(key)!).toBeLessThanOrEqual(cap);
    });
  }

  it(`for:"review" con candidatos queda dentro de su tope propio de ${REVIEW_BLOCK_CAP_BYTES} B`, () => {
    expect(reviewBlockBytes).toBeGreaterThan(REVIEW_CAP_BYTES['get_implementation_context review_plan']);
    expect(reviewBlockBytes).toBeLessThanOrEqual(REVIEW_BLOCK_CAP_BYTES);
  });

  it('peor caso (6 pasadas x 30 hallazgos x 2000 caracteres): for:"review" no pasa de 40 KB y avisa el recorte', () => {
    expect(Buffer.byteLength(worstText, 'utf8')).toBeLessThanOrEqual(40 * 1024);
    expect(worstReview.warnings.join(' ')).toMatch(/recortada .*40 KB.*candidatos \(se omitieron \d+ de 180/);
    expect(worstReview.candidates.length).toBeGreaterThan(0);
  });
});

describe('for:"review" con instrucciones y story grandes sigue en 40 KB (#403)', () => {
  it('3 archivos de 30 KB en total con saltos de línea y comillas + story con QA + 6x30x2000 candidatos', async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const store = new InMemoryFlowStore();
    const configs = new InMemoryIntegrationConfigStore();
    configs.seed('t1', '', {
      task_system: { kind: 'in-memory', settings: {} },
      process: { review: { enabled: true, level: 'deep' } } as never,
    } as never);
    // Cada archivo llena su tope de 12 KB con líneas y comillas: el JSON los escapa y crece.
    const big = '## "regla" \\ uno\n\t- si pasa "esto", entonces no "aquello"\n'.repeat(400);
    const adapter: PullRequestAdapter = {
      ...fakePr,
      getPullRequest: async (ref: { pr_id: string; url: string }) => ({
        pr_id: ref.pr_id, url: ref.url, title: 'PR', status: 'open', created_by: 'alice',
        base_ref: 'main', head_ref: 'f', head_sha: 'a'.repeat(40), base_sha: 'b'.repeat(40),
      }),
      getFileAtRef: async () => big,
    } as never;
    const registry = buildToolRegistry({
      catalog,
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: new InMemoryTaskSystemAdapter(),
      }),
      pullRequestProvider: { resolve: async () => adapter },
      integrationConfig: configs,
    });
    const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
    await seedFlowStatus(store, flow.flow_id, {
      status: 'qa_passed', current_phase: 'qa', epic_external_id: 'E-1',
      architecture_mode: 'new', codebase_status: 'greenfield',
    });
    const story = await store.createStory({
      flow_id: flow.flow_id, external_id: 'S-1', external_url: 'https://x', title: 'S',
      acceptance_criteria: Array.from({ length: 8 }, (_, i) => `Criterio ${i} con "comillas"\ny salto de línea ${'z'.repeat(300)}`),
      target_repo: 'https://github.com/acme/web',
    });
    await store.updateStory(story.story_id, {
      status: 'qa_passed',
      pr_url: PR_URL,
      qa_results: Array.from({ length: 8 }, (_, i) => ({
        case_id: `C${i}`, status: 'passed' as const,
        evidence_url: `https://ci.acme-corp.dev/runs/${i}`, notes: `nota "${i}"\n${'n'.repeat(300)}`,
      })),
    });
    const rr = (await registry.get('request_code_review')!.handler({ story_id: story.story_id, reviewer_ids: ['rob'] } as never, qa())) as any;
    if (!rr.ok) throw new Error(rr.error);
    await store.updateStory(story.story_id, { status: 'qa_passed' });
    const worst = Array.from({ length: 30 }, (_, i) => ({ file: `src/f${i}.ts`, line: i + 1, severity: 'important', why: 'q"\n'.repeat(660) + 'y' }));
    for (const [axis, pass] of [['standards', 'conventions'], ['spec', 'rfc'], ['correctness', 'logic'], ['correctness', 'errors-security'], ['correctness', 'contracts-data'], ['correctness', 'tests-regression']]) {
      const r = (await registry.get('submit_review_candidates')!.handler({ story_id: story.story_id, axis, pass, findings: worst } as never, rev())) as any;
      if (!r.ok) throw new Error(r.error);
    }
    const out = (await registry.get('get_implementation_context')!.handler({ story_id: story.story_id, for: 'review' } as never, rev())) as any;
    expect(out.ok).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(40 * 1024);
    const review = out.data.review;
    expect(review.instructions.length).toBe(3);
    expect(review.instructions.some((i: any) => i.truncated)).toBe(true);
    expect(review.warnings.join(' ')).toMatch(/instrucciones/);
    expect(review.candidates.length).toBeGreaterThan(0);
  });
});

/**
 * `for:"review"` compacto (#616): el reviewer lee la story con la misma proyección que sin `for`
 * y sin el bundle de QA. Historia en qa_passed con resultados de QA y el review_envelope de la
 * ronda anterior. El tope es el medido + 2 %; el verbose es la referencia del 25 %.
 */
const REVIEW_FOR_CAP_BYTES = 2_470;

describe('for:"review" compacto pesa al menos 25 % menos que verbose y tiene tope propio (#616)', () => {
  const sizes = { compact: 0, verbose: 0 };
  let compactBody: any;

  beforeAll(async () => {
    const catalog = await Catalog.load(CATALOG_ROOT);
    const store = new InMemoryFlowStore();
    const registry = buildToolRegistry({
      catalog,
      store,
      taskSystemProvider: new ConfigBackedTaskSystemProvider({
        configStore: new InMemoryIntegrationConfigStore(),
        inMemory: new InMemoryTaskSystemAdapter(),
      }),
      pullRequestProvider: { resolve: async () => fakePr },
    });
    const flow = await store.createFlow({ tenant_id: 't1', project: 'demo', slug: 'f', title: 'F' });
    await seedFlowStatus(store, flow.flow_id, {
      status: 'qa_passed', current_phase: 'qa', epic_external_id: 'E-1',
      architecture_mode: 'new', codebase_status: 'greenfield',
    });
    const acs = Array.from({ length: 6 }, (_, i) => `Criterio ${i + 1}: el sistema hace algo concreto y verificable en el caso ${i + 1}`);
    const story = await store.createStory({
      flow_id: flow.flow_id, external_id: 'S-1', external_url: 'https://x', title: 'S',
      acceptance_criteria: acs, target_repo: 'https://github.com/acme/web',
    });
    const results = acs.map((_, i) => ({
      case_id: `AC-${i + 1}`, status: 'passed' as const,
      evidence_url: `https://ci.acme-corp.dev/runs/${i + 1}`, notes: `Verificado el criterio ${i + 1} con la suite`,
    }));
    await store.updateStory(story.story_id, {
      status: 'qa_passed',
      pr_url: PR_URL,
      qa_verdict: 'passed',
      qa_plan: {
        generated_at: '2026-12-15T00:00:00.000Z',
        cases: [
          ...acs.map((d, i) => ({ case_id: `AC-${i + 1}`, ac_ref: `AC-${i + 1}`, description: d, type: 'ac' as const })),
          { case_id: 'EDGE-1', description: 'Boundary / empty / max input value', type: 'edge' as const },
        ],
      },
      qa_results: results,
      qa_envelope: {
        schema: 'sdlc.qa-result/v1', test_command: 'pnpm test', test_exit_code: 0,
        test_output_hash: `sha256:${'a'.repeat(64)}`, acceptance_criteria: { covered: 6, total: 6 },
        submitted_at: '2026-12-15T00:00:00.000Z',
      },
      review_envelope: {
        schema: 'sdlc.review/v1',
        standards: { verdict: 'ok', findings: [] },
        spec: { verdict: 'changes_requested', findings: [{ severity: 'important', file: 'src/a.ts', line: 3, why: 'Falta el caso vacío del criterio 2' }] },
      } as never,
    });
    const rr = (await registry.get('request_code_review')!.handler({ story_id: story.story_id, reviewer_ids: ['rob'] } as never, qa())) as any;
    if (!rr.ok) throw new Error(rr.error);
    await store.updateStory(story.story_id, { status: 'qa_passed' });

    const server = buildMcpServer({ registry, resolveCtx: () => rev(), catalogClaims: new InMemoryCatalogClaims() });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: 'review-compact', version: '0' });
    await client.connect(clientTransport);
    const call = async (args: Record<string, unknown>) => {
      const res = await client.callTool({ name: 'get_implementation_context', arguments: { story_id: story.story_id, for: 'review', ...args } });
      const text = (res.content as Array<{ text: string }>)[0]!.text;
      return { text, body: JSON.parse(text) };
    };
    const compact = await call({});
    const verbose = await call({ verbose: true });
    sizes.compact = Buffer.byteLength(compact.text, 'utf8');
    sizes.verbose = Buffer.byteLength(verbose.text, 'utf8');
    compactBody = compact.body;
    await client.close();
  });

  it('al menos 25 % menos que con verbose:true', () => {
    console.log(`[token-budget] for:"review": ${sizes.compact} B compacto vs ${sizes.verbose} B verbose (${((sizes.compact / sizes.verbose) * 100).toFixed(1)} %, tope 75 %)`);
    expect(sizes.compact, `${sizes.compact} B compacto vs ${sizes.verbose} B verbose`).toBeLessThanOrEqual(sizes.verbose * 0.75);
  });

  it(`queda en su tope propio de ${REVIEW_FOR_CAP_BYTES} B`, () => {
    expect(sizes.compact).toBeLessThanOrEqual(REVIEW_FOR_CAP_BYTES);
  });

  it('trae qa_results, review_envelope y el bloque review; sin skills ni base_path', () => {
    expect(compactBody.data.story.qa_results).toHaveLength(6);
    expect(compactBody.data.story.review_envelope.spec.verdict).toBe('changes_requested');
    expect(compactBody.data.story).not.toHaveProperty('qa_envelope');
    expect(compactBody.data.review.envelope).toBe('v1');
    expect(compactBody.data).not.toHaveProperty('skills');
    expect(compactBody.next_actions).toEqual(['submit_review_outcome']);
  });
});
