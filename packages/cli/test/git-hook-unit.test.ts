import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_AGENTS,
  detectAgent,
  fileVerdictCache,
  lookupProc,
  type AgentSession,
  type ProcInfo,
  type VerdictCache,
} from '../src/gate/git-hook/agent.js';
import { headRefs } from '../src/gate/git-hook/main.js';
import { ServerRejectedError, ServerUnavailableError } from '../src/gate/server.js';
import { referenceTransactionHook, shQuote } from '../src/gate/git-hook/hook-script.js';
import {
  classifyOp,
  isReceiving,
  isSafeRef,
  parseTransaction,
  refsForServer,
} from '../src/gate/git-hook/refs.js';

// Historia #546 (RFC gate-valida-desde-git). Unidades: qué refs se saltea el hook, detección de agente, script sh.

const S = 'a'.repeat(40);
const T = 'b'.repeat(40);
const Z = '0'.repeat(40);
const line = (ref: string, o = S, n = T) => `${o} ${n} ${ref}\n`;

describe('refs: lista exacta de refs que el hook no manda', () => {
  it.each([
    'refs/remotes/origin/main',
    'refs/stash',
    'refs/notes/commits',
    'refs/bisect/bad',
    'refs/rewritten/abc',
    'refs/worktree/x',
    'refs/prefetch/origin/main',
    'refs/qa/686',
    'refs/pull/686/head',
    'ORIG_HEAD',
    'FETCH_HEAD',
    'AUTO_MERGE',
    'CHERRY_PICK_HEAD',
    'REBASE_HEAD',
    'MERGE_HEAD',
  ])('%s se saltea', (ref) => {
    expect(refsForServer(parseTransaction(line(ref)))).toEqual([]);
  });

  it('HEAD simbólico (git switch, symbolic-ref) se saltea; HEAD detached no, pero tampoco va al server', () => {
    const sym = parseTransaction(line('HEAD', S, 'ref:refs/heads/feat/x'));
    expect(isSafeRef(sym[0]!)).toBe(true);
    const detached = parseTransaction(line('HEAD'));
    expect(isSafeRef(detached[0]!)).toBe(false);
    expect(refsForServer(detached)).toEqual([]);
  });

  it.each([
    'refs/heads/main',
    'refs/tags/v1',
    // Las formas que se evaden filtrando por prefijo: van al server, que las niega (invalid_ref).
    'refs/HEADS/main',
    'refs/Heads/main',
    'refs/headſ/main',
    'refs/heads\u200c/main',
    'refs/Remotes/origin/main',
    'refs/remotes\u200b/x',
    'refs/stash/x',
    'refs/Stash',
    'refs/custom/thing',
    'FOO_HEAD',
    'HEAD ',
    'refs/heads/ma\u200cin',
  ])('%j se manda al server', (ref) => {
    expect(refsForServer(parseTransaction(line(ref))).map((l) => l.ref)).toEqual([ref]);
  });

  it('una línea que no se entiende no se saltea', () => {
    expect(refsForServer(parseTransaction('basura\n'))).toHaveLength(1);
  });

  it('parsea varias líneas y ref simbólica en el valor', () => {
    const t = parseTransaction(line('refs/heads/a') + line('refs/heads/b', Z, T));
    expect(t.map((l) => [l.old === Z, l.ref])).toEqual([
      [false, 'refs/heads/a'],
      [true, 'refs/heads/b'],
    ]);
  });

  it('clasifica la operación sin lanzar procesos', () => {
    const ctx = { receiving: false, rebasing: false, merging: false };
    const [commit, tag, created, other] = parseTransaction(
      line('refs/heads/a') +
        line('refs/tags/v1', Z, T) +
        line('refs/heads/b', Z, T) +
        line('refs/custom/x'),
    );
    expect(classifyOp(commit!, ctx)).toBe('commit');
    expect(classifyOp(tag!, ctx)).toBe('tag');
    expect(classifyOp(created!, ctx)).toBe('branch');
    expect(classifyOp(other!, ctx)).toBe('other');
    expect(classifyOp(commit!, { ...ctx, rebasing: true })).toBe('rebase');
    expect(classifyOp(commit!, { ...ctx, merging: true })).toBe('merge');
    expect(classifyOp(commit!, { ...ctx, receiving: true })).toBe('receive');
  });

  it('el lado que recibe un push se reconoce por GIT_DIR=. o la cuarentena', () => {
    expect(isReceiving({ GIT_DIR: '.' })).toBe(true);
    expect(isReceiving({ GIT_QUARANTINE_PATH: '/x' })).toBe(true);
    expect(isReceiving({ GIT_DIR: '/repo/.git/worktrees/w' })).toBe(false);
    expect(isReceiving({})).toBe(false);
  });
});

describe('detección de la sesión de agente', () => {
  // sh(100) -> git(90) -> bash(80) -> claude(70) -> zsh(60) -> terminal(50) -> launchd(1)
  const table = new Map<number, ProcInfo>([
    [100, { ppid: 90, comm: 'sh', started: 't100' }],
    [90, { ppid: 80, comm: '/usr/bin/git', started: 't90' }],
    [80, { ppid: 70, comm: '/bin/bash', started: 't80' }],
    [70, { ppid: 60, comm: '/Users/ana/.local/bin/Claude', started: 't70' }],
    [60, { ppid: 50, comm: '-zsh', started: 't60' }],
    [50, { ppid: 1, comm: 'Terminal', started: 't50' }],
  ]);
  const lookup = (pid: number) => table.get(pid);
  const base = { env: {}, pid: 100, agents: DEFAULT_AGENTS, lookup };

  it('SDLC_AGENT definida: agente por env, sin recorrer procesos', () => {
    let calls = 0;
    const s = detectAgent({
      ...base,
      env: { SDLC_AGENT: 'claude-code' },
      lookup: (p) => (calls++, table.get(p)),
    });
    expect(s).toEqual({ agent: 'claude-code', source: 'env' });
    expect(calls).toBe(0);
  });

  it('SDLC_AGENT vacía no cuenta', () => {
    expect(detectAgent({ ...base, env: { SDLC_AGENT: '  ' }, agents: [] })).toBeUndefined();
  });

  it('un ancestro de la lista (sin importar mayúsculas ni la ruta) es un agente', () => {
    expect(detectAgent(base)).toEqual({ agent: 'claude', source: 'ancestry' });
  });

  it('sin ancestro agente es una persona', () => {
    expect(detectAgent({ ...base, agents: ['opencode', 'codex'] })).toBeUndefined();
  });

  it('el tope es de 32 niveles', () => {
    const deep = new Map<number, ProcInfo>();
    for (let i = 0; i < 40; i++)
      deep.set(100 + i, { ppid: 101 + i, comm: i === 35 ? 'claude' : 'x', started: 's' });
    expect(detectAgent({ ...base, lookup: (p) => deep.get(p) })).toBeUndefined();
    deep.set(120, { ppid: 121, comm: 'claude', started: 's' });
    expect(detectAgent({ ...base, lookup: (p) => deep.get(p) })).toEqual({
      agent: 'claude',
      source: 'ancestry',
    });
  });

  it('un proceso que no se puede leer deja la sesión como persona', () => {
    expect(detectAgent({ ...base, lookup: () => undefined })).toBeUndefined();
  });

  it('la lista de agentes es configurable', () => {
    expect(detectAgent({ ...base, agents: ['terminal'] })).toEqual({
      agent: 'terminal',
      source: 'ancestry',
    });
  });

  describe('caché del veredicto del ancestro que lanzó a git', () => {
    function memCache() {
      const m = new Map<string, AgentSession | null>();
      const sets: string[] = [];
      const cache: VerdictCache = {
        get: (pid, started) => m.get(`${pid}:${started}`),
        set: (pid, started, v) => {
          sets.push(`${pid}:${started}`);
          m.set(`${pid}:${started}`, v);
        },
      };
      return { cache, sets };
    }

    it('la primera vez recorre y guarda; la segunda no sube más allá del ancestro cacheado', () => {
      const { cache, sets } = memCache();
      expect(detectAgent({ ...base, cache })).toEqual({ agent: 'claude', source: 'ancestry' });
      expect(sets).toEqual(['80:t80']);
      const seen: number[] = [];
      expect(detectAgent({ ...base, cache, lookup: (p) => (seen.push(p), table.get(p)) })).toEqual({
        agent: 'claude',
        source: 'ancestry',
      });
      expect(seen).toEqual([100, 90, 80]);
    });

    it('un pid reusado (otra hora de inicio) no hereda el veredicto', () => {
      const { cache } = memCache();
      cache.set(80, 'otra-hora', null);
      expect(detectAgent({ ...base, cache })).toEqual({ agent: 'claude', source: 'ancestry' });
    });

    it('el veredicto de persona también se guarda', () => {
      const { cache, sets } = memCache();
      expect(detectAgent({ ...base, agents: ['opencode'], cache })).toBeUndefined();
      expect(sets).toEqual(['80:t80']);
      expect(
        detectAgent({
          ...base,
          agents: ['opencode'],
          cache,
          lookup: (p) => (p > 80 ? table.get(p) : undefined),
        }),
      ).toBeUndefined();
    });

    it('en archivo: guarda, lee y descarta por otra hora de inicio', () => {
      const dir = mkdtempSync(join(tmpdir(), 'sdlc-agent-cache-'));
      try {
        const c = fileVerdictCache(dir)!;
        c.set(80, 'a', { agent: 'claude', source: 'ancestry' });
        c.set(81, 'b', null);
        expect(c.get(80, 'a')).toEqual({ agent: 'claude', source: 'ancestry' });
        expect(c.get(81, 'b')).toBeNull();
        expect(c.get(80, 'otra')).toBeUndefined();
        // Otra lista de agentes: el veredicto de antes no vale.
        expect(fileVerdictCache(dir, ['claude'])!.get(80, 'a')).toBeUndefined();
        expect(c.get(99, 'a')).toBeUndefined();
        writeFileSync(join(dir, 'sdlc-agent.json'), 'no es json');
        expect(c.get(80, 'a')).toBeUndefined();
        expect(fileVerdictCache(join(dir, 'no-existe'))).toBeUndefined();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('lookupProc lee un proceso real (este mismo): ppid y hora de inicio', () => {
    const me = lookupProc(process.pid);
    expect(me?.ppid).toBe(process.ppid);
    expect(me?.started).toBeTruthy();
    expect(lookupProc(2 ** 22 + 12345)).toBeUndefined();
  });

  it('con ps real: un ancestro de la lista se encuentra subiendo desde este proceso', () => {
    const me = lookupProc(process.pid)!;
    const parent = lookupProc(me.ppid);
    const name = parent!.comm.split('/').pop()!.toLowerCase();
    expect(
      detectAgent({ env: {}, pid: process.pid, agents: [name], lookup: lookupProc })?.source,
    ).toBe('ancestry');
  });
});

describe('errores del cliente HTTP', () => {
  it('el 400 tipado es un "server no disponible" para el hook del harness (mensaje correcto, no error interno)', () => {
    expect(new ServerRejectedError('x')).toBeInstanceOf(ServerUnavailableError);
  });
});

describe('script del hook', () => {
  it('es sh válido en todas las variantes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sdlc-hook-sh-'));
    try {
      for (const [i, opts] of [
        {},
        { cli: '/opt/sdlc bin/sdlc' },
        { entry: "/opt/it's/gate-hook.mjs" },
        { previousHooksDir: '.husky' },
        { previousHooksDir: '/x y', entry: '/a/gate-hook.mjs', agents: ['claude'] },
        { agents: [] },
      ].entries()) {
        const f = join(dir, `h${i}`);
        writeFileSync(f, referenceTransactionHook(opts));
        execFileSync('sh', ['-n', f]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rechaza nombres de agente que se podrían colar en el sh', () => {
    expect(() => referenceTransactionHook({ agents: ['claude; rm -rf /'] })).toThrow(
      /agente inválido/,
    );
    expect(() => referenceTransactionHook({ agents: ['Claude'] })).toThrow(/agente inválido/);
  });

  it('entrecomilla rutas con comillas simples', () => {
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
    expect(referenceTransactionHook({ entry: "/o'k/x.mjs" })).toContain(
      `'node' '/o'\\''k/x.mjs' --stdin`,
    );
  });

  it('sin entry corre `sdlc gate ref-check --stdin` y sale 1 cuando el CLI niega', () => {
    const text = referenceTransactionHook();
    expect(text).toContain("'sdlc' gate ref-check --stdin");
    expect(text).toMatch(/3\) exit 1/);
    expect(
      readFileSync(new URL('../src/gate/git-hook/ref-check.ts', import.meta.url), 'utf8'),
    ).toContain('EXIT_DENY = 3');
  });
});

describe('refsForServer con HEAD: lo que no se sabe falla hacia juzgar', () => {
  const qa = parseTransaction(line('refs/qa/x'));
  it('HEAD en refs/qa/x: se juzga; HEAD en otra ref o detached: se saltea', () => {
    expect(refsForServer(qa, () => new Set(['refs/qa/x']))).toHaveLength(1);
    expect(refsForServer(qa, () => new Set(['refs/heads/main']))).toEqual([]);
    expect(refsForServer(qa, () => new Set())).toEqual([]);
  });
  it('HEAD desconocido (undefined): toda línea salteada se juzga', () => {
    expect(refsForServer(qa, () => undefined)).toHaveLength(1);
    expect(refsForServer(parseTransaction(line('refs/remotes/origin/x')), () => undefined)).toHaveLength(1);
  });
  it('una línea que no mueve la ref no se juzga ni con HEAD desconocido, y ORIG_HEAD sigue siendo seguro', () => {
    expect(refsForServer(parseTransaction(line('refs/qa/x', S, S)), () => undefined)).toEqual([]);
    expect(refsForServer(parseTransaction(line('ORIG_HEAD')), () => undefined)).toEqual([]);
  });
  it('sin ninguna línea salteada no se lee HEAD', () => {
    let calls = 0;
    refsForServer(parseTransaction(line('refs/heads/main')), () => (calls++, undefined));
    expect(calls).toBe(0);
  });
});

describe('headRefs', () => {
  const mk = (head: string) => {
    const d = mkdtempSync(join(tmpdir(), 'sdlc-headrefs-'));
    mkdirSync(join(d, '.git', 'refs'), { recursive: true });
    writeFileSync(join(d, '.git', 'HEAD'), head);
    return d;
  };
  it('rama, detached, reftable (.invalid), ilegible y cwd que no es un repo', () => {
    const dirs = [
      mk('ref: refs/qa/x\n'),
      mk('0123456789012345678901234567890123456789\n'),
      mk('ref: refs/heads/.invalid\n'),
    ];
    try {
      expect([...(headRefs(dirs[0]!) ?? [])]).toEqual(['refs/qa/x']);
      expect(headRefs(dirs[1]!)).toEqual(new Set());
      expect(headRefs(dirs[2]!)).toBeUndefined();
      rmSync(join(dirs[0]!, '.git', 'HEAD'));
      expect(headRefs(dirs[0]!)).toBeUndefined();
      expect(headRefs(tmpdir())).toBeUndefined();
    } finally {
      for (const d of dirs) rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('headRefs: sólo un sha válido es detached; lo que no se entiende es desconocido', () => {
  const sha40 = 'a'.repeat(40);
  const sha64 = 'b'.repeat(64);
  const mk = (head: string | { link: string }, extra: Record<string, string> = {}) => {
    const d = mkdtempSync(join(tmpdir(), 'sdlc-headrefs2-'));
    mkdirSync(join(d, '.git', 'refs', 'heads'), { recursive: true });
    if (typeof head === 'string') writeFileSync(join(d, '.git', 'HEAD'), head);
    else symlinkSync(head.link, join(d, '.git', 'HEAD'));
    for (const [k, v] of Object.entries(extra)) writeFileSync(join(d, '.git', k), v);
    return d;
  };
  const known = (head: string | { link: string }, extra?: Record<string, string>) => {
    const d = mk(head, extra);
    try {
      const r = headRefs(d);
      return r === undefined ? undefined : [...r];
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  };

  it('symlink HEAD -> refs/qa/x (core.preferSymlinkRefs) vale como `ref: refs/qa/x`', () => {
    expect(known({ link: 'refs/qa/x' })).toEqual(['refs/qa/x']);
    expect(known({ link: 'refs/heads/main' })).toEqual(['refs/heads/main']);
  });
  it('symlink con un destino que no es refs/… o roto a otro lado: desconocido', () => {
    expect(known({ link: '/etc/passwd' })).toBeUndefined();
    expect(known({ link: '../HEAD2' })).toBeUndefined();
  });
  it('sha de 40 o de 64 hex: detached (vacío); 39 hex, mayúsculas o basura: desconocido', () => {
    expect(known(`${sha40}\n`)).toEqual([]);
    expect(known(`${sha64}\n`)).toEqual([]);
    expect(known('a'.repeat(39))).toBeUndefined();
    expect(known(`${'A'.repeat(40)}\n`)).toBeUndefined();
    expect(known('')).toBeUndefined();
    expect(known('basura\n')).toBeUndefined();
    expect(known('ref: \n')).toBeUndefined();
    expect(known('ref: HEAD\n')).toBeUndefined();
  });
  it('cadena: symref suelta hasta la ref final; hacia un sha termina; ilegible o demasiado larga: desconocido', () => {
    expect(known('ref: refs/heads/a\n', { 'refs/heads/a': 'ref: refs/qa/x\n' })).toEqual(['refs/heads/a', 'refs/qa/x']);
    expect(known('ref: refs/heads/a\n', { 'refs/heads/a': `${sha40}\n` })).toEqual(['refs/heads/a']);
    expect(known('ref: refs/heads/sin-nacer\n')).toEqual(['refs/heads/sin-nacer']);
    expect(known('ref: refs/heads/a\n', { 'refs/heads/a': 'basura\n' })).toBeUndefined();
    const loop = { 'refs/heads/a': 'ref: refs/heads/b\n', 'refs/heads/b': 'ref: refs/heads/a\n' };
    expect(known('ref: refs/heads/a\n', loop)).toBeUndefined();
  });
});
