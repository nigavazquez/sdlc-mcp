import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGateStatus } from '../src/gate/status.js';
import { leasePath, writeLease } from '../src/gate/session-files.js';

// Historia #467 (cierra #380): `sdlc gate status` muestra el lease vigente sin leer archivos protegidos.

let base: string;
let repo: string;
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe', encoding: 'utf8' });
const NOW = new Date('2026-12-14T12:00:00Z');

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-status-')));
  repo = join(base, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.org');
  git(repo, 'config', 'user.name', 'T');
  writeFileSync(join(repo, 'a.txt'), 'x');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'checkout', '-q', '-b', 'feat/x');
});
afterAll(() => rmSync(base, { recursive: true, force: true }));
beforeEach(() => rmSync(leasePath(repo), { force: true }));

function status() {
  const lines: string[] = [];
  const code = runGateStatus({ cwd: repo, log: (l) => lines.push(l), now: () => NOW });
  return { code, out: lines.join('\n') };
}

describe('sdlc gate status (#467)', () => {
  it('con lease de historia vigente muestra historia, rama, vencimiento y estado', () => {
    writeLease(repo, {
      lease_id: 'gl_x',
      kind: 'story',
      story_id: 't:w:f::467',
      branch_name: 'feat/467-leases',
      expires_at: '2026-12-20T00:00:00Z',
    });
    const { code, out } = status();
    expect(code).toBe(0);
    expect(out).toContain('Historia: t:w:f::467');
    expect(out).toContain('Rama actual: feat/x');
    expect(out).toContain('feat/467-leases');
    expect(out).toContain('Vence: 2026-12-20T00:00:00Z');
    expect(out).toContain('Estado: vigente');
    expect(out).not.toContain('gl_x');
  });

  it('con lease vencido lo dice y da el próximo paso', () => {
    writeLease(repo, { lease_id: 'gl_x', kind: 'story', story_id: 't:w:f::467', expires_at: '2026-12-01T00:00:00Z' });
    const { code, out } = status();
    expect(code).toBe(1);
    expect(out).toContain('Estado: vencido');
    expect(out).toContain('claim_story');
  });

  it('sin lease muestra el próximo paso', () => {
    const { code, out } = status();
    expect(code).toBe(1);
    expect(out).toContain('Sin lease');
    expect(out).toContain('claim_story');
    expect(out).toContain('flow_id::external_id');
  });

  it('un bypass se muestra como tal', () => {
    writeLease(repo, { lease_id: 'gl_b', kind: 'bypass', expires_at: '2026-12-20T00:00:00Z' });
    expect(status().out).toContain('bypass');
  });
});
