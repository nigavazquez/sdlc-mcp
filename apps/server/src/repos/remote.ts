/**
 * Remote git normalizado a `host/owner/repo`: sin protocolo, credenciales, puerto ni `.git`.
 * Una URL https, una ssh y la forma scp (`git@host:owner/repo`) del mismo repo dan lo mismo.
 *
 * Es la misma regla que `normalizeRemote` del CLI (`packages/cli/src/gate/remote.ts`), que es
 * quien arma el `repo` que llega a `/gate/repo-config`. Está duplicada a propósito: el CLI se
 * publica solo (esbuild, sin dependencias del monorepo) y el server no puede depender de él.
 * `test/gate-repo-config.test.ts` verifica que las dos den lo mismo.
 */
export function normalizeRemote(url: string): string {
  let u = url.trim();
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(u);
  if (scp) u = `${scp[1]}/${scp[2]}`;
  else {
    u = u.replace(/^[a-z+]+:\/\//i, '');
    u = u.replace(/^[^@/]+@/, '');
  }
  u = u.replace(/\.git\/?$/, '').replace(/\/+$/, '');
  const slash = u.indexOf('/');
  const host = (slash === -1 ? u : u.slice(0, slash)).replace(/:\d+$/, '').toLowerCase();
  return slash === -1 ? host : `${host}${u.slice(slash)}`;
}
