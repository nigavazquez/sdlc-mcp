var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};

// src/gate/config.ts
import { readFileSync } from "node:fs";
import { join } from "node:path";
function readConfig(projectDir) {
  const raw = JSON.parse(
    readFileSync(join(projectDir, CONFIG_PATH), "utf8")
  );
  if (raw.version !== 1) throw new Error(`${CONFIG_PATH}: version desconocida`);
  for (const k of ["server_url", "workspace", "default_branch"]) {
    if (typeof raw[k] !== "string" || !raw[k]) throw new Error(`${CONFIG_PATH}: falta ${k}`);
  }
  const exclude = raw.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((e) => typeof e !== "string")) {
    throw new Error(`${CONFIG_PATH}: exclude tiene que ser una lista de globs`);
  }
  const protectedBranches = raw.protected_branches;
  if (protectedBranches !== void 0 && (!Array.isArray(protectedBranches) || protectedBranches.some((b) => typeof b !== "string"))) {
    throw new Error(`${CONFIG_PATH}: protected_branches tiene que ser una lista de ramas`);
  }
  if (raw.mcp_name !== void 0 && (typeof raw.mcp_name !== "string" || !MCP_NAME_PATTERN.test(raw.mcp_name))) {
    throw new Error(`${CONFIG_PATH}: mcp_name tiene que ser un nombre de server MCP (letras, n\xFAmeros, - o _)`);
  }
  return { ...raw, exclude };
}
var MCP_NAME_PATTERN, CONFIG_PATH, DEFAULT_EXCLUDE, PROTECTED;
var init_config = __esm({
  "src/gate/config.ts"() {
    "use strict";
    MCP_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;
    CONFIG_PATH = ".claude/sdlc/config.json";
    DEFAULT_EXCLUDE = [
      "CLAUDE.md",
      "AGENTS.md",
      "docs/**/*.md",
      ".claude/skills/**",
      ".claude/commands/**",
      ".claude/agents/**"
    ];
    PROTECTED = [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/sdlc-gate.mjs",
      ".claude/sdlc/**",
      ".mcp.json"
    ];
  }
});

// src/gate/git.ts
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
function gitTree(dir) {
  let out;
  try {
    out = git(dir, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
  } catch (err) {
    if (err.status === 128) return void 0;
    throw err;
  }
  const [top, common] = out.trim().split("\n");
  if (!top || !common) throw new Error("git rev-parse devolvi\xF3 una salida inesperada");
  const commonDir = realpathSync(isAbsolute(common) ? common : resolve(dir, common));
  return {
    top: realpathSync(top),
    commonDir,
    mainRoot: dirname(commonDir),
    branch: currentBranch(dir)
  };
}
function currentBranch(dir) {
  try {
    return git(dir, ["symbolic-ref", "--short", "-q", "HEAD"]).trim() || "HEAD";
  } catch (err) {
    if (err.status === 1) return "HEAD";
    throw err;
  }
}
function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}
function nearestExistingDir(path) {
  let p = path;
  while (!existsSync(p)) {
    const parent = dirname(p);
    if (parent === p) return p;
    p = parent;
  }
  return statSync(p).isDirectory() ? p : dirname(p);
}
var init_git = __esm({
  "src/gate/git.ts"() {
    "use strict";
  }
});

// src/gate/command-dir.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { realpathSync as realpathSync2, statSync as statSync2 } from "node:fs";
function gitDashCDir(raw) {
  const command = raw.trim();
  const m = HEAD.exec(command);
  if (!m) return void 0;
  const abs = m[1] ?? "";
  if (!ABS.test(abs) || !validArgs(m[3] ?? "", m[2] === "push")) return void 0;
  const parts = abs.split("/").slice(1);
  if (parts.some((c) => c === "" || c === "." || c === ".." || c.startsWith(".git"))) return void 0;
  try {
    const real = realpathSync2.native(abs);
    if (!statSync2(real).isDirectory()) return void 0;
    if (real.split("/").some((c) => c.startsWith(".git")) || insideGitDir(real)) return void 0;
    return real;
  } catch {
    return void 0;
  }
}
function insideGitDir(dir) {
  try {
    const out = execFileSync2("git", ["rev-parse", "--is-inside-git-dir"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    });
    return out.trim() !== "false";
  } catch (err) {
    return err.status !== 128;
  }
}
function validArgs(rest, push) {
  let s = rest;
  while (s.length > 0) {
    if (s[0] !== " ") return false;
    s = s.slice(1);
    if (push && /^-m|^--message/.test(s)) return false;
    if (s.startsWith(HEREDOC_OPEN)) return heredocEnd(s.slice(HEREDOC_OPEN.length));
    const m = /^(-m|--message) /.exec(s);
    if (m) {
      const len = quotedLength(s.slice(m[0].length));
      if (len !== void 0) {
        s = s.slice(m[0].length + len);
        continue;
      }
    }
    const w = /^[^ ]+/.exec(s);
    if (!w || !WORD.test(w[0])) return false;
    if (push && /^[/.~]|:|\.git/.test(w[0])) return false;
    s = s.slice(w[0].length);
  }
  return true;
}
function quotedLength(s) {
  const q = s[0];
  if (q !== "'" && q !== '"') return void 0;
  const end = s.indexOf(q, 1);
  if (end < 0) return void 0;
  if (q === '"' && /[$`\\]/.test(s.slice(1, end))) return void 0;
  const next = s[end + 1];
  if (next !== void 0 && next !== " ") return void 0;
  return end + 1;
}
function heredocEnd(afterOpen) {
  const lines = afterOpen.split("\n");
  const first = lines.indexOf("EOF");
  if (first < 0 || first !== lines.length - 2 || lines[first + 1] !== ')"') return false;
  return lines.slice(0, first).every((l) => !/[()`$\\"]/.test(l));
}
function sameRepo(a, b) {
  try {
    const x = statSync2(a, { bigint: true });
    const y = statSync2(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
var ABS, WORD, HEAD, HEREDOC_OPEN;
var init_command_dir = __esm({
  "src/gate/command-dir.ts"() {
    "use strict";
    ABS = /^\/[A-Za-z0-9._/@+,=-]+$/;
    WORD = /^[A-Za-z0-9._/@+,=:-]+$/;
    HEAD = /^git -C (\S+) (commit|push)((?: [\s\S]*)?)$/;
    HEREDOC_OPEN = `-m "$(cat <<'EOF'
`;
  }
});

// src/gate/glob.ts
function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      re += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") {
      re += "[^/]*";
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`);
}
function matchesAny(relPath, globs) {
  return globs.some((g) => globToRegExp(g).test(relPath));
}
var init_glob = __esm({
  "src/gate/glob.ts"() {
    "use strict";
  }
});

// src/gate/decide.ts
import { realpathSync as realpathSync3 } from "node:fs";
import { isAbsolute as isAbsolute2, join as join2, relative, resolve as resolve2, sep } from "node:path";
function decidePre(event2, projectDir, config) {
  const tool = event2.tool_name;
  const input = event2.tool_input ?? {};
  const cwd = typeof event2.cwd === "string" && event2.cwd ? event2.cwd : projectDir;
  const project = gitTree(projectDir);
  if (!project) throw new Error(`el proyecto ${projectDir} no es un repo git`);
  if (tool === "Bash") return decideBash(String(input.command ?? ""), cwd, project, config);
  if (typeof tool === "string" && EDIT_TOOLS.has(tool)) {
    const raw = input.file_path ?? input.notebook_path;
    if (typeof raw !== "string" || !raw) throw new Error(`${tool} sin ruta destino`);
    return decideEdit(raw, cwd, project, config);
  }
  return deny(
    `la herramienta ${String(tool)} no est\xE1 prevista por el gate`,
    "revis\xE1 los hooks con `sdlc doctor`"
  );
}
function decideBash(command, cwd, project, config) {
  if (PROTECTED_IN_COMMANDS.some((p) => command.includes(p))) {
    return deny(
      "el comando toca archivos protegidos del SDLC",
      "esos archivos s\xF3lo los cambia `sdlc init`; pedile a la persona que lo corra"
    );
  }
  if (BYPASS_COMMAND.test(command)) {
    return deny(
      "`sdlc bypass` no se puede correr desde el agente",
      "si hace falta un bypass, pedile a la persona que lo corra en su terminal"
    );
  }
  if (!COMMIT_OR_PUSH.test(command)) return { decision: "allow" };
  const dashC = gitDashCDir(command);
  const tree = gitTree(nearestExistingDir(dashC ?? cwd));
  const same = tree && (dashC ? sameRepo(tree.commonDir, project.commonDir) : tree.commonDir === project.commonDir);
  if (!tree || !same) return { decision: "allow" };
  return location(tree, config, { action: "commit" });
}
function decideEdit(raw, cwd, project, config) {
  const abs = canonical(isAbsolute2(raw) ? raw : resolve2(cwd, raw));
  const tree = gitTree(nearestExistingDir(abs));
  const rels = [tree ? relative(tree.top, abs) : void 0, relative(project.top, abs)];
  if (rels.some((r) => r !== void 0 && inside(r) && matchesAny(toPosix(r), PROTECTED))) {
    return deny(
      "ese archivo est\xE1 protegido",
      "los archivos del SDLC (.claude/settings*, hooks, .claude/sdlc, .mcp.json) s\xF3lo los cambia `sdlc init`"
    );
  }
  if (!tree || tree.commonDir !== project.commonDir) return { decision: "allow" };
  const rel = toPosix(relative(tree.top, abs));
  if (matchesAny(rel, [...DEFAULT_EXCLUDE, ...config.exclude])) return { decision: "allow" };
  return location(tree, config, { action: "edit", path: rel });
}
function location(tree, config, what) {
  const needs = () => ({
    decision: "needs_lease",
    action: what.action,
    root: tree.top,
    branch: tree.branch,
    ...what.path ? { path: what.path } : {}
  });
  if (tree.top === tree.mainRoot) {
    const isDefault = tree.branch === config.default_branch;
    const isProtected = !isDefault && (config.protected_branches ?? []).includes(tree.branch);
    if (isDefault || isProtected || tree.branch === "HEAD") {
      const what2 = tree.branch === "HEAD" ? "un HEAD detached" : isProtected ? `la branch protegida (${tree.branch})` : `la branch default (${config.default_branch})`;
      return deny(
        `no se trabaja sobre ${what2} del checkout principal`,
        "cre\xE1 una branch (`git switch -c feat/\u2026`) o un worktree en .claude/worktrees/"
      );
    }
    return needs();
  }
  const worktrees = join2(tree.mainRoot, ".claude", "worktrees") + sep;
  if (tree.top.startsWith(worktrees)) return needs();
  return deny(
    `el worktree ${tree.top} est\xE1 fuera de .claude/worktrees/`,
    `cre\xE1 el worktree en ${worktrees}`
  );
}
function deny(reason, next) {
  return { decision: "deny", reason, next };
}
function canonical(abs) {
  const dir = nearestExistingDir(abs);
  return join2(realpathSync3(dir), relative(dir, abs));
}
function inside(rel) {
  return rel !== "" && !rel.startsWith("..") && !isAbsolute2(rel);
}
function toPosix(p) {
  return p.split(sep).join("/");
}
var EDIT_TOOLS, PROTECTED_IN_COMMANDS, BYPASS_COMMAND, COMMIT_OR_PUSH;
var init_decide = __esm({
  "src/gate/decide.ts"() {
    "use strict";
    init_config();
    init_git();
    init_command_dir();
    init_glob();
    EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    PROTECTED_IN_COMMANDS = [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/sdlc-gate.mjs",
      ".claude/sdlc",
      ".mcp.json"
    ];
    BYPASS_COMMAND = /\b(?:sdlc|cli\.mjs)\b[^;&|\n]*\bbypass\b/;
    COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;
  }
});

// src/gate/branch-key.ts
function ticketKeyOf(branchName) {
  return LEADING_KEY.exec(branchName)?.[1];
}
function branchHasTicketKey(branch, branchName) {
  const key = ticketKeyOf(branchName);
  if (!key) return true;
  if (branch.length < key.length || branch.slice(0, key.length).toLowerCase() !== key.toLowerCase())
    return false;
  return !/[A-Za-z0-9]/.test(branch.charAt(key.length));
}
function branchKeyWarning(branch, branchName) {
  if (!branchName || branchHasTicketKey(branch, branchName)) return void 0;
  return `sdlc: la rama ${branch} no empieza con la clave del ticket (${ticketKeyOf(branchName)}). La rama sugerida es ${branchName}: renombrala con \`git branch -m ${branchName}\`. No bloquea el trabajo.`;
}
var LEADING_KEY;
var init_branch_key = __esm({
  "src/gate/branch-key.ts"() {
    "use strict";
    LEADING_KEY = /^([A-Za-z][A-Za-z0-9_]*-\d+)(?![0-9])/;
  }
});

// src/credentials.ts
import {
  chmodSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync as readFileSync2,
  renameSync,
  statSync as statSync3,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import { join as join3 } from "node:path";
function credentialsDir(env = process.env) {
  return join3(env.XDG_CONFIG_HOME || join3(homedir(), ".config"), "sdlc");
}
function credentialsPath(env = process.env) {
  return join3(credentialsDir(env), "credentials.json");
}
function serverKey(serverUrl) {
  return serverUrl.replace(/\/+$/, "");
}
function readCredentials(env = process.env) {
  let raw;
  try {
    raw = readFileSync2(credentialsPath(env), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { version: 1, servers: {} };
    throw err;
  }
  const parsed = JSON.parse(raw);
  if (parsed.version !== 1 || typeof parsed.servers !== "object" || parsed.servers === null) {
    throw new Error(`formato desconocido en ${credentialsPath(env)}`);
  }
  return parsed;
}
function writeServerCredential(serverUrl, cred, env = process.env) {
  const dir = credentialsDir(env);
  mkdirSync(dir, { recursive: true, mode: 448 });
  chmodSync(dir, 448);
  let current;
  try {
    current = readCredentials(env);
  } catch {
    current = { version: 1, servers: {} };
  }
  current.servers[serverKey(serverUrl)] = cred;
  const path = credentialsPath(env);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(current, null, 2)}
`, { mode: 384 });
  chmodSync(tmp, 384);
  renameSync(tmp, path);
}
async function withCredentialsLock(env, fn) {
  mkdirSync(credentialsDir(env), { recursive: true, mode: 448 });
  const lock = `${credentialsPath(env)}.lock`;
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (; ; ) {
    try {
      closeSync(openSync(lock, "wx", 384));
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (isStale(lock)) {
        unlinkSync(lock);
        continue;
      }
      if (Date.now() > deadline) throw new Error(`no se pudo tomar el lock ${lock}`);
      await new Promise((r) => setTimeout(r, LOCK_RETRY_MS));
    }
  }
  try {
    return await fn();
  } finally {
    unlinkSync(lock);
  }
}
function isStale(lock) {
  try {
    return Date.now() - statSync3(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}
var LOCK_RETRY_MS, LOCK_TIMEOUT_MS, LOCK_STALE_MS;
var init_credentials = __esm({
  "src/credentials.ts"() {
    "use strict";
    LOCK_RETRY_MS = 50;
    LOCK_TIMEOUT_MS = 1e4;
    LOCK_STALE_MS = 3e4;
  }
});

// src/token.ts
async function getAccessToken(serverUrl, opts = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? /* @__PURE__ */ new Date();
  const current = loadCredential(serverUrl, env);
  if (isFresh(current, now)) return current.access_token;
  return withCredentialsLock(env, async () => {
    const latest = loadCredential(serverUrl, env);
    if (isFresh(latest, now)) return latest.access_token;
    const res = await fetch(latest.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: latest.refresh_token,
        client_id: latest.client_id
      }).toString()
    });
    if (!res.ok) throw new LoginRequiredError(serverUrl, "la sesi\xF3n con el server sdlc venci\xF3");
    const tokens = await res.json();
    const renewed = credentialFromTokens(latest.client_id, latest.token_endpoint, tokens, now);
    writeServerCredential(serverUrl, renewed, env);
    return renewed.access_token;
  });
}
function credentialFromTokens(clientId, tokenEndpoint, tokens, now) {
  return {
    client_id: clientId,
    token_endpoint: tokenEndpoint,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    expires_at: new Date(now.getTime() + tokens.expires_in * 1e3).toISOString()
  };
}
function loadCredential(serverUrl, env) {
  let cred;
  try {
    cred = readCredentials(env).servers[serverKey(serverUrl)];
  } catch {
    throw new LoginRequiredError(serverUrl, "el archivo de credenciales no se puede leer");
  }
  if (!cred) throw new LoginRequiredError(serverUrl, `no hay sesi\xF3n con ${serverKey(serverUrl)}`);
  return cred;
}
function isFresh(cred, now) {
  return Date.parse(cred.expires_at) - EXPIRY_SKEW_MS > now.getTime();
}
var EXPIRY_SKEW_MS, LoginRequiredError;
var init_token = __esm({
  "src/token.ts"() {
    "use strict";
    init_credentials();
    EXPIRY_SKEW_MS = 6e4;
    LoginRequiredError = class extends Error {
      constructor(serverUrl, detail) {
        super(`${detail}. Corr\xE9 \`sdlc login --server ${serverKey(serverUrl)}\``);
        this.name = "LoginRequiredError";
      }
    };
  }
});

// src/gate/server.ts
function httpGateServer(serverUrl, timeoutMs = GATE_TIMEOUT_MS) {
  const base = serverUrl.replace(/\/+$/, "");
  async function post(path, body) {
    const signal = AbortSignal.timeout(timeoutMs);
    const token = await withTimeout(getAccessToken(serverUrl), timeoutMs);
    let res;
    try {
      res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal
      });
    } catch (err) {
      throw new ServerUnavailableError(`sin respuesta de ${base} (${err.name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(serverUrl, "el server rechaz\xF3 el token");
    const json = await res.json().catch(() => void 0);
    if (!res.ok || !json?.ok) {
      throw new ServerUnavailableError(
        `el server respondi\xF3 ${res.status}: ${json?.error ?? "sin detalle"}`
      );
    }
    return json.data;
  }
  return {
    check: (req) => post("/gate/v1/check", req),
    events: async (req) => {
      await post("/gate/v1/events", req);
    }
  };
}
async function withTimeout(p, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new ServerUnavailableError("el login con el server tard\xF3 demasiado")),
      ms
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
var GATE_TIMEOUT_MS, ServerUnavailableError;
var init_server = __esm({
  "src/gate/server.ts"() {
    "use strict";
    init_token();
    GATE_TIMEOUT_MS = 1500;
    ServerUnavailableError = class extends Error {
      constructor(detail) {
        super(detail);
        this.name = "ServerUnavailableError";
      }
    };
  }
});

// src/gate/session-files.ts
import { createHash } from "node:crypto";
import { mkdirSync as mkdirSync2, readFileSync as readFileSync3, renameSync as renameSync2, rmSync, writeFileSync as writeFileSync2 } from "node:fs";
import { dirname as dirname2, join as join4 } from "node:path";
function hashLease(leaseId) {
  return createHash("sha256").update(leaseId).digest("hex");
}
function readLease(root) {
  const raw = readJson(leasePath(root));
  if (raw === void 0) return void 0;
  const l = raw;
  if (typeof l.lease_id !== "string" || !l.lease_id || l.kind !== "story" && l.kind !== "bypass") {
    throw new Error("lease.json con un formato inesperado");
  }
  return l;
}
function writeLease(root, lease) {
  writeJsonAtomic(leasePath(root), { ...lease, tree: lease.tree ?? root });
}
function readCache(root) {
  try {
    const c = readJson(cachePath(root));
    return c && typeof c.lease_hash === "string" && typeof c.valid_until === "string" ? c : void 0;
  } catch {
    return void 0;
  }
}
function writeCache(root, cache) {
  writeJsonAtomic(cachePath(root), cache);
}
function clearSession(root) {
  rmSync(leasePath(root), { force: true });
  rmSync(cachePath(root), { force: true });
}
function readJson(path) {
  let text;
  try {
    text = readFileSync3(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return void 0;
    throw err;
  }
  return JSON.parse(text);
}
function writeJsonAtomic(path, value) {
  mkdirSync2(dirname2(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync2(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 384 });
  renameSync2(tmp, path);
}
var leasePath, cachePath;
var init_session_files = __esm({
  "src/gate/session-files.ts"() {
    "use strict";
    leasePath = (root) => join4(root, ".claude", "sdlc", "lease.json");
    cachePath = (root) => join4(root, ".claude", "sdlc", "cache.json");
  }
});

// src/gate/lease.ts
async function resolveLease(d, deps) {
  const now = (deps.now ?? (() => /* @__PURE__ */ new Date()))();
  const lease = readLease(d.root);
  if (!lease) {
    await record(deps, d, now, { kind: blockedKind(d), reason: "no_lease" });
    return deny2("no hay un lease para esta sesi\xF3n", "reclam\xE1 una historia con claim_story");
  }
  const hash = hashLease(lease.lease_id);
  if (d.action === "edit") {
    const cache = readCache(d.root);
    if (cache && cache.lease_hash === hash && Date.parse(cache.valid_until) > now.getTime()) {
      return { allow: true };
    }
  }
  let res;
  try {
    res = await deps.server.check({
      workspace: deps.config.workspace,
      lease_id: lease.lease_id,
      repo: deps.repo,
      branch: d.branch,
      worktree: d.root
    });
  } catch (err) {
    return offline(err);
  }
  if (!res.valid) {
    if (DEAD_LEASE.has(res.reason)) clearSession(d.root);
    await record(deps, d, now, {
      kind: blockedKind(d),
      reason: res.reason,
      lease_id: lease.lease_id
    });
    return deny2(`el lease no es v\xE1lido (${res.reason})`, res.next_step);
  }
  if (d.action === "edit") {
    const until = Math.min(now.getTime() + EDIT_CACHE_MS, Date.parse(res.valid_until));
    writeCache(d.root, { lease_hash: hash, valid_until: new Date(until).toISOString() });
    return { allow: true };
  }
  try {
    await deps.server.events({
      workspace: deps.config.workspace,
      repo: deps.repo,
      events: [event(d, now, { kind: "commit.allowed", lease_id: lease.lease_id })]
    });
  } catch (err) {
    const why = offline(err);
    return why.allow ? why : deny2(`no se pudo registrar el commit en el server (${why.reason})`, why.next);
  }
  return { allow: true };
}
function blockedKind(d) {
  return d.action === "commit" ? "commit.blocked" : "edit.blocked";
}
function event(d, now, e) {
  return {
    kind: e.kind,
    branch: d.branch,
    ...e.lease_id ? { lease_id: e.lease_id } : {},
    ...e.reason ? { reason: e.reason } : {},
    detail: { action: d.action, ...d.path ? { path: d.path } : {} },
    at: now.toISOString()
  };
}
async function record(deps, d, now, e) {
  try {
    await deps.server.events({
      workspace: deps.config.workspace,
      repo: deps.repo,
      events: [event(d, now, e)]
    });
  } catch {
  }
}
function offline(err) {
  if (err instanceof LoginRequiredError)
    return deny2("no hay sesi\xF3n con el server sdlc", err.message);
  if (err instanceof ServerUnavailableError) {
    return deny2(
      `server sdlc no disponible (${err.message})`,
      "si es urgente, us\xE1 `sdlc bypass` desde una terminal"
    );
  }
  throw err;
}
function deny2(reason, next) {
  return { allow: false, reason, next };
}
var EDIT_CACHE_MS, DEAD_LEASE;
var init_lease = __esm({
  "src/gate/lease.ts"() {
    "use strict";
    init_server();
    init_session_files();
    EDIT_CACHE_MS = 6e4;
    DEAD_LEASE = /* @__PURE__ */ new Set(["expired", "revoked", "story_inactive", "unknown"]);
  }
});

// src/gate/output.ts
function denyOutput(reason, nextStep) {
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: `Gate SDLC: ${reason}. Pr\xF3ximo paso: ${nextStep}. Ver 'Flujo SDLC' en CLAUDE.md.`
    }
  });
}
function warnOutput(event2, message) {
  return JSON.stringify({
    systemMessage: message,
    hookSpecificOutput: { hookEventName: event2, additionalContext: message }
  });
}
var init_output = __esm({
  "src/gate/output.ts"() {
    "use strict";
  }
});

// src/gate/claim-response.ts
function extractGateLease(toolResponse) {
  if (!Array.isArray(toolResponse)) return null;
  const block = toolResponse.find(
    (b) => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string"
  );
  if (!block) return null;
  let body;
  try {
    body = JSON.parse(block.text);
  } catch {
    return null;
  }
  if (!isRecord(body) || body.ok !== true || !isRecord(body.data)) return null;
  const lease = body.data.gate_lease;
  if (!isRecord(lease) || typeof lease.lease_id !== "string" || typeof lease.expires_at !== "string") {
    return null;
  }
  return { lease_id: lease.lease_id, expires_at: lease.expires_at };
}
function isRecord(v) {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function extractBranchName(toolResponse) {
  if (!extractGateLease(toolResponse)) return void 0;
  const block = toolResponse.find(
    (b) => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string"
  );
  try {
    const body = JSON.parse(String(block?.text));
    const name = body.data?.branch_name;
    return typeof name === "string" && name ? name : void 0;
  } catch {
    return void 0;
  }
}
var init_claim_response = __esm({
  "src/gate/claim-response.ts"() {
    "use strict";
  }
});

// src/gate/post.ts
function handlePost(event2, projectDir) {
  if (typeof event2.tool_name !== "string" || !/(?:^|__)claim_story$/.test(event2.tool_name))
    return void 0;
  const lease = extractGateLease(event2.tool_response);
  if (!lease) return void 0;
  const cwd = typeof event2.cwd === "string" && event2.cwd ? event2.cwd : projectDir;
  const tree = gitTree(nearestExistingDir(cwd));
  const project = gitTree(projectDir);
  if (!tree || !project || tree.commonDir !== project.commonDir) {
    throw new Error(
      "claim_story corri\xF3 fuera del repo del proyecto: no hay d\xF3nde guardar el lease"
    );
  }
  const input = event2.tool_input ?? {};
  const branchName = extractBranchName(event2.tool_response);
  clearSession(tree.top);
  writeLease(tree.top, {
    lease_id: lease.lease_id,
    kind: "story",
    ...typeof input.story_id === "string" ? { story_id: input.story_id } : {},
    ...branchName ? { branch_name: branchName } : {},
    expires_at: lease.expires_at,
    tree: tree.top,
    ...typeof event2.session_id === "string" && event2.session_id ? { session_id: event2.session_id } : {}
  });
  return tree.top;
}
function postWarning(root) {
  const tree = gitTree(root);
  const lease = readLease(root);
  return tree && lease ? branchKeyWarning(tree.branch, lease.branch_name) : void 0;
}
var init_post = __esm({
  "src/gate/post.ts"() {
    "use strict";
    init_branch_key();
    init_claim_response();
    init_git();
    init_session_files();
  }
});

// src/gate/remote.ts
import { execFileSync as execFileSync3 } from "node:child_process";
function repoId(mainRoot) {
  let url;
  try {
    url = execFileSync3("git", ["remote", "get-url", "origin"], {
      cwd: mainRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
  } catch {
    return `local:${mainRoot}`;
  }
  return normalizeRemote(url);
}
function normalizeRemote(url) {
  let u = url.trim();
  const scp = /^[^@/]+@([^:/]+):(.+)$/.exec(u);
  if (scp) u = `${scp[1]}/${scp[2]}`;
  else {
    u = u.replace(/^[a-z+]+:\/\//i, "");
    u = u.replace(/^[^@/]+@/, "");
  }
  u = u.replace(/\.git\/?$/, "").replace(/\/+$/, "");
  const slash = u.indexOf("/");
  const host = (slash === -1 ? u : u.slice(0, slash)).replace(/:\d+$/, "").toLowerCase();
  return slash === -1 ? host : `${host}${u.slice(slash)}`;
}
var init_remote = __esm({
  "src/gate/remote.ts"() {
    "use strict";
  }
});

// src/version.ts
var SDLC_VERSION;
var init_version = __esm({
  "src/version.ts"() {
    "use strict";
    SDLC_VERSION = true ? "0.1.3" : "dev";
  }
});

// src/catalog/store.ts
import { createHash as createHash2, randomBytes } from "node:crypto";
import {
  chmodSync as chmodSync2,
  mkdirSync as mkdirSync3,
  readFileSync as readFileSync4,
  renameSync as renameSync3,
  rmSync as rmSync2,
  statSync as statSync4,
  writeFileSync as writeFileSync3
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname3, join as join5 } from "node:path";
function sdlcHome(home = homedir2()) {
  return join5(home, ".@nigav-sdlc-mcp");
}
function catalogRoot(home = homedir2()) {
  return join5(sdlcHome(home), "catalog");
}
function digestHex(digest) {
  return typeof digest === "string" ? DIGEST_RE.exec(digest)?.[1] : void 0;
}
function digestDir(home, digest) {
  const hex = digestHex(digest);
  if (!hex) throw new Error(`digest inv\xE1lido: ${String(digest)}`);
  return join5(catalogRoot(home), hex);
}
function isSafeEntryPath(path) {
  if (typeof path !== "string") return false;
  const segments = path.split("/");
  return segments.length >= 2 && segments.every((s) => SEGMENT_RE.test(s) && s !== "..");
}
function parseManifest(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const m = value;
  if (m.schema !== MANIFEST_SCHEMA || !digestHex(m.digest) || typeof m.version !== "string")
    return void 0;
  if (!Array.isArray(m.entries)) return void 0;
  const paths = /* @__PURE__ */ new Set();
  for (const e of m.entries) {
    if (typeof e !== "object" || e === null) return void 0;
    const entry = e;
    if (typeof entry.kind !== "string" || typeof entry.id !== "string" || typeof entry.version !== "string" || typeof entry.summary !== "string" || typeof entry.sha256 !== "string" || !HEX_RE.test(entry.sha256) || !isSafeEntryPath(entry.path) || paths.has(entry.path))
      return void 0;
    paths.add(entry.path);
  }
  return m;
}
function sha256Hex(data) {
  return createHash2("sha256").update(data).digest("hex");
}
function readText(path) {
  try {
    return readFileSync4(path, "utf8");
  } catch {
    return void 0;
  }
}
function readJsonOrUndefined(path) {
  const text = readText(path);
  if (text === void 0) return void 0;
  try {
    return JSON.parse(text);
  } catch {
    return void 0;
  }
}
function readCurrent(home) {
  const text = readText(join5(catalogRoot(home), "current"))?.trim();
  return digestHex(text) ? text : void 0;
}
function readManifest(home, digest) {
  const m = parseManifest(readJsonOrUndefined(join5(digestDir(home, digest), "manifest.json")));
  return m && m.digest === digest ? m : void 0;
}
function readVerified(home, digest) {
  const v = readJsonOrUndefined(join5(digestDir(home, digest), ".verified"));
  if (typeof v !== "object" || v === null || v.schema !== VERIFIED_SCHEMA || v.digest !== digest || typeof v.verified_at !== "string" || !Array.isArray(v.files) || !v.files.every(
    (f) => typeof f === "object" && f !== null && isSafeEntryPath(f.path) && typeof f.sha256 === "string" && HEX_RE.test(f.sha256)
  ))
    return void 0;
  return v;
}
function verifyFiles(dir, manifest) {
  const ok = [];
  const failed = [];
  for (const e of manifest.entries) {
    let bytes;
    try {
      bytes = readFileSync4(join5(dir, e.path));
    } catch {
      failed.push(e.path);
      continue;
    }
    if (sha256Hex(bytes) === e.sha256) ok.push({ path: e.path, sha256: e.sha256 });
    else failed.push(e.path);
  }
  return { ok, failed };
}
function ensureCatalogRoot(home) {
  const root = catalogRoot(home);
  mkdirSync3(root, { recursive: true, mode: 448 });
  chmodSync2(sdlcHome(home), 448);
  chmodSync2(root, 448);
  return root;
}
function writeFileAtomic(path, content) {
  mkdirSync3(dirname3(path), { recursive: true, mode: 448 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync3(tmp, content, { mode: 384 });
    renameSync3(tmp, path);
  } catch (err) {
    rmSync2(tmp, { force: true });
    throw err;
  }
}
function writeCurrent(home, digest) {
  writeFileAtomic(join5(ensureCatalogRoot(home), "current"), `${digest}
`);
}
function writeVerified(home, digest, files, now) {
  const list = {
    schema: VERIFIED_SCHEMA,
    digest,
    verified_at: now.toISOString(),
    files
  };
  writeFileAtomic(join5(digestDir(home, digest), ".verified"), `${JSON.stringify(list)}
`);
  return list;
}
function reverify(home, manifest, now) {
  const v = verifyFiles(digestDir(home, manifest.digest), manifest);
  return { ...v, verified: writeVerified(home, manifest.digest, v.ok, now) };
}
function installCatalog(home, manifest, files, now) {
  const root = ensureCatalogRoot(home);
  const target = digestDir(home, manifest.digest);
  const hex = digestHex(manifest.digest);
  const nonce = `${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmp = join5(root, `.tmp-${hex}-${nonce}`);
  try {
    mkdirSync3(tmp, { mode: 448 });
    for (const e of manifest.entries) {
      const abs = join5(tmp, e.path);
      mkdirSync3(dirname3(abs), { recursive: true, mode: 448 });
      writeFileSync3(abs, files[e.path], { mode: 384 });
    }
    const local = { ...manifest, synced_at: now.toISOString() };
    writeFileSync3(join5(tmp, "manifest.json"), `${JSON.stringify(local, null, 2)}
`, {
      mode: 384
    });
    const verified = {
      schema: VERIFIED_SCHEMA,
      digest: manifest.digest,
      verified_at: now.toISOString(),
      files: manifest.entries.map((e) => ({ path: e.path, sha256: e.sha256 }))
    };
    writeFileSync3(join5(tmp, ".verified"), `${JSON.stringify(verified)}
`, { mode: 384 });
    chmodSync2(tmp, 448);
    const trash = join5(root, `.trash-${hex}-${nonce}`);
    let moved = false;
    try {
      renameSync3(target, trash);
      moved = true;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    try {
      renameSync3(tmp, target);
    } catch (err) {
      if (!readManifest(home, manifest.digest)) {
        if (moved) renameSync3(trash, target);
        throw err;
      }
    }
    if (moved) rmSync2(trash, { recursive: true, force: true });
  } finally {
    rmSync2(tmp, { recursive: true, force: true });
  }
}
function localCatalogClaim(home = homedir2()) {
  const digest = readCurrent(home);
  if (!digest || !readManifest(home, digest)) return void 0;
  const verified = readVerified(home, digest);
  if (!verified) return void 0;
  const dir = digestDir(home, digest);
  let since;
  try {
    since = statSync4(join5(dir, ".verified")).mtimeMs;
  } catch {
    return void 0;
  }
  const have = [];
  for (const f of verified.files) {
    try {
      if (statSync4(join5(dir, f.path)).mtimeMs <= since) have.push(f.sha256);
    } catch {
    }
  }
  return { digest, dir, have };
}
var MANIFEST_SCHEMA, VERIFIED_SCHEMA, DIGEST_RE, HEX_RE, SEGMENT_RE;
var init_store = __esm({
  "src/catalog/store.ts"() {
    "use strict";
    MANIFEST_SCHEMA = "sdlc.catalog-manifest/v1";
    VERIFIED_SCHEMA = "sdlc.catalog-verified/v1";
    DIGEST_RE = /^sha256:([0-9a-f]{64})$/;
    HEX_RE = /^[0-9a-f]{64}$/;
    SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
  }
});

// src/catalog/sync.ts
import { homedir as homedir3 } from "node:os";
async function syncCatalog(deps) {
  const home = deps.home ?? homedir3();
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const base = deps.serverUrl.replace(/\/+$/, "");
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  async function get(path) {
    let res;
    try {
      res = await doFetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      throw new CatalogSyncError(`sin respuesta de ${base} (${err.name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(base, "el server rechaz\xF3 el token");
    if (res.status === 404 && path !== "/catalog/current") {
      throw new CatalogSyncError("el cat\xE1logo del server cambi\xF3 durante el sync: volv\xE9 a correrlo");
    }
    if (!res.ok) {
      throw new CatalogSyncError(
        res.status === 404 ? `${base} no expone /catalog (server anterior a optimizer-tokens)` : `${base}${path} respondi\xF3 ${res.status}`
      );
    }
    try {
      return await res.json();
    } catch {
      throw new CatalogSyncError(`${base}${path} no devolvi\xF3 JSON`);
    }
  }
  const current = await get("/catalog/current");
  if (!digestHex(current?.digest)) {
    throw new CatalogSyncError("GET /catalog/current devolvi\xF3 un digest inv\xE1lido");
  }
  const digest = current.digest;
  const local = deps.force ? void 0 : readManifest(home, digest);
  if (local) {
    const v = reverify(home, local, now());
    if (readCurrent(home) !== digest) writeCurrent(home, digest);
    return {
      digest,
      version: local.version,
      downloaded: false,
      verified: v.ok.length,
      failed: v.failed
    };
  }
  const body = await get(`/catalog/${encodeURIComponent(digest)}`);
  const manifest = checkSnapshot(digest, body);
  installCatalog(home, manifest, body.files, now());
  writeCurrent(home, digest);
  return {
    digest,
    version: manifest.version,
    downloaded: true,
    verified: manifest.entries.length,
    failed: []
  };
}
function checkSnapshot(digest, body) {
  const manifest = parseManifest(body?.manifest);
  if (!manifest) throw new CatalogSyncError("el server devolvi\xF3 un manifest inv\xE1lido");
  if (manifest.digest !== digest) {
    throw new CatalogSyncError(`el server devolvi\xF3 el cat\xE1logo ${manifest.digest} y no ${digest}`);
  }
  const files = body.files;
  if (typeof files !== "object" || files === null) {
    throw new CatalogSyncError("el server no devolvi\xF3 los archivos del cat\xE1logo");
  }
  for (const e of manifest.entries) {
    const content = files[e.path];
    if (typeof content !== "string") throw new CatalogSyncError(`falta ${e.path} en la descarga`);
    if (sha256Hex(Buffer.from(content, "utf8")) !== e.sha256) {
      throw new CatalogSyncError(`${e.path} no coincide con el sha256 del manifest`);
    }
  }
  return manifest;
}
async function withTimeout2(p, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new CatalogSyncError("el login con el server tard\xF3 demasiado")),
      ms
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
var CatalogSyncError, DEFAULT_TIMEOUT_MS;
var init_sync = __esm({
  "src/catalog/sync.ts"() {
    "use strict";
    init_token();
    init_store();
    CatalogSyncError = class extends Error {
      constructor(detail) {
        super(detail);
        this.name = "CatalogSyncError";
      }
    };
    DEFAULT_TIMEOUT_MS = 15e3;
  }
});

// src/catalog/claim.ts
import { homedir as homedir4 } from "node:os";
async function sendCatalogClaim(deps) {
  const home = deps.home ?? homedir4();
  const claim = localCatalogClaim(home);
  if (!claim) return { sent: false, reason: "no_local_catalog" };
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS2;
  const base = deps.serverUrl.replace(/\/+$/, "");
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  const have = claim.have.slice(0, MAX_HAVE);
  let res;
  try {
    res = await (deps.fetch ?? fetch)(`${base}/catalog/claim`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        "content-type": "application/json"
      },
      body: JSON.stringify({ digest: claim.digest, have }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (err) {
    throw new CatalogSyncError(`sin respuesta de ${base} (${err.name})`);
  }
  if (res.status === 401) throw new LoginRequiredError(base, "el server rechaz\xF3 el token");
  if (res.status === 404) {
    throw new CatalogSyncError(`${base} no expone PUT /catalog/claim (server anterior a #131)`);
  }
  if (!res.ok) throw new CatalogSyncError(`PUT /catalog/claim respondi\xF3 ${res.status}`);
  let body;
  try {
    body = await res.json();
  } catch {
  }
  return {
    sent: true,
    digest: claim.digest,
    have: have.length,
    current: body?.data?.current !== false,
    ...typeof body?.data?.expires_at === "string" ? { expires_at: body.data.expires_at } : {}
  };
}
var MAX_HAVE, DEFAULT_TIMEOUT_MS2;
var init_claim = __esm({
  "src/catalog/claim.ts"() {
    "use strict";
    init_token();
    init_store();
    init_sync();
    MAX_HAVE = 500;
    DEFAULT_TIMEOUT_MS2 = 5e3;
  }
});

// src/catalog/session-start.ts
import { homedir as homedir5 } from "node:os";
async function runSessionStart(deps) {
  const home = deps.home ?? homedir5();
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  let serverUrl;
  try {
    serverUrl = readConfig(deps.projectDir).server_url;
  } catch (err) {
    return warn(
      `no se pudo leer la config del repo (${err.message})${fallback(home, now)}`
    );
  }
  const net = {
    timeoutMs: deps.timeoutMs ?? SESSION_START_TIMEOUT_MS,
    ...deps.fetch ? { fetch: deps.fetch } : {},
    ...deps.getToken ? { getToken: deps.getToken } : {}
  };
  const notes = [];
  try {
    const r = await syncCatalog({ serverUrl, home, now, ...net });
    if (r.failed.length > 0) {
      notes.push(
        `${r.failed.length} archivo(s) del cat\xE1logo local no coinciden con el manifest y no se declaran (${r.failed.slice(0, 3).join(", ")}${r.failed.length > 3 ? ", \u2026" : ""}). Corr\xE9 \`sdlc catalog sync --force\`.`
      );
    }
  } catch (err) {
    return warn(
      `no se pudo sincronizar el cat\xE1logo con ${serverUrl}: ${err.message}${fallback(home, now)}`
    );
  }
  try {
    const c = await sendCatalogClaim({ serverUrl, home, ...net });
    if (c.sent && !c.current) {
      notes.push("el server no reconoce el cat\xE1logo declarado como vigente: va a mandar el contenido completo.");
    }
  } catch (err) {
    notes.push(
      `no se pudo declarar el cat\xE1logo en ${serverUrl} (${err.message}): el server va a mandar el contenido completo en esta sesi\xF3n.`
    );
  }
  return notes.length === 0 ? "" : warn(notes.join(" "));
}
function fallback(home, now) {
  try {
    const digest = readCurrent(home);
    const manifest = digest ? readManifest(home, digest) : void 0;
    if (!manifest) return ". No hay cat\xE1logo local: el server va a mandar el contenido completo.";
    const v = reverify(home, manifest, now());
    return `. La sesi\xF3n sigue con el cat\xE1logo local ${manifest.version} (${v.ok.length} archivos verificados).`;
  } catch {
    return ". El cat\xE1logo local no se pudo verificar: el server va a mandar el contenido completo.";
  }
}
function warn(message) {
  return JSON.stringify({ systemMessage: `sdlc: ${message}` });
}
var SESSION_START_TIMEOUT_MS;
var init_session_start = __esm({
  "src/catalog/session-start.ts"() {
    "use strict";
    init_config();
    init_store();
    init_sync();
    init_claim();
    SESSION_START_TIMEOUT_MS = 5e3;
  }
});

// src/gate/run.ts
var run_exports = {};
import { readFileSync as readFileSync5 } from "node:fs";
async function main() {
  const mode = process.argv[2];
  if (mode === "--version") return `${SDLC_VERSION}
`;
  if (mode !== "pre" && mode !== "post") {
    throw new Error(`modo desconocido: ${String(mode)}`);
  }
  const event2 = JSON.parse(readFileSync5(0, "utf8"));
  if (typeof event2 !== "object" || event2 === null) {
    throw new Error("el evento del hook no es un objeto");
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error("falta CLAUDE_PROJECT_DIR");
  if (mode === "post") {
    const root = handlePost(event2, projectDir);
    const warning2 = root ? postWarning(root) : void 0;
    return warning2 ? warnOutput("PostToolUse", warning2) : "";
  }
  const config = readConfig(projectDir);
  const decision = decidePre(event2, projectDir, config);
  if (decision.decision === "allow") return "";
  if (decision.decision === "deny") return denyOutput(decision.reason, decision.next);
  const project = gitTree(projectDir);
  if (!project) throw new Error("el proyecto no es un repo git");
  const outcome = await resolveLease(decision, {
    server: httpGateServer(config.server_url),
    config,
    repo: repoId(project.mainRoot)
  });
  if (!outcome.allow) return denyOutput(outcome.reason, outcome.next);
  if (decision.action !== "commit") return "";
  const warning = branchKeyWarning(decision.branch, readLease(decision.root)?.branch_name);
  return warning ? warnOutput("PreToolUse", warning) : "";
}
async function sessionStart() {
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  try {
    return await runSessionStart({ projectDir });
  } catch (err) {
    return JSON.stringify({ systemMessage: `sdlc: el hook SessionStart fall\xF3 (${String(err)})` });
  }
}
var init_run = __esm({
  "src/gate/run.ts"() {
    "use strict";
    init_config();
    init_decide();
    init_git();
    init_branch_key();
    init_lease();
    init_session_files();
    init_output();
    init_post();
    init_remote();
    init_server();
    init_version();
    init_session_start();
    (process.argv[2] === "session-start" ? sessionStart() : main().catch((err) => {
      if (process.env.SDLC_GATE_DEBUG === "1") process.stderr.write(`${String(err)}
`);
      return denyOutput("error interno del gate", "corr\xE9 `sdlc doctor`");
    })).then((out) => process.stdout.write(out));
  }
});

// src/gate/main.ts
if (process.argv[2] !== "pre-sdlc") {
  await Promise.resolve().then(() => (init_run(), run_exports));
}
