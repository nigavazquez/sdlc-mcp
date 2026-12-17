import { describe, expect, it } from 'vitest';
import type { TenantCtx } from '@sdlc/adapters-contracts';
import { Catalog } from '@sdlc/catalog';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { InMemoryTaskSystemAdapter } from '../src/adapters/in-memory-task-system.js';
import type { TaskSystemProvider } from '../src/adapters/task-system-provider.js';
import { buildToolRegistry } from '../src/mcp/tools/index.js';
import { testCtx } from './helpers/tenant-ctx.js';
import { trace } from '@opentelemetry/api';
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { instrumentRegistry } from '../src/telemetry/tracing.js';
import { shapeResponse } from '../src/mcp/shape/index.js';
import { z } from 'zod';
import { noteCallScope } from '../src/mcp/call-scope.js';

/**
 * Historia #630 (RFC unificar-workspaces): un flow movido a otro workspace conserva su id,
 * se lee con él, y es de sólo lectura. Los fixtures arman el estado de después de la unión.
 */
const OLD_FLOW = 'default:viejo:historial';
const OLD_STORY = `${OLD_FLOW}::34`;
const READ_TOOLS = new Set([
  'get_flow_state', 'export_backlog', 'get_implementation_context', 'verify_artifact',
  'get_role_prompt', 'validate_prd', 'validate_rfc',
]);
/** No reciben un flow existente: no hay historial que proteger (`find_flows` filtra con la misma regla de visibilidad; ver find-flows.test.ts). */
const NO_FLOW_TOOLS = new Set(['whoami', 'list_roles', 'start_flow', 'request_release_approval', 'find_flows']);

/** Entradas mínimas (válidas) de cada tool de escritura. */
const WRITE_INPUTS: Record<string, Record<string, unknown>> = {
  abort_flow: { flow_id: OLD_FLOW, reason: 'x' },
  block_story: { story_id: OLD_STORY, reason: 'x' },
  claim_story: { story_id: OLD_STORY, developer_id: 'tester' },
  create_epic: { flow_id: OLD_FLOW, title: 'x' },
  create_stories: { flow_id: OLD_FLOW, stories: [] },
  discard_story: { story_id: OLD_STORY, reason: 'x' },
  generate_qa_plan: { story_id: OLD_STORY },
  generate_rfc_skeleton: { flow_id: OLD_FLOW },
  link_subtasks: { flow_id: OLD_FLOW, story_id: OLD_STORY, subtasks: [] },
  propose_breakdown: { flow_id: OLD_FLOW },
  report_progress: { story_id: OLD_STORY, status: 'in_progress' },
  request_approval: { flow_id: OLD_FLOW, artifact: 'prd' },
  request_code_review: { story_id: OLD_STORY },
  submit_adr: { flow_id: OLD_FLOW, title: 'x', markdown: 'x' },
  submit_backlog_draft: { flow_id: OLD_FLOW, stories: [] },
  submit_change_note: { flow_id: OLD_FLOW, markdown: 'x' },
  submit_flow_qa_results: { flow_id: OLD_FLOW, verdict: 'passed' },
  submit_prd: { flow_id: OLD_FLOW, markdown: 'x' },
  submit_qa_results: { story_id: OLD_STORY, verdict: 'passed' },
  submit_review_candidates: { story_id: OLD_STORY },
  submit_review_outcome: { story_id: OLD_STORY },
  submit_rfc: { flow_id: OLD_FLOW, markdown: 'x' },
  sync_backlog: { flow_id: OLD_FLOW },
  sync_ticket_spec: { flow_id: OLD_FLOW },
};

async function setup(archivedLogger?: { warn(obj: Record<string, unknown>, msg?: string): void }) {
  const store = new InMemoryFlowStore();
  await store.createFlow({ tenant_id: 'default', project: 'viejo', slug: 'historial', title: 'Historial' });
  await store.createStory({
    flow_id: OLD_FLOW,
    external_id: '34',
    external_url: 'https://github.com/org/repo/issues/34',
    title: 'Una historia',
    acceptance_criteria: ['GIVEN a WHEN b THEN c'],
  });
  await store.updateStory(OLD_STORY, { status: 'merged' });
  store.setWorkspaceMergedInto('viejo', 'nuevo');
  store.archiveFlow(OLD_FLOW, 'viejo', 'nuevo');

  const calls: string[] = [];
  const taskSystemProvider: TaskSystemProvider = {
    resolve: async () => {
      calls.push('task_system');
      return new InMemoryTaskSystemAdapter();
    },
  };
  const catalog = await Catalog.load();
  const registry = buildToolRegistry({ catalog, store, taskSystemProvider, ...(archivedLogger ? { archivedLogger } : {}) });
  return { store, registry, calls };
}

const miembro = testCtx({ workspaces: ['nuevo'] });
const ajeno = testCtx({ workspaces: ['otro'] });

async function snapshot(store: InMemoryFlowStore) {
  return JSON.stringify({
    flow: await store.getFlow(OLD_FLOW),
    stories: await store.listStoriesByFlow(OLD_FLOW),
    events: await store.listEvents(OLD_FLOW),
    approvals: await store.listApprovals(OLD_FLOW),
  });
}

describe('workspace unido: lectura con el id original', () => {
  it('miembro del destino: get_flow_state devuelve el flow, sus historias y los links originales', async () => {
    const { registry } = await setup();
    const res = (await registry.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, miembro)) as {
      ok: boolean;
      data: { flow: { flow_id: string; project: string; merged_from: string }; stories: string[]; archived: { stories: { external_url: string }[] } };
    };
    expect(res.ok).toBe(true);
    expect(res.data.flow.flow_id).toBe(OLD_FLOW);
    expect(res.data.flow.merged_from).toBe('viejo');
    expect(res.data.flow.project).toBe('nuevo');
    expect(res.data.stories).toEqual([OLD_STORY]);
    expect(res.data.archived.stories[0]!.external_url).toBe('https://github.com/org/repo/issues/34');
  });

  it('get_implementation_context también lee la historia archivada', async () => {
    const { registry } = await setup();
    const res = (await registry.get('get_implementation_context')!.handler({ story_id: OLD_STORY } as never, miembro)) as {
      ok: boolean;
      data?: { story: { external_url: string } };
    };
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.data?.story.external_url).toBe('https://github.com/org/repo/issues/34');
  });

  it('no miembro del destino: mismo mensaje exista o no el flow', async () => {
    const { registry } = await setup();
    const get = registry.get('get_flow_state')!;
    const existente = await get.handler({ flow_id: OLD_FLOW } as never, ajeno);
    const inexistente = await get.handler({ flow_id: 'default:viejo:no-existe' } as never, ajeno);
    expect(existente).toEqual(inexistente);
    expect((existente as { error: string }).error).toContain('No tenés acceso al workspace "viejo"');
  });

  it('un workspace sin alias sigue denegando igual que hoy', async () => {
    const { registry } = await setup();
    const res = (await registry.get('get_flow_state')!.handler({ flow_id: 'default:otro-ws:x' } as never, miembro)) as { error: string };
    expect(res.error).toContain('No tenés acceso al workspace "otro-ws"');
  });
});

describe('flow archivado: sólo lectura', () => {
  it('todas las tools registradas están clasificadas (una nueva falla cerrada hasta que alguien decida)', async () => {
    const { registry } = await setup();
    const sinClasificar = registry
      .list()
      .map((t) => t.name)
      .filter((n) => !READ_TOOLS.has(n) && !NO_FLOW_TOOLS.has(n) && !(n in WRITE_INPUTS));
    expect(sinClasificar).toEqual([]);
  });

  it('cada tool de escritura rechaza nombrando el workspace nuevo, sin escribir ni llamar al sistema de tareas', async () => {
    const { store, registry, calls } = await setup();
    const antes = await snapshot(store);
    for (const [name, input] of Object.entries(WRITE_INPUTS)) {
      const tool = registry.get(name);
      expect(tool, name).toBeDefined();
      const res = (await tool!.handler(input as never, miembro)) as { ok?: boolean; error?: string };
      expect(res.ok, `${name}: ${JSON.stringify(res)}`).toBe(false);
      expect(res.error, name).toContain('"nuevo"');
      expect(res.error, name).toContain('historial de "viejo"');
    }
    expect(calls).toEqual([]);
    expect(await snapshot(store)).toBe(antes);
  });

  it('el sistema de tareas rechaza un flow archivado (segunda barrera)', async () => {
    const { ConfigBackedTaskSystemProvider } = await import('../src/adapters/task-system-provider.js');
    const { InMemoryIntegrationConfigStore } = await import('../src/integrations/in-memory.js');
    const provider = new ConfigBackedTaskSystemProvider({
      configStore: new InMemoryIntegrationConfigStore(),
      inMemory: new InMemoryTaskSystemAdapter(),
    });
    const { store } = await setup();
    const flow = (await store.getFlow(OLD_FLOW))!;
    await expect(provider.resolve(miembro as TenantCtx, flow)).rejects.toThrow(/historial de "viejo"/);
  });
});

describe('token que todavía lista el workspace viejo', () => {
  const viejoSolo = testCtx({ workspaces: ['viejo'] });

  it('sin ser miembro del destino: misma respuesta exista o no el flow (flows)', async () => {
    const { registry } = await setup();
    const get = registry.get('get_flow_state')!;
    const existente = await get.handler({ flow_id: OLD_FLOW } as never, viejoSolo);
    const inexistente = await get.handler({ flow_id: 'default:viejo:no-existe' } as never, viejoSolo);
    expect(existente).toEqual(inexistente);
    expect((existente as { ok: boolean; error: string }).ok).toBe(false);
    expect((existente as { error: string }).error).toContain('No tenés acceso al workspace "viejo"');
  });

  it('sin ser miembro del destino: misma respuesta exista o no la historia (historias)', async () => {
    const { registry } = await setup();
    const get = registry.get('get_implementation_context')!;
    const existente = await get.handler({ story_id: OLD_STORY } as never, viejoSolo);
    const inexistente = await get.handler({ story_id: 'default:viejo:no-existe::1' } as never, viejoSolo);
    expect(existente).toEqual(inexistente);
    expect((existente as { ok: boolean }).ok).toBe(false);
  });

  it('miembro de los dos: pasa', async () => {
    const { registry } = await setup();
    const res = (await registry.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, testCtx({ workspaces: ['viejo', 'nuevo'] }))) as { ok: boolean };
    expect(res.ok).toBe(true);
  });
});

describe('respuesta compacta', () => {
  it('get_flow_state de un flow archivado conserva archived (con links) y merged_from', async () => {
    const { registry } = await setup();
    const result = await registry.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, miembro);
    const { response, mode } = shapeResponse('get_flow_state', result, { input: { flow_id: OLD_FLOW } });
    expect(mode).toBe('compact');
    const data = (response as { data: { flow: { merged_from: string }; archived: { merged_into: string; stories: { external_url: string }[] } } }).data;
    expect(data.flow.merged_from).toBe('viejo');
    expect(data.archived.merged_into).toBe('nuevo');
    expect(data.archived.stories[0]!.external_url).toBe('https://github.com/org/repo/issues/34');
  });
});

describe('log flow.archived_write_rejected', () => {
  it('registra tool y flow, sin más datos, al rechazar una escritura', async () => {
    const logs: Record<string, unknown>[] = [];
    const { registry } = await setup({ warn: (o) => logs.push(o) });
    await registry.get('submit_prd')!.handler(WRITE_INPUTS.submit_prd as never, miembro);
    await registry.get('report_progress')!.handler(WRITE_INPUTS.report_progress as never, miembro);
    await registry.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, miembro); // lectura: no loguea
    expect(logs).toEqual([
      { evt: 'flow.archived_write_rejected', tool: 'submit_prd', flow_id: OLD_FLOW },
      { evt: 'flow.archived_write_rejected', tool: 'report_progress', flow_id: OLD_FLOW },
    ]);
  });
});

describe('mensaje de rechazo', () => {
  it('con historia, incluye el link a la tarea original; sin historia, no', async () => {
    const { registry } = await setup();
    const conHistoria = (await registry.get('report_progress')!.handler(WRITE_INPUTS.report_progress as never, miembro)) as { error: string };
    expect(conHistoria.error).toContain('Su tarea está en https://github.com/org/repo/issues/34.');
    const sinHistoria = (await registry.get('submit_prd')!.handler(WRITE_INPUTS.submit_prd as never, miembro)) as { error: string };
    expect(sinHistoria.error).not.toContain('Su tarea');
  });
});

describe('trazas', () => {
  async function conSpans(fn: (inst: ReturnType<typeof instrumentRegistry>, exporter: InMemorySpanExporter) => Promise<void>) {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    try {
      const { registry } = await setup();
      await fn(instrumentRegistry(registry, { enabled: true }), exporter);
    } finally {
      await provider.shutdown();
      trace.disable();
    }
  }

  it('sdlc.workspace_id toma el workspace del flow resuelto, no el del id', async () => {
    await conSpans(async (inst, exporter) => {
      await inst.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, miembro);
      const span = exporter.getFinishedSpans()[0]!;
      expect(span.attributes['sdlc.workspace_id']).toBe('nuevo');
      expect(span.attributes['sdlc.flow_id']).toBe(OLD_FLOW);
    });
  });

  it('otras lecturas y rechazos por flow archivado también llevan el workspace del flow', async () => {
    await conSpans(async (inst, exporter) => {
      await inst.get('get_implementation_context')!.handler({ story_id: OLD_STORY } as never, miembro);
      await inst.get('submit_prd')!.handler(WRITE_INPUTS.submit_prd as never, miembro);
      await inst.get('report_progress')!.handler(WRITE_INPUTS.report_progress as never, miembro);
      const ws = exporter.getFinishedSpans().map((sp) => sp.attributes['sdlc.workspace_id']);
      expect(ws).toEqual(['nuevo', 'nuevo', 'nuevo']);
    });
  });

  it('si el handler lanza después de resolver el flow, la traza conserva el workspace resuelto', async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    trace.setGlobalTracerProvider(provider);
    try {
      const tool = {
        name: 'tool_que_falla',
        description: 'x',
        inputSchema: z.object({}),
        handler: async () => {
          noteCallScope({ workspaceId: 'nuevo' });
          throw new Error('falla');
        },
      };
      const registry = { list: () => [tool], get: (n: string) => (n === tool.name ? tool : undefined) };
      const inst = instrumentRegistry(registry as never, { enabled: true });
      await expect(inst.get('tool_que_falla')!.handler({} as never, miembro)).rejects.toThrow('falla');
      const span = exporter.getFinishedSpans()[0]!;
      expect(span.attributes['sdlc.workspace_id']).toBe('nuevo');
      expect(span.attributes['error.type']).toBe('Error');
    } finally {
      await provider.shutdown();
      trace.disable();
    }
  });

  it('un acceso denegado no suma el destino a la traza', async () => {
    await conSpans(async (inst, exporter) => {
      await inst.get('get_flow_state')!.handler({ flow_id: OLD_FLOW } as never, ajeno);
      const span = exporter.getFinishedSpans()[0]!;
      expect(span.attributes['sdlc.workspace_id']).toBe('viejo');
      expect(JSON.stringify(span.attributes)).not.toContain('nuevo');
    });
  });
});
