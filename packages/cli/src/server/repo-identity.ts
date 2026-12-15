// Port de apps/server/src/repos/identity.ts (githubRepoIdentity, adoRepoIdentity): el CLI no depende del server.
// Si cambia la identidad en el server, cambiala acá: el doctor la usa para comparar claves de process.review.by_repo.

/** Decodifica %XX sin tirar: `parsePrUrl` de GitHub URL-encodea owner/repo. */
function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Recorta barras finales y el sufijo `.git` de un repo URL. */
function trimRepoUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
}

/** Host de GitHub, con esquema y credencial opcionales, seguido de la barra. */
const GITHUB_HOST = /^(?:https?:\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com\//i;
/** Cualquier `esquema://` — si no es el host de GitHub, no es comparable. */
const ANY_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
/** Primer segmento con punto = es un host (`evil.com/acme/checkout`), no un owner. */
const LOOKS_LIKE_HOST = /^[^/]*\.[^/]*\//;

export function githubRepoIdentity(raw: string): string | null {
  let s = trimRepoUrl(raw);
  if (!s || /\s/.test(s)) return null;
  // Un path absoluto (`/srv/repos/checkout`) no es un repo de GitHub: sin esto
  // se interpretaría como el owner "srv" y el repo "repos". Los relativos
  // (`./x`, `../x`) los ataja LOOKS_LIKE_HOST más abajo.
  if (s.startsWith('/')) return null;
  let hostExplicito = false;
  const scp = s.replace(/^[A-Za-z0-9._-]+@github\.com:/i, ''); // scp-like
  if (scp !== s) {
    s = scp;
    hostExplicito = true;
  }
  if (GITHUB_HOST.test(s)) {
    s = s.replace(GITHUB_HOST, '');
    hostExplicito = true;
  } else if (ANY_SCHEME.test(s) || LOOKS_LIKE_HOST.test(s)) {
    return null; // traía un host, y no es github.com
  }
  s = s.split(/[?#]/, 1)[0] ?? ''; // query y fragment fuera
  const segments = s.split('/').filter((p) => p.length > 0);
  if (segments.length < 2) return null;
  // Sin host explícito no hay sufijo de path que descartar: o es `owner/repo`, o
  // no sabemos qué es.
  if (!hostExplicito && segments.length > 2) return null;
  const owner = segments[0]!;
  // `.git` puede quedar pegado al segmento del repo cuando hay path después
  // (`.../checkout.git/tree/main`), donde `trimRepoUrl` no llega.
  const repo = segments[1]!.replace(/\.git$/i, '');
  if (!owner || !repo) return null;
  return `${safeDecode(owner)}/${safeDecode(repo)}`.toLowerCase();
}

/**
 * Identidad canónica de un repo de Azure DevOps: `org/project/repo`.
 *
 * Cubre `dev.azure.com/<org>/<project>/_git/<repo>` y el host legacy
 * `<org>.visualstudio.com/<project>/_git/<repo>`, con o sin credencial en la
 * URL, y tolera el sufijo de path / query / fragment por el mismo motivo que
 * GitHub: es lo que sale de copiar la URL del navegador.
 */
export function adoRepoIdentity(raw: string): string | null {
  const s = trimRepoUrl(raw);
  if (!s || /\s/.test(s)) return null;
  const dev = /^(?:https?:\/\/)?(?:[^@/\s]+@)?dev\.azure\.com\/([^/\s]+)\/([^/\s]+)\/_git\/([^/\s?#]+)/i.exec(s);
  if (dev) return [dev[1]!, dev[2]!, dev[3]!].map((p) => safeDecode(p).toLowerCase()).join('/');
  const legacy = /^(?:https?:\/\/)?(?:[^@/\s]+@)?([^./\s]+)\.visualstudio\.com\/([^/\s]+)\/_git\/([^/\s?#]+)/i.exec(s);
  if (legacy) return [legacy[1]!, legacy[2]!, legacy[3]!].map((p) => safeDecode(p).toLowerCase()).join('/');
  return null;
}

/** Identidad con la que el server busca el override de by_repo: GitHub o Azure DevOps; null si no es comparable. */
export function byRepoIdentity(raw: string): string | null {
  return githubRepoIdentity(raw) ?? adoRepoIdentity(raw);
}
