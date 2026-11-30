import { homedir } from 'node:os';
import { readConfig } from '../gate/config.js';
import { gitTree } from '../gate/git.js';
import { DEFAULT_SERVER } from '../init/init.js';
import { syncCatalog, type SyncDeps } from './sync.js';
import { catalogRoot } from './store.js';

export interface CatalogCommandDeps {
  cwd: string;
  args: string[];
  log: (line: string) => void;
  home?: string;
  fetch?: SyncDeps['fetch'];
  getToken?: SyncDeps['getToken'];
}

/**
 * `sdlc catalog sync [--force] [--server URL]`. El server sale de `--server`, si no de
 * `.claude/sdlc/config.json` del repo donde se corre, y si no del default.
 */
export async function runCatalogCommand(deps: CatalogCommandDeps): Promise<number> {
  const [sub, ...rest] = deps.args;
  if (sub !== 'sync') {
    deps.log('Uso: sdlc catalog sync [--force] [--server URL]');
    return 1;
  }
  const i = rest.indexOf('--server');
  const serverUrl = (i !== -1 ? rest[i + 1] : undefined) ?? repoServer(deps.cwd) ?? DEFAULT_SERVER;
  const home = deps.home ?? homedir();
  const r = await syncCatalog({
    serverUrl,
    home,
    force: rest.includes('--force'),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.getToken ? { getToken: deps.getToken } : {}),
  });
  deps.log(
    `${r.downloaded ? 'Descargado' : 'Al día'}: catálogo ${r.version} (${r.digest}) en ${catalogRoot(home)}.`,
  );
  deps.log(`${r.verified} archivos verificados.`);
  if (r.failed.length > 0) {
    deps.log(`No coinciden con el manifest: ${r.failed.join(', ')}.`);
    deps.log('Corré `sdlc catalog sync --force` para volver a descargarlos.');
    return 2;
  }
  return 0;
}

function repoServer(cwd: string): string | undefined {
  try {
    const tree = gitTree(cwd);
    return tree ? readConfig(tree.mainRoot).server_url : undefined;
  } catch {
    return undefined;
  }
}
