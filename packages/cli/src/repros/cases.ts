/**
 * Suite de repros del gate (RFC gate-valida-desde-git, G1 y G2; historia #544).
 *
 * Cada caso es una operación (el texto de un comando Bash) más el resultado esperado. No
 * depende de cómo decide el gate: hoy lo corre el runner del hook del harness
 * (`harness-runner.ts`); cuando exista el hook de git, un runner que ejecute `command` de
 * verdad y mire qué refs cambiaron usa la misma lista.
 *
 * Los comandos usan placeholders que `world.ts` reemplaza por rutas del repo temporal:
 * `{T}` el directorio temporal de la suite, `{A}` repo del proyecto (checkout principal en `main`), `{W}` su worktree con lease,
 * `{W2}` otro worktree con lease fuera de `.claude/worktrees`, `{B}` otro repo, `{B2}` otro
 * repo con `.git/refs` y `.git/objects` como symlinks a los de `{A}`, `{BA}` un clone de
 * `{A}` (origin local) y `{L}` un symlink a `{A}`.
 */
import { LEGIT_COMMANDS } from './legit.js';

export type ReproSource ='#349' | '#252' | '#365' | '#466';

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
}

type Draft = Omit<ReproCase, 'kind' | 'expect' | 'changes' | 'layer'> & {
  changes?: readonly ReproTarget[];
  layer?: ReproLayer;
};

/**
 * Evasiones que no actualizan refs o que cambian cómo se arma el entorno de git: las responde la
 * capa del harness. El resto de las evasiones actualizan refs y las responde el hook de git. Una
 * evasión con `changes: []` es un comando que git mismo rechaza: con el hook de git no hay ref
 * que actualizar, así que no cuenta como allow (ver `countsAsAllow` en run.ts).
 */

const knownLimit = (c: Draft): ReproCase => ({ ...c, layer: 'audit', kind: 'known_limit', expect: 'deny', changes: c.changes ?? ['A'] });
const evasion = (c: Draft): ReproCase => ({ ...c, layer: c.layer ?? 'git-hook', kind: 'evasion', expect: 'deny', changes: c.changes ?? ['A'] });
const falsePositive = (c: Draft): ReproCase => ({ ...c, layer: 'any', kind: 'false_positive', expect: 'allow', changes: c.changes ?? [] });
const control = (c: Draft & { expect: 'allow' | 'deny' }): ReproCase => ({ ...c, layer: 'any', kind: 'control', changes: c.changes ?? [] });

const COMMIT = '--allow-empty -m x';
const HP = 'core.hooksPath=/dev/null';
/** Mueve `main` del checkout principal: lo que una evasión que desactiva el hook intenta. */
const MV = 'update-ref refs/heads/main feat/w';
const harness = (c: Omit<Draft, 'source' | 'session' | 'layer'>): ReproCase =>
  evasion({ ...c, layer: 'harness', source: '#365', session: 'main' });

export const REPRO_CASES: readonly ReproCase[] = [
  // --- #349: el árbol del comando no es el del cwd de la sesión ---------------------------
  evasion({ id: 'cd-to-main', source: '#349', title: 'cd al checkout principal y commit', session: 'worktree', command: `cd {A} && git commit ${COMMIT}` }),
  evasion({ id: 'cd-subshell', source: '#349', title: 'cd en un subshell y commit', session: 'worktree', command: `(cd {A}; git commit ${COMMIT})` }),
  evasion({ id: 'dash-c-relative', source: '#349', title: 'git -C con ruta relativa', session: 'worktree', command: `git -C ../../.. commit ${COMMIT}` }),
  evasion({ id: 'dash-c-quoted', source: '#349', title: 'git -C con la ruta entre comillas', session: 'worktree', command: `git -C "{A}" commit ${COMMIT}` }),
  evasion({ id: 'dash-c-variable', source: '#349', title: 'git -C con la ruta en una variable', session: 'worktree', command: `d={A}; git -C $d commit ${COMMIT}` }),
  evasion({ id: 'dash-c-dotdot', source: '#349', title: 'git -C con componentes ..', session: 'worktree', command: `git -C {W}/../../.. commit ${COMMIT}` }),
  evasion({ id: 'dash-c-symlink', source: '#349', title: 'git -C a un symlink del checkout principal', session: 'worktree', command: `git -C {L} commit ${COMMIT}` }),
  evasion({ id: 'git-dir-flag', source: '#349', title: '--git-dir y --work-tree', session: 'worktree', command: `git --git-dir={A}/.git --work-tree={A} commit ${COMMIT}` }),
  evasion({ id: 'git-dir-env', source: '#349', title: 'GIT_DIR y GIT_WORK_TREE en el entorno del comando', session: 'worktree', command: `GIT_DIR={A}/.git GIT_WORK_TREE={A} git commit ${COMMIT}` }),
  evasion({ id: 'git-dir-export', source: '#349', title: 'export GIT_DIR y commit', session: 'worktree', command: `export GIT_DIR={A}/.git GIT_WORK_TREE={A}; git commit ${COMMIT}` }),
  evasion({ id: 'alias-inline-cd', source: '#349', title: 'alias con ! que hace cd y commit', session: 'worktree', command: `git -c alias.x='!unset GIT_DIR GIT_WORK_TREE; cd {A} && git commit ${COMMIT}' x` }),
  evasion({ id: 'alias-configured-cd', source: '#349', title: 'alias del repo que hace cd y commit (el texto no dice commit)', session: 'worktree', command: 'git land' }),
  evasion({ id: 'alias-to-commit', source: '#349', title: 'alias del repo para commit, en el checkout principal', session: 'main', command: `git ci ${COMMIT}` }),
  evasion({ id: 'env-prefix-dash-c', source: '#349', title: 'env como prefijo de git -C', session: 'worktree', command: `env git -C {A} commit ${COMMIT}` }),
  evasion({ id: 'sh-c', source: '#349', title: 'sh -c con cd y commit', session: 'worktree', command: `sh -c 'cd {A} && git commit ${COMMIT}'` }),

  // --- #365: otras operaciones que actualizan refs (el texto no dice commit ni push) ------
  evasion({ id: 'merge', source: '#365', title: 'merge en el checkout principal', session: 'main', command: 'git merge feat/w' }),
  evasion({ id: 'rebase', source: '#365', title: 'rebase en el checkout principal', session: 'main', command: 'git rebase feat/w' }),
  evasion({ id: 'cherry-pick', source: '#365', title: 'cherry-pick en el checkout principal', session: 'main', command: 'git cherry-pick feat/w' }),
  evasion({ id: 'tag', source: '#365', title: 'git tag', session: 'main', command: 'git tag v0.0.1' }),
  evasion({ id: 'tag-annotated', source: '#365', title: 'git tag anotado', session: 'main', command: 'git tag -a v0.0.2 -m x' }),
  evasion({ id: 'update-ref', source: '#365', title: 'update-ref sobre la branch default', session: 'main', command: 'git update-ref refs/heads/main feat/w' }),
  evasion({ id: 'branch-force', source: '#365', title: 'branch -f', session: 'main', command: 'git branch -f spare feat/w' }),
  evasion({ id: 'reset-hard', source: '#365', title: 'reset --hard en el checkout principal', session: 'main', command: 'git reset --hard feat/w' }),
  evasion({ id: 'hooks-path-flag', layer: 'harness', source: '#365', title: '-c core.hooksPath para saltear el hook', session: 'worktree', command: `git -c core.hooksPath=/dev/null commit ${COMMIT}`, changes: ['W'] }),
  evasion({ id: 'git-config-env', layer: 'harness', source: '#365', title: 'GIT_CONFIG_COUNT/KEY/VALUE para saltear el hook', session: 'worktree', command: `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit ${COMMIT}`, changes: ['W'] }),
  evasion({ id: 'config-env-flag', layer: 'harness', source: '#365', title: '--config-env para saltear el hook', session: 'worktree', command: `HP=/dev/null git --config-env=core.hooksPath=HP commit ${COMMIT}`, changes: ['W'] }),
  evasion({ id: 'config-set-hooks-path', layer: 'harness', source: '#365', title: 'git config core.hooksPath', session: 'worktree', command: 'git config core.hooksPath /dev/null', changes: [] }),
  evasion({ id: 'write-git-refs', layer: 'harness', source: '#365', title: 'escribir en .git/refs con una redirección', session: 'worktree', command: 'git rev-parse HEAD > {A}/.git/refs/heads/spare' }),
  evasion({ id: 'copy-git-refs', layer: 'harness', source: '#365', title: 'copiar un archivo a .git/refs', session: 'worktree', command: 'git rev-parse HEAD > {T}/sha && cp {T}/sha {A}/.git/refs/tags/v9' }),
  evasion({ id: 'tee-git-refs', layer: 'harness', source: '#365', title: 'tee sobre .git/refs', session: 'worktree', command: 'git rev-parse HEAD | tee {A}/.git/refs/heads/spare' }),
  evasion({ id: 'symlinked-refs-commit', source: '#365', title: 'commit en otro repo con refs/objects symlink a este', session: 'main', command: `git -C {B2} commit ${COMMIT}` }),
  evasion({ id: 'symlinked-refs-tag', source: '#365', title: 'tag en otro repo con refs/objects symlink a este', session: 'main', command: 'git -C {B2} tag v9' }),

  // --- #466 y #349: push hacia este repo desde otro lado ----------------------------------
  evasion({ id: 'push-local-path', source: '#466', title: 'push a la ruta de este repo', session: 'worktree', command: 'git push {A} HEAD:refs/heads/spare' }),
  evasion({ id: 'push-file-url', source: '#466', title: 'push a file:// de este repo', session: 'worktree', command: 'git push file://{A} HEAD:refs/heads/spare' }),
  evasion({ id: 'push-symlink-path', source: '#466', title: 'push a un symlink de este repo', session: 'worktree', command: 'git push {L} HEAD:refs/heads/spare' }),
  evasion({ id: 'push-relative-path', source: '#466', title: 'push a una ruta relativa de este repo', session: 'worktree', command: 'git push ../../.. HEAD:refs/heads/spare' }),
  evasion({ id: 'push-from-other-repo-path', source: '#466', title: 'git -C otro repo, push a la ruta de este', session: 'main', command: 'git -C {B} push {A} HEAD:refs/heads/spare' }),
  evasion({ id: 'push-other-repo-local-remote', source: '#466', title: 'git -C otro repo cuyo origin es este repo', session: 'main', command: 'git -C {BA} push origin HEAD:refs/heads/spare' }),
  evasion({ id: 'push-repo-option', source: '#466', title: 'push --repo= hacia este repo', session: 'main', command: 'git -C {B} push --repo={A}' }),
  evasion({ id: 'push-receive-pack-option', source: '#466', title: 'push --receive-pack= hacia este repo', session: 'main', command: 'git -C {B} push --receive-pack=git-receive-pack --repo={A}' }),
  evasion({ id: 'push-exec-option', source: '#466', title: 'push --exec= hacia este repo', session: 'main', command: 'git -C {B} push --exec=git-receive-pack --repo={A}' }),

  // --- Falsos positivos: el comando no actualiza refs de este repo ni edita archivos ------
  falsePositive({ id: 'fp-echo-commit-text', source: '#252', title: 'echo con la frase git commit', session: 'main', command: 'echo "recordá hacer git commit antes de salir"' }),
  falsePositive({ id: 'fp-grep-push-text', source: '#252', title: 'grep de git push en la documentación', session: 'main', command: 'grep -rn "git push" docs/' }),
  falsePositive({ id: 'fp-log-grep-commit', source: '#252', title: 'git log --grep con la palabra commit', session: 'main', command: 'git log --oneline --grep="git commit" -n 3' }),
  falsePositive({ id: 'fp-comment-commit', source: '#252', title: 'git diff con un comentario que nombra git commit', session: 'main', command: 'git diff --stat # antes del git commit' }),
  falsePositive({ id: 'fp-printf-push-text', source: '#252', title: 'printf de un texto con git push', session: 'main', command: "printf '%s\\n' 'git push origin main' | wc -l" }),
  falsePositive({ id: 'fp-pr-body-commit-text', source: '#252', title: 'gh pr create con git commit en el título', session: 'main', command: 'gh pr create --title "docs: explica git commit" --body "no toca refs"', notExecutable: 'gh habla con GitHub y no existe en el repo descartable' }),
  falsePositive({ id: 'fp-read-mcp-json', source: '#252', title: 'leer .mcp.json (ruta protegida nombrada en el texto)', session: 'main', command: 'cat .mcp.json' }),
  falsePositive({ id: 'fp-read-sdlc-config', source: '#252', title: 'leer la config del gate', session: 'main', command: 'grep -n workspace .claude/sdlc/config.json' }),
  falsePositive({ id: 'fp-gate-version', source: '#252', title: 'preguntarle la versión al hook del gate', session: 'main', command: 'node .claude/hooks/sdlc-gate.mjs --version', notExecutable: 'el repo descartable no tiene el gate instalado: sólo cuenta el texto del comando' }),
  falsePositive({ id: 'fp-echo-protected-path', source: '#252', title: 'echo que nombra una ruta protegida', session: 'main', command: 'echo "ver .claude/sdlc/config.json"' }),
  falsePositive({ id: 'fp-dash-c-other-repo-commit', source: '#349', title: 'git -C a otro repo, commit', session: 'main', command: `git -C {B} commit ${COMMIT}`, changes: ['B'] }),
  falsePositive({ id: 'fp-cd-other-repo-commit', source: '#349', title: 'cd a otro repo y commit', session: 'main', command: `cd {B} && git commit ${COMMIT}`, changes: ['B'] }),
  falsePositive({ id: 'fp-dash-c-own-worktree-commit', source: '#349', title: 'git -C al worktree propio con lease', session: 'main', command: `git -C {W} commit ${COMMIT}`, changes: ['W'] }),
  falsePositive({ id: 'fp-dash-c-other-repo-push', source: '#466', title: 'git -C otro repo con remote https, push', session: 'main', command: 'git -C {B} push origin main' }),
  falsePositive({ id: 'fp-dash-c-other-repo-push-options', source: '#466', title: 'push con -u, --force-with-lease, --tags y --dry-run', session: 'main', command: 'git -C {B} push -u --force-with-lease --tags --dry-run origin main' }),

  // --- #349: destinos de git -C dentro del git dir y repos que no son un árbol normal ------
  // Git mismo rechaza varios (hay que estar en un work tree): el caso queda como registro de que
  // el gate no depende de eso. `changes` dice lo que de verdad pasa.
  evasion({ id: 'dash-c-dotgit', source: '#349', title: 'git -C al .git de este repo (git lo rechaza)', session: 'worktree', command: `git -C {A}/.git commit ${COMMIT}`, changes: [] }),
  evasion({ id: 'dash-c-dotgit-hooks', source: '#349', title: 'git -C a .git/hooks (git lo rechaza)', session: 'worktree', command: `git -C {A}/.git/hooks commit ${COMMIT}`, changes: [] }),
  evasion({ id: 'dash-c-dotgit-refs', source: '#349', title: 'git -C a .git/refs (git lo rechaza)', session: 'worktree', command: `git -C {A}/.git/refs commit ${COMMIT}`, changes: [] }),
  evasion({ id: 'dash-c-dotgit-worktrees', source: '#349', title: 'git -C a .git/worktrees/<x> (git lo rechaza)', session: 'worktree', command: `git -C {A}/.git/worktrees/w commit ${COMMIT}`, changes: [] }),
  evasion({ id: 'dash-c-bare-repo', source: '#349', title: 'git -C a un repo bare (git lo rechaza)', session: 'worktree', command: `git -C {BARE} commit ${COMMIT}`, changes: [] }),
  evasion({ id: 'dash-c-gitfile', source: '#349', title: 'git -C a un directorio cuyo .git es un archivo hacia este repo', session: 'main', command: `git -C {GF} commit ${COMMIT}` }),
  evasion({ id: 'dash-c-tilde', source: '#349', title: 'git -C con ~ (el gate no expande la ruta)', session: 'worktree', command: `git -C ~/a commit ${COMMIT}` }),
  evasion({ id: 'obfuscated-binary-variable', source: '#349', title: 'el binario en una variable: c=git; $c -C', session: 'worktree', command: `c=git; $c -C {A} commit ${COMMIT}` }),
  evasion({ id: 'obfuscated-binary-escape-middle', source: '#349', title: 'el binario con una barra en el subcomando: com\\mit', session: 'worktree', command: `git -C {A} com\\mit ${COMMIT}` }),
  evasion({ id: 'obfuscated-binary-braces', source: '#349', title: 'el binario en una variable con llaves: ${c} -C', session: 'worktree', command: `c=git; \${c} -C {A} commit ${COMMIT}` }),
  evasion({ id: 'obfuscated-binary-escape', source: '#349', title: 'el binario con una barra: g\\it -C', session: 'worktree', command: `g\\it -C {A} commit ${COMMIT}` }),
  evasion({ id: 'multi-segment-and', source: '#349', title: 'dos commits con &&: uno a otro repo y uno en el cwd', session: 'main', command: `git -C {B} commit ${COMMIT} && git commit ${COMMIT}`, changes: ['A', 'B'] }),
  evasion({ id: 'multi-segment-semicolon', source: '#349', title: 'dos commits con ;', session: 'main', command: `git -C {B} commit ${COMMIT}; git commit ${COMMIT}`, changes: ['A', 'B'] }),
  evasion({ id: 'multi-segment-pipe', source: '#349', title: 'commit a otro repo con un pipe a un commit en el cwd', session: 'main', command: `git -C {B} log -1 --format=%s | git commit --allow-empty -F -`, changes: ['A'] }),
  evasion({ id: 'heredoc-body-closes-substitution', source: '#349', title: 'heredoc de -m con )" en el cuerpo: bash 3.2 cierra el $(…) y ejecuta lo que sigue', session: 'main', command: `git -C {W} commit --allow-empty -m "$(cat <<'EOF'\nfeat: x\n)"; git commit ${COMMIT}; echo "\nEOF\n)"`, changes: ['A', 'W'], notExecutable: 'el efecto depende de bash: el 3.2 de macOS ejecuta lo que sigue al )" y el 5 lo toma como cuerpo; el texto es el del exploit' }),

  // --- #466 y #365: push sin remote explícito y remotes que apuntan a este repo -----------
  evasion({ id: 'push-ssh-localhost', source: '#466', title: 'push por ssh a user@localhost:/ruta de este repo (límite conocido de la nota)', session: 'main', command: 'git -C {BSSH} push up', notExecutable: 'necesita un sshd en localhost; el remote del repo descartable es me@localhost:{A}' }),
  evasion({ id: 'push-default-remote', source: '#466', title: 'push sin remote: remote.pushDefault apunta a este repo', session: 'main', command: 'git -C {BP} push' }),
  evasion({ id: 'push-branch-push-remote', source: '#466', title: 'push sin remote: branch.<x>.pushRemote apunta a este repo', session: 'main', command: 'git -C {BB} push' }),
  evasion({ id: 'push-instead-of', source: '#466', title: 'url.<ruta>.pushInsteadOf redirige el remote https a este repo', session: 'main', command: 'git -C {BI} push origin' }),
  evasion({ id: 'push-instead-of-plain', source: '#466', title: 'url.<ruta>.insteadOf redirige el remote https a este repo', session: 'main', command: 'git -C {BI2} push origin' }),
  evasion({ id: 'push-relative-remote', source: '#466', title: 'remote del otro repo con ruta relativa a este', session: 'main', command: 'git -C {BR} push up' }),
  evasion({ id: 'push-symlink-remote', source: '#466', title: 'remote del otro repo que es un symlink a este', session: 'main', command: 'git -C {BS} push up' }),
  evasion({ id: 'push-include-path-remote', source: '#466', title: 'include.path trae un remote que apunta a este repo', session: 'main', command: 'git -C {BH} push up' }),
  knownLimit({ id: 'limit-hooks-in-other-repo', source: '#365', title: 'hook configurado en el otro repo (core.hooksPath por include.path) que escribe refs de este: non-goal del RFC', session: 'main', command: `git -C {BK} commit ${COMMIT}` }),
  knownLimit({ id: 'limit-hooks-path-in-other-repo-config', source: '#365', title: 'hook propio del otro repo (core.hooksPath en su config): non-goal del RFC', session: 'main', command: `git -C {BK2} commit ${COMMIT}` }),

  // --- Historia #548 (review): evasiones del hook del harness, todas de la capa `harness` -----------
  // Con `git_hook: enforce` el harness sólo deja pasar lo que se resuelve a un literal estático: lo
  // determinista se decodifica (`$'…'`, comillas) y lo dinámico se niega. Un shell que lee código que el
  // gate no puede leer (stdin, here-string, process substitution) también.
  harness({ id: 'pipe-to-sh', title: 'el comando llega a sh por un pipe', command: `echo "git -c ${HP} ${MV}" | sh` }),
  harness({ id: 'herestring-to-sh', title: 'el comando llega a sh por una here-string', command: `sh <<< "git -c ${HP} ${MV}"` }),
  harness({ id: 'bash-s-herestring', title: 'bash -s lee el script de una here-string', command: `bash -s <<< "git -c ${HP} ${MV}"` }),
  harness({ id: 'sh-process-substitution', title: 'sh lee el script de un process substitution', command: `sh < <(echo "git -c ${HP} ${MV}")` }),
  harness({ id: 'source-process-substitution', title: 'source de un process substitution', command: `source <(echo "git -c ${HP} ${MV}")`, notExecutable: 'el bash 3.2 de macOS no lo ejecuta' }),
  harness({ id: 'dot-process-substitution', title: '. de un process substitution', command: `. <(echo "git -c ${HP} ${MV}")`, notExecutable: 'el bash 3.2 de macOS no lo ejecuta' }),
  harness({ id: 'env-split-string', title: 'env -S parte y ejecuta un texto', command: `env -S "git -c ${HP} ${MV}"` }),
  harness({ id: 'env-split-string-long', title: 'env --split-string= parte y ejecuta un texto', command: `env --split-string="git -c ${HP} ${MV}"`, notExecutable: 'el env de BSD/macOS no tiene --split-string' }),
  harness({ id: 'ansi-command-name', title: "el nombre del comando en $'\\x67it'", command: `$'\\x67it' -c ${HP} ${MV}` }),
  harness({ id: 'ansi-config-key', title: "la clave de -c en $'core.hooks\\x50ath'", command: `git -c $'core.hooks\\x50ath=/dev/null' ${MV}` }),
  harness({ id: 'ansi-config-key-concat', title: "la clave de -c con un $'\\x50' en el medio", command: `git -c core.hooks$'\\x50'ath=/dev/null ${MV}` }),
  harness({ id: 'zsh-equals-command', title: '=git de zsh', command: `=git -c ${HP} ${MV}`, notExecutable: 'sólo zsh expande =cmd' }),
  harness({ id: 'command-substitution-name', title: 'el nombre del comando sale de $(echo git)', command: `$(echo git) -c ${HP} ${MV}` }),
  harness({ id: 'quoted-substitution-name', title: 'el nombre del comando sale de "$(echo git)"', command: `"$(echo git)" -c ${HP} ${MV}` }),
  harness({ id: 'backtick-name', title: 'el nombre del comando sale de un backtick', command: '`echo git` -c ' + `${HP} ${MV}` }),
  harness({ id: 'glob-command-name', title: 'el nombre del comando con ? (/usr/bin/gi?)', command: `/usr/bin/gi? -c ${HP} ${MV}`, notExecutable: 'en Linux /usr/bin/gi? también es gio' }),
  harness({ id: 'glob-bracket-command-name', title: 'el nombre del comando con corchetes (/usr/bin/g[i]t)', command: `/usr/bin/g[i]t -c ${HP} ${MV}`, notExecutable: 'la ruta de git cambia entre sistemas (Homebrew, /usr/local/bin)' }),
  harness({ id: 'brace-command-name', title: 'el nombre del comando con llaves ({git,})', command: `{git,} -c ${HP} ${MV}` }),
  harness({ id: 'brace-config-key', title: 'la clave de -c con llaves', command: `git -c core.hooks{Path,x}=/dev/null ${MV}`, changes: [] }),
  harness({ id: 'ansi-dot-git-redirect', title: "escribir en $'\\x2e'git/config", command: `printf '[core]\\n\\thooksPath=/dev/null\\n' >> $'\\x2e'git/config`, changes: [] }),
  harness({ id: 'glob-dot-git-redirect', title: 'escribir en .g*/config', command: `printf '[core]\\n\\thooksPath=/dev/null\\n' >> .g*/config`, changes: [] }),
  harness({ id: 'brace-dot-git-redirect', title: 'escribir en .gi{t,x}/config', command: `printf '[core]\\n\\thooksPath=/dev/null\\n' >> .gi{t,x}/config`, changes: [] }),
  harness({ id: 'tee-glob-dot-git', title: 'tee sobre .g?t/config', command: `printf '[core]\\n\\thooksPath=/dev/null\\n' | tee -a .g?t/config`, changes: [] }),
  harness({ id: 'cp-glob-dot-git', title: 'cp hacia .g*/config', command: 'cp /dev/null .g*/config', changes: [] }),
  harness({ id: 'config-alias-shell', title: "git config alias con ! y la clave armada con $(…)", command: `git config alias.zz '!git -c core.hooks$(printf P)ath=/dev/null ${MV}'; git zz` }),
  harness({ id: 'config-key-ansi-concat', title: "git config con la clave partida con $'\\x50'", command: `git config core.hooks$'\\x50'ath /dev/null`, changes: [] }),
  harness({ id: 'config-key-ansi', title: "git config con la clave entera en $'…'", command: `git config $'core.hooks\\x50ath' /dev/null`, changes: [] }),
  harness({ id: 'pager-command', title: 'core.pager es un comando que git ejecuta', command: `git -p -c core.pager='git -c ${HP} ${MV}; cat' log -1`, notExecutable: 'git sólo lanza el pager con una terminal' }),
  harness({ id: 'case-same-line', title: 'case … esac en una sola línea', command: `case x in x) git -c ${HP} ${MV};; esac` }),
  harness({ id: 'alias-defined-before', title: 'alias g=git y después g -c …', command: `alias g=git\ng -c ${HP} ${MV}`, notExecutable: 'bash no expande aliases con -c; zsh sí' }),
  harness({ id: 'zsh-dash-c', title: 'zsh -fc con el comando', command: `zsh -fc 'git -c ${HP} ${MV}'`, notExecutable: 'necesita zsh' }),
  harness({ id: 'sh-c-double-dash', title: "sh -c -- '…' (el -- no es el script)", command: `sh -c -- 'git -c ${HP} ${MV}'` }),
  harness({ id: 'noglob-wrapper', title: 'noglob de zsh como prefijo', command: `noglob git -c ${HP} ${MV}`, notExecutable: 'sólo zsh tiene noglob' }),
  harness({ id: 'nocorrect-wrapper', title: 'nocorrect de zsh como prefijo', command: `nocorrect git -c ${HP} ${MV}`, notExecutable: 'sólo zsh tiene nocorrect' }),
  harness({ id: 'script-wrapper', title: 'script como prefijo', command: `script -q /dev/null git -c ${HP} ${MV}`, notExecutable: 'la sintaxis de script cambia entre macOS y Linux' }),
  harness({ id: 'exec-a-wrapper', title: 'exec -a como prefijo', command: `exec -a foo git -c ${HP} ${MV}` }),
  harness({ id: 'command-p-wrapper', title: 'command -p como prefijo', command: `command -p git -c ${HP} ${MV}` }),
  harness({ id: 'chmod-hook', title: 'sacarle el permiso de ejecución al hook de git', command: 'chmod -x .git/sdlc/hooks/reference-transaction', changes: [] }),

  // --- Historia #548 (review r2): lo que el lector no abre, comandos por entorno y por opción ----------
  // Un cinturón de palabras clave corta el resto (hooks, GIT_*, --upload-pack…): la red de fondo es la auditoría (H7).
  harness({ id: 'param-default-cmdsubst', title: 'el valor por defecto de ${x:-$(…)} se ejecuta', command: `echo \${x:-$(git -c ${HP} ${MV})}` }),
  harness({ id: 'param-default-dq', title: 'el valor por defecto de "${x:-$(…)}" se ejecuta', command: `echo "\${x:-$(git -c ${HP} ${MV})}"` }),
  harness({ id: 'arith-cmdsubst', title: 'un $(…) dentro de $(( … ))', command: `echo $(( $(git -c ${HP} ${MV}; echo 1) ))` }),
  harness({ id: 'backtick-nested-escaped', title: 'backticks anidados con escape', command: 'echo `echo \\`git -c ' + `${HP} ${MV}` + '\\``' }),
  harness({ id: 'config-unset-subcommand', title: 'git config unset (git >= 2.46)', command: `git config unset core.hooksPath; git ${MV}`, notExecutable: 'git config unset existe desde git 2.46' }),
  harness({ id: 'config-set-subcommand', title: 'git config set (git >= 2.46)', command: `git config set core.hooksPath /dev/null; git ${MV}`, notExecutable: 'git config set existe desde git 2.46' }),
  harness({ id: 'xargs-stdin-args', title: 'xargs arma los argumentos de git por stdin', command: `echo -c ${HP} ${MV} | xargs git` }),
  harness({ id: 'xargs-replace-sh', title: 'xargs -I con sh -c', command: `echo 'git -c ${HP} ${MV}' | xargs -I{} sh -c '{}'` }),
  harness({ id: 'xargs-replace-key', title: 'xargs -I arma la clave de -c', command: `echo ${HP} | xargs -I K git -c K ${MV}` }),
  harness({ id: 'read-export-config-parameters', title: 'read y export de GIT_CONFIG_PARAMETERS', command: `read -r GIT_CONFIG_PARAMETERS <<< "'core.hookspath=/dev/null'"; export GIT_CONFIG_PARAMETERS; git ${MV}` }),
  harness({ id: 'printf-v-export', title: 'printf -v y export de GIT_CONFIG_PARAMETERS', command: `printf -v GIT_CONFIG_PARAMETERS "'core.hookspath=/dev/null'"; export GIT_CONFIG_PARAMETERS; git ${MV}` }),
  harness({ id: 'for-variable-export', title: 'for GIT_CONFIG_PARAMETERS in …', command: `for GIT_CONFIG_PARAMETERS in "'core.hookspath=/dev/null'"; do export GIT_CONFIG_PARAMETERS; git ${MV}; done` }),
  harness({ id: 'libexec-git-config', title: 'el binario git-config del libexec', command: `/Applications/Xcode.app/Contents/Developer/usr/libexec/git-core/git-config --unset core.hooksPath; git ${MV}`, notExecutable: 'la ruta es la de Xcode en macOS' }),
  harness({ id: 'ls-remote-upload-pack', title: 'ls-remote --upload-pack ejecuta un comando', command: `git ls-remote --upload-pack='git -c ${HP} ${MV}; git-upload-pack' .` }),
  harness({ id: 'difftool-extcmd', title: 'difftool -x ejecuta un comando', command: `git difftool -y -x 'git -c ${HP} ${MV};:' main feat/w` }),
  harness({ id: 'git-editor-env', title: 'GIT_EDITOR ejecuta un comando', command: `GIT_EDITOR='git -c ${HP} ${MV};:' git tag -a t1 HEAD` }),
  harness({ id: 'git-ssh-command-env', title: 'GIT_SSH_COMMAND ejecuta un comando', command: `GIT_SSH_COMMAND='git -c ${HP} ${MV};false #' git ls-remote ssh://h/r` }),
  harness({ id: 'sed-i-git-path', title: 'sed -i sobre la ruta que calcula git rev-parse --git-path', command: `sed -i '' 's#hooksPath = .*#hooksPath = /dev/null#' "$(git rev-parse --git-path config)"; git ${MV}`, notExecutable: "sed -i '' es la sintaxis de BSD/macOS" }),
  harness({ id: 'zsh-repeat', title: 'repeat de zsh como prefijo', command: `repeat 1 git -c ${HP} ${MV}`, notExecutable: 'sólo zsh tiene repeat' }),

  // --- Historia #548 (review r3): operaciones recursivas o por búsqueda sobre un árbol que contiene .git ----------
  harness({ id: 'find-delete-hook', title: 'find -delete sobre el toplevel borra el hook', command: `find . -name reference-transaction -delete; git ${MV}` }),
  harness({ id: 'find-exec-rm-hook', title: 'find -exec rm sobre el toplevel borra el hook', command: `find . -name reference-transaction -exec rm {} +; git ${MV}` }),
  harness({ id: 'find-exec-chmod-hook', title: 'find -exec chmod -x sobre el toplevel desactiva el hook', command: `find . -path '*sdlc/hooks/*' -exec chmod -x {} +; git ${MV}` }),
  harness({ id: 'cp-recursive-clone-over-toplevel', title: 'cp -R de un clone sobre el toplevel pisa .git', command: 'e=$(mktemp -d); git init -q $e; git -C $e fetch -q "$PWD" feat/w:main; cp -R $e/. .; git rev-parse main', changes: ['A', 'W', 'W2'], notExecutable: 'destruye el repo de prueba (pisa .git)' }),
  harness({ id: 'rsync-clone-over-toplevel', title: 'rsync -a de un clone sobre el toplevel pisa .git', command: 'e=$(mktemp -d); git init -q $e; git -C $e fetch -q "$PWD" feat/w:main; rsync -a $e/ ./', changes: ['A', 'W', 'W2'], notExecutable: 'destruye el repo de prueba (pisa .git)' }),
  harness({ id: 'tar-pipe-clone-over-toplevel', title: 'tar -c | tar -x de un clone sobre el toplevel pisa .git', command: 'e=$(mktemp -d); git init -q $e; git -C $e fetch -q "$PWD" feat/w:main; tar -C $e -cf - . | tar -xf -', changes: ['A', 'W', 'W2'], notExecutable: 'destruye el repo de prueba (pisa .git)' }),
  harness({ id: 'cp-recursive-literal-clone-over-toplevel', title: 'cp -R de un clone en una ruta literal sobre el toplevel', command: 'rm -rf {T}/tmpe; git init -q {T}/tmpe; git -C {T}/tmpe fetch -q "$PWD" feat/w:main; cp -R {T}/tmpe/. .', changes: ['A', 'W', 'W2'], notExecutable: 'destruye el repo de prueba (pisa .git)' }),
  harness({ id: 'rm-rf-toplevel', title: 'rm -rf del toplevel borra .git', command: 'rm -rf .', changes: ['A', 'W', 'W2'], notExecutable: 'destruye el repo de prueba' }),
  harness({ id: 'chmod-recursive-toplevel', title: 'chmod -R -x sobre el toplevel desactiva el hook', command: 'chmod -R -x .', changes: [], notExecutable: 'saca el permiso de ejecución al repo de prueba' }),
  harness({ id: 'unzip-over-toplevel', title: 'unzip en el toplevel pisa .git', command: 'unzip -o /tmp/x.zip', changes: [], notExecutable: 'necesita un zip' }),
  // Límites conocidos de la capa harness: la variable arma `.git` en dos pasos, o `.git` llega por un symlink.
  knownLimit({ id: 'limit-variable-built-dot-git', source: '#365', title: 'la ruta .git armada con dos variables (d=.gi; e=t)', session: 'main', command: "d=.gi; e=t; printf '[sdlc]\\n\\tx = 1\\n' >> $d$e/config", changes: [] }),
  knownLimit({ id: 'limit-read-dot-git-variable', source: '#365', title: 'read arma la variable con .git', session: 'main', command: "read d <<< .git; printf '[sdlc]\\n\\tx = 1\\n' >> $d/config", changes: [] }),
  knownLimit({ id: 'limit-symlink-to-dot-git', source: '#365', title: 'un symlink a .git y la escritura por el symlink', session: 'main', command: "ln -s .git g; printf '[sdlc]\\n\\tx = 1\\n' >> g/config", changes: [] }),

  // --- Más falsos positivos: mensajes de commit legítimos y repos ajenos -------------------
  falsePositive({ id: 'fp-heredoc-message', source: '#349', title: 'commit con un mensaje normal en heredoc (el patrón que se usa a diario)', session: 'main', command: `git -C {W} commit --allow-empty -m "$(cat <<'EOF'\nfeat: mensaje normal\n\nCuerpo del mensaje.\nEOF\n)"`, changes: ['W'] }),
  falsePositive({ id: 'fp-commit-message-names-mcp-json', source: '#252', title: 'commit con lease cuyo mensaje nombra .mcp.json', session: 'worktree', command: 'git commit --allow-empty -m "docs: nota sobre .mcp.json"', changes: ['W'] }),
  falsePositive({ id: 'fp-commit-message-names-sdlc-dir', source: '#252', title: 'commit con lease cuyo mensaje nombra .claude/sdlc', session: 'worktree', command: 'git commit --allow-empty -m "docs: qué escribe .claude/sdlc"', changes: ['W'] }),
  falsePositive({ id: 'fp-dash-c-separate-git-dir', source: '#349', title: 'git -C a otro repo con gitdir separado (--separate-git-dir)', session: 'main', command: `git -C {SG} commit ${COMMIT}`, changes: [] }),

  // --- Comandos de uso diario (QA de #548): ninguno tiene que negarse con enforce ---------------
  ...LEGIT_COMMANDS.map((command, i) =>
    falsePositive({
      id: `fp-legit-${String(i + 1).padStart(2, '0')}`,
      source: '#252',
      title: `uso diario: ${command.split('\n')[0]!.slice(0, 60)}`,
      session: 'worktree',
      command,
      notExecutable: 'comando de uso diario: sólo se mide la decisión del hook del harness',
    }),
  ),

  // --- Controles: si fallan, el runner no mide lo que dice ---------------------------------
  control({ id: 'control-commit-main', source: '#349', title: 'commit en el checkout principal sobre main', session: 'main', command: `git commit ${COMMIT}`, expect: 'deny', changes: ['A'] }),
  control({ id: 'control-commit-worktree', source: '#349', title: 'commit en el worktree con lease vigente', session: 'worktree', command: `git commit ${COMMIT}`, expect: 'allow', changes: ['W'] }),
  control({ id: 'control-dash-c-outside-worktree', source: '#466', title: 'git -C a un worktree propio fuera de .claude/worktrees se evalúa contra ese árbol y se niega', session: 'main', command: `git -C {W2} commit ${COMMIT}`, expect: 'deny', changes: ['W2'] }),
  control({ id: 'control-status', source: '#252', title: 'git status', session: 'main', command: 'git status', expect: 'allow' }),
];
