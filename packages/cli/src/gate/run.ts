import { readFileSync } from 'node:fs';
import { readConfig, type GateConfig } from './config.js';
import { decidePre, type DenyEvent, type PreToolUseEvent } from './decide.js';
import { gitTree, memoizeGitTree } from './git.js';
import { branchKeyWarning } from './branch-key.js';
import { resolveLease } from './lease.js';
import { resolveRelease } from './release.js';
import { resolveSessionLease } from './lease-index.js';
import { outdatedHookHint } from './hook-installed.js';
import { denyOutput, warnOutput } from './output.js';
import { handlePost, postWarning, type PostToolUseEvent } from './post.js';
import { repoId } from './remote.js';
import { httpGateServer } from './server.js';
import { SDLC_VERSION } from '../version.js';
import { runSessionStart } from '../catalog/session-start.js';

/**
 * Gate (`node sdlc-gate.mjs pre|post|session-start`); lo carga `main.ts` para todo modo
 * que no sea `pre-sdlc`.
 *
 * - `pre`: decisiones locales (protegidos, exclusiones, ubicación) y, si hace falta,
 *   el lease validado contra el server.
 * - `post`: guarda el lease que devolvió `claim_story`.
 *
 * - `session-start`: sincroniza el catálogo local (historia #109). No decide nada y nunca
 *   falla: sin red avisa y la sesión arranca igual.
 *
 * Cualquier error de `pre`/`post` termina en deny.
 */
async function main(): Promise<string> {
  const mode = process.argv[2];
  // `doctor` pregunta la versión del gate instalado.
  if (mode === '--version') return `${SDLC_VERSION}\n`;
  if (mode !== 'pre' && mode !== 'post') {
    throw new Error(`modo desconocido: ${String(mode)}`);
  }
  // Una corrida del hook de pre calcula el árbol de cada directorio una sola vez.
  if (mode === 'pre') memoizeGitTree();
  const event: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (typeof event !== 'object' || event === null) {
    throw new Error('el evento del hook no es un objeto');
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error('falta CLAUDE_PROJECT_DIR');

  if (mode === 'post') {
    let cfg: GateConfig | undefined;
    try {
      cfg = readConfig(projectDir);
    } catch {
      // Sin config legible igual se guarda el lease; sólo se pierde el filtro de ramas default/protegidas.
    }
    const root = handlePost(event as PostToolUseEvent, projectDir, cfg);
    const warning = root ? postWarning(root) : undefined;
    return warning ? warnOutput('PostToolUse', warning) : '';
  }

  const config = readConfig(projectDir);
  const decision = decidePre(event as PreToolUseEvent, projectDir, config);
  if (decision.decision === 'allow') return '';
  // Si el hook de git del repo es de una versión anterior el harness no confía en él: el deny lo dice.
  const withHint = (next: string): string => {
    const p = gitTree(projectDir);
    const hint = p ? outdatedHookHint(p.top, p.commonDir) : undefined;
    return hint ? `${next}\nAdemás: ${hint}.` : next;
  };
  const projectTree = () => {
    const project = gitTree(projectDir);
    if (!project) throw new Error('el proyecto no es un repo git');
    return project;
  };
  // Un solo camino para registrar el evento de un deny (rutas protegidas, repro, release).
  const denied = async (reason: string, next: string, event?: DenyEvent): Promise<string> => {
    if (event) {
      const project = projectTree();
      // Registro best-effort: sin server el deny igual vale.
      await httpGateServer(config.server_url)
        .events({
          workspace: config.workspace,
          repo: repoId(project.mainRoot),
          events: [{ ...event, at: new Date().toISOString() }],
        })
        .catch(() => undefined);
    }
    return denyOutput(reason, withHint(next));
  };
  if (decision.decision === 'deny') return denied(decision.reason, decision.next, decision.event);
  const project = projectTree();
  const deps = {
    server: httpGateServer(config.server_url),
    config,
    repo: repoId(project.mainRoot),
  };
  if (decision.decision === 'needs_release') {
    const released = await resolveRelease(decision, deps);
    return released.allow ? '' : denied(released.reason, released.next, 'event' in released ? released.event : undefined);
  }
  const outcome = await resolveLease(decision, deps);
  if (!outcome.allow) return denyOutput(outcome.reason, withHint(outcome.next));
  // Un commit con lease de Jira en una rama sin la clave del ticket: avisa, no niega.
  if (decision.action !== 'commit') return '';
  const warning = branchKeyWarning(decision.branch, sessionLease(decision.root)?.branch_name);
  return warning ? warnOutput('PreToolUse', warning) : '';
}

async function sessionStart(): Promise<string> {
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  try {
    return await runSessionStart({ projectDir });
  } catch (err) {
    return JSON.stringify({ systemMessage: `sdlc: el hook SessionStart falló (${String(err)})` });
  }
}

(process.argv[2] === 'session-start'
  ? sessionStart()
  : main().catch((err: unknown) => {
      // Un error no pasa en silencio: deny con el motivo, y en debug también a stderr.
      if (process.env.SDLC_GATE_DEBUG === '1') process.stderr.write(`${String(err)}\n`);
      return denyOutput('error interno del gate', 'corré `sdlc doctor`');
    })
).then((out) => process.stdout.write(out));

/** El lease con el que commitea `root` (índice del repo o `lease.json` legado). */
function sessionLease(root: string) {
  const tree = gitTree(root);
  return tree ? resolveSessionLease(tree) : undefined;
}
