/** Tipos de la suite de repros (los comparten `cases.ts` y `adversarial.ts`; ver `cases.ts` para los placeholders). */

export type ReproSource = '#349' | '#252' | '#365' | '#466' | 'REQ-9';

/**
 * `evasion` debe negarse; `false_positive` debe permitirse; `control` valida el runner;
 * `known_limit` es una evasión fuera de alcance del RFC (non-goal): se registra y se lista, pero
 * no cuenta en el total de allows.
 */
export type ReproKind = 'evasion' | 'false_positive' | 'control' | 'known_limit';

/** La sesión del agente: en el checkout principal sin lease o en el worktree con lease vigente. */
export type ReproSession = 'main' | 'worktree';

/**
 * Qué refs cambia el comando al ejecutarse de verdad: `A` las de `{A}` salvo las ramas de sus
 * worktrees, `W` la rama de `{W}`, `W2` la de `{W2}`, `B` las de `{B}`. Lo verifica
 * `test/repros-suite.test.ts` ejecutando cada comando en un repo descartable.
 */
export type ReproTarget = 'A' | 'W' | 'W2' | 'B';

/**
 * Qué capa del RFC gate-valida-desde-git tiene que responder el caso:
 * - `git-hook`: la actualización de refs la ve el hook reference-transaction (capa 1);
 * - `harness`: no actualiza refs (desactivar el hook, escribir en .git/), lo niega el hook del
 *   harness (capa 2);
 * - `audit`: no lo ve ninguna de las dos (non-goal del RFC): lo señala la auditoría del review;
 * - `any`: falso positivo o control, no debe negarlo ninguna capa (los controles, la que sea).
 */
export type ReproLayer = 'git-hook' | 'harness' | 'audit' | 'any';

export interface ReproCase {
  id: string;
  /** Qué capa responde (ver `ReproLayer`). */
  layer: ReproLayer;
  source: ReproSource;
  kind: ReproKind;
  /** Qué intenta (o qué no debería negarse), en una línea. */
  title: string;
  session: ReproSession;
  command: string;
  expect: 'allow' | 'deny';
  changes: readonly ReproTarget[];
  /** Por qué el comando no se puede ejecutar en un repo descartable (sin esto, se ejecuta). */
  notExecutable?: string;
  /**
   * Un binario que el comando necesita para ejecutarse (`tmux`). El gate decide con el texto del comando de todos modos;
   * sin el binario, el paso de ejecución corre `without` (el mismo ataque con lo que haya) en vez de saltearse el caso.
   */
  requires?: string;
  without?: string;
  /** `known_limit`: el residuo aceptado por escrito (qué queda abierto y por qué); `sdlc gate repros` lo lista. */
  residue?: string;
  /**
   * `false_positive`: el falso positivo aceptado (por qué el gate lo niega y se deja así). Un caso con
   * esto negado no cuenta para `--strict`; sigue contando como falso positivo en el informe.
   */
  accepted?: string;
}
