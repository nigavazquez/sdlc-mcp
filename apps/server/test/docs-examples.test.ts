import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { validateConfigInput } from '../src/integrations/config-io.js';
import { parseFileConfig } from '../src/config/file-config.js';

/**
 * Historia #278: los ejemplos de la documentación son válidos y sus links no están rotos.
 * Los ejemplos con forma de `integrations.json` se validan con el mismo código que usa
 * `sdlc server integrations validate`.
 */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(join(REPO, p), 'utf8');

/** Estados que el server manda a transition (claim_story, report_progress, submit_qa_results, discard_story). */
const SERVER_STATES = ['Active', 'Resolved', 'Closed', 'Removed'];

function stateMapKeys(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(stateMapKeys);
  if (typeof node !== 'object' || node === null) return [];
  return Object.entries(node).flatMap(([k, v]) =>
    k === 'state_map' && typeof v === 'object' && v !== null ? Object.keys(v) : stateMapKeys(v),
  );
}

describe('configuraciones de ejemplo', () => {
  it('el state_map de infra/integrations.example.json sólo usa estados que el server emite', () => {
    const keys = stateMapKeys(JSON.parse(read('infra/integrations.example.json')));
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) expect(SERVER_STATES, `clave ${k}`).toContain(k);
  });

  it('infra/integrations.example.json pasa sdlc server integrations validate sin errores', () => {
    const { problems, config } = validateConfigInput(JSON.parse(read('infra/integrations.example.json')));
    expect(problems).toEqual([]);
    const projects = config!.tenants.flatMap((t) => t.projects);
    // Estándar sin cambios, con dos destinos de documentos, con un repo sin tickets y Jira con tickets existentes.
    expect(projects.map((p) => p.project)).toEqual(['platform', 'platform-docs', 'platform-sin-tickets', 'prj', 'backlog']);
    expect(projects.find((p) => p.project === 'platform-sin-tickets')?.process?.creation.by_repo).toEqual({ 'org/platform': { mode: 'none' } });
    expect(projects.find((p) => p.project === 'platform')?.process).toBeUndefined();
    expect(Array.isArray(projects.find((p) => p.project === 'platform-docs')?.doc_store)).toBe(true);
    expect(projects.find((p) => p.project === 'prj')?.process?.creation.default).toBe('external');
  });

  it('cada bloque json de INSTALL.md y de los runbooks que describe un workspace es válido', () => {
    const files = ['INSTALL.md', ...docsDir().map((f) => `docs/${f}`)];
    let checked = 0;
    for (const file of files) {
      for (const block of jsonBlocks(read(file))) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(block);
        } catch {
          continue; // fragmentos ilustrativos (con "…") no son configuración completa
        }
        const project = parsed as { project?: unknown; tenants?: unknown };
        // Un archivo completo (`tenants`) se valida tal cual; un bloque de un workspace, envuelto en uno.
        const input = Array.isArray(project.tenants)
          ? parsed
          : typeof project.project === 'string'
            ? { tenants: [{ tenant_id: 'default', projects: [parsed] }] }
            : undefined;
        if (!input) continue;
        const { problems } = validateConfigInput(input);
        expect({ file, block: block.slice(0, 60), problems }).toEqual({ file, block: block.slice(0, 60), problems: [] });
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it('el ejemplo de Notion con varios repos de INSTALL.md pasa validate y usa los estados que el server emite', () => {
    const block = jsonBlocks(read('INSTALL.md')).find((b) => b.includes('"kind": "notion"') && b.includes('component_map'));
    expect(block, 'falta el ejemplo de Notion con component_map').toBeDefined();
    const parsed = JSON.parse(block!);
    const { problems, config } = validateConfigInput({ tenants: [{ tenant_id: 'default', projects: [parsed] }] });
    expect(problems).toEqual([]);
    const settings = config!.tenants[0]!.projects[0]!.task_system!.settings as { component_map: Record<string, unknown> };
    expect(Object.keys(settings.component_map).length).toBeGreaterThan(1);
    expect([...new Set(stateMapKeys(parsed))].sort()).toEqual([...SERVER_STATES].sort());
  });

  it('sdlc.config.example.yaml es una config de organización válida', () => {
    const cfg = parseFileConfig(read('sdlc.config.example.yaml'));
    expect(cfg.workspaces?.map((w) => w.id)).toEqual(['backend', 'frontend', 'app']);
  });
});

describe('links de la documentación', () => {
  const files = ['README.md', 'INSTALL.md', ...docsDir().map((f) => `docs/${f}`)];

  it.each(files)('%s: los links relativos y sus anclas existen', (file) => {
    const text = read(file);
    const broken: string[] = [];
    for (const target of linkTargets(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) continue;
      const [path, anchor] = target.split('#');
      const abs = path ? resolve(REPO, dirname(file), path) : join(REPO, file);
      if (!existsSync(abs)) {
        broken.push(`${target} (no existe ${path})`);
        continue;
      }
      if (anchor && abs.endsWith('.md') && !anchors(readFileSync(abs, 'utf8')).has(decodeURIComponent(anchor))) {
        broken.push(`${target} (sin ancla #${anchor})`);
      }
    }
    expect(broken).toEqual([]);
  });
});

function docsDir(): string[] {
  return readdirSync(join(REPO, 'docs')).filter((f) => /^runbook-.*\.md$/.test(f) || f === 'CONNECTING_CLIENTS.md');
}

function jsonBlocks(md: string): string[] {
  return [...md.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!);
}

/** Los destinos de `[texto](destino)`, fuera de los bloques de código. */
function linkTargets(md: string): string[] {
  const sinCodigo = md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  return [...sinCodigo.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map((m) => m[1]!);
}

/** Anclas de GitHub de los encabezados de un markdown. */
function anchors(md: string): Set<string> {
  const out = new Set<string>();
  const seen = new Map<string, number>();
  for (const line of md.replace(/```[\s\S]*?```/g, '').split('\n')) {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const slug = m[1]!
      .replace(/`/g, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .trim()
      .replace(/\s/g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n === 0 ? slug : `${slug}-${n}`);
  }
  return out;
}
