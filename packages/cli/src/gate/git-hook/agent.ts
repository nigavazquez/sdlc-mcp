import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * Detección de la sesión de agente (RFC gate-valida-desde-git): `SDLC_AGENT` definida, o algún
 * ancestro del proceso es un binario de la lista `agents`, con tope de 32 niveles. Si ninguna se
 * cumple, la sesión es de persona. Un agente que se saca la marca y se desprende de su árbol de
 * procesos queda como persona: su commit sale `ref.unattended` y la auditoría lo señala.
 *
 * Costo (macOS, sin /proc): un `ps -p` por nivel (~3 ms cada uno). Para que la sesión de persona
 * no pague el árbol entero en cada commit, el veredicto del ancestro que lanzó a git se guarda en
 * `<gitdir>/sdlc-agent.json`, atado a su hora de inicio (un pid reusado no lo hereda).
 */

export const DEFAULT_AGENTS: readonly string[] = ['claude', 'opencode', 'codex', 'cursor-agent'];
export const MAX_ANCESTRY_DEPTH = 32;
/** Nivel del proceso que lanzó a git, contando desde el padre del CLI: 0 = sh del hook, 1 = git, 2 = ese proceso. */
const CACHE_DEPTH = 2;

export interface AgentSession {
  /** Valor de `SDLC_AGENT` o binario del ancestro. */
  agent: string;
  source: 'env' | 'ancestry';
}

export interface ProcInfo {
  ppid: number;
  /** Ejecutable (`comm`). */
  comm: string;
  /** Hora de inicio, opaca: sólo se compara por igualdad. */
  started: string;
}

export interface VerdictCache {
  get(pid: number, started: string): AgentSession | null | undefined;
  set(pid: number, started: string, verdict: AgentSession | null): void;
}

export interface DetectDeps {
  env: Record<string, string | undefined>;
  /** Pid del padre de este proceso (el sh del hook): desde ahí se sube. */
  pid: number;
  agents: readonly string[];
  /** Un proceso; `undefined` si no existe o no se pudo leer (se trata como persona). */
  lookup: (pid: number) => ProcInfo | undefined;
  cache?: VerdictCache | undefined;
}

/** Nombre corto y sin caracteres de control, para guardarlo en el evento. */
function clean(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 100);
}

export function detectAgent(deps: DetectDeps): AgentSession | undefined {
  const fromEnv = clean(deps.env.SDLC_AGENT ?? '');
  if (fromEnv) return { agent: fromEnv, source: 'env' };

  const wanted = new Set(deps.agents.map((a) => a.toLowerCase()));
  if (wanted.size === 0) return undefined;
  // Cada proceso se consulta una sola vez (el ps es lo caro).
  const memo = new Map<number, ProcInfo | undefined>();
  const raw = deps.lookup;
  deps = {
    ...deps,
    lookup: (pid) => {
      if (!memo.has(pid)) memo.set(pid, raw(pid));
      return memo.get(pid);
    },
  };

  // Se mira el nombre de cada proceso desde el sh del hook hacia arriba.
  let pid = deps.pid;
  for (let depth = 0; depth < MAX_ANCESTRY_DEPTH && pid > 1; depth++) {
    const p = deps.lookup(pid);
    if (!p) return undefined;
    if (depth === CACHE_DEPTH && deps.cache) {
      const hit = deps.cache.get(pid, p.started);
      if (hit !== undefined) return hit ?? undefined;
    }
    const name = basename(p.comm.trim()).toLowerCase();
    if (wanted.has(name)) {
      const verdict = { agent: name, source: 'ancestry' as const };
      if (deps.cache && depth >= CACHE_DEPTH) cacheAncestor(deps, verdict);
      return verdict;
    }
    pid = p.ppid;
  }
  if (deps.cache) cacheAncestor(deps, null);
  return undefined;
}

/** Guarda el veredicto para el ancestro de nivel `CACHE_DEPTH` (si existe). */
function cacheAncestor(deps: DetectDeps, verdict: AgentSession | null): void {
  let pid = deps.pid;
  for (let i = 0; i < CACHE_DEPTH; i++) {
    const p = deps.lookup(pid);
    if (!p) return;
    pid = p.ppid;
  }
  const anc = deps.lookup(pid);
  if (anc && pid > 1) deps.cache!.set(pid, anc.started, verdict);
}

/** Un proceso por `/proc` (Linux) o `ps -p` (macOS y otros). */
export function lookupProc(pid: number): ProcInfo | undefined {
  try {
    return process.platform === 'linux' ? fromProcfs(pid) : fromPs(pid);
  } catch {
    return undefined;
  }
}

function fromProcfs(pid: number): ProcInfo {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  // "pid (comm con espacios) S ppid ...": el comm va entre paréntesis y puede traer ")".
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  const rest = stat.slice(close + 2).split(' ');
  // Campo 22 de stat (starttime) es el índice 19 después del estado.
  return { ppid: Number(rest[1]), comm: stat.slice(open + 1, close), started: rest[19] ?? '' };
}

/** El `ps` del sistema: uno en el PATH lo puede reemplazar quien corre git. */
const PS = existsSync('/bin/ps') ? '/bin/ps' : existsSync('/usr/bin/ps') ? '/usr/bin/ps' : 'ps';

function fromPs(pid: number): ProcInfo | undefined {
  const out = execFileSync(PS, ['-o', 'ppid=,lstart=,comm=', '-p', String(pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 1000,
    // `lstart` sale con nombres de día y mes según el idioma.
    env: { ...process.env, LC_ALL: 'C' },
  });
  // ppid, "Mon Dec 15 01:38:00 2026" y el resto es el comm.
  const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})\s+(.+)$/m.exec(out);
  return m ? { ppid: Number(m[1]), started: m[2]!, comm: m[3]! } : undefined;
}

const CACHE_FILE = 'sdlc-agent.json';
const CACHE_MAX_ENTRIES = 20;

/** Caché en el directorio común del repo, resuelto por quien llama (el gate protege `.git/` de escrituras del agente). */
/** `agents` entra en la clave: si cambia la lista del config, el veredicto de antes no vale. */
export function fileVerdictCache(
  gitDir: string | undefined,
  agents: readonly string[] = [],
): VerdictCache | undefined {
  const tag = agents.join(',');
  if (!gitDir) return undefined;
  try {
    if (!statSync(gitDir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const path = join(gitDir, CACHE_FILE);
  type Entry = { started: string; tag?: string; verdict: AgentSession | null; at: number };
  const read = (): Record<string, Entry> => {
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
      return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
        ? (raw as Record<string, Entry>)
        : {};
    } catch {
      return {};
    }
  };
  return {
    get(pid, started) {
      const e = read()[String(pid)];
      return e && e.started === started && (e.tag ?? '') === tag ? e.verdict : undefined;
    },
    set(pid, started, verdict) {
      try {
        const all = read();
        all[String(pid)] = { started, tag, verdict, at: Date.now() };
        const keep = Object.entries(all)
          .sort((a, b) => b[1].at - a[1].at)
          .slice(0, CACHE_MAX_ENTRIES);
        mkdirSync(gitDir, { recursive: true });
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(Object.fromEntries(keep)));
        renameSync(tmp, path);
      } catch {
        // Sin caché sólo se pierde velocidad.
      }
    },
  };
}
