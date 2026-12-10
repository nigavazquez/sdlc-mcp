/**
 * Token de reporte de evals (historia #424). Corre dentro del contenedor del server, como los demás
 * `sdlc server …` (el CLI lo invoca con `docker compose exec`):
 *
 *   node dist/scripts/eval-token.js create --workspace W [--tenant T] [--created-by QUIEN]
 *   node dist/scripts/eval-token.js revoke --workspace W [--id TOKEN_ID] [--tenant T]
 *
 * `create` imprime el token en claro una sola vez; en la base queda sólo su hash (sha256).
 * `revoke` revoca todos los tokens vigentes del workspace, o sólo `--id`.
 */
import { pathToFileURL } from 'node:url';
import { PostgresEvalStore } from '../evals/postgres.js';
import { newEvalToken, type EvalStore } from '../evals/types.js';

export interface EvalTokenIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const flagValue = (args: string[], name: string): string | undefined => {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  return v !== undefined && !v.startsWith('--') ? v : undefined;
};

export const EVAL_TOKEN_USAGE =
  'Uso: eval-token create --workspace W [--tenant T] [--created-by QUIEN] | revoke --workspace W [--id TOKEN_ID] [--tenant T]';

export async function runEvalToken(
  argv: string[],
  io: EvalTokenIo,
  store: EvalStore,
  defaults: { tenant: string; createdBy: string },
): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd !== 'create' && cmd !== 'revoke') {
    io.err(EVAL_TOKEN_USAGE);
    return 1;
  }
  const workspace = flagValue(rest, '--workspace');
  if (!workspace) {
    io.err(`Falta --workspace. ${EVAL_TOKEN_USAGE}`);
    return 1;
  }
  const tenant = flagValue(rest, '--tenant') ?? defaults.tenant;

  if (cmd === 'create') {
    const { token, row } = newEvalToken({
      tenant_id: tenant,
      workspace_id: workspace,
      created_by: flagValue(rest, '--created-by') ?? defaults.createdBy,
    });
    await store.insertToken(row);
    io.out(`Token de reporte de evals para el workspace "${workspace}" (id ${row.id}).`);
    io.out('Se muestra una sola vez: guardalo (SDLC_EVAL_TOKEN en el CI). En la base queda sólo su hash.');
    io.out('');
    io.out(token);
    return 0;
  }

  const id = flagValue(rest, '--id');
  const n = await store.revokeTokens(tenant, workspace, id !== undefined ? { id } : {});
  if (n === 0) {
    io.err(`No hay tokens vigentes${id ? ` con id ${id}` : ''} en el workspace "${workspace}".`);
    return 1;
  }
  io.out(`Revocado${n === 1 ? '' : 's'} ${n} token${n === 1 ? '' : 's'} del workspace "${workspace}".`);
  return 0;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL es obligatorio para esta operación.');
    return 1;
  }
  const store = new PostgresEvalStore({ databaseUrl });
  try {
    return await runEvalToken(
      argv,
      { out: (l) => console.log(l), err: (l) => console.error(l) },
      store,
      { tenant: process.env.TENANT_ID ?? 'default', createdBy: 'sdlc server eval-token' },
    );
  } finally {
    await store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error('eval-token falló:', err instanceof Error ? err.message : err);
      process.exit(1);
    },
  );
}
