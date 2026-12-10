import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DockerOps } from './types.js';

/**
 * `sdlc server eval-token create|revoke --workspace W` (historia #424): emite o revoca el token de
 * reporte de `sdlc eval --report`. El trabajo lo hace `dist/scripts/eval-token.js` dentro del
 * contenedor del server (como `integrations`): el token se muestra una sola vez y la base guarda sólo
 * su hash.
 */

export const EVAL_TOKEN_USAGE =
  'Uso: sdlc server eval-token create --workspace W [--tenant T] [--name N] | revoke --workspace W (--id TOKEN_ID | --all [--yes]) [--tenant T] [--name N]';

export interface EvalTokenDeps {
  home: string;
  name: string;
  root?: string;
  sub: string;
  workspace?: string;
  tenant?: string;
  id?: string;
  /** `--id` figura en la línea de comandos, con o sin valor. */
  idFlag?: boolean;
  all?: boolean;
  yes?: boolean;
  /** Pregunta sí/no en la terminal; ausente = no hay TTY. */
  confirm?: (question: string) => Promise<boolean>;
  docker: DockerOps;
  log: (line: string) => void;
  exists?: (path: string) => boolean;
}

const EXEC = ['exec', '-T', 'server', 'node', 'dist/scripts/eval-token.js'];

export async function runServerEvalToken(deps: EvalTokenDeps): Promise<number> {
  const { log } = deps;
  if (deps.sub !== 'create' && deps.sub !== 'revoke') {
    log(`✗ Subcomando desconocido "${deps.sub}".`);
    log(EVAL_TOKEN_USAGE);
    return 1;
  }
  if (!deps.workspace) {
    log('✗ Falta --workspace.');
    log(EVAL_TOKEN_USAGE);
    return 1;
  }
  if (deps.sub === 'revoke') {
    if ((deps.idFlag || deps.id !== undefined) && !deps.id) {
      log('✗ --id necesita un valor (el id del token). Para revocar todos usá --all.');
      log(EVAL_TOKEN_USAGE);
      return 1;
    }
    if (deps.id && deps.all) {
      log('✗ --id y --all son excluyentes.');
      return 1;
    }
    if (!deps.id && !deps.all) {
      log('✗ Indicá qué revocar: --id TOKEN_ID, o --all para todos los tokens del workspace.');
      log(EVAL_TOKEN_USAGE);
      return 1;
    }
  }
  const dir = join(deps.root ?? join(deps.home, '.sdlc', 'servers'), deps.name);
  if (!(deps.exists ?? existsSync)(join(dir, 'compose.yml'))) {
    log(`✗ No existe la instancia "${deps.name}" (${dir}). Creala con \`sdlc server init\`.`);
    return 1;
  }
  if (deps.sub === 'revoke' && deps.all && !deps.yes) {
    if (!deps.confirm) {
      log('✗ Revocar todos los tokens del workspace pide confirmación: corré en una terminal o agregá --yes.');
      return 1;
    }
    if (!(await deps.confirm(`¿Revocar TODOS los tokens de reporte del workspace "${deps.workspace}"?`))) {
      log('Cancelado: no se revocó nada.');
      return 1;
    }
  }
  const args = [
    ...EXEC,
    deps.sub,
    '--workspace',
    deps.workspace,
    ...(deps.tenant ? ['--tenant', deps.tenant] : []),
    ...(deps.sub === 'revoke' && deps.id ? ['--id', deps.id] : []),
    ...(deps.sub === 'revoke' && deps.all ? ['--all', '--yes'] : []),
  ];
  const r = await deps.docker.compose(dir, args);
  for (const l of r.output.replace(/\n$/, '').split('\n')) if (l !== '' || deps.sub === 'create') log(l);
  if (r.code !== 0 && /is not running|no such service|No such container|service "server"/i.test(r.output)) {
    log('El server no está corriendo: levantalo con `docker compose up -d` en la instancia.');
  }
  return r.code === 0 ? 0 : 1;
}
