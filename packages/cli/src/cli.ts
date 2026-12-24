import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { SDLC_VERSION, originOf } from './version.js';
import { createInterface } from 'node:readline/promises';
import { cliAgentSession } from './gate/agent-session.js';
import { runBypass } from './bypass/bypass.js';
import { runAgent } from './agent/run.js';
import { runDoctor } from './doctor/doctor.js';
import { runGateStatus } from './gate/status.js';
import { runGateReport } from './gate/report.js';
import { runReprosCommand } from './repros/run.js';
import { runUninstall } from './uninstall/uninstall.js';
import { runEvalCommand } from './eval/command.js';
import { runCatalogCommand } from './catalog/command.js';
import { DEFAULT_SERVER, isUnattended, runInit, type Prompter } from './init/init.js';
import { terminalPrompter } from './init/prompter.js';
import { listWorkspaces } from './init/whoami.js';
import { login } from './login.js';
import { runEvalNew } from './eval/new.js';
import { homedir } from 'node:os';
import { runServerInit, waitHealthy } from './server/init.js';
import { runServerCredentials, type JiraFlags, type NotionFlags } from './server/credentials.js';
import { runServerRollback, runServerUpgrade } from './server/upgrade.js';
import { runServerDoctor } from './server/doctor.js';
import { EVAL_TOKEN_USAGE, runServerEvalToken } from './server/eval-token.js';
import { WORKSPACES_USAGE, parseWorkspacesArgs, runServerWorkspacesMerge } from './server/workspaces.js';
import { parseIntegrationsArgs, runServerIntegrations } from './server/integrations.js';
import { pickCredentialsPrompter } from './server/credentials-prompter.js';
import { serverTerminalPrompter, systemDocker } from './server/terminal.js';

const USAGE = `Uso: sdlc <comando>

Comandos:
  login [--server URL]   Inicia sesión en el server sdlc (default ${DEFAULT_SERVER})
  --version              Versión del CLI
  init [--no-agents] [--only agents] [--force]
                         Habilita el SDLC obligatorio en este repo (interactivo) e instala los subagentes
         [--server URL] [--workspace W] [--exclude a,b] [--mcp-name NOMBRE] [--yes]
         [--git-hook off|observe|enforce] [--agent claude|opencode ...]
                         Hook de git (reference-transaction) y marca SDLC_AGENT de cada agente
  doctor                 Diagnostica el repo habilitado y prueba el gate
  agent run opencode [-- ARGS...]
                         Lanza opencode con SDLC_AGENT=opencode exportada (su config no admite env para sus comandos)
  gate status            Muestra el lease vigente de esta sesión (historia, rama, vencimiento) y el próximo paso
  gate report [--since 14d] [--repo owner/name] [--json]
                         Refs del workspace por repo, motivo y modo: permitidas, las que se habrían negado (observe) y las negadas
  gate ref-check --stdin Entry del hook de refs de git (lo llama git, no se corre a mano)
  gate repros [--gate RUTA] [--strict] [--only REGEX] [--enforce [--gate-hook RUTA]]
                         Corre la suite de evasiones y falsos positivos conocidos contra el gate instalado, en repos temporales,
                         y lista cada caso con allow o deny y el total de allows (--strict: sale 1 si hay allows o falsos positivos sin aceptar; --only: sólo los casos cuyo id coincide;
                         --enforce: con el hook de git instalado y git_hook enforce, ejecutando cada caso de verdad)
  bypass --reason "…" [--ttl 30m]
                         Permiso de emergencia sin historia (sólo personas, queda registrado)
  uninstall [--yes] [--only catalog|agents]
                         Quita el gate de este repo (--only catalog: sólo los hooks del catálogo; --only agents: sólo los subagentes)
  catalog sync [--force] [--server URL]
                         Baja y verifica el catálogo local (~/.@nigav-sdlc-mcp/catalog)
  eval [--dir evals] [--changed-since REF] [--case ID] [--target ID] [--model P/M]
         [--threshold 0.9] [--max-budget-usd 0.5] [--retries 1] [--server-cmd CMD] [--json]
         [--report [--trigger pr|schedule|manual] [--workspace W] [--server URL]]
                         Corre las evals del catálogo contra un server en memoria (sale 1 bajo el umbral, 2 si un caso no corre);
                         --report manda la corrida al server (SDLC_EVAL_TOKEN o sesión de sdlc login; SDLC_SERVER_URL)
  eval new --from-flow FLOW_ID [--story ID] [--out FILE]
                         Esqueleto de caso de eval desde la nota de cambio o un QA fallido
  server init            Crea y levanta una instancia del server (docker compose)
         [--name N] [--public-url http://localhost:PUERTO | https://DOMINIO]
         [--admin a@x.com,...] [--version X.Y.Z] [--tls-email E] [--port P] [--insecure]
         [--root DIR] [--config sdlc.config.yaml] [--diagrams] [--yes]
  server credentials google|drive|github|jira|notion --name N [--root DIR]
                         Re-ejecuta el paso guiado de esa credencial y reinicia el server
         jira sin preguntas: [--site S] [--project KEY] [--email E] [--workspace W] [--token-stdin] [--yes]
         notion: --workspace W [--data-source ID] [--token-stdin] [--yes]
  server integrations validate FILE | apply FILE [--yes] | export [WORKSPACE] [--out FILE] | check WORKSPACE
         [--name N] [--root DIR] [--tenant T]
                         Configuración de integraciones de los workspaces (corre dentro del contenedor del server)
  server eval-token create|revoke --workspace W [--id TOKEN_ID | --all [--yes]] [--tenant T] [--name N] [--root DIR]
                         Token de reporte de evals de un workspace (se muestra una vez; la base guarda el hash)
  server workspaces merge --from A,B --into C [--copy-members] [--tenant T] [--dry-run] [--yes] [--name N] [--root DIR]
                         Une workspaces en uno (historial archivado, sólo lectura): plan, confirmación, backup verificado,
                         server frenado durante la unión y vuelto a levantar siempre. --dry-run sólo muestra el plan
  server upgrade [X.Y.Z] --name N [--yes]
                         Backup, pull, migraciones y recreación; sin healthy, ofrece rollback (sale 3)
  server doctor --name N [--timeout S]
                         Chequea la instancia (sale 2 si algo falla)
  server rollback --name N [--restore-db ARCHIVO|latest]
                         Vuelve a la versión anterior; --restore-db restaura la base (pide confirmación)
`;

/** Abre la URL con el navegador del sistema. Si falla, el login ya imprimió la URL. */
async function openBrowser(url: string): Promise<void> {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    spawn(cmd, [url], { stdio: 'ignore', detached: true })
      .on('error', () => {})
      .unref();
  } catch {
    // Sin navegador (SSH, contenedor): queda la URL impresa.
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

/** Todos los valores de una flag repetible (`--agent claude --agent opencode`). */
function flagAll(args: string[], name: string): string[] {
  const out: string[] = [];
  args.forEach((a, i) => {
    if (a === name && args[i + 1] !== undefined) out.push(args[i + 1]!);
  });
  return out;
}

async function readStdin(): Promise<string> {
  let data = '';
  for await (const chunk of process.stdin) data += String(chunk);
  return data.trim();
}

const log = (line: string) => process.stdout.write(`${line}\n`);

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/** El gate viaja al lado del CLI (`dist/gate.mjs`) tanto en el monorepo como en npm. */
let gateHookText: string | undefined | null = null;
function bundledGateHook(): string | undefined {
  if (gateHookText === null) {
    try {
      gateHookText = readFileSync(new URL('./gate-hook.mjs', import.meta.url), 'utf8');
    } catch {
      gateHookText = undefined;
    }
  }
  return gateHookText;
}

function bundledGate(): string {
  return readFileSync(new URL('./gate.mjs', import.meta.url), 'utf8');
}

/** Con todo por flag no se pregunta nada; si igual hiciera falta, es un error. */
const noPrompts: Prompter = {
  ask: async (q) => {
    throw new Error(`falta un flag para: ${q}`);
  },
  confirm: async () => true,
};

const EVAL_USAGE = `Uso: sdlc eval [--dir evals] [--changed-since REF] [--case ID] [--target ID] [--model P/M]
                [--threshold 0.9] [--max-budget-usd 0.5] [--retries 1] [--server-cmd CMD] [--json]
                [--report [--trigger pr|schedule|manual] [--workspace W] [--server URL]]
       sdlc eval new --from-flow FLOW_ID [--story ID] [--out FILE]
  eval      Corre los casos de evals/ contra un server en memoria (sale 1 bajo el umbral, 2 si un caso no corre)
  eval new  Escribe un esqueleto de caso desde la nota de cambio o un QA fallido de un flow`;

const EVAL_NEW_USAGE = 'Uso: sdlc eval new --from-flow FLOW_ID [--story ID] [--out FILE]';

export async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv;
  if (command === '--version' || command === 'version') {
    log(SDLC_VERSION);
    return 0;
  }
  if (command === 'bypass') {
    await runBypass({
      cwd: process.cwd(),
      reason: flag(args, '--reason') ?? '',
      ...(flag(args, '--ttl') ? { ttl: flag(args, '--ttl')! } : {}),
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      askConfirmation: (expected) =>
        ask(`Para confirmar, escribí el nombre de la branch (${expected}): `),
      log,
    });
    return 0;
  }
  if (command === 'uninstall') {
    const only = flag(args, '--only');
    // `--only` sin valor no puede caer en la desinstalación completa.
    if (args.includes('--only') && only !== 'catalog' && only !== 'agents') {
      process.stderr.write(`--only acepta "catalog" o "agents" (dio ${JSON.stringify(only)})\n`);
      return 2;
    }
    const { applied } = await runUninstall({
      ...(only === 'catalog' || only === 'agents' ? { only } : {}),
      cwd: process.cwd(),
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      agentSession: cliAgentSession(process.cwd()),
      confirm: async (q) =>
        args.includes('--yes') || /^(s|si|sí|y|yes)$/i.test((await ask(`${q} (s/N) `)).trim()),
      log,
    });
    return applied ? 0 : 1;
  }
  if (command === 'catalog') {
    return runCatalogCommand({ cwd: process.cwd(), args, log });
  }
  if (command === 'gate') {
    if (args[0] === 'ref-check') {
      // Lo llama el hook reference-transaction de git: se carga recién acá para no pagar el resto del CLI.
      const { runRefCheckCommand } = await import('./gate/git-hook/main.js');
      return runRefCheckCommand(args.slice(1));
    }
    if (args[0] === 'repros') {
      return runReprosCommand({
        cwd: process.cwd(),
        bundledGatePath: fileURLToPath(new URL('./gate.mjs', import.meta.url)),
        bundledGateHookPath: fileURLToPath(new URL('./gate-hook.mjs', import.meta.url)),
        args: args.slice(1),
        log,
      });
    }
    if (args[0] === 'report') {
      return runGateReport({ cwd: process.cwd(), args: args.slice(1), log });
    }
    if (args[0] !== 'status') {
      process.stderr.write('Uso: sdlc gate status | sdlc gate report [--since 14d] [--repo owner/name] [--json] | sdlc gate repros [--gate RUTA] [--strict] [--only REGEX] [--enforce] | sdlc gate ref-check --stdin\n');
      return 2;
    }
    return runGateStatus({ cwd: process.cwd(), log });
  }
  if (command === 'agent') {
    return runAgent(args, { env: process.env, err: (line) => process.stderr.write(`${line}\n`) });
  }
  if (command === 'doctor') {
    const { exitCode } = await runDoctor({
      cwd: process.cwd(),
      log,
      bundledGate: bundledGate(),
      ...(bundledGateHook() !== undefined ? { bundledGateHook: bundledGateHook()! } : {}),
      listWorkspaces,
    });
    return exitCode;
  }
  if (command === 'init') {
    const exclude = flag(args, '--exclude');
    const gitHookArg = flag(args, '--git-hook');
    if (args.includes('--git-hook') && gitHookArg !== 'off' && gitHookArg !== 'observe' && gitHookArg !== 'enforce') {
      process.stderr.write('--git-hook acepta off, observe o enforce\n');
      return 2;
    }
    const gitHook = gitHookArg as 'off' | 'observe' | 'enforce' | undefined;
    const agentFlags = flagAll(args, '--agent');
    const badAgent = agentFlags.find((a) => a !== 'claude' && a !== 'opencode');
    if (badAgent !== undefined) {
      process.stderr.write(`--agent acepta claude u opencode (dio ${JSON.stringify(badAgent)})\n`);
      return 2;
    }
    const flags = {
      ...(flag(args, '--server') ? { server: flag(args, '--server')! } : {}),
      ...(flag(args, '--workspace') ? { workspace: flag(args, '--workspace')! } : {}),
      ...(flag(args, '--mcp-name') ? { mcpName: flag(args, '--mcp-name')! } : {}),
      ...(exclude !== undefined
        ? {
            exclude: exclude
              .split(',')
              .map((e) => e.trim())
              .filter(Boolean),
          }
        : {}),
      ...(args.includes('--yes') ? { yes: true } : {}),
      ...(args.includes('--no-agents') ? { noAgents: true } : {}),
      ...(args.includes('--force') ? { force: true } : {}),
      ...(gitHook ? { gitHook } : {}),
      ...(agentFlags.length > 0 ? { agents: agentFlags as Array<'claude' | 'opencode'> } : {}),
      ...(flag(args, '--only') === 'agents' ? { only: 'agents' as const } : {}),
    };
    if (args.includes('--only') && flags.only !== 'agents') {
      process.stderr.write('--only acepta sólo "agents" en init\n');
      return 2;
    }
    const unattended = isUnattended(flags);
    const result = await runInit({
      cwd: process.cwd(),
      prompter: unattended ? noPrompts : terminalPrompter(),
      log,
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      agentSession: cliAgentSession(process.cwd()),
      gateSource: bundledGate(),
      ...(bundledGateHook() !== undefined
        ? { gitHookRuntime: { node: process.execPath, entry: fileURLToPath(new URL('./gate-hook.mjs', import.meta.url)) } }
        : {}),
      login: (serverUrl) => login({ serverUrl, openBrowser, log }),
      listWorkspaces,
      flags,
      installedWith: { version: SDLC_VERSION, origin: originOf(fileURLToPath(import.meta.url)) },
    });
    if (!result.applied) return 1;
    // RFC § CLI init, paso 7: terminar con el diagnóstico.
    log('');
    const { exitCode } = await runDoctor({
      cwd: process.cwd(),
      log,
      bundledGate: bundledGate(),
      ...(bundledGateHook() !== undefined ? { bundledGateHook: bundledGateHook()! } : {}),
      listWorkspaces,
      ...(flags.only === 'agents' ? { only: 'agents' as const } : {}),
    });
    return exitCode;
  }
  if (command === 'eval' && args[0] === 'new' && (args.includes('--help') || args.includes('-h'))) {
    log(EVAL_NEW_USAGE);
    return 0;
  }
  if (command === 'eval' && args[0] === 'new') {
    const rest = args.slice(1);
    const flowId = flag(rest, '--from-flow');
    if (!flowId) {
      process.stderr.write('Uso: sdlc eval new --from-flow FLOW_ID [--story ID] [--out FILE]\n');
      return 2;
    }
    try {
      await runEvalNew({
        cwd: process.cwd(),
        flowId,
        ...(flag(rest, '--story') ? { storyId: flag(rest, '--story')! } : {}),
        ...(flag(rest, '--out') ? { out: flag(rest, '--out')! } : {}),
        log,
      });
      return 0;
    } catch (err) {
      process.stderr.write(`sdlc eval new: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }
  if (command === 'eval' && (args.includes('--help') || args.includes('-h'))) {
    log(EVAL_USAGE);
    return 0;
  }
  if (command === 'eval') {
    return runEvalCommand({
      cwd: process.cwd(),
      args,
      log,
      err: (line) => process.stderr.write(`${line}\n`),
    });
  }
  if (command === 'server' && args[0] === 'init') {
    const rest = args.slice(1);
    const admins = flag(rest, '--admin');
    const yes = rest.includes('--yes');
    return runServerInit({
      home: homedir(),
      flags: {
        ...(flag(rest, '--name') ? { name: flag(rest, '--name')! } : {}),
        ...(flag(rest, '--public-url') ? { publicUrl: flag(rest, '--public-url')! } : {}),
        ...(admins ? { admins: admins.split(',') } : {}),
        ...(flag(rest, '--version') ? { version: flag(rest, '--version')! } : {}),
        ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
        ...(flag(rest, '--tls-email') ? { tlsEmail: flag(rest, '--tls-email')! } : {}),
        ...(flag(rest, '--port') ? { port: Number(flag(rest, '--port')) } : {}),
        ...(flag(rest, '--config') ? { config: flag(rest, '--config')! } : {}),
        ...(rest.includes('--insecure') ? { insecure: true } : {}),
        ...(rest.includes('--diagrams') ? { diagrams: true } : {}),
        ...(yes ? { yes: true } : {}),
      },
      prompter: yes
        ? {
            ask: async (q, d) => {
              if (d !== undefined) return d;
              throw new Error(`falta un flag para: ${q}`);
            },
            secret: async () => '',
            confirm: async () => true,
          }
        : serverTerminalPrompter(),
      docker: systemDocker,
      fetch,
      log,
    });
  }
  if (command === 'server' && args[0] === 'credentials') {
    const rest = args.slice(1);
    const name = flag(rest, '--name') ?? 'sdlc';
    const kind = rest[0] ?? '';
    const jira: JiraFlags = {
      ...(flag(rest, '--site') ? { site: flag(rest, '--site')! } : {}),
      ...(flag(rest, '--project') ? { project: flag(rest, '--project')! } : {}),
      ...(flag(rest, '--email') ? { email: flag(rest, '--email')! } : {}),
      ...(flag(rest, '--workspace') ? { workspace: flag(rest, '--workspace')! } : {}),
      ...(kind === 'jira' && rest.includes('--token-stdin') ? { token: await readStdin() } : {}),
    };
    const notion: NotionFlags = {
      ...(flag(rest, '--workspace') ? { workspace: flag(rest, '--workspace')! } : {}),
      ...(flag(rest, '--data-source') ? { dataSource: flag(rest, '--data-source')! } : {}),
      ...(kind === 'notion' && rest.includes('--token-stdin') ? { token: await readStdin() } : {}),
    };
    // Con todo por flag no hay nada que preguntar: tampoco la confirmación final.
    const unattended =
      (kind === 'jira' && !!(jira.site && jira.project && jira.email && jira.workspace && jira.token)) ||
      (kind === 'notion' && !!(notion.workspace && notion.token));
    return runServerCredentials({
      home: homedir(),
      kind,
      name,
      ...(kind === 'jira' ? { jira } : {}),
      ...(kind === 'notion' ? { notion } : {}),
      ...(rest.includes('--yes') || unattended ? { yes: true } : {}),
      ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
      // Con todo por flag el token viene por stdin (no hay TTY) y no se pregunta nada.
      prompter: pickCredentialsPrompter({
        unattended,
        tokenStdin: rest.includes('--token-stdin'),
        isTTY: Boolean(process.stdin.isTTY),
        terminal: serverTerminalPrompter,
      }),
      docker: systemDocker,
      fetch,
      log,
      waitHealthy: async (dir) => {
        const env = readFileSync(`${dir}/.env`, 'utf8');
        const port = Number(/^SDLC_PORT=(\d+)$/m.exec(env)?.[1] ?? 3100);
        const h = await waitHealthy({
          fetch,
          port,
          now: () => new Date(),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          timeoutMs: 90_000,
        });
        return h?.ok === true;
      },
    });
  }
  if (command === 'server' && args[0] === 'integrations') {
    const rest = args.slice(1);
    const yes = rest.includes('--yes');
    return runServerIntegrations({
      home: homedir(),
      ...parseIntegrationsArgs(rest, flag),
      docker: systemDocker,
      prompter: process.stdin.isTTY
        ? serverTerminalPrompter()
        : {
            ask: async (q: string) => {
              throw new Error(`hace falta una terminal para: ${q}`);
            },
            secret: async () => '',
            confirm: async () => yes,
          },
      log,
    });
  }
  if (command === 'server' && args[0] === 'workspaces') {
    const parsed = parseWorkspacesArgs(args.slice(1));
    if (typeof parsed === 'string') {
      log(`✗ ${parsed}`);
      log(WORKSPACES_USAGE);
      return 1;
    }
    const { sub: _sub, name, root, ...mergeArgs } = parsed;
    // Con la terminal cerrada (SIGHUP) stdout/stderr dan EPIPE/EIO por evento (o síncronos, que atrapa el
    // comando): no deben cortar el proceso mientras el server está frenado. Quedan hasta que el proceso termina.
    process.stdout.on('error', () => {});
    process.stderr.on('error', () => {});
    return runServerWorkspacesMerge({
      home: homedir(),
      name,
      ...(root ? { root } : {}),
      ...mergeArgs,
      prompter: process.stdin.isTTY
        ? serverTerminalPrompter()
        : {
            ask: async (q: string) => {
              throw new Error(`hace falta una terminal para: ${q}`);
            },
            secret: async () => '',
            confirm: async () => false,
          },
      docker: systemDocker,
      fetch,
      log,
      onInterrupt: (handler) => {
        const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
        for (const s of signals) process.on(s, handler);
        return () => {
          for (const s of signals) process.off(s, handler);
        };
      },
    });
  }
  if (command === 'server' && args[0] === 'eval-token') {
    const rest = args.slice(1);
    // Una flag con valor sin valor (al final o seguida de otra flag) no se ignora en silencio.
    for (const f of ['--workspace', '--tenant', '--name', '--root']) {
      const v = flag(rest, f);
      if (rest.includes(f) && (v === undefined || v.startsWith('--'))) {
        log(`✗ Falta el valor de ${f}.`);
        log(EVAL_TOKEN_USAGE);
        return 1;
      }
    }
    return runServerEvalToken({
      home: homedir(),
      name: flag(rest, '--name') ?? 'sdlc',
      sub: rest[0] && !rest[0].startsWith('--') ? rest[0] : '',
      ...(flag(rest, '--workspace') ? { workspace: flag(rest, '--workspace')! } : {}),
      ...(flag(rest, '--tenant') ? { tenant: flag(rest, '--tenant')! } : {}),
      ...(flag(rest, '--id') && !flag(rest, '--id')!.startsWith('--') ? { id: flag(rest, '--id')! } : {}),
      idFlag: rest.includes('--id'),
      all: rest.includes('--all'),
      yes: rest.includes('--yes'),
      ...(process.stdin.isTTY ? { confirm: serverTerminalPrompter().confirm } : {}),
      ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
      docker: systemDocker,
      log,
    });
  }
  if (command === 'server' && args[0] === 'doctor') {
    const rest = args.slice(1);
    const timeout = flag(rest, '--timeout');
    if (timeout !== undefined && !(Number(timeout) > 0)) {
      log(`✗ --timeout espera segundos (un número mayor que 0), no "${timeout}".`);
      return 1;
    }
    const { exitCode } = await runServerDoctor({
      home: homedir(),
      name: flag(rest, '--name') ?? 'sdlc',
      ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
      ...(timeout !== undefined ? { timeoutMs: Number(timeout) * 1000 } : {}),
      docker: systemDocker,
      fetch,
      log,
    });
    return exitCode;
  }
  if (command === 'server' && (args[0] === 'upgrade' || args[0] === 'rollback')) {
    const rest = args.slice(1);
    const yes = rest.includes('--yes');
    const ops = {
      home: homedir(),
      name: flag(rest, '--name') ?? 'sdlc',
      ...(flag(rest, '--root') ? { root: flag(rest, '--root')! } : {}),
      prompter: process.stdin.isTTY
        ? serverTerminalPrompter()
        : {
            ask: async (q: string) => {
              throw new Error(`hace falta una terminal para: ${q}`);
            },
            secret: async () => '',
            confirm: async () => yes,
          },
      docker: systemDocker,
      fetch,
      log,
      ...(yes ? { yes: true } : {}),
    };
    if (args[0] === 'upgrade') {
      const version = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
      return runServerUpgrade({ ...ops, ...(version ? { version } : {}) });
    }
    return runServerRollback({ ...ops, restoreDb: flag(rest, '--restore-db') });
  }
  if (command === 'login') {
    await login({
      serverUrl: flag(args, '--server') ?? DEFAULT_SERVER,
      openBrowser,
      log,
    });
    return 0;
  }
  process.stderr.write(USAGE);
  return command === undefined || command === '--help' ? 0 : 1;
}

// exitCode y no process.exit(): en macOS stdout/stderr hacia un pipe son asíncronos y
// process.exit() corta la salida antes de que se escriba.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`sdlc: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
