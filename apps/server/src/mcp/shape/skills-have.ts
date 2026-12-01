import { z } from 'zod';
import { LOCAL_CATALOG_ROOT, type CatalogRef, type CatalogRefSource } from './catalog-refs.js';

/**
 * `skills_have` (#160): las skills que el contexto del agente ya tiene, como `id@version`.
 * Es un filtro en memoria sobre el bundle de `claim_story` / `get_implementation_context`:
 * lo que el agente declara tener sale como ref `{id, version, summary}` y el resto completo.
 * Sin `skills_have` la respuesta no cambia. No depende del catálogo local declarado: si hay
 * refs por `catalog`, esas ya salieron como ref y no se tocan. Sólo aplica a las tools de
 * `SKILLS_HAVE_TOOLS` y nunca con `verbose:true` (el server.ts lo decide con `skillsHaveApplies`).
 * Las refs nuevas llevan `base_path` del catálogo vigente del server.
 */
export const SkillsHaveInput = {
  skills_have: z
    .array(z.string().min(1))
    .max(200)
    .optional()
    .describe('Skills que tu contexto ya tiene, como "id@version": salen como ref {id, version, summary}; el archivo es data.base_path + "skills/{id}.md" (base_path del catálogo vigente; si falta, releelo con verbose:true). Ignorado con verbose:true.'),
};

/** Las únicas tools donde `skills_have` filtra skills. */
export const SKILLS_HAVE_TOOLS: ReadonlySet<string> = new Set(['claim_story', 'get_implementation_context']);

/** ¿Se filtra por `skills_have` en esta llamada? Otra tool o `verbose:true`: no, ninguna skill se toca. */
export function skillsHaveApplies(toolName: string, verbose: boolean | undefined): boolean {
  return SKILLS_HAVE_TOOLS.has(toolName) && verbose !== true;
}

export interface SkillsStats {
  /** Skills que viajan con su contenido. */
  sent: number;
  /** Skills que viajan como ref. */
  ref: number;
}

type Data = Record<string, unknown>;

function asRecord(v: unknown): Data | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Data) : undefined;
}

/** `summary` de una skill: el del manifest del server o, si no hay, el H1 de su markdown. */
function summaryOf(skill: Data, source: CatalogRefSource | undefined): string {
  const fromManifest = source?.manifest.entries.find((e) => e.kind === 'skill' && e.id === skill.id)?.summary;
  if (fromManifest) return fromManifest;
  const h1 = typeof skill.markdown === 'string' ? /^#\s+(.+)$/m.exec(skill.markdown)?.[1] : undefined;
  return h1?.trim() ?? String(skill.id);
}

/** Cuenta skills con contenido y refs de la respuesta ya armada (para el log). */
export function countSkills(response: unknown): SkillsStats | undefined {
  const skills = asRecord(asRecord(response)?.data)?.skills;
  if (!Array.isArray(skills)) return undefined;
  const ref = skills.filter((s) => asRecord(s)?.markdown === undefined).length;
  return { sent: skills.length - ref, ref };
}

/**
 * Pasa a ref las skills de `data.skills` cuyo `id@version` está en `have`. Nunca modifica
 * `result`; sin `have`, un rechazo o sin skills devuelve `result` tal cual.
 */
export function applySkillsHave(
  result: unknown,
  have: readonly string[] | undefined,
  source?: CatalogRefSource,
): unknown {
  const r0 = asRecord(result);
  const data = asRecord(r0?.data);
  if (!have?.length || !r0 || r0.ok !== true || !data || !Array.isArray(data.skills)) return result;
  const set = new Set(have.map((h) => h.trim()));
  let made = 0;
  const skills = data.skills.map((item) => {
    const s = asRecord(item);
    if (!s || s.markdown === undefined || !set.has(`${String(s.id)}@${String(s.version)}`)) return item;
    const ref: CatalogRef = { id: String(s.id), version: String(s.version), summary: summaryOf(s, source) };
    made += 1;
    return ref;
  });
  // Los paths de las refs son relativos: sin `base_path` el agente no sabe dónde releerlas.
  const base =
    made > 0 && data.base_path === undefined && source
      ? { base_path: `${LOCAL_CATALOG_ROOT}/${source.manifest.digest.trim().toLowerCase().replace(/^sha256:/, '')}/` }
      : {};
  return { ...r0, data: { ...data, ...base, skills } };
}
