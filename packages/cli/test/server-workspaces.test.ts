import { createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import { beforeEach, describe, expect, it } from 'vitest';
import type { DockerOps, ServerPrompter } from '../src/server/types.js';
import type { ServerState } from '../src/server/files.js';
import { VERIFICAR_FN, RESTAURAR_FN, LEVANTAR_FN } from '../src/server/restore-script.js';
import {
  interpretScript,
  parseWorkspacesArgs,
  runServerWorkspacesMerge,
  verifyBackupFile,
  type WorkspacesMergeDeps,
} from '../src/server/workspaces.js';

/**
 * Historia #633 (RFC unificar-workspaces): `sdlc server workspaces merge`. Seam: la función con un
 * DockerOps falso (que contesta como el script de la imagen), una instancia en un directorio temporal
 * y un /health falso.
 */

const GOOD_DUMP = Buffer.from('-- PostgreSQL database dump\nCREATE TABLE flows ();\n-- PostgreSQL database dump complete\n');
const COUNTS = {
  flows: 12, flows_by_workspace: { 'equipo-a': 9, 'equipo-b': 3 }, stories: 30, flow_events: 240, flow_approvals: 6,
  gate_events: 5, gate_leases: 2, release_approvals: 1, eval_runs: 0, leases_to_revoke: 1, eval_tokens_to_revoke: 0,
  refresh_tokens_to_revoke: 2, integrations_to_delete: 2, oauth_codes_to_delete: 0, members_to_delete: 2, members_to_copy: 1,
};
const PLAN_OK = {
  command: 'plan', ok: true, tenant: 'default', from: ['equipo-a', 'equipo-b'], into: 'equipo', copy_members: true,
  problems: [], counts: COUNTS, members: [{ email: 'n***@example.com', roles: ['developer'], from: ['equipo-a'] }], duration_ms: 5,
};
const MERGE_OK = { ...PLAN_OK, command: 'merge', merged: true, duration_ms: 1234 };

type Reply = { code: number; stdout?: unknown; stderr?: string };

class FakeDocker implements DockerOps {
  calls: string[] = [];
  scriptArgs: string[][] = [];
  plan: Reply | (() => Reply) = { code: 0, stdout: PLAN_OK };
  merge: Reply | (() => Reply | Promise<Reply>) = { code: 0, stdout: MERGE_OK };
  dump: { code: number; stdout: Buffer; stderr: string } = { code: 0, stdout: GOOD_DUMP, stderr: '' };
  stopCode = 0;
  upCode = 0;
  /** Se llama al "correr" la unión, para simular Ctrl+C o excepciones. */
  duringMerge?: () => void;
  async composeVersion() {
    return '2.29.1';
  }
  async composeAuth() {
    return { code: 1, stdout: '' };
  }
  async pull() {
    return { code: 0, output: '' };
  }
  async composeCapture(_d: string, args: string[]) {
    if (args.includes('pg_dump')) {
      this.calls.push('pg_dump');
      return this.dump;
    }
    const sub = args[args.indexOf('dist/scripts/workspaces.js') + 1]!;
    this.calls.push(sub);
    this.scriptArgs.push(args);
    if (sub === 'merge') this.duringMerge?.();
    const src = sub === 'plan' ? this.plan : this.merge;
    const r = await (typeof src === 'function' ? src() : src);
    const stdout = r.stdout === undefined ? Buffer.alloc(0) : Buffer.from(typeof r.stdout === 'string' ? r.stdout : JSON.stringify(r.stdout));
    return { code: r.code, stdout, stderr: r.stderr ?? '' };
  }
  async composeInput() {
    return { code: 0, output: '' };
  }
  async compose(_d: string, args: string[]) {
    this.calls.push(args.join(' '));
    if (args[0] === 'stop') return { code: this.stopCode, output: this.stopCode ? 'no pude frenar' : '' };
    if (args[0] === 'up') return { code: this.upCode, output: this.upCode ? 'up falló' : '' };
    return { code: 0, output: '' };
  }
}

let home: string;
let lines: string[];
let healthy = true;
const dir = () => join(home, '.sdlc', 'servers', 'prueba');
const out = () => lines.join('\n');
const state = (): ServerState => JSON.parse(readFileSync(join(dir(), 'state.json'), 'utf8'));

function instance(current = '0.3.0') {
  mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const s: ServerState = {
    version: 1, name: 'prueba', image: 'ghcr.io/nigavazquez/sdlc-mcp', current, public_url: 'http://localhost:3199',
    created_at: '2026-12-16T00:00:00.000Z', backups: [], history: [], diagrams: false,
  };
  writeFileSync(join(dir(), 'state.json'), JSON.stringify(s), { mode: 0o600 });
  writeFileSync(join(dir(), '.env'), `SDLC_IMAGE=ghcr.io/nigavazquez/sdlc-mcp:${current}\nSDLC_PORT=3199\nPOSTGRES_PASSWORD=x\n`, { mode: 0o600 });
}

function prompter(typed: string | Error): ServerPrompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ask: async (q) => {
      asked.push(q);
      if (typed instanceof Error) throw typed;
      return typed;
    },
    secret: async () => '',
    confirm: async () => false,
  };
}

let clock = 0;
function deps(docker: FakeDocker, over: Partial<WorkspacesMergeDeps> = {}): WorkspacesMergeDeps {
  return {
    home, name: 'prueba', docker, prompter: prompter('equipo'),
    from: ['equipo-a', 'equipo-b'], into: 'equipo', copyMembers: true,
    fetch: (async () => (healthy ? new Response(JSON.stringify({ ok: true, version: '0.3.0' })) : new Response('down', { status: 503 }))) as unknown as typeof fetch,
    log: (l) => lines.push(l), sleep: async () => {}, now: () => new Date((clock += 1000)), healthTimeoutMs: 5_000, ...over,
  };
}

const stops = (d: FakeDocker) => d.calls.filter((c) => c === 'stop server').length;
const ups = (d: FakeDocker) => d.calls.filter((c) => c.startsWith('up -d')).length;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'sdlc-server-workspaces-'));
  lines = [];
  healthy = true;
  clock = 0;
  instance();
});

describe('criterio 1: --dry-run', () => {
  it('muestra el plan y no frena el server, no hace backup ni cambia datos', async () => {
    const docker = new FakeDocker();
    const code = await runServerWorkspacesMerge(deps(docker, { dryRun: true }));
    expect(code, out()).toBe(0);
    expect(docker.calls).toEqual(['plan']);
    expect(docker.scriptArgs[0]).toEqual(expect.arrayContaining(['run', '--rm', '--no-deps', 'plan', '--from', 'equipo-a,equipo-b', '--into', 'equipo', '--copy-members', '--json']));
    expect(docker.scriptArgs[0]).not.toContain('--yes');
    expect(out()).toContain('Unir equipo-a, equipo-b → equipo');
    expect(out()).toContain('12   (equipo-a 9, equipo-b 3)');
    expect(out()).toContain('n***@example.com');
    expect(state().backups).toEqual([]);
    expect(existsSync(join(dir(), 'backups'))).toBe(false);
  });

  it('un plan con problemas sale 1, los muestra (también los códigos nuevos) y no hace nada más', async () => {
    const docker = new FakeDocker();
    docker.plan = {
      code: 1,
      stdout: {
        ...PLAN_OK, ok: false,
        problems: [
          { code: 'open_flows', message: 'Hay flows abiertos', items: ['default:equipo-b:x (impl_in_review)'] },
          { code: 'other_tenant_rows', message: 'Hay filas de otro tenant' },
          { code: 'codigo_del_futuro', message: 'algo nuevo' },
        ],
      },
    };
    const code = await runServerWorkspacesMerge(deps(docker));
    expect(code).toBe(1);
    expect(docker.calls).toEqual(['plan']);
    expect(out()).toContain('[open_flows] Hay flows abiertos');
    expect(out()).toContain('- default:equipo-b:x (impl_in_review)');
    expect(out()).toContain('[other_tenant_rows] Hay filas de otro tenant');
    expect(out()).toContain('[codigo_del_futuro] algo nuevo');
    expect(out()).toContain('No se cambió nada');
  });
});

describe('criterio 2: confirmación, después backup antes de unir', () => {
  it('confirmando con el nombre del destino: plan, backup, stop, merge y up, en ese orden', async () => {
    const docker = new FakeDocker();
    const p = prompter('equipo');
    const code = await runServerWorkspacesMerge(deps(docker, { prompter: p }));
    expect(code, out()).toBe(0);
    expect(docker.calls).toEqual(['plan', 'pg_dump', 'stop server', 'merge', 'up -d server']);
    expect(docker.scriptArgs[1]).toContain('--yes');
    expect(p.asked[0]).toContain('equipo');
    expect(out()).toContain('Unión confirmada en 1234 ms');
    expect(out()).toContain('El server está levantado');
    // El backup queda en disco, registrado y con la forma de volver atrás.
    const b = state().backups[0]!;
    expect(existsSync(join(dir(), 'backups', b.file))).toBe(true);
    expect(out()).toContain(join(dir(), 'backups', b.file));
    expect(out()).toContain('Para volver atrás');
    // Un bloque único, encadenado: verifica el backup (gunzip -t y la marca de pg_dump en las últimas líneas, con tail
    // y no con grep -q sobre el pipe de gunzip), guarda el estado actual con fecha y segundos y verificado, y restaura
    // en una transacción que sólo confirma con el volcado completo.
    const o = out();
    expect(o).toContain('Pegá este bloque entero');
    expect(o).toContain(VERIFICAR_FN);
    expect(o).toContain("gunzip -t \"$1\" && gunzip -c \"$1\" | tail -n 20 | grep -q 'PostgreSQL database dump complete'");
    expect(o).toContain('antes-de-volver-$(date +%F-%H%M%S).sql.gz');
    expect(o).not.toContain('antes-de-volver.sql.gz');
    expect(o).toContain('(umask 077; dc exec -T postgres pg_dump');
    expect(o).toContain('verificar "$AV"');
    expect(o).toContain('NO se restauró');
    expect(o.replace(/^ {4}/gm, '')).toContain(LEVANTAR_FN);
    expect(o).toContain('restaurar && levantar');
    expect(o).toContain('no llegó la confirmación');
    expect(o).not.toContain('no se confirmó nada, así que la base está como estaba');
    expect(o).toContain("BEGIN; DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
    // El GRANT va después del volcado: un volcado tomado sin USAGE trae su propio REVOKE y lo pisaría si fuera antes.
    expect(o).toContain("GRANT USAGE ON SCHEMA public TO PUBLIC; COMMIT; SELECT 'restaurado-ok';");
    expect(o).toContain('O="\'equipo-a\',\'equipo-b\'"');
    expect(o).toContain('WHERE workspace_id IN ($O)');
    expect(o).not.toContain('merged_from, count');
    expect(o).toContain('up -d --wait --wait-timeout 120 server');
    expect(o).not.toContain('/health');
    expect(o).toContain("restaurado-ok");
    expect(o).not.toContain('--single-transaction');
    expect(o).not.toMatch(/^\s*#/m);
    expect(o.indexOf('verificar "$AV"')).toBeLessThan(o.indexOf('BEGIN; DROP SCHEMA'));
    // Sin comentarios de shell dentro del bloque: en zsh interactivo un `# …` al final de línea pasa como argumento.
    expect(o).not.toMatch(/ # /);
    expect(o).toContain('pg_terminate_backend');
    // Los comandos de ver y cerrar sesiones, copiados de la salida, llegan a docker con -c como un solo argumento.
    for (const marca of ['ver cuáles:', 'cerrarlas (']) {
      const linea = o.split('\n').find((l) => l.includes(marca))!;
      const cmd = linea.slice(linea.indexOf('docker compose'));
      const args = bash(`docker() { printf '%s\\n' "$@"; }\n${cmd}`).split('\n');
      const sql = args[args.indexOf('-c') + 1]!;
      expect(sql, marca).toMatch(/^SELECT .* FROM pg_stat_activity WHERE datname = 'sdlc' AND application_name = 'psql' AND state <> 'idle' AND pid <> pg_backend_pid\(\)$/);
    }
    // Los tres estados en que puede quedar la sesión, sin tocar las del server (otro application_name).
    expect(o).toContain("application_name = 'psql' AND state <> 'idle' AND pid <> pg_backend_pid()");
    expect(o).toContain('idle in transaction (aborted)');
    expect(o).not.toContain("state = 'idle in transaction'");
    expect(out()).not.toContain('--single-transaction');
    expect(out()).toContain('-v ON_ERROR_STOP=1');
    expect(out()).toContain('sdlc init --workspace equipo');
  });

  it('el backup se hace después de confirmar, no mientras se espera la respuesta', async () => {
    const docker = new FakeDocker();
    const p = prompter('equipo');
    const ask = p.ask;
    let callsAtAsk: string[] = [];
    p.ask = async (q) => {
      callsAtAsk = [...docker.calls];
      return ask(q);
    };
    expect(await runServerWorkspacesMerge(deps(docker, { prompter: p }))).toBe(0);
    expect(callsAtAsk).toEqual(['plan']);
    expect(docker.calls.slice(0, 3)).toEqual(['plan', 'pg_dump', 'stop server']);
  });

  it('--yes no pregunta', async () => {
    const docker = new FakeDocker();
    const p = prompter('lo que sea');
    expect(await runServerWorkspacesMerge(deps(docker, { prompter: p, yes: true }))).toBe(0);
    expect(p.asked).toEqual([]);
    expect(docker.calls).toContain('merge');
  });

  it('un nombre equivocado cancela sin frenar el server ni hacer backup', async () => {
    const docker = new FakeDocker();
    const code = await runServerWorkspacesMerge(deps(docker, { prompter: prompter('equipo-b') }));
    expect(code).toBe(1);
    // Cancelar no deja un backup sin uso: el backup viene después de confirmar.
    expect(docker.calls).toEqual(['plan']);
    expect(out()).toContain('Cancelado');
    expect(state().backups).toEqual([]);
    expect(existsSync(join(dir(), 'backups'))).toBe(false);
  });

  it('sin terminal y sin --yes pide una terminal, sin frenar nada', async () => {
    const docker = new FakeDocker();
    const code = await runServerWorkspacesMerge(deps(docker, { prompter: prompter(new Error('hace falta una terminal')) }));
    expect(code).toBe(1);
    expect(docker.calls).toEqual(['plan']);
    expect(out()).toMatch(/terminal.*--yes/);
  });
});

describe('criterio 3: fallas, con el server siempre levantado', () => {
  it('backup fallido: sale 1 y no frena el server', async () => {
    const docker = new FakeDocker();
    docker.dump = { code: 1, stdout: Buffer.alloc(0), stderr: 'no postgres' };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual(['plan', 'pg_dump']);
    expect(out()).toContain('El backup falló');
    expect(state().backups).toEqual([]);
  });

  it('un backup cortado no pasa la verificación: no frena nada y no queda registrado', async () => {
    const docker = new FakeDocker();
    docker.dump = { code: 0, stdout: Buffer.from('-- PostgreSQL database dump\nCREATE TABLE flows ();\n'), stderr: '' };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual(['plan', 'pg_dump']);
    expect(out()).toContain('no pasó la verificación');
    expect(state().backups).toEqual([]);
  });

  it('docker compose stop falla: no une y vuelve a levantar', async () => {
    const docker = new FakeDocker();
    docker.stopCode = 1;
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual(['plan', 'pg_dump', 'stop server', 'up -d server']);
    expect(out()).toContain('No pude frenar el server');
  });

  it('unión rechazada (problemas dentro de la transacción): vuelve a levantar y sale 1', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stdout: { ...MERGE_OK, ok: false, merged: false, problems: [{ code: 'open_flows', message: 'apareció un flow abierto' }] } };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls.at(-1)).toBe('up -d server');
    expect(out()).toContain('[open_flows] apareció un flow abierto');
    expect(out()).toContain('la base quedó como estaba');
    expect(out()).toContain('Backup:');
  });

  it('huellas distintas (rollback): muestra la verificación y vuelve a levantar', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stdout: { ...MERGE_OK, ok: false, merged: false, verification_failures: ['flows: md5 distinto'] } };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(out()).toContain('flows: md5 distinto');
    expect(docker.calls.at(-1)).toBe('up -d server');
  });

  it('excepción del script (error en el JSON, sin counts ni members): se muestra y se levanta el server', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stdout: { command: 'merge', ok: false, merged: false, problems: [], error: 'Error (55P03)' } };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(out()).toContain('Error (55P03)');
    expect(docker.calls.at(-1)).toBe('up -d server');
  });

  it('stdout vacío con código 1: falla legible y server levantado', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stderr: 'docker: error response' };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(out()).toContain('docker: error response');
    expect(docker.calls.at(-1)).toBe('up -d server');
  });

  it('docker compose run tira una excepción: igual se levanta el server', async () => {
    const docker = new FakeDocker();
    docker.merge = () => {
      throw new Error('spawn docker ENOENT');
    };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(out()).toContain('spawn docker ENOENT');
    expect(docker.calls.at(-1)).toBe('up -d server');
  });

  it('Ctrl+C con el server frenado: termina el paso, levanta el server y lo dice', async () => {
    const docker = new FakeDocker();
    let fire: () => void = () => {};
    let removed = false;
    docker.duringMerge = () => fire();
    docker.merge = { code: 1, stderr: 'terminated' };
    const code = await runServerWorkspacesMerge(
      deps(docker, {
        onInterrupt: (h) => {
          fire = h;
          return () => {
            removed = true;
          };
        },
      }),
    );
    expect(code).toBe(1);
    expect(out()).toContain('Interrumpido');
    expect(out()).toContain('se interrumpió');
    expect(docker.calls.at(-1)).toBe('up -d server');
    expect(removed).toBe(true);
  });

  it('el server no vuelve a estar sano: sale 3 y dice con qué comando levantarlo', async () => {
    const docker = new FakeDocker();
    healthy = false;
    const code = await runServerWorkspacesMerge(deps(docker));
    expect(code).toBe(3);
    expect(out()).toContain('El server no quedó sano');
    expect(out()).toMatch(/docker compose --project-directory .* up -d server/);
    expect(out()).toContain('Unión confirmada');
  });

  it('docker compose up falla: también sale 3 con el comando', async () => {
    const docker = new FakeDocker();
    docker.upCode = 1;
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(3);
    expect(out()).toMatch(/up -d server/);
    expect(ups(docker)).toBe(1);
  });

  it('el server siempre se levanta exactamente una vez tras frenarlo', async () => {
    const docker = new FakeDocker();
    await runServerWorkspacesMerge(deps(docker));
    expect(stops(docker)).toBe(1);
    expect(ups(docker)).toBe(1);
  });
});

describe('criterio 4: imagen sin el script', () => {
  it('el script no existe: pide actualizar con la versión mínima y no toca nada', async () => {
    const docker = new FakeDocker();
    docker.plan = { code: 1, stderr: "Error: Cannot find module '/app/dist/scripts/workspaces.js'\n  code: 'MODULE_NOT_FOUND'" };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual(['plan']);
    expect(out()).toContain('0.3.0');
    expect(out()).toContain('sdlc server upgrade --name prueba');
  });

  it('una instancia registrada en una versión anterior ni siquiera corre el plan', async () => {
    instance('0.2.0');
    const docker = new FakeDocker();
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual([]);
    expect(out()).toContain('0.3.0 o mayor');
  });

  it('un plan que falla con error (conexión) no toca nada', async () => {
    const docker = new FakeDocker();
    docker.plan = { code: 1, stdout: { command: 'plan', ok: false, problems: [], error: 'PostgresError (28P01)' } };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(docker.calls).toEqual(['plan']);
    expect(out()).toContain('PostgresError (28P01)');
  });

  it('un plan sin counts ni members se muestra igual', async () => {
    const docker = new FakeDocker();
    docker.plan = { code: 0, stdout: { command: 'plan', ok: true, problems: [] } };
    expect(await runServerWorkspacesMerge(deps(docker, { dryRun: true }))).toBe(0);
    expect(out()).toContain('0 personas');
  });
});

describe('interpretScript', () => {
  const r = (code: number, stdout: string, stderr = '') => interpretScript({ code, stdout: Buffer.from(stdout), stderr });
  it('mira error primero aunque haya otros campos', () => {
    expect(r(1, JSON.stringify({ ok: true, merged: true, error: 'X' }))).toEqual({ kind: 'failed', detail: 'X' });
  });
  it('tolera stdout vacío y no JSON', () => {
    expect(r(1, '', 'boom')).toEqual({ kind: 'failed', detail: 'boom' });
    expect(r(1, 'no es json')).toMatchObject({ kind: 'failed' });
    expect(r(0, '')).toMatchObject({ kind: 'failed' });
  });
  it('reconoce la imagen sin el script', () => {
    expect(r(1, '', 'Error [ERR_MODULE_NOT_FOUND]: Cannot find module')).toEqual({ kind: 'missing' });
  });
});

describe('flags', () => {
  const ok = ['merge', '--from', 'a,b', '--into', 'c'];
  it('acepta las flags del comando', () => {
    expect(parseWorkspacesArgs([...ok, '--copy-members', '--dry-run', '--yes', '--name', 'n', '--tenant', 't'])).toMatchObject({
      from: ['a', 'b'], into: 'c', copyMembers: true, dryRun: true, yes: true, name: 'n', tenant: 't',
    });
  });
  const malos: [string, string[]][] = [
    ['flag desconocido', [...ok, '--dry-runn']],
    ['typo de --copy-members', [...ok, '--copy-member']],
    ['flag repetido', [...ok, '--yes', '--yes']],
    ['valor repetido', [...ok, '--into', 'd']],
    ['valor ausente', ['merge', '--from', 'a', '--into']],
    ['valor que empieza con --', ['merge', '--from', '--into', 'c']],
    ['argumento suelto', [...ok, 'sobra']],
    ['sin --from', ['merge', '--into', 'c']],
    ['subcomando desconocido', ['borrar', '--from', 'a', '--into', 'c']],
  ];
  for (const [nombre, argv] of malos) {
    it(`${nombre}: error`, () => {
      expect(typeof parseWorkspacesArgs(argv)).toBe('string');
    });
  }
});

describe('revisión: mensajes ciertos, terminal cerrada y backups', () => {
  it('merged:true con código de salida distinto de 0: la unión está hecha, se informa así y sale 0', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 130, stdout: MERGE_OK };
    const code = await runServerWorkspacesMerge(deps(docker));
    expect(code, out()).toBe(0);
    expect(out()).toContain('Unión confirmada');
    expect(out()).toContain('código 130');
    expect(out()).not.toContain('rechazó');
    expect(out()).not.toContain('quedó como estaba');
    expect(out()).toContain('sdlc init --workspace equipo');
  });

  it('un resultado sin merged ni problemas no afirma que la base quedó intacta', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stdout: { command: 'merge', ok: false, problems: [] } };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(out()).toContain('no se sabe si se confirmó');
    expect(out()).not.toContain('quedó como estaba');
  });

  it('una falla del script no dice que la base quedó como estaba: dice que se verifique', async () => {
    const docker = new FakeDocker();
    docker.merge = { code: 1, stderr: 'boom' };
    await runServerWorkspacesMerge(deps(docker));
    expect(out()).toContain('No se sabe si la transacción se confirmó');
    expect(out()).toContain('--dry-run');
  });

  it('la terminal se cierra durante la unión (log tira EPIPE): igual se levanta el server', async () => {
    const docker = new FakeDocker();
    let closed = false;
    docker.duringMerge = () => {
      closed = true;
    };
    const d = deps(docker, {
      log: (l) => {
        if (closed) throw Object.assign(new Error('write EIO'), { code: 'EIO' });
        lines.push(l);
      },
    });
    const code = await runServerWorkspacesMerge(d);
    expect(code).toBe(0);
    expect(docker.calls.at(-1)).toBe('up -d server');
    expect(docker.calls).toContain('merge');
  });

  it('terminal cerrada y Ctrl+C a la vez: el manejador no tira y el server se levanta', async () => {
    const docker = new FakeDocker();
    let closed = false;
    let fire: () => void = () => {};
    docker.duringMerge = () => {
      closed = true;
      fire();
    };
    docker.merge = { code: 1, stderr: 'terminated' };
    const code = await runServerWorkspacesMerge(
      deps(docker, {
        log: (l) => {
          if (closed) throw new Error('write EPIPE');
          lines.push(l);
        },
        onInterrupt: (h) => {
          fire = h;
          return () => {};
        },
      }),
    );
    expect(code).toBe(1);
    expect(docker.calls.at(-1)).toBe('up -d server');
  });

  it('un backup cortado no cuesta uno bueno: no rota y state.json queda igual que la carpeta', async () => {
    const files = ['a', 'b', 'c', 'd', 'e'].map((x) => `2026-12-0${x === 'a' ? 1 : x === 'b' ? 2 : x === 'c' ? 3 : x === 'd' ? 4 : 5}-viejo.sql.gz`);
    mkdirSync(join(dir(), 'backups'), { recursive: true });
    for (const f of files) writeFileSync(join(dir(), 'backups', f), 'x');
    const st = state();
    st.backups = files.map((f) => ({ file: f, version: '0.3.0', at: '2026-12-01T00:00:00.000Z' }));
    writeFileSync(join(dir(), 'state.json'), JSON.stringify(st));
    const docker = new FakeDocker();
    docker.dump = { code: 0, stdout: Buffer.from('-- PostgreSQL database dump\nCREATE TABLE flows ();\n'), stderr: '' };
    expect(await runServerWorkspacesMerge(deps(docker))).toBe(1);
    expect(state().backups.map((b) => b.file)).toEqual(files);
    for (const f of files) expect(existsSync(join(dir(), 'backups', f))).toBe(true);
    expect(docker.calls).toEqual(['plan', 'pg_dump']);
  });

  it('el detalle de una falla no muestra las líneas de progreso de docker', async () => {
    const docker = new FakeDocker();
    docker.merge = {
      code: 130,
      stderr: ' Container sdlc-prueba-postgres-1  Running\n Container sdlc-prueba-server-1  Creating\nError response from daemon: interrumpido',
    };
    await runServerWorkspacesMerge(deps(docker));
    expect(out()).toContain('interrumpido');
    expect(out()).not.toContain('Creating');
    expect(out()).not.toContain('Running');
  });

  it('verifica en streaming: un volcado sano de más de 512 MB descomprimido pasa', async () => {
    const path = join(home, 'grande.sql.gz');
    const gz = createGzip();
    const ws = createWriteStream(path);
    gz.pipe(ws);
    const line = Buffer.from('INSERT INTO t VALUES (1, \'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\');\n'.repeat(1000));
    gz.write('CREATE TABLE t (a int);\n');
    for (let i = 0; i < 8000; i++) if (!gz.write(line)) await new Promise((r) => gz.once('drain', r));
    gz.end('-- PostgreSQL database dump complete\n');
    await new Promise((r) => ws.on('close', r));
    expect(await verifyBackupFile(path)).toBeUndefined();
    writeFileSync(join(home, 'cortado.sql.gz'), readFileSync(path).subarray(0, 4000));
    expect(await verifyBackupFile(join(home, 'cortado.sql.gz'))).toMatch(/no se pudo leer/);
  }, 120_000);
});


/** Corre `script` en bash y devuelve stdout. */
function bash(script: string): string {
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8' });
  return r.stdout;
}

describe('los comandos que imprimen los mensajes se pueden copiar y pegar', () => {
  it('el de la comprobación de "no llegó la confirmación" queda con comillas válidas y con los orígenes entre comillas SQL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-'));
    const bk = join(dir, 'b.sql.gz');
    const out = bash(`
      cd ${JSON.stringify(dir)}
      (echo 'SELECT 1;'; echo '-- PostgreSQL database dump complete') | gzip > ${JSON.stringify(bk)}
      BK=${JSON.stringify(bk)}
      O="'equipo-a','equipo-b'"
      dc() { case "$*" in *pg_dump*) echo '-- PostgreSQL database dump complete';; *psql*) cat >/dev/null;; esac; }
      ${VERIFICAR_FN}
      ${RESTAURAR_FN}
      restaurar
    `);
    const msg = out.split('\n').find((l) => l.includes('no llegó la confirmación'))!;
    expect(msg).toBeDefined();
    const cmd = msg.slice(msg.indexOf('dc exec'), msg.indexOf('</dev/null;') + '</dev/null'.length);
    // Se pega en una terminal donde O no está definida: el comando impreso ya trae los valores.
    const args = bash(`unset O; dc() { printf '%s\\n' "$@"; }\n${cmd}`).split('\n');
    expect(args).toContain("SELECT workspace_id, merged_into FROM workspaces WHERE workspace_id IN ('equipo-a','equipo-b')");
  });
});

describe('el runbook y el CLI usan el mismo bloque de vuelta atrás', () => {
  const runbook = readFileSync(join(__dirname, '../../../docs/runbook-organizacion.md'), 'utf8');
  const blocks = [...runbook.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);

  it('hay un solo bloque común, igual al del CLI, y dos juegos de líneas por camino', () => {
    const comunes = blocks.filter((b) => b.includes('restaurar() {'));
    expect(comunes).toHaveLength(1);
    const c = comunes[0]!;
    expect(c).toContain(VERIFICAR_FN);
    expect(c).toContain(RESTAURAR_FN);
    expect(c).toContain(LEVANTAR_FN);
    expect(c.trim().endsWith('restaurar && levantar')).toBe(true);
    // Lo que cambia por camino: BK y O (y D/dc en el B).
    expect(blocks.filter((b) => b.startsWith('D=~/.sdlc/servers/mi-org\nBK='))).toHaveLength(1);
    expect(blocks.filter((b) => b.startsWith('BK=~/.sdlc/backups/mi-org/sdlc-'))).toHaveLength(1);
  });

  it('la vuelta atrás no toca la config ni depende del puerto, y los pasos posteriores fallan con rc distinto de 0', () => {
    const c = blocks.find((x) => x.includes('restaurar() {'))!;
    expect(c).not.toMatch(/\bcp\b|sdlc\.config\.yaml|env\.local|localhost|curl|force-recreate/);
    expect(c).not.toMatch(/\|\| echo "La base se restauró/);
    expect(c).toMatch(/La base se restauró[^"]*"; return 1/);
  });

  it('unir informa por separado la unión y el estado del server y sale con error si falla cualquiera', () => {
    const u = blocks.find((x) => x.includes('unir() {'))!;
    expect(u).toContain('dc up -d --wait --wait-timeout 120 server\n     local up=$?');
    expect(u).toContain('[ $rc -eq 0 ] && [ $up -eq 0 ]');
    expect(u).not.toContain('El server se levantó igual');
  });

  it('la actualización del camino C usa un tag de la imagen anterior con fecha y segundos', () => {
    expect(runbook).toContain('docker tag sdlc-mcp:local sdlc-mcp:pre-unir-$(date +%F-%H%M%S) &&');
    expect(runbook).not.toMatch(/sdlc-mcp:pre-unir\b(?!-)/);
    expect(runbook).not.toContain('El server no se reemplazó');
  });

  it('el runbook cubre lo que dejó el ensayo: crear el destino, flows abiertos, mensajes y permisos', () => {
    expect(runbook).toContain('### Crear el destino');
    expect(runbook).toContain('"qa_comment": true');
    expect(runbook).toContain('abort_flow({flow_id, reason})');
    expect(runbook).toContain('mkdir -p "$B" && chmod 700 "$B" &&');
    expect(runbook).not.toContain('mkdir -p -m 700');
    expect(runbook).toContain('No llegó la confirmación de la unión (código $rc)');
    expect(runbook).not.toContain('La unión NO se confirmó');
    expect(runbook).toContain('Pegá un bloque por vez');
    expect(runbook).toContain('también se lo repone a quien se lo había quitado a');
    expect(runbook).toContain('y reponé los orígenes que sacaste');
    expect(runbook).not.toContain('y repone los orígenes');
  });

  it('ningún bloque de la sección "Unir workspaces" lleva comentarios de shell', () => {
    const a = runbook.indexOf('## Unir workspaces');
    const z = runbook.indexOf('## Cuándo apagar');
    const seccion = [...runbook.slice(a, z).matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
    expect(seccion.length).toBeGreaterThan(5);
    for (const b of seccion) expect(b, b.slice(0, 60)).not.toMatch(/(^|\s)#\s/m);
  });
});
