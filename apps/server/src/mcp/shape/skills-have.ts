import { z } from 'zod';
import type { CatalogRef, CatalogRefSource } from './catalog-refs.js';

/**
 * `skills_have` (#160): las skills que el contexto del agente ya tiene, como `id@version`.
 * Es un filtro en memoria sobre el bundle de `claim_story` / `get_implementation_context`:
 * lo que el agente declara tener sale como ref `{id, version, summary}` y el resto completo.
 * Sin `skills_have` la respuesta no cambia. No depende del catálogo local declarado: si hay
 * refs por `catalog`, esas ya salieron como ref y no se tocan.
 */
export const SkillsHaveInput = {
  skills_have: z
    .array(z.string().min(1))
    .max(200)
    .optional()
    .describe('Skills que tu contexto ya tiene, como "id@version": salen como ref {id, version, summary}.'),
};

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
  const skills = data.skills.map((item) => {
    const s = asRecord(item);
    if (!s || s.markdown === undefined || !set.has(`${String(s.id)}@${String(s.version)}`)) return item;
    const ref: CatalogRef = { id: String(s.id), version: String(s.version), summary: summaryOf(s, source) };
    return ref;
  });
  return { ...r0, data: { ...data, skills } };
}
