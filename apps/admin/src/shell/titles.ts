import type { Workspace } from './workspace';

export interface Crumb {
  label: string;
  /** Sin `to` es la miga actual (no es un link). */
  to?: string;
}

export const APP_NAME = 'SDLC Admin';

/** `<title>` del documento: la pantalla y el workspace, por ejemplo "Gente · sdlc-mcp". */
export function documentTitle(screen: string, workspace?: Pick<Workspace, 'name'> | null): string {
  return `${screen} · ${workspace?.name || APP_NAME}`;
}

/**
 * Migas de pan: "Workspaces" siempre; dentro de un workspace, su nombre (link si hay `section`);
 * `trail` agrega migas intermedias con link y `section` es la pantalla actual.
 */
export function buildCrumbs(opts: {
  rootLabel: string;
  workspace?: Workspace | null;
  section?: string;
  trail?: Crumb[];
  current?: string;
}): Crumb[] {
  const { workspace, section, trail = [] } = opts;
  if (!workspace && !section && !trail.length && (!opts.current || opts.current === opts.rootLabel))
    return [{ label: opts.rootLabel }];
  const out: Crumb[] = [{ label: opts.rootLabel, to: '/' }];
  if (workspace)
    out.push(
      section || trail.length || opts.current
        ? { label: workspace.name, to: `/workspaces/${workspace.id}` }
        : { label: workspace.name },
    );
  out.push(...trail);
  const last = section ?? opts.current;
  if (last) out.push({ label: last });
  return out;
}

/** Rutas viejas `/workspaces/:id?tab=X` -> ruta nueva equivalente, o null si no hay `tab` conocido. */
export function legacyTabTarget(workspaceId: string, search: string): string | null {
  const params = new URLSearchParams(search);
  const base = `/workspaces/${workspaceId}`;
  switch (params.get('tab')) {
    case 'integration':
      return `${base}/settings`;
    case 'members':
      return `${base}/people`;
    case 'flows':
      return `${base}/flows`;
    case 'metrics': {
      const keep = new URLSearchParams();
      for (const k of ['days', 'initiative'])
        if (params.get(k)) keep.set(k, params.get(k) as string);
      const qs = keep.toString();
      return `${base}/metrics${qs ? `?${qs}` : ''}`;
    }
    default:
      return null;
  }
}
