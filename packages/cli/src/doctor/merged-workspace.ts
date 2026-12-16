/**
 * Un repo cuya config del gate apunta a un workspace unido a otro (RFC unificar-workspaces).
 * El server lo dice en `POST /gate/v1/check` con `reason: "workspace_merged"` y un `next_step` que nombra el
 * destino (sólo a quien es miembro del viejo o del destino). Se consulta con un lease que no existe: ese
 * camino no lee ni escribe nada. Cualquier otra respuesta (server viejo, 403, sin red) es "no se sabe".
 */
export async function fetchMergedNextStep(
  serverUrl: string,
  token: string,
  q: { workspace: string; repo: string },
  doFetch: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const res = await doFetch(`${serverUrl.replace(/\/+$/, '')}/gate/v1/check`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspace: q.workspace, lease_id: 'doctor-probe', repo: q.repo, branch: 'doctor', worktree: '' }),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return undefined;
    const body = (await res.json().catch(() => undefined)) as { data?: { reason?: unknown; next_step?: unknown } } | undefined;
    if (body?.data?.reason !== 'workspace_merged') return undefined;
    return typeof body.data.next_step === 'string'
      ? body.data.next_step
      : 'el workspace se unió a otro: pedile a un admin el workspace destino y corré `sdlc init --workspace <destino>`';
  } catch {
    return undefined;
  }
}
