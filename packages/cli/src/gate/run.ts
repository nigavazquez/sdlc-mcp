import { readFileSync } from 'node:fs';
import { readConfig } from './config.js';
import { decidePre, type PreToolUseEvent } from './decide.js';
import { gitTree } from './git.js';
import { branchKeyWarning } from './branch-key.js';
import { resolveLease } from './lease.js';
import { readLease } from './session-files.js';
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
  const event: unknown = JSON.parse(readFileSync(0, 'utf8'));
  if (typeof event !== 'object' || event === null) {
    throw new Error('el evento del hook no es un objeto');
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error('falta CLAUDE_PROJECT_DIR');

  if (mode === 'post') {
    const root = handlePost(event as PostToolUseEvent, projectDir);
    const warning = root ? postWarning(root) : undefined;
    return warning ? warnOutput('PostToolUse', warning) : '';
  }

  const config = readConfig(projectDir);
  const decision = decidePre(event as PreToolUseEvent, projectDir, config);
  if (decision.decision === 'allow') return '';
  const project = gitTree(projectDir);
  if (!project) throw new Error('el proyecto no es un repo git');
  if (decision.decision === 'deny') {
    // Los bloqueos de las puertas opcionales también se registran (best effort: el deny vale igual).
    if (decision.event) {
      const { kind, branch, lease_id, detail } = decision.event;
      try {
        await httpGateServer(config.server_url).events({
          workspace: config.workspace,
          repo: repoId(project.mainRoot),
          events: [
            {
              kind,
              branch,
              ...(lease_id ? { lease_id } : {}),
              reason: detail.rule,
              detail,
              at: new Date().toISOString(),
            },
          ],
        });
      } catch {
        // Sin server no hay dónde registrar.
      }
    }
    return denyOutput(decision.reason, decision.next);
  }
  const outcome = await resolveLease(decision, {
    server: httpGateServer(config.server_url),
    config,
    repo: repoId(project.mainRoot),
  });
  if (!outcome.allow) return denyOutput(outcome.reason, outcome.next);
  // Un commit con lease de Jira en una rama sin la clave del ticket: avisa, no niega.
  if (decision.action !== 'commit') return '';
  const warning = branchKeyWarning(decision.branch, readLease(decision.root)?.branch_name);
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
