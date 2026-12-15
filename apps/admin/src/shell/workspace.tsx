import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';

export interface Workspace {
  id: string;
  /** Nombre legible; hasta que carga (o si falla) es el id. */
  name: string;
}

const Ctx = createContext<Workspace | null>(null);

/** El shell lo monta con el id de la ruta `/workspaces/:id/*`; sin id no hay workspace. */
/**
 * Pide la lista de workspaces una sola vez por id: si el id no está en la lista (o falla),
 * `requested` ya lo tiene y no se vuelve a pedir. Devuelve la función que cancela la respuesta.
 */
export function requestWorkspaceNames(
  requested: Set<string>,
  id: string | undefined,
  list: () => Promise<{ workspaces: { workspace_id: string; name: string }[] }>,
  apply: (names: Record<string, string>) => void,
): () => void {
  if (!id || requested.has(id)) return () => undefined;
  requested.add(id);
  // La respuesta se aplica aunque el efecto ya se haya limpiado (StrictMode en dev lo monta dos
  // veces y la segunda no vuelve a pedir): `apply` sólo mezcla nombres, no pisa nada.
  list()
    .then((r) =>
      apply(
        Object.fromEntries(r.workspaces.map((w) => [w.workspace_id, w.name || w.workspace_id])),
      ),
    )
    .catch(() => undefined);
  return () => undefined;
}

export function WorkspaceProvider({
  id,
  children,
}: {
  id: string | undefined;
  children: ReactNode;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  const requested = useRef(new Set<string>());

  useEffect(
    () =>
      requestWorkspaceNames(
        requested.current,
        id,
        () => api.workspaces(),
        (n) => setNames((prev) => ({ ...prev, ...n })),
      ),
    [id],
  );

  const value = id ? { id, name: names[id] ?? id } : null;
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** Workspace de la ruta actual, o null fuera de `/workspaces/:id/*`. */
export function useWorkspaceOrNull(): Workspace | null {
  return useContext(Ctx);
}

/** Para pantallas que viven bajo `/workspaces/:id/*`. */
export function useWorkspace(): Workspace {
  const ws = useContext(Ctx);
  if (!ws) throw new Error('useWorkspace fuera de /workspaces/:id');
  return ws;
}
