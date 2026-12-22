export interface GateLease {
  lease_id: string;
  expires_at: string;
}

/**
 * Saca `data.gate_lease` del `tool_response` que Claude Code le pasa al hook
 * PostToolUse de `claim_story`.
 *
 * Para una tool MCP, `tool_response` es el array `content` del resultado y sdlc-mcp
 * serializa su respuesta en el primer bloque `text` (fixture en
 * `test/fixtures/post-tool-use-claim-story.json`). Cualquier otra forma, un
 * `ok:false` o un lease incompleto devuelven null: el gate sólo se abre con un claim
 * que el server aceptó (fallo 1 del gate de kanso).
 */
export function extractGateLease(toolResponse: unknown): GateLease | null {
  if (!Array.isArray(toolResponse)) return null;
  const block = toolResponse.find(
    (b): b is { type: 'text'; text: string } =>
      typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  if (!block) return null;

  let body: unknown;
  try {
    body = JSON.parse(block.text);
  } catch {
    return null;
  }
  if (!isRecord(body) || body.ok !== true || !isRecord(body.data)) return null;

  const lease = body.data.gate_lease;
  if (
    !isRecord(lease) ||
    typeof lease.lease_id !== 'string' ||
    typeof lease.expires_at !== 'string'
  ) {
    return null;
  }
  return { lease_id: lease.lease_id, expires_at: lease.expires_at };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** `data.repro_files` de la respuesta de `claim_story` (flow fix con la puerta prendida); sólo si el claim se aceptó. */
export function extractReproFiles(toolResponse: unknown): string[] | undefined {
  if (!extractGateLease(toolResponse)) return undefined;
  const block = (toolResponse as { type?: unknown; text?: unknown }[]).find(
    (b) => typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  try {
    const body = JSON.parse(String(block?.text)) as { data?: { repro_files?: unknown } };
    const files = body.data?.repro_files;
    return Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === 'string' && f)
      ? (files as string[])
      : undefined;
  } catch {
    return undefined;
  }
}

/** `data.branch_name` de la respuesta de `claim_story` (historias de Jira); sólo si el claim se aceptó. */
export function extractBranchName(toolResponse: unknown): string | undefined {
  if (!extractGateLease(toolResponse)) return undefined;
  const block = (toolResponse as { type?: unknown; text?: unknown }[]).find(
    (b) => typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  try {
    const body = JSON.parse(String(block?.text)) as { data?: { branch_name?: unknown } };
    const name = body.data?.branch_name;
    return typeof name === 'string' && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/** `data.story.story_id` o `data.story_id` de la respuesta de `claim_story`: el id completo que devolvió el server. */
export function extractStoryId(toolResponse: unknown): string | undefined {
  if (!extractGateLease(toolResponse)) return undefined;
  const block = (toolResponse as { type?: unknown; text?: unknown }[]).find(
    (b) => typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  try {
    const body = JSON.parse(String(block?.text)) as { data?: { story_id?: unknown; story?: { story_id?: unknown } } };
    const id = body.data?.story?.story_id ?? body.data?.story_id;
    return typeof id === 'string' && id ? id : undefined;
  } catch {
    return undefined;
  }
}

/** `data.gate_lease.branch` de la respuesta de `claim_story`: la rama que el server asoció al lease (o null). */
export function extractLeaseBranch(toolResponse: unknown): string | undefined {
  if (!extractGateLease(toolResponse)) return undefined;
  const block = (toolResponse as { type?: unknown; text?: unknown }[]).find(
    (b) => typeof b === 'object' && b !== null && b.type === 'text' && typeof b.text === 'string',
  );
  try {
    const body = JSON.parse(String(block?.text)) as { data?: { gate_lease?: { branch?: unknown } } };
    const branch = body.data?.gate_lease?.branch;
    return typeof branch === 'string' && branch ? branch : undefined;
  } catch {
    return undefined;
  }
}
