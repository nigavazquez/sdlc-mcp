import { execFileSync } from 'node:child_process';
import { matchesAny } from '../gate/glob.js';
import type { EvalCase } from './case.js';

// Si cambia alguno de estos archivos, corren todos los casos (RFC, sdlc eval, paso 1).
export const RUN_ALL_FILES = ['CLAUDE.md', 'AGENTS.md', 'packages/catalog/catalog.yaml'];

export function selectCases<T extends { case: EvalCase }>(items: T[], changed: string[]): T[] {
  const files = changed.map((f) => f.replace(/\\/g, '/'));
  if (files.some((f) => RUN_ALL_FILES.includes(f))) return items;
  return items.filter((it) => files.some((f) => matchesAny(f, it.case.covers)));
}

export function changedFiles(ref: string, cwd: string): string[] {
  if (ref.startsWith('-')) throw new Error(`--changed-since: ref inválida: ${ref}`);
  // `--` y `ref` van como argumentos, nunca por un shell.
  const out = execFileSync('git', ['diff', '--name-only', `${ref}...HEAD`, '--'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}
