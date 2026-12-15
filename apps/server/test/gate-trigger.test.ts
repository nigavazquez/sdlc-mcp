import { afterEach, describe, expect, it } from 'vitest';
import { metrics } from '@opentelemetry/api';
import { InMemoryMetricExporter, AggregationTemporality } from '@opentelemetry/sdk-metrics';
import { recordEvents } from '../src/gate/check.js';
import { sanitizeTrigger } from '../src/gate/trigger.js';
import { InMemoryGateStore } from '../src/gate/index.js';
import { InMemoryFlowStore } from '../src/state/in-memory.js';
import { resolveTelemetryConfig, startTelemetry } from '../src/telemetry/tracing.js';
import { testCtx } from './helpers/tenant-ctx.js';

// Historia #543 (RFC gate-valida-desde-git, REQ-6). Seam: `recordEvents` (lo que escribe
// `POST /gate/v1/events`) sobre el store en memoria y el MeterProvider global.

const ctx = testCtx({ tenantId: 't1', userId: 'alice', roles: ['developer'], workspaces: ['demo'] });
const AT = '2026-12-15T12:00:00.000Z';

function setup() {
  const gateStore = new InMemoryGateStore();
  const deps = { gateStore, flowStore: new InMemoryFlowStore() };
  const send = (events: Array<{ kind: string; reason?: string; detail?: Record<string, unknown> }>) =>
    recordEvents(deps, ctx, {
      workspace: 'demo',
      repo: 'github.com/acme/app',
      events: events.map((e) => ({ ...e, at: AT })) as never,
    });
  const stored = async () => gateStore.dumpEvents();
  return { send, stored };
}

describe('detail.trigger', () => {
  it('guarda rule y trigger tal como llegan cuando no hay secretos', async () => {
    const { send, stored } = setup();
    await send([
      {
        kind: 'commit.blocked',
        reason: 'no_lease',
        detail: { rule: 'commit_regex', trigger: 'git commit -m "x"' },
      },
    ]);
    expect((await stored())[0]!.detail).toMatchObject({
      rule: 'commit_regex',
      trigger: 'git commit -m "x"',
    });
  });

  it('redacta un token y una contraseña del segmento disparador', async () => {
    const { send, stored } = setup();
    const gh = 'ghp_' + 'a'.repeat(36);
    await send([
      {
        kind: 'protected.blocked',
        detail: { rule: 'protected_text', trigger: `curl -H "x: ${gh}" cat .mcp.json password=hunter2` },
      },
    ]);
    const trigger = (await stored())[0]!.detail.trigger as string;
    expect(trigger).not.toContain(gh);
    expect(trigger).not.toContain('hunter2');
    expect(trigger).toContain('[redactado]');
  });

  it('nunca supera 200 caracteres, y redacta antes de truncar', async () => {
    const { send, stored } = setup();
    const gh = 'ghp_' + 'b'.repeat(36);
    // El token queda cruzando el límite de 200: si se cortara primero, quedaría un pedazo sin redactar.
    const long = `${'x'.repeat(190)} ${gh} ${'y'.repeat(500)}`;
    await send([
      { kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: long } },
      { kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: '😀'.repeat(300) } },
    ]);
    const rows = await stored();
    const t0 = rows[0]!.detail.trigger as string;
    expect(Array.from(t0).length).toBeLessThanOrEqual(200);
    expect(t0).not.toContain('ghp_');
    const t1 = rows[1]!.detail.trigger as string;
    expect(Array.from(t1)).toHaveLength(200);
    expect(t1.length).toBe(400); // pares sustitutos enteros, ninguno partido
  });

  it.each([
    ['GH_TOKEN=abc123 git push', 'abc123'],
    ['DB_PASSWORD=hunter2 git commit -m x', 'hunter2'],
    ['git push https://user:s3cr3t@github.com/a/b.git', 's3cr3t'],
    ['git push https://ghp_abcdefghij@github.com/a/b.git', 'ghp_abcdefghij'],
    ['git -c http.extraheader="AUTHORIZATION: bearer tok123" push', 'tok123'],
    ['git -c http.extraheader="Authorization: basic dXNlcjpwYXNz" push', 'dXNlcjpwYXNz'],
    ['git push --password hunter2 origin', 'hunter2'],
    ["MY_API_KEY='a b c' git push", 'a b c'],
    ['export AWS_SECRET=zzz9 && DB_PWD=qqq8 git commit', 'zzz9'],
  ])('redacta secretos de comandos git: %s', async (cmd, secret) => {
    const { send, stored } = setup();
    await send([{ kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: cmd } }]);
    const t = (await stored())[0]!.detail.trigger as string;
    expect(t).not.toContain(secret);
    expect(t).toContain('[redactado]');
    expect(t).toMatch(/git/);
  });

  it('combinados: todos los secretos del segmento se van y el resto queda', async () => {
    const { send, stored } = setup();
    await send([
      {
        kind: 'commit.blocked',
        detail: {
          rule: 'commit_regex',
          trigger: 'GH_TOKEN=aaa DB_PASSWORD=bbb git push https://u:ccc@h/r.git -c http.extraheader="Authorization: bearer ddd"',
        },
      },
    ]);
    const t = (await stored())[0]!.detail.trigger as string;
    for (const s of ['aaa', 'bbb', 'ccc', 'ddd']) expect(t).not.toContain(s);
    expect(t).toContain('git push');
  });

  it('el corte en 200 cae en medio de un secreto: no queda ningún pedazo', async () => {
    const { send, stored } = setup();
    const secret = 'S'.repeat(60);
    for (const pad of [150, 180, 195, 199]) {
      await send([
        {
          kind: 'commit.blocked',
          detail: { rule: 'commit_regex', trigger: `${'x'.repeat(pad)} GH_TOKEN=${secret} git push` },
        },
      ]);
    }
    for (const r of await stored()) {
      const t = r.detail.trigger as string;
      expect(Array.from(t).length).toBeLessThanOrEqual(200);
      expect(t).not.toContain('SSS');
    }
  });

  it('una clave con @ no deja restos en el trigger', async () => {
    const { send, stored } = setup();
    await send([
      { kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: 'git push https://u:p@ss@host/r.git' } },
    ]);
    const t = (await stored())[0]!.detail.trigger as string;
    expect(t).not.toContain('ss@');
    expect(t).toContain('host/r.git');
  });

  it('un flag con aspecto de secreto no se come la comilla de cierre de un mensaje', () => {
    expect(sanitizeTrigger('git commit -m "usa --keyword arg"')).toBe('git commit -m "usa [redactado]"');
  });

  it.each([
    ['nombre con palabra de secreto repetida', 'key'.repeat(40_000)],
    ['sin separadores', 'a'.repeat(100_000)],
    ['flag con palabra de secreto', '--' + 'key'.repeat(40_000)],
    ['muchos flags', '--key '.repeat(20_000)],
    ['muchas asignaciones', 'token=a '.repeat(15_000)],
    ['userinfo sin cierre', 'https://' + 'u'.repeat(100_000)],
    ['authorization repetido', 'authorization:'.repeat(8_000)],
  ])('entrada hostil de 100k caracteres (%s) se procesa rápido', (_n, input) => {
    const t0 = performance.now();
    const out = sanitizeTrigger(input);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(Array.from(out).length).toBeLessThanOrEqual(200);
  });

  it('un trigger que no es texto se descarta', async () => {
    const { send, stored } = setup();
    await send([{ kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: { a: 1 } } }]);
    expect((await stored())[0]!.detail).not.toHaveProperty('trigger');
  });
});

describe('gate_text_blocks_total{rule}', () => {
  let shutdown: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await shutdown?.();
    shutdown = undefined;
    metrics.disable();
  });

  it('suma uno por bloqueo por texto, con la regla; ignora lo demás', async () => {
    const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
    const handle = await startTelemetry(
      resolveTelemetryConfig({
        OTEL_METRICS_ENABLED: 'true',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector:4318',
      }),
      { metricExporter: exporter },
    );
    const { send } = setup();
    await send([
      { kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: 'git commit' } },
      { kind: 'commit.blocked', detail: { rule: 'commit_regex', trigger: 'git push' } },
      { kind: 'protected.blocked', detail: { rule: 'protected_text', trigger: 'cat .mcp.json' } },
      { kind: 'release.blocked', detail: { rule: 'release_scan', trigger: 'sh -c x' } },
      // No cuentan: una ruta protegida por glob, un commit permitido, un bloqueo sin regla.
      { kind: 'protected.blocked', detail: { rule: 'path', path: 'a', glob: 'a' } },
      { kind: 'commit.allowed', detail: { rule: 'commit_regex' } },
      { kind: 'edit.blocked', detail: { action: 'edit' } },
    ]);
    shutdown = () => handle.shutdown();
    await handle.shutdown();
    shutdown = undefined;

    const points = exporter
      .getMetrics()
      .flatMap((r) => r.scopeMetrics)
      .flatMap((s) => s.metrics)
      .filter((m) => m.descriptor.name === 'gate_text_blocks_total')
      .flatMap((m) => m.dataPoints);
    const byRule = Object.fromEntries(points.map((p) => [p.attributes.rule as string, p.value]));
    expect(byRule).toEqual({ commit_regex: 2, protected_text: 1, release_scan: 1 });
  });
});
