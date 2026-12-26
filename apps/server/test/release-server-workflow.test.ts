import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

/**
 * Historia C2 (#77): contrato del workflow que publica las imágenes en GHCR. La
 * prueba de verdad es el primer tag server-v*; esto cuida que nadie lo cambie a
 * `latest`, saque una arquitectura o la attestation sin que se note en un PR.
 */
const ROOT = resolve(__dirname, '../../..');
const wf = parse(readFileSync(resolve(ROOT, '.github/workflows/release-server.yml'), 'utf8'));
const publish = wf.jobs.publish;
const step = (uses: string) => publish.steps.find((s: { uses?: string }) => s.uses?.startsWith(uses));

describe('release-server.yml', () => {
  it('corre sólo con tags server-v*', () => {
    expect(wf.on).toEqual({ push: { tags: ['server-v*'] } });
  });

  it('exige que el tag coincida con la versión de @sdlc/server', () => {
    const check = wf.jobs.version.steps.find((s: { id?: string }) => s.id === 'v');
    expect(check.run).toContain("require('./apps/server/package.json').version");
    expect(check.run).toContain('exit 1');
  });

  it('publica server y diagramas', () => {
    expect(publish.strategy.matrix.include.map((m: { image: string }) => m.image)).toEqual([
      'sdlc-mcp',
      'sdlc-diagrams',
    ]);
  });

  it('tags: la semver y el git-sha, nunca latest', () => {
    const meta = step('docker/metadata-action').with;
    expect(meta.flavor).toBe('latest=false');
    expect(meta.tags).toContain('type=raw,value=${{ needs.version.outputs.version }}');
    expect(meta.tags).toContain('type=sha,format=long,prefix=');
    expect(meta.tags).not.toMatch(/latest/);
  });

  it('amd64 y arm64, con la versión inyectada en la imagen', () => {
    const build = step('docker/build-push-action').with;
    expect(build.platforms).toBe('linux/amd64,linux/arm64');
    expect(build['build-args']).toBe('SDLC_VERSION=${{ needs.version.outputs.version }}');
    expect(build.push).toBe(true);
  });

  it('un build colgado corta solo: publish tiene tope de tiempo', () => {
    expect(publish['timeout-minutes']).toBeGreaterThan(0);
    expect(publish['timeout-minutes']).toBeLessThanOrEqual(30);
  });

  it('firma la provenance sobre el digest publicado', () => {
    const attest = step('actions/attest-build-provenance').with;
    expect(attest['subject-digest']).toBe('${{ steps.build.outputs.digest }}');
    expect(attest['push-to-registry']).toBe(true);
    expect(publish.permissions).toMatchObject({ 'id-token': 'write', attestations: 'write', packages: 'write' });
  });

  it('todas las actions están fijadas por sha', () => {
    for (const job of Object.values(wf.jobs) as { steps: { uses?: string }[] }[]) {
      for (const s of job.steps) if (s.uses) expect(s.uses, s.uses).toMatch(/@[0-9a-f]{40}$/);
    }
  });
});

/**
 * Node se cae a veces bajo QEMU (`Illegal instruction`) y el build queda esperando: así se colgó
 * server-v0.4.0. Lo que corre node al armar la imagen va en la plataforma del runner; la etapa final, que
 * es de la arquitectura de destino, sólo copia archivos e instala paquetes del sistema.
 */
describe.each(['Dockerfile', 'Dockerfile.diagrams'])('infra/docker/%s no corre node emulado', (file) => {
  const lines = readFileSync(resolve(ROOT, 'infra/docker', file), 'utf8')
    .replace(/^\s*#.*\n/gm, '')
    .replace(/\\\n/g, ' ')
    .split('\n');
  const stages: { from: string; name: string | undefined; runs: string[] }[] = [];
  for (const line of lines) {
    const from = /^FROM\s+(.+?)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    if (from) stages.push({ from: from[1]!, name: from[2], runs: [] });
    else if (/^RUN\s/i.test(line)) stages.at(-1)!.runs.push(line);
  }
  const names = new Set(stages.map((s) => s.name));

  it('las etapas intermedias salen de $BUILDPLATFORM', () => {
    expect(stages.length).toBeGreaterThan(1);
    for (const s of stages.slice(0, -1)) {
      expect(names.has(s.from) || s.from.startsWith('--platform=$BUILDPLATFORM '), s.from).toBe(true);
    }
  });

  it('la etapa final es de la plataforma de destino y no ejecuta node ni gestores de paquetes de node', () => {
    const final = stages.at(-1)!;
    expect(names.has(final.from), final.from).toBe(false);
    expect(final.from).not.toContain('--platform');
    for (const run of final.runs) {
      expect(run).not.toMatch(/(?:^RUN|&&|\|\||;)\s*(?:node|npm|npx|pnpm|yarn|corepack)\s/);
    }
  });
});
