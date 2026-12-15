import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { matchesAny } from '../gate/glob.js';
import type { EvalCase } from './case.js';

// Si cambia alguno de estos archivos, corren todos los casos (RFC, sdlc eval, paso 1).
export const RUN_ALL_FILES = ['CLAUDE.md', 'AGENTS.md', 'packages/catalog/catalog.yaml'];

export interface SelectOptions {
  /** Raíz contra la que se resuelven los paths del diff (git los da relativos a la raíz del repo). */
  root?: string;
  /** Config de destinos (evals/config.yaml): si cambia, corren todos los casos. */
  configFile?: string;
}

export function selectCases<T extends { file?: string; case: EvalCase }>(
  items: T[],
  changed: string[],
  opts: SelectOptions = {},
): T[] {
  const files = changed.map((f) => f.replace(/\\/g, '/'));
  if (files.some((f) => RUN_ALL_FILES.includes(f))) return items;
  const abs = files.map((f) => resolve(opts.root ?? process.cwd(), f));
  if (opts.configFile !== undefined && abs.includes(resolve(opts.configFile))) return items;
  return items.filter(
    (it) =>
      files.some((f) => matchesAny(f, it.case.covers)) ||
      // El YAML del caso cambió: se corre aunque no toque nada de lo que cubre.
      (it.file !== undefined && abs.includes(resolve(it.file))),
  );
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
