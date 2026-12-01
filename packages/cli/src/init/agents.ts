import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { digestDir, readCurrent, readManifest, sha256Hex } from '../catalog/store.js';

/**
 * Subagentes de Claude Code que viajan con el catálogo (historia #157): `agents/{id}.md` del
 * catálogo local se instala en `.claude/agents/{id}.md`. Un archivo es "gestionado" si su
 * frontmatter trae `sdlc_agent`; los demás son de la persona y no se tocan.
 */
export const AGENTS_DIR = '.claude/agents';

/** Versión de Claude Code con la que se probó el spike (docs/spikes/subagentes-modelos-worktrees.md). */
export const MIN_CLAUDE_CODE = '2.1.326';

export interface CatalogAgent {
  id: string;
  content: string;
}

export interface AgentChange {
  path: string;
  before: string | undefined;
  after: string;
}

export interface AgentPlan {
  changes: AgentChange[];
  /** Avisos: archivos propios que no se pisaron o gestionados que difieren sin `--force`. */
  warnings: string[];
}

export const agentPath = (id: string) => `${AGENTS_DIR}/${id}.md`;

const AGENT_ID = /^[a-z0-9][a-z0-9-]*$/;

/** `true` si el id es seguro como nombre de archivo y su ruta queda dentro de `.claude/agents/`. */
export function isValidAgentId(id: string): boolean {
  if (!AGENT_ID.test(id)) return false;
  const base = resolve('/r', AGENTS_DIR);
  return resolve('/r', agentPath(id)).startsWith(base + sep);
}

/** Falla cerrado: un id inválido aborta el plan antes de escribir nada. */
export function assertAgentId(id: string): void {
  if (!isValidAgentId(id))
    throw new Error(
      `id de subagente inválido en el catálogo: ${JSON.stringify(id)} (sólo a-z, 0-9 y "-", sin "/" ni ".."): no se escribió nada`,
    );
}

/** Los subagentes del catálogo local vigente y verificado; `[]` si no hay catálogo. */
export function readCatalogAgents(home: string): CatalogAgent[] {
  const digest = readCurrent(home);
  const manifest = digest ? readManifest(home, digest) : undefined;
  if (!digest || !manifest) return [];
  const out: CatalogAgent[] = [];
  for (const e of manifest.entries) {
    if (e.kind !== 'agent') continue;
    try {
      const content = readFileSync(join(digestDir(home, digest), e.path), 'utf8');
      if (sha256Hex(content) === e.sha256) out.push({ id: e.id, content });
    } catch {
      // Un archivo ausente es "no está en el catálogo local".
    }
  }
  return out;
}

/** `true` si el frontmatter del archivo declara `sdlc_agent`. */
export function isManagedAgent(content: string): boolean {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  return m !== null && /^sdlc_agent:/m.test(m[1]!);
}

export function planAgents(
  agents: CatalogAgent[],
  current: Record<string, string | undefined>,
  force = false,
): AgentPlan {
  const plan: AgentPlan = { changes: [], warnings: [] };
  for (const a of agents) assertAgentId(a.id);
  for (const a of agents) {
    const path = agentPath(a.id);
    const before = current[path];
    if (before === a.content) continue;
    if (before !== undefined && !isManagedAgent(before)) {
      plan.warnings.push(`${path} ya existe y no es de sdlc (sin sdlc_agent): no se pisa.`);
      continue;
    }
    if (before !== undefined && !force) {
      plan.warnings.push(`${path} difiere del catálogo: se reescribe sólo con --force.`);
      continue;
    }
    plan.changes.push({ path, before, after: a.content });
  }
  return plan;
}

/** Paths relativos de los `.claude/agents/*.md` gestionados por sdlc. */
export function managedAgentPaths(root: string): string[] {
  const dir = join(root, AGENTS_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => `${AGENTS_DIR}/${f}`)
    .filter((p) => {
      try {
        return isManagedAgent(readFileSync(join(root, p), 'utf8'));
      } catch {
        return false;
      }
    });
}

/** `a < b` para versiones `x.y.z`. */
export function versionLess(a: string, b: string): boolean {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}
