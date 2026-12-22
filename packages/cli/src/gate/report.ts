import type { Env } from '../credentials.js';
import { readConfig } from './config.js';
import { gitTree } from './git.js';
import { getAccessToken } from '../token.js';
import { normalizeRemote } from './remote.js';

/** Fila de `ref_report` del summary del gate (por repo, motivo y modo efectivo). */
export interface RefReportRow {
  repo: string;
  /** Motivo del allow (`no_new_work`, `release_approved`) o del bloqueo; vacío = permitida por lease. */
  reason: string;
  mode: string;
  allowed: number;
  would_deny: number;
  denied: number;
}

export interface GateReportDeps {
  cwd: string;
  args: string[];
  log: (line: string) => void;
  env?: Env;
  doFetch?: typeof fetch;
  now?: () => Date;
}

const SINCE_RE = /^[1-9]\d{0,3}[dh]$/;

/**
 * `owner/name` se completa con `github.com/`; una URL del remote (https, ssh, scp) o `host/owner/name`
 * se normaliza igual que el `repo` que manda el hook (`normalizeRemote`).
 */
export function repoFilter(repo: string): string {
  const r = repo.trim();
  return /^[^/\s:@]+\/[^/\s:@]+$/.test(r) ? `github.com/${r.replace(/\.git$/, '')}` : normalizeRemote(r);
}

/** `14d`/`12h` a fecha ISO contada hacia atrás: el server viejo sólo entiende ISO. */
export function sinceToIso(since: string, now: Date): string {
  const m = /^(\d+)([dh])$/.exec(since)!;
  return new Date(now.getTime() - Number(m[1]) * (m[2] === 'd' ? 86_400_000 : 3_600_000)).toISOString();
}

export function renderReport(rows: RefReportRow[]): string[] {
  if (rows.length === 0) return ['Sin eventos de refs en el período.'];
  const head = ['repo', 'motivo', 'modo', 'permitidas', 'se habrian negado', 'negadas'];
  const body = rows.map((r) => [
    r.repo,
    r.reason || '(lease)',
    r.mode,
    String(r.allowed),
    String(r.would_deny),
    String(r.denied),
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
  const line = (cells: string[]) =>
    cells.map((c, i) => (i < 3 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ').trimEnd();
  return [line(head), ...body.map(line)];
}

/**
 * `sdlc gate report [--since 14d] [--repo owner/name] [--json]`: eventos de refs del workspace
 * por repo, motivo y modo (RFC gate-observe-a-enforce, Cambio 8). Lee el summary del server.
 */
export async function runGateReport(deps: GateReportDeps): Promise<number> {
  let since = '14d';
  let repo: string | undefined;
  let json = false;
  for (let i = 0; i < deps.args.length; i++) {
    const a = deps.args[i]!;
    if (a === '--json') json = true;
    else if (a === '--since' || a === '--repo') {
      const v = deps.args[i + 1];
      if (v === undefined || v.startsWith('-')) {
        deps.log(`${a} necesita un valor`);
        return 2;
      }
      i++;
      if (a === '--since') since = v;
      else repo = v;
    } else {
      deps.log(`Opción desconocida: ${a}. Uso: sdlc gate report [--since 14d] [--repo owner/name] [--json]`);
      return 2;
    }
  }
  if (!SINCE_RE.test(since)) {
    deps.log(`--since inválido: "${since}" (usá 14d o 12h)`);
    return 2;
  }
  const tree = gitTree(deps.cwd);
  if (!tree) {
    deps.log('No es un repo git.');
    return 1;
  }
  let config;
  try {
    config = readConfig(tree.mainRoot);
  } catch {
    deps.log('No hay config del gate en este repo: corré `sdlc init`.');
    return 1;
  }
  try {
    const token = await getAccessToken(config.server_url, { env: deps.env ?? process.env });
    const url = new URL(
      `${config.server_url.replace(/\/+$/, '')}/gate/v1/workspaces/${encodeURIComponent(config.workspace)}/summary`,
    );
    url.searchParams.set('since', sinceToIso(since, (deps.now ?? (() => new Date()))()));
    if (repo) url.searchParams.set('repo', repoFilter(repo));
    const res = await (deps.doFetch ?? fetch)(url, { headers: { authorization: `Bearer ${token}` } });
    const body = (await res.json().catch(() => undefined)) as
      | { ok?: boolean; error?: string; data?: { ref_report?: RefReportRow[] } }
      | undefined;
    if (!res.ok || !body?.ok || !body.data) {
      deps.log(`El server respondió ${res.status}: ${body?.error ?? 'sin detalle'}`);
      return 1;
    }
    const rows = body.data.ref_report;
    if (!Array.isArray(rows)) {
      deps.log('El server no trae el reporte de refs: actualizalo.');
      return 1;
    }
    if (json) deps.log(JSON.stringify(rows, null, 2));
    else for (const l of renderReport(rows)) deps.log(l);
    return 0;
  } catch (err) {
    deps.log(`No se pudo leer el reporte: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
