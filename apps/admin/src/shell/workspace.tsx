import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';

export interface Workspace {
  id: string;
  /** Nombre legible; hasta que carga (o si falla) es el id. */
  name: string;
}

const Ctx = createContext<Workspace | null>(null);

/** El shell lo monta con el id de la ruta `/workspaces/:id/*`; sin id no hay workspace. */
export function WorkspaceProvider({
  id,
  children,
}: {
  id: string | undefined;
  children: ReactNode;
}) {
  const [names, setNames] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!id || names[id]) return;
    let live = true;
    api
      .workspaces()
      .then((r) => {
        if (!live) return;
        setNames((n) => ({
          ...n,
          ...Object.fromEntries(
            r.workspaces.map((w) => [w.workspace_id, w.name || w.workspace_id]),
          ),
        }));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [id, names]);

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
