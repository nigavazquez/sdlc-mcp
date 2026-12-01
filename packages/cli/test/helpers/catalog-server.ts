import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Server de prueba con los endpoints de catálogo de #108 (`/catalog/current` y
 * `/catalog/:digest`) y el `PUT /catalog/claim` de #131.
 */
export interface FakeCatalogServer {
  url: string;
  digest: string;
  files: Record<string, string>;
  /** Cuántas veces se pidió `/catalog/:digest`. */
  downloads: number;
  /** Requests recibidos, en orden (`METHOD path`). */
  requests: string[];
  /** Bodies de `PUT /catalog/claim`, en orden. */
  claims: Array<{ digest: string; have: string[] }>;
  /** Status con el que responde `PUT /catalog/claim` (200 por defecto). */
  claimStatus: number;
  /** Demora de `PUT /catalog/claim` en ms (para probar el timeout). */
  claimDelayMs: number;
  /** Cambia el catálogo vigente. */
  publish(files: Record<string, string>, version?: string): void;
  /** Reemplaza el body de la descarga (para simular un server que miente). */
  tamper?: (body: { manifest: unknown; files: Record<string, string> }) => unknown;
  close(): Promise<void>;
}

export const TOKEN = 'token-de-prueba';

const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

export function snapshotOf(files: Record<string, string>, version = '0.14.1') {
  const entries = Object.entries(files).map(([path, content]) => {
    const [dir, ...rest] = path.split('/');
    const kind = dir === 'roles' ? (rest.includes('phases') ? 'phase' : 'role') : dir!.slice(0, -1);
    const id = rest[rest.length - 1]!.replace(/\.md$/, '');
    return { kind, id, version: '0.1.0', sha256: sha(content), path, summary: `Resumen de ${id}` };
  });
  const digest = `sha256:${sha(JSON.stringify(entries))}`;
  return {
    manifest: { schema: 'sdlc.catalog-manifest/v1', digest, version, entries },
    files: { ...files },
  };
}

export const SAMPLE_FILES: Record<string, string> = {
  'roles/developer/role.md': '# Developer\n\nSos el developer.\n',
  'roles/developer/phases/implementation.md': '# Implementación\n\nÁ é í ó ú ñ — unicode.\n',
  'skills/skill-qa-plan.md': '# QA plan\n\nUn caso por AC.\n',
  'templates/rfc-template.md': '# RFC\n\n## Context\n',
};

export async function startCatalogServer(
  files: Record<string, string> = SAMPLE_FILES,
): Promise<FakeCatalogServer> {
  let snap = snapshotOf(files);
  const state: FakeCatalogServer = {
    url: '',
    digest: snap.manifest.digest,
    files: snap.files,
    downloads: 0,
    requests: [],
    claims: [],
    claimStatus: 200,
    claimDelayMs: 0,
    publish(next, version) {
      snap = snapshotOf(next, version);
      state.digest = snap.manifest.digest;
      state.files = snap.files;
    },
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server: Server = createServer((req, res) => {
    state.requests.push(`${req.method} ${req.url}`);
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { ok: false });
    const url = decodeURIComponent(req.url ?? '');
    if (req.method === 'PUT' && url === '/catalog/claim') {
      let raw = '';
      req.on('data', (b: Buffer) => (raw += b.toString('utf8')));
      req.on('end', () => {
        const body = JSON.parse(raw) as { digest: string; have: string[] };
        state.claims.push(body);
        setTimeout(() => {
          if (state.claimStatus !== 200) return send(state.claimStatus, { ok: false });
          send(200, {
            ok: true,
            data: { current: body.digest === snap.manifest.digest, have: body.have.length, expires_at: new Date().toISOString() },
          });
        }, state.claimDelayMs);
      });
      return;
    }
    if (url === '/catalog/current') {
      return send(200, { digest: snap.manifest.digest, version: snap.manifest.version });
    }
    const m = /^\/catalog\/(.+)$/.exec(url);
    if (m && m[1] === snap.manifest.digest) {
      state.downloads++;
      res.setHeader('etag', `"${snap.manifest.digest}"`);
      return send(200, state.tamper ? state.tamper(structuredClone(snap)) : snap);
    }
    return send(404, { ok: false });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  state.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
