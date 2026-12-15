import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { GateProtectedPath } from './repo-config-client.js';

/** `.claude/sdlc/config.json`: lo escribe `sdlc init`, versionado y protegido. */
export interface GateConfig {
  version: 1;
  server_url: string;
  workspace: string;
  /** En el checkout principal sobre esta branch el agente no trabaja. */
  default_branch: string;
  /**
   * Ramas extra donde tampoco se trabaja en el checkout principal (la default más las
   * `base_branch` de los componentes del repo). Opcional: sin ella, sólo `default_branch`.
   */
  protected_branches?: string[];
  /** Se suma a DEFAULT_EXCLUDE. */
  exclude: string[];
  /** Con qué versión del CLI y desde dónde (npm o monorepo) se instaló el gate. */
  installed_with?: { version: string; origin: 'npm' | 'monorepo' };
  /**
   * Nombre del server MCP en `.mcp.json` (`sdlc init --mcp-name`). Sin la clave es `sdlc`,
   * el nombre de siempre. Lo conserva un `init` posterior sin la flag.
   */
  mcp_name?: string;
  /**
   * Puertas opcionales que escribe `sdlc init` desde `process.gate` (RFC
   * playbook-metricas-evals-puertas). Sin las claves, todo apagado. Un CLI anterior ignora las
   * claves que no conoce: no hay deny por campos nuevos.
   */
  protected_paths?: GateProtectedPath[];
  lock_repro_tests?: boolean;
  release?: { tag_patterns: string[] };
  /**
   * Modo del hook de git (`process.gate.git_hook`) que `sdlc init --git-hook` copia acá (H5). Lo
   * decide el server; el hook sólo lo usa cuando el server no contesta o rechaza el pedido (400) y
   * no hay modo en la respuesta. `observe` no niega nunca; sin la clave (o con otro valor) se niega.
   */
  git_hook?: 'off' | 'observe' | 'enforce';
  /** Binarios que cuentan como agente al recorrer el árbol de procesos (`process.gate.agents`). */
  agents?: string[];
  /** Agentes con la marca `SDLC_AGENT` en su config (`sdlc init --agent`): `doctor` la verifica en cada uno. */
  agent_marks?: Array<'claude' | 'opencode'>;
}

/** El nombre por defecto del server MCP en `.mcp.json`. */
export const DEFAULT_MCP_NAME = 'sdlc';

/** Un nombre de server MCP que Claude Code usa tal cual en `mcp__{nombre}__{tool}`. */
export const MCP_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export const CONFIG_PATH = '.claude/sdlc/config.json';

/** No requieren lease (siguen sujetas a protección). RFC § Exclusiones por defecto. */
export const DEFAULT_EXCLUDE: readonly string[] = [
  'CLAUDE.md',
  'AGENTS.md',
  'docs/**/*.md',
  '.claude/skills/**',
  '.claude/commands/**',
  '.claude/agents/**',
];

/** Sólo los modifica `init`: el agente no, con o sin lease. */
export const PROTECTED: readonly string[] = [
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/hooks/sdlc-gate.mjs',
  '.claude/sdlc/**',
  '.mcp.json',
];

/** Tira si falta o está mal: un gate sin config no sabe qué proteger, y el error es deny. */
export function readConfig(projectDir: string): GateConfig {
  const raw = JSON.parse(
    readFileSync(join(projectDir, CONFIG_PATH), 'utf8'),
  ) as Partial<GateConfig>;
  if (raw.version !== 1) throw new Error(`${CONFIG_PATH}: version desconocida`);
  for (const k of ['server_url', 'workspace', 'default_branch'] as const) {
    if (typeof raw[k] !== 'string' || !raw[k]) throw new Error(`${CONFIG_PATH}: falta ${k}`);
  }
  const exclude = raw.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((e) => typeof e !== 'string')) {
    throw new Error(`${CONFIG_PATH}: exclude tiene que ser una lista de globs`);
  }
  const protectedBranches = raw.protected_branches;
  if (
    protectedBranches !== undefined &&
    (!Array.isArray(protectedBranches) || protectedBranches.some((b) => typeof b !== 'string'))
  ) {
    throw new Error(`${CONFIG_PATH}: protected_branches tiene que ser una lista de ramas`);
  }
  if (
    raw.mcp_name !== undefined &&
    (typeof raw.mcp_name !== 'string' || !MCP_NAME_PATTERN.test(raw.mcp_name))
  ) {
    throw new Error(`${CONFIG_PATH}: mcp_name tiene que ser un nombre de server MCP (letras, números, - o _)`);
  }
  const paths = raw.protected_paths;
  if (
    paths !== undefined &&
    (!Array.isArray(paths) ||
      paths.some(
        (p) =>
          typeof p !== 'object' ||
          p === null ||
          typeof p.path !== 'string' ||
          !p.path ||
          typeof p.reason !== 'string' ||
          (p.exception !== undefined && typeof p.exception !== 'string'),
      ))
  ) {
    throw new Error(`${CONFIG_PATH}: protected_paths tiene que ser una lista de { path, reason, exception? }`);
  }
  if (raw.lock_repro_tests !== undefined && typeof raw.lock_repro_tests !== 'boolean') {
    throw new Error(`${CONFIG_PATH}: lock_repro_tests tiene que ser true o false`);
  }
  const tags = raw.release?.tag_patterns;
  if (
    raw.release !== undefined &&
    (typeof raw.release !== 'object' ||
      raw.release === null ||
      !Array.isArray(tags) ||
      tags.length === 0 ||
      tags.some((t) => typeof t !== 'string' || !t))
  ) {
    throw new Error(`${CONFIG_PATH}: release.tag_patterns tiene que ser una lista de globs`);
  }
  if (raw.git_hook !== undefined && !['off', 'observe', 'enforce'].includes(raw.git_hook)) {
    throw new Error(`${CONFIG_PATH}: git_hook tiene que ser off, observe o enforce`);
  }
  if (
    raw.agents !== undefined &&
    (!Array.isArray(raw.agents) ||
      raw.agents.some((a) => typeof a !== 'string' || !/^[a-z0-9-]+$/.test(a)))
  ) {
    throw new Error(
      `${CONFIG_PATH}: agents tiene que ser una lista de binarios en minúsculas, números y guiones (por ejemplo claude, cursor-agent)`,
    );
  }
  if (
    raw.agent_marks !== undefined &&
    (!Array.isArray(raw.agent_marks) || raw.agent_marks.some((a) => a !== 'claude' && a !== 'opencode'))
  ) {
    throw new Error(`${CONFIG_PATH}: agent_marks tiene que ser una lista de claude u opencode`);
  }
  return { ...(raw as GateConfig), exclude };
}
