import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Devuelve null si el changelog tiene la entrada de la versión; si no, el mensaje de error. */
function checkChangelog(changelog: string, version: string): string | null {
  const escaped = version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const entry = new RegExp(`^## ${escaped}(\\s|$)`, 'm');
  return entry.test(changelog) ? null : `Falta la entrada "## ${version}" en packages/cli/CHANGELOG.md`;
}

describe('CHANGELOG.md', () => {
  it('tiene la entrada de la versión actual del package.json', () => {
    const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
    const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
    expect(checkChangelog(changelog, version)).toBeNull();
  });

  it('acepta una versión presente', () => {
    expect(checkChangelog('# Changelog\n\n## 0.2.0 — 2026-12-15\n', '0.2.0')).toBeNull();
    expect(checkChangelog('## 0.2.0', '0.2.0')).toBeNull();
  });

  it('falla con el mensaje exacto si la versión no está', () => {
    expect(checkChangelog('## 0.2.0 — 2026-12-15\n', '0.3.0')).toBe(
      'Falta la entrada "## 0.3.0" en packages/cli/CHANGELOG.md',
    );
  });

  it('un "## 0.2.10" no cuenta como entrada de 0.2.1', () => {
    expect(checkChangelog('## 0.2.10 — 2026-12-20\n', '0.2.1')).toBe(
      'Falta la entrada "## 0.2.1" en packages/cli/CHANGELOG.md',
    );
  });

  it('los puntos de la versión no son comodines', () => {
    expect(checkChangelog('## 0x2x1\n', '0.2.1')).not.toBeNull();
  });
});
