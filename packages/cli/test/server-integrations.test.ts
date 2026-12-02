import { describe, expect, it } from 'vitest';
import { parseIntegrationsArgs, runServerIntegrations, type IntegrationsDeps } from '../src/server/integrations.js';
import type { DockerOps } from '../src/server/types.js';

const FILE = JSON.stringify({
  tenants: [{ tenant_id: 'default', projects: [{ project: 'prj', task_system: { kind: 'jira', settings: {} } }] }],
});
const BACKUP_JSON = JSON.stringify({
  tenants: [
    {
      tenant_id: 'default',
      projects: [
        { project: 'prj', doc_store: { kind: 'google-drive', settings: {} } },
        { project: 'otro', doc_store: { kind: 'github-repo', settings: {} } },
      ],
    },
  ],
});

interface Calls {
  inputs: Array<{ args: string[]; input: string }>;
  captures: string[][];
  composes: string[][];
  written: Record<string, string>;
  logs: string[];
}

function setup(over: {
  validate?: { code: number; output: string };
  diff?: { code: number; output: string };
  apply?: { code: number; output: string };
  exportOut?: { code: number; stdout: string; stderr?: string };
  check?: { code: number; output: string };
  confirm?: boolean;
  existing?: string[];
  deps?: Partial<IntegrationsDeps>;
}) {
  const calls: Calls = { inputs: [], captures: [], composes: [], written: {}, logs: [] };
  const docker = {
    composeInput: async (_d: string, args: string[], input: Buffer) => {
      calls.inputs.push({ args, input: input.toString('utf8') });
      const sub = args[5];
      if (sub === 'validate') return over.validate ?? { code: 0, output: 'OK: 1 workspace(s) válidos.\n' };
      if (sub === 'diff') return over.diff ?? { code: 3, output: 'default/prj (cambia)\n  ~ task_system.kind: "x" → "jira"\n' };
      return over.apply ?? { code: 0, output: '~ updated default/prj\ndone — 0 created, 1 updated.\n' };
    },
    composeCapture: async (_d: string, args: string[]) => {
      calls.captures.push(args);
      const o = over.exportOut ?? { code: 0, stdout: BACKUP_JSON };
      return { code: o.code, stdout: Buffer.from(o.stdout), stderr: o.stderr ?? '' };
    },
    compose: async (_d: string, args: string[]) => {
      calls.composes.push(args);
      return over.check ?? { code: 0, output: 'OK   workspace prj: jira proyecto: lee el proyecto PRJ\nTodos los chequeos pasaron.\n' };
    },
  } as unknown as DockerOps;
  const existing = new Set(['/h/.sdlc/servers/sdlc/compose.yml', ...(over.existing ?? [])]);
  const deps = (d: Partial<IntegrationsDeps>): IntegrationsDeps => ({
    home: '/h',
    name: 'sdlc',
    sub: 'validate',
    docker,
    prompter: { ask: async () => '', secret: async () => '', confirm: async () => over.confirm ?? true },
    log: (l) => calls.logs.push(l),
    now: () => new Date('2026-12-10T12:00:00Z'),
    readFile: () => FILE,
    writeFile: (p, c) => {
      calls.written[p] = c;
    },
    exists: (p) => existing.has(p),
    ...over.deps,
    ...d,
  });
  return { calls, deps };
}

describe('sdlc server integrations', () => {
  it('validate pasa el archivo por stdin al script y devuelve su salida', async () => {
    const { calls, deps } = setup({ validate: { code: 1, output: '1 error(es)\n  [default/prj] process.default_origin: x\n' } });
    expect(await runServerIntegrations(deps({ sub: 'validate', target: 'a.json' }))).toBe(1);
    expect(calls.inputs[0]!.args.slice(-2)).toEqual(['validate', '-']);
    expect(calls.inputs[0]!.input).toBe(FILE);
    expect(calls.logs.join('\n')).toContain('process.default_origin');
  });

  it('apply: valida, muestra el diff, pide confirmación, respalda y recién ahí escribe', async () => {
    const { calls, deps } = setup({});
    expect(await runServerIntegrations(deps({ sub: 'apply', target: 'a.json' }))).toBe(0);
    expect(calls.inputs.map((i) => i.args[5])).toEqual(['validate', 'diff', 'apply']);
    expect(calls.inputs[2]!.args).toContain('--yes');
    const [path, content] = Object.entries(calls.written)[0]!;
    expect(path).toBe('/h/.sdlc/servers/sdlc/integrations.prj.2026-12-10.json');
    // el respaldo sólo trae los workspaces que el archivo toca, en el formato de entrada
    expect(JSON.parse(content).tenants[0].projects.map((p: { project: string }) => p.project)).toEqual(['prj']);
    expect(calls.logs.join('\n')).toContain('Para volver atrás: sdlc server integrations apply');
  });

  it('apply: el respaldo es el estado previo, así que aplicarlo lo restaura', async () => {
    const { calls, deps } = setup({});
    await runServerIntegrations(deps({ sub: 'apply', target: 'a.json' }));
    const backup = Object.values(calls.written)[0]!;
    const second = setup({ deps: { readFile: () => backup } });
    expect(await runServerIntegrations(second.deps({ sub: 'apply', target: 'integrations.prj.2026-12-10.json', yes: true }))).toBe(0);
    // lo que se manda a `apply` es exactamente lo que había guardado
    expect(second.calls.inputs[2]!.input).toBe(backup);
  });

  it('apply sin confirmación no escribe nada', async () => {
    const { calls, deps } = setup({ confirm: false });
    expect(await runServerIntegrations(deps({ sub: 'apply', target: 'a.json' }))).toBe(1);
    expect(calls.inputs.map((i) => i.args[5])).toEqual(['validate', 'diff']);
    expect(calls.captures).toEqual([]);
    expect(calls.written).toEqual({});
  });

  it('apply decide por el código de salida del diff, no por el texto: 0 = nada que aplicar', async () => {
    const same = setup({ diff: { code: 0, output: 'default/prj (cambia)\n' } }); // texto engañoso, código 0
    expect(await runServerIntegrations(same.deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(0);
    expect(same.calls.inputs.map((i) => i.args[5])).toEqual(['validate', 'diff']);
    expect(same.calls.inputs[1]!.args).toContain('--exit-code');
    const err = setup({ diff: { code: 1, output: 'boom\n' } });
    expect(await runServerIntegrations(err.deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(1);
    expect(err.calls.inputs.map((i) => i.args[5])).toEqual(['validate', 'diff']);
  });

  it('apply pasa --no-diff para no repetir el diff que ya mostró', async () => {
    const t = setup({});
    await runServerIntegrations(t.deps({ sub: 'apply', target: 'a.json', yes: true }));
    expect(t.calls.inputs[2]!.args).toContain('--no-diff');
  });

  it('apply --yes no pregunta; un archivo inválido corta antes del diff', async () => {
    const ok = setup({ confirm: false });
    expect(await runServerIntegrations(ok.deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(0);
    const bad = setup({ validate: { code: 1, output: 'error\n' } });
    expect(await runServerIntegrations(bad.deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(1);
    expect(bad.calls.inputs).toHaveLength(1);
    expect(bad.calls.logs).toContain('✗ No se aplicó nada.');
  });

  it('apply: si el respaldo ya existe ese día, no lo pisa', async () => {
    const { calls, deps } = setup({ existing: ['/h/.sdlc/servers/sdlc/integrations.prj.2026-12-10.json'] });
    await runServerIntegrations(deps({ sub: 'apply', target: 'a.json', yes: true }));
    expect(Object.keys(calls.written)[0]).toBe('/h/.sdlc/servers/sdlc/integrations.prj.2026-12-10-2.json');
  });

  it('apply: con workspaces nuevos no hay respaldo que guardar', async () => {
    const { calls, deps } = setup({ exportOut: { code: 0, stdout: '{"tenants":[]}' } });
    expect(await runServerIntegrations(deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(0);
    expect(calls.written).toEqual({});
    expect(calls.logs.join('\n')).toContain('Sin respaldo');
  });

  it('apply: si el respaldo falla, no escribe', async () => {
    const { calls, deps } = setup({ exportOut: { code: 1, stdout: '', stderr: 'service "server" is not running' } });
    expect(await runServerIntegrations(deps({ sub: 'apply', target: 'a.json', yes: true }))).toBe(1);
    expect(calls.inputs.map((i) => i.args[5])).toEqual(['validate', 'diff']);
  });

  it('export [WORKSPACE] escribe el JSON a stdout o a --out', async () => {
    const a = setup({});
    expect(await runServerIntegrations(a.deps({ sub: 'export', target: 'prj' }))).toBe(0);
    expect(a.calls.captures[0]!.slice(-2)).toEqual(['export', 'prj']);
    expect(a.calls.logs.join('\n')).toBe(BACKUP_JSON);
    const b = setup({});
    expect(await runServerIntegrations(b.deps({ sub: 'export', out: '/tmp/x.json' }))).toBe(0);
    expect(b.calls.written['/tmp/x.json']).toBe(`${BACKUP_JSON}\n`);
  });

  it('check WORKSPACE corre el script y sale 1 si algún adapter falla', async () => {
    const ok = setup({});
    expect(await runServerIntegrations(ok.deps({ sub: 'check', target: 'prj' }))).toBe(0);
    expect(ok.calls.composes[0]!.slice(-2)).toEqual(['check', 'prj']);
    const bad = setup({ check: { code: 1, output: 'FALLA workspace prj: doc_store google-drive: no pudo publicar\n' } });
    expect(await runServerIntegrations(bad.deps({ sub: 'check', target: 'prj' }))).toBe(1);
  });

  it('subcomando desconocido, instancia inexistente y argumentos que faltan', async () => {
    const a = setup({});
    expect(await runServerIntegrations(a.deps({ sub: 'borrar' }))).toBe(1);
    expect(await runServerIntegrations(a.deps({ sub: 'validate' }))).toBe(1);
    expect(await runServerIntegrations(a.deps({ sub: 'check' }))).toBe(1);
    expect(await runServerIntegrations(a.deps({ sub: 'validate', target: 'a.json', name: 'nada' }))).toBe(1);
  });

  it('parseIntegrationsArgs separa subcomando, objetivo y flags', () => {
    const flag = (args: string[], n: string) => (args.includes(n) ? args[args.indexOf(n) + 1] : undefined);
    expect(parseIntegrationsArgs(['apply', 'a.json', '--name', 'prod', '--yes'], flag)).toEqual({
      sub: 'apply',
      target: 'a.json',
      yes: true,
      name: 'prod',
    });
    expect(parseIntegrationsArgs(['--name', 'prod', 'check', 'prj', '--tenant', 't'], flag)).toMatchObject({
      sub: 'check',
      target: 'prj',
      tenant: 't',
      name: 'prod',
    });
  });
});
