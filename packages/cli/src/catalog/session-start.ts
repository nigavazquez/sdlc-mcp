import { homedir } from 'node:os';
import { readConfig } from '../gate/config.js';
import { readCurrent, readManifest, reverify } from './store.js';
import { syncCatalog, type SyncDeps } from './sync.js';
import { sendCatalogClaim } from './claim.js';

/** Tope de cada request del hook: la sesión no espera más que esto por request. */
export const SESSION_START_TIMEOUT_MS = 5_000;

export interface SessionStartDeps {
  projectDir: string;
  home?: string;
  fetch?: SyncDeps['fetch'];
  getToken?: SyncDeps['getToken'];
  now?: () => Date;
  timeoutMs?: number;
}

/**
 * Hook `SessionStart` (historia #109): sincroniza el catálogo si el digest vigente
 * cambió y regenera `.verified`. Después declara el catálogo de la sesión en el server
 * (`PUT /catalog/claim`, historia #131), para que las tools `mcp__sdlc__*` reciban refs
 * sin que ningún hook toque su input.
 *
 * Nunca falla: sin red, sin sesión o sin config la sesión arranca igual con la última
 * versión local, y el aviso va en `systemMessage` (lo ve la persona; no ocupa contexto
 * del agente). Si el claim no llega, el server manda el contenido completo. Si todo salió
 * bien no imprime nada.
 */
export async function runSessionStart(deps: SessionStartDeps): Promise<string> {
  const home = deps.home ?? homedir();
  const now = deps.now ?? (() => new Date());
  let serverUrl: string;
  try {
    serverUrl = readConfig(deps.projectDir).server_url;
  } catch (err) {
    return warn(
      `no se pudo leer la config del repo (${(err as Error).message})${fallback(home, now)}`,
    );
  }
  const net = {
    timeoutMs: deps.timeoutMs ?? SESSION_START_TIMEOUT_MS,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.getToken ? { getToken: deps.getToken } : {}),
  };
  const notes: string[] = [];
  try {
    const r = await syncCatalog({ serverUrl, home, now, ...net });
    if (r.failed.length > 0) {
      notes.push(
        `${r.failed.length} archivo(s) del catálogo local no coinciden con el manifest y no se declaran ` +
          `(${r.failed.slice(0, 3).join(', ')}${r.failed.length > 3 ? ', …' : ''}). ` +
          'Corré `sdlc catalog sync --force`.',
      );
    }
  } catch (err) {
    return warn(
      `no se pudo sincronizar el catálogo con ${serverUrl}: ${(err as Error).message}${fallback(home, now)}`,
    );
  }
  // Sólo después de un sync que verificó: lo que se declara es lo que está en disco.
  try {
    const c = await sendCatalogClaim({ serverUrl, home, ...net });
    if (c.sent && !c.current) {
      notes.push('el server no reconoce el catálogo declarado como vigente: va a mandar el contenido completo.');
    }
  } catch (err) {
    notes.push(
      `no se pudo declarar el catálogo en ${serverUrl} (${(err as Error).message}): ` +
        'el server va a mandar el contenido completo en esta sesión.',
    );
  }
  return notes.length === 0 ? '' : warn(notes.join(' '));
}

/** Sin server: se reverifica lo que haya en disco y se dice con qué versión arranca. */
function fallback(home: string, now: () => Date): string {
  try {
    const digest = readCurrent(home);
    const manifest = digest ? readManifest(home, digest) : undefined;
    if (!manifest) return '. No hay catálogo local: el server va a mandar el contenido completo.';
    const v = reverify(home, manifest, now());
    return `. La sesión sigue con el catálogo local ${manifest.version} (${v.ok.length} archivos verificados).`;
  } catch {
    return '. El catálogo local no se pudo verificar: el server va a mandar el contenido completo.';
  }
}

function warn(message: string): string {
  return JSON.stringify({ systemMessage: `sdlc: ${message}` });
}
