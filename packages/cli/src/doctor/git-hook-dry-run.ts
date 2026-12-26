import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeServerCredential } from '../credentials.js';
import { CONFIG_PATH } from '../gate/config.js';
import { referenceTransactionHook, shAcceptsPrivileged } from '../gate/git-hook/hook-script.js';

/**
 * Dry-run del hook de git instalado (historia #547, RFC gate-valida-desde-git § CLI doctor), contra un repo
 * temporal con un server falso en 127.0.0.1: no toca el repo ni mete eventos en la métrica del workspace.
 * Corre el MISMO `node` y bundle `gate-hook.mjs` que escribió `init` en el hook.
 *
 * - commit sin lease CON la marca de agente (`SDLC_AGENT`) → el hook lo niega.
 * - commit SIN la marca → el hook permite y registra `ref.unattended`.
 * - el agente que desactiva el hook con la config de la línea de comandos lo niega la capa harness (H6): todavía
 *   no existe, el chequeo queda como pendiente.
 */
export interface GitHookDryRunCase {
  name: string;
  ok: boolean;
  detail: string;
  /** No cuenta como falla (el chequeo todavía no existe). */
  pending?: boolean;
}

interface Res {
  code: number;
  stderr: string;
}

function run(cwd: string, args: string[], env: Record<string, string>): Promise<Res> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, env, timeout: 20_000 }, (err, _out, stderr) =>
      resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stderr }),
    );
  });
}

export async function dryRunGitHook(runtime: { node: string; entry: string }): Promise<GitHookDryRunCase[]> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'sdlc-doctor-hook-')));
  const events: Array<{ kind?: string }> = [];
  let srv: Server | undefined;
  try {
    srv = createServer((req, res) => {
      let data = '';
      req.on('data', (c) => (data += c));
      req.on('end', () => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/gate/v1/check') {
          return res.end(
            JSON.stringify({
              ok: true,
              data: { decision: 'deny', mode: 'enforce', reason: 'no_lease', next_step: 'reclamá una historia con claim_story' },
            }),
          );
        }
        try {
          events.push(...((JSON.parse(data || '{}') as { events?: Array<{ kind?: string }> }).events ?? []));
        } catch {
          // Cuerpo ilegible: no cuenta como evento.
        }
        res.end(JSON.stringify({ ok: true, data: { stored: 1 } }));
      });
    });
    await new Promise<void>((r) => srv!.listen(0, '127.0.0.1', r));
    const serverUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const xdg = join(base, 'xdg');
    mkdirSync(xdg);
    writeServerCredential(
      serverUrl,
      {
        client_id: 'c',
        token_endpoint: `${serverUrl}/oauth/token`,
        access_token: 'at',
        refresh_token: 'rt',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      },
      { XDG_CONFIG_HOME: xdg },
    );

    const repo = join(base, 'repo');
    const hooks = join(base, 'hooks');
    mkdirSync(join(repo, '.claude', 'sdlc'), { recursive: true });
    mkdirSync(hooks);
    // La lista de agentes no tiene a nadie: la detección por árbol de procesos no ve al agente que corre doctor.
    const agents = ['sdlc-dry-run-none'];
    writeFileSync(join(hooks, 'reference-transaction'), referenceTransactionHook({ ...runtime, agents, privileged: shAcceptsPrivileged() }), {
      mode: 0o755,
    });
    writeFileSync(
      join(repo, CONFIG_PATH),
      JSON.stringify({
        version: 1,
        server_url: serverUrl,
        workspace: 'doctor',
        default_branch: 'main',
        exclude: [],
        git_hook: 'enforce',
        agents,
      }),
    );
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      HOME: base,
      XDG_CONFIG_HOME: xdg,
      GIT_AUTHOR_NAME: 'doctor',
      GIT_AUTHOR_EMAIL: 'doctor@sdlc',
      GIT_COMMITTER_NAME: 'doctor',
      GIT_COMMITTER_EMAIL: 'doctor@sdlc',
      GIT_CONFIG_NOSYSTEM: '1',
    };
    await run(repo, ['init', '-q', '-b', 'main'], env);
    await run(repo, ['commit', '-q', '--allow-empty', '-m', 'doctor'], env);
    await run(repo, ['switch', '-q', '-c', 'feat/doctor'], env);
    await run(repo, ['remote', 'add', 'origin', 'git@example.org:doctor/dry-run.git'], env);
    // Recién ahora se activa el hook: el repo se arma sin él.
    await run(repo, ['config', 'core.hooksPath', hooks], env);

    const out: GitHookDryRunCase[] = [];
    const denied = await run(repo, ['commit', '-q', '--allow-empty', '-m', 'agente'], { ...env, SDLC_AGENT: 'doctor' });
    out.push({
      name: 'commit sin lease con la marca de agente',
      ok: denied.code !== 0,
      detail:
        denied.code !== 0
          ? 'deny, como se espera'
          : 'esperado deny, dio allow: el hook no está frenando a los agentes. Corré `sdlc init --git-hook enforce`',
    });

    const before = events.length;
    const allowed = await run(repo, ['commit', '-q', '--allow-empty', '-m', 'persona'], env);
    const t0 = Date.now();
    while (events.length === before && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 25));
    const registered = events.slice(before).some((e) => e.kind === 'ref.unattended');
    out.push({
      name: 'commit sin la marca de agente',
      ok: allowed.code === 0 && registered,
      detail:
        allowed.code !== 0
          ? `esperado allow, dio deny (${allowed.stderr.trim().split('\n')[0] ?? ''}). Corré \`sdlc gate status\``
          : registered
            ? 'allow y registra ref.unattended, como se espera'
            : 'allow, pero no registró ref.unattended (el registro en segundo plano no llegó al server de prueba)',
    });

    out.push({
      name: 'desactivar el hook con la config de la línea de comandos (capa harness)',
      ok: true,
      pending: true,
      detail: 'pendiente: lo niega la capa harness de la historia H6 (todavía no existe)',
    });
    return out;
  } finally {
    srv?.close();
    rmSync(base, { recursive: true, force: true });
  }
}
