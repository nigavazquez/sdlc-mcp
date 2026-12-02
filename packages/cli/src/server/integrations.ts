import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { DockerOps, ServerPrompter } from './types.js';

/**
 * `sdlc server integrations validate|apply|export|check` (RFC jira-y-flujo-configurable,
 * "Integraciones desde el CLI"). El trabajo lo hace `dist/scripts/integrations.js` dentro del
 * contenedor del server (el mismo que usa `seed:integrations`): no hace falta clonar el repo ni
 * hablar con el panel. El archivo viaja por stdin, así no se monta nada.
 *
 * `apply` valida, muestra el diff por workspace, pide confirmación (`--yes` para scripts),
 * guarda un respaldo con `export` en el directorio de la instancia y recién entonces escribe.
 * Volver atrás es `apply` de ese respaldo.
 */

export const INTEGRATION_SUBCOMMANDS = ['validate', 'apply', 'export', 'check'] as const;
export type IntegrationSubcommand = (typeof INTEGRATION_SUBCOMMANDS)[number];

export interface IntegrationsDeps {
  home: string;
  name: string;
  root?: string;
  sub: string;
  /** `FILE` (validate, apply) o `WORKSPACE` (export, check). */
  target?: string;
  tenant?: string;
  /** export: escribir en este archivo en vez de stdout. */
  out?: string;
  yes?: boolean;
  docker: DockerOps;
  prompter: ServerPrompter;
  log: (line: string) => void;
  now?: () => Date;
  /** Para los tests. */
  readFile?: (path: string) => string;
  writeFile?: (path: string, content: string) => void;
  exists?: (path: string) => boolean;
}

const EXEC = ['exec', '-T', 'server', 'node', 'dist/scripts/integrations.js'];

interface ProjectJson {
  project: string;
  [k: string]: unknown;
}
interface ConfigJson {
  tenants: Array<{ tenant_id: string; projects: ProjectJson[] }>;
}

export const INTEGRATIONS_USAGE =
  'Uso: sdlc server integrations validate FILE | apply FILE [--yes] | export [WORKSPACE] [--out FILE] | check WORKSPACE [--tenant T]  (--name N)';

/** `2026-12-10` para el nombre del respaldo. */
const day = (d: Date) => d.toISOString().slice(0, 10);

export async function runServerIntegrations(deps: IntegrationsDeps): Promise<number> {
  const { log, docker } = deps;
  const read = deps.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const write =
    deps.writeFile ??
    ((p: string, c: string) => {
      writeFileSync(p, c, { mode: 0o600 });
      chmodSync(p, 0o600);
    });
  const exists = deps.exists ?? existsSync;
  const now = deps.now ?? (() => new Date());

  if (!(INTEGRATION_SUBCOMMANDS as readonly string[]).includes(deps.sub)) {
    log(`✗ Subcomando desconocido "${deps.sub}".`);
    log(INTEGRATIONS_USAGE);
    return 1;
  }
  const sub = deps.sub as IntegrationSubcommand;
  const dir = join(deps.root ?? join(deps.home, '.sdlc', 'servers'), deps.name);
  if (!exists(join(dir, 'compose.yml'))) {
    log(`✗ No existe la instancia "${deps.name}" (${dir}). Creala con \`sdlc server init\`.`);
    return 1;
  }
  if ((sub === 'validate' || sub === 'apply') && !deps.target) {
    log(`✗ Falta el archivo: sdlc server integrations ${sub} FILE`);
    return 1;
  }
  if (sub === 'check' && !deps.target) {
    log('✗ Falta el workspace: sdlc server integrations check WORKSPACE');
    return 1;
  }

  /** Corre el script con el archivo por stdin y muestra su salida. */
  const withInput = async (args: string[], input: string): Promise<{ code: number; output: string }> => {
    const r = await docker.composeInput(dir, [...EXEC, ...args], Buffer.from(input, 'utf8'));
    return { code: r.code, output: r.output };
  };
  const show = (output: string) => {
    for (const l of output.replace(/\n$/, '').split('\n')) if (l !== '') log(l);
  };
  const exportJson = async (workspace?: string): Promise<{ code: number; json?: string; error: string }> => {
    const r = await docker.composeCapture(dir, [
      ...EXEC,
      'export',
      ...(workspace ? [workspace] : []),
      ...(deps.tenant ? ['--tenant', deps.tenant] : []),
    ]);
    return { code: r.code, json: r.stdout.toString('utf8'), error: r.stderr };
  };
  const noContainer = (output: string) =>
    /is not running|no such service|No such container|service "server"/i.test(output)
      ? '\nEl server no está corriendo: levantalo con `docker compose up -d` en la instancia.'
      : '';

  if (sub === 'validate' || sub === 'apply') {
    let text: string;
    try {
      text = read(resolve(deps.target!));
    } catch (e) {
      log(`✗ No pude leer ${deps.target}: ${(e as Error).message}`);
      return 1;
    }
    const v = await withInput(['validate', '-'], text);
    show(v.output);
    if (v.code !== 0) {
      if (sub === 'apply') log('✗ No se aplicó nada.');
      return v.code === 2 ? 1 : v.code;
    }
    if (sub === 'validate') return 0;

    // `--exit-code`: 0 sin cambios, 3 con cambios; el texto del diff es sólo para mostrar.
    const d = await withInput(['diff', '-', '--exit-code'], text);
    show(d.output);
    if (d.code === 0) {
      log('Nada que aplicar: la base ya tiene esta configuración.');
      return 0;
    }
    if (d.code !== 3) return d.code;
    if (!deps.yes && !(await deps.prompter.confirm('¿Aplicar estos cambios?'))) {
      log('Cancelado: no se aplicó nada.');
      return 1;
    }

    // Respaldo de los workspaces que el archivo toca y que ya existen.
    const incoming = JSON.parse(text) as ConfigJson;
    const names = incoming.tenants.flatMap((t) => t.projects.map((p) => p.project));
    const current = await exportJson();
    if (current.code !== 0) {
      log(`✗ No pude exportar el respaldo previo: ${current.error.trim() || '(sin detalle)'}${noContainer(current.error)}`);
      log('No se aplicó nada.');
      return 1;
    }
    const saved = JSON.parse(current.json || '{"tenants":[]}') as ConfigJson;
    const keep: ConfigJson = {
      tenants: saved.tenants
        .map((t) => ({
          tenant_id: t.tenant_id,
          projects: t.projects.filter((p) =>
            incoming.tenants.some((i) => i.tenant_id === t.tenant_id && i.projects.some((ip) => ip.project === p.project)),
          ),
        }))
        .filter((t) => t.projects.length > 0),
    };
    if (keep.tenants.length === 0) {
      log('Sin respaldo: todos los workspaces del archivo son nuevos.');
    } else {
      const label = names.length === 1 ? `${names[0]}.` : '';
      let path = join(dir, `integrations.${label}${day(now())}.json`);
      for (let n = 2; exists(path); n++) path = join(dir, `integrations.${label}${day(now())}-${n}.json`);
      write(path, `${JSON.stringify(keep, null, 2)}\n`);
      log(`Respaldo guardado en ${path}`);
      log(`  Para volver atrás: sdlc server integrations apply ${path} --name ${deps.name}`);
    }
    const a = await withInput(['apply', '-', '--yes', '--no-diff'], text);
    show(a.output);
    if (a.code !== 0) return a.code;
    log('✓ Configuración aplicada.');
    return 0;
  }

  if (sub === 'export') {
    const r = await exportJson(deps.target);
    if (r.code !== 0) {
      log(`✗ ${r.error.trim() || 'export falló'}${noContainer(r.error)}`);
      return 1;
    }
    const json = r.json!.endsWith('\n') ? r.json! : `${r.json}\n`;
    if (deps.out) {
      write(resolve(deps.out), json);
      log(`✓ Exportado en ${resolve(deps.out)}`);
    } else {
      log(json.replace(/\n$/, ''));
    }
    return 0;
  }

  // check
  const r = await docker.compose(dir, [...EXEC, 'check', deps.target!, ...(deps.tenant ? ['--tenant', deps.tenant] : [])]);
  show(r.output);
  if (r.code !== 0 && r.code !== 1) log(noContainer(r.output).trim() || `✗ check salió con ${r.code}.`);
  return r.code === 0 ? 0 : 1;
}

/** `[sub, target, ...flags]` → lo que necesita `runServerIntegrations`. */
export function parseIntegrationsArgs(
  rest: string[],
  flag: (args: string[], name: string) => string | undefined,
): Pick<IntegrationsDeps, 'sub' | 'target' | 'tenant' | 'out' | 'yes' | 'name'> & { root?: string } {
  const valued = ['--name', '--root', '--tenant', '--out'];
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (valued.includes(a)) i++;
    else if (!a.startsWith('--')) positional.push(a);
  }
  return {
    sub: positional[0] ?? '',
    ...(positional[1] ? { target: positional[1] } : {}),
    ...(flag(rest, '--tenant') ? { tenant: flag(rest, '--tenant')! } : {}),
    ...(flag(rest, '--out') ? { out: flag(rest, '--out')! } : {}),
    ...(rest.includes('--yes') ? { yes: true } : {}),
    name: flag(rest, '--name') ?? 'sdlc',
    ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
  };
}
