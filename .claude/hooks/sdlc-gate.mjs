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
  const paths = raw.protected_paths;
  if (paths !== void 0 && (!Array.isArray(paths) || paths.some(
    (p) => typeof p !== "object" || p === null || typeof p.path !== "string" || !p.path || typeof p.reason !== "string" || p.exception !== void 0 && typeof p.exception !== "string"
  ))) {
    throw new Error(`${CONFIG_PATH}: protected_paths tiene que ser una lista de { path, reason, exception? }`);
  }
  if (raw.lock_repro_tests !== void 0 && typeof raw.lock_repro_tests !== "boolean") {
    throw new Error(`${CONFIG_PATH}: lock_repro_tests tiene que ser true o false`);
  }
  const tags = raw.release?.tag_patterns;
  if (raw.release !== void 0 && (typeof raw.release !== "object" || raw.release === null || !Array.isArray(tags) || tags.length === 0 || tags.some((t) => typeof t !== "string" || !t))) {
    throw new Error(`${CONFIG_PATH}: release.tag_patterns tiene que ser una lista de globs`);
  }
  if (raw.git_hook !== void 0 && !["off", "observe", "enforce"].includes(raw.git_hook)) {
    throw new Error(`${CONFIG_PATH}: git_hook tiene que ser off, observe o enforce`);
  }
  if (raw.agents !== void 0 && (!Array.isArray(raw.agents) || raw.agents.some((a) => typeof a !== "string" || !/^[a-z0-9-]+$/.test(a)))) {
    throw new Error(
      `${CONFIG_PATH}: agents tiene que ser una lista de binarios en min\xFAsculas, n\xFAmeros y guiones (por ejemplo claude, cursor-agent)`
    );
  }
  if (raw.agent_marks !== void 0 && (!Array.isArray(raw.agent_marks) || raw.agent_marks.some((a) => a !== "claude" && a !== "opencode"))) {
    throw new Error(`${CONFIG_PATH}: agent_marks tiene que ser una lista de claude u opencode`);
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
function memoizeGitTree() {
  treeMemo = /* @__PURE__ */ new Map();
}
function gitTree(dir) {
  if (!treeMemo) return computeGitTree(dir);
  if (!treeMemo.has(dir)) treeMemo.set(dir, computeGitTree(dir));
  return treeMemo.get(dir);
}
function computeGitTree(dir) {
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
function resolves(cwd, ref) {
  try {
    git(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}
function committedOnBranch(top, defaultBranch, path) {
  const base3 = [defaultBranch, `origin/${defaultBranch}`].find((r) => resolves(top, r));
  const range = base3 ? [`${base3}..HEAD`] : ["HEAD"];
  return git(top, ["log", "-n1", "--format=%H", ...range, "--", path]).trim() !== "";
}
var treeMemo;
var init_git = __esm({
  "src/gate/git.ts"() {
    "use strict";
  }
});

// src/gate/command-dir.ts
import { execFileSync as execFileSync2 } from "node:child_process";
import { realpathSync as realpathSync2, statSync as statSync2 } from "node:fs";
import { hostname } from "node:os";
function gitDashCDir(raw) {
  const command = raw.trim();
  const m = COMMAND_HEAD.exec(command);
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
    if (push && w[0].startsWith("-") && !PUSH_OPTIONS.has(w[0])) return false;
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
function pushRemoteIsLocal(command, dir) {
  const m = COMMAND_HEAD.exec(command.trim());
  if (m?.[2] !== "push") return false;
  const remote = (m[3] ?? "").split(" ").find((w) => w !== "" && !w.startsWith("-"));
  if (remote === void 0) return true;
  const url = configValues(dir, `remote.${remote}.url`);
  const pushurl = configValues(dir, `remote.${remote}.pushurl`);
  if (!url || !pushurl || url.length === 0) return true;
  const urls = [...url, ...pushurl];
  const rewrites = configValues(dir, "^url\\..*\\.(insteadof|pushinsteadof)$", true);
  if (!rewrites || rewrites.length > 0) return true;
  return !urls.every((u) => NETWORK_URL.test(u) && !isLocalHostUrl(u));
}
function isLocalHostUrl(u) {
  const m = URL_HOST.exec(u);
  const host = (m?.[1] ?? m?.[2] ?? "").replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host) || host === hostname().toLowerCase();
}
function configValues(dir, key, regexp = false) {
  try {
    return execFileSync2("git", ["config", regexp ? "--get-regexp" : "--get-all", key], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).split("\n").filter(Boolean);
  } catch (err) {
    return err.status === 1 ? [] : void 0;
  }
}
function sharesRefs(a, b) {
  try {
    const x = statSync2(`${a}/refs`, { bigint: true });
    const y = statSync2(`${b}/refs`, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return false;
  }
}
function sameRepo(a, b) {
  try {
    const x = statSync2(a, { bigint: true });
    const y = statSync2(b, { bigint: true });
    return x.dev === y.dev && x.ino === y.ino;
  } catch {
    return void 0;
  }
}
var ABS, WORD, COMMAND_HEAD, PUSH_OPTIONS, HEREDOC_OPEN, NETWORK_URL, URL_HOST;
var init_command_dir = __esm({
  "src/gate/command-dir.ts"() {
    "use strict";
    ABS = /^\/[A-Za-z0-9._/@+,=-]+$/;
    WORD = /^[A-Za-z0-9._/@+,=:-]+$/;
    COMMAND_HEAD = /^git -C (\S+) (commit|push|tag)((?: [\s\S]*)?)$/;
    PUSH_OPTIONS = /* @__PURE__ */ new Set(["-u", "--set-upstream", "--force-with-lease", "--tags", "--dry-run"]);
    HEREDOC_OPEN = `-m "$(cat <<'EOF'
`;
    NETWORK_URL = /^(?!file:)(?:[a-z][a-z0-9+.-]*:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:)/;
    URL_HOST = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)|^[A-Za-z0-9._-]+@([A-Za-z0-9._-]+):/;
  }
});

// src/gate/commit-files.ts
import { execFileSync as execFileSync3 } from "node:child_process";
import { isAbsolute as isAbsolute2, relative, resolve as resolve2 } from "node:path";
function shellTokens(command) {
  const out = [];
  let cur = "";
  let has = false;
  let quote;
  const push = () => {
    if (has) out.push({ text: cur });
    cur = "";
    has = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = void 0;
      else if (c === "\\" && quote === '"' && i + 1 < command.length) cur += command[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")") {
      push();
      out.push({ sep: true });
    } else if (/\s/.test(c)) push();
    else {
      cur += c;
      has = true;
    }
  }
  push();
  return out;
}
function segments(command) {
  const segs = [[]];
  for (const t of shellTokens(command)) {
    if ("sep" in t) segs.push([]);
    else segs[segs.length - 1].push(t.text.replace(/^[{!]+/, ""));
  }
  return segs.map((s) => s.filter((t) => t !== "")).filter((s) => s.length);
}
function gitSub(seg) {
  let i = seg.findIndex((t) => /(?:^|\/)git$/.test(t));
  if (i < 0) return void 0;
  const dirs = [];
  let redirected = false;
  for (i++; i < seg.length; i++) {
    const t = seg[i];
    if (t === "-C") dirs.push(seg[++i] ?? "");
    else if (t === "--git-dir" || t === "--work-tree") {
      redirected = true;
      i++;
    } else if (/^--(?:git-dir|work-tree)=/.test(t)) redirected = true;
    else if (t === "-c") i++;
    else if (!t.startsWith("-")) return { sub: t, args: seg.slice(i + 1), dirs, redirected };
  }
  return void 0;
}
function parseCommit(args) {
  let all = false;
  const paths = [];
  let rest = false;
  for (let i = 0; i < args.length; i++) {
    const t = args[i];
    if (rest || !t.startsWith("-")) paths.push(t);
    else if (t === "--") rest = true;
    else if (t.startsWith("--")) {
      if (t === "--all") all = true;
      else if (COMMIT_VALUE_LONG.has(t)) i++;
    } else {
      if (t.replace(/^-/, "").replace(/[mFCct].*$/, "").includes("a")) all = true;
      if (COMMIT_VALUE_SHORT.test(t)) i++;
    }
  }
  return { all, paths };
}
function parseAdd(args) {
  const paths = [];
  let rest = false;
  for (const t of args) {
    if (rest || !t.startsWith("-")) paths.push(t);
    else if (t === "--") rest = true;
    else if (t === "--all" || t === "--update" || t === "--patch" || t === "--interactive") return null;
    else if (!t.startsWith("--") && /[Aupie]/.test(t)) return null;
  }
  return paths.length ? paths : null;
}
function nested(seg) {
  const cmd = seg.find((t) => !/^\w+=/.test(t) && !WRAPPERS.has(t) && !t.startsWith("-"));
  return cmd !== void 0 && NESTED.test(cmd.replace(/^.*\//, ""));
}
function status(top) {
  const raw = execFileSync3("git", ["status", "--porcelain", "-z", "--untracked-files=all"], {
    cwd: top,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  }).split("\0");
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    if (e.length < 4) continue;
    const x = e[0];
    const y = e[1];
    out.push({
      path: e.slice(3),
      staged: x !== " " && x !== "?" && x !== "!",
      worktree: y !== " " || x === "?"
    });
    if (x === "R" || x === "C") i++;
  }
  return out;
}
function commitFiles(top, cwd, command) {
  const picks = [];
  const adds = [];
  let unsure = /--pathspec-from-file/.test(command);
  for (const seg of segments(command)) {
    if (/^(?:cd|pushd|popd)$/.test(seg[0])) unsure = true;
    const g = gitSub(seg);
    if (!g) continue;
    if (g.redirected || g.dirs.some((d) => !isAbsolute2(d))) unsure = true;
    const base3 = g.dirs.length ? resolve2(cwd, ...g.dirs) : cwd;
    if (g.sub === "add") adds.push({ specs: parseAdd(g.args), base: base3 });
    else if (g.sub === "commit") picks.push({ ...parseCommit(g.args), base: base3 });
  }
  if (segments(command).some(nested)) unsure = true;
  if (!picks.length && /\bgit\b/.test(command) && /\bcommit\b/.test(command)) unsure = true;
  const entries = status(top);
  const chosen = /* @__PURE__ */ new Set();
  const everything = () => entries.forEach((e) => chosen.add(e.path));
  if (unsure) {
    everything();
    return [...chosen];
  }
  const bySpec = (specs, base3) => {
    for (const spec of specs) {
      if (GLOBBY.test(spec)) return everything();
      const rel = relative(top, isAbsolute2(spec) ? spec : resolve2(base3, spec)).replace(/\\/g, "/");
      const p = rel.replace(/\/+$/, "");
      for (const e of entries) {
        if (p === "" || e.path === p || e.path.startsWith(`${p}/`)) chosen.add(e.path);
      }
    }
  };
  entries.filter((e) => e.staged).forEach((e) => chosen.add(e.path));
  if (picks.some((p) => p.all)) entries.filter((e) => e.worktree).forEach((e) => chosen.add(e.path));
  for (const p of picks) bySpec(p.paths, p.base);
  for (const a of adds) {
    if (a.specs === null) everything();
    else bySpec(a.specs, a.base);
  }
  return [...chosen];
}
var COMMIT_VALUE_LONG, COMMIT_VALUE_SHORT, NESTED, WRAPPERS, GLOBBY;
var init_commit_files = __esm({
  "src/gate/commit-files.ts"() {
    "use strict";
    COMMIT_VALUE_LONG = /* @__PURE__ */ new Set([
      "--message",
      "--file",
      "--author",
      "--date",
      "--template",
      "--reuse-message",
      "--reedit-message",
      "--fixup",
      "--squash",
      "--cleanup",
      "--pathspec-from-file"
    ]);
    COMMIT_VALUE_SHORT = /[mFCct]$/;
    NESTED = /^(?:ba|z|da|k|c|fi)?sh$|^eval$|^xargs$|^source$|^\.$/;
    WRAPPERS = /* @__PURE__ */ new Set(["env", "exec", "command", "sudo", "time", "nohup", "nice", "builtin"]);
    GLOBBY = /[*?[\]{}]|^:|^~|\$|`/;
  }
});

// src/gate/shell-scan.ts
function scanShell(src, depth = 0, base3 = depth === 0 ? 0 : -1) {
  if (depth === 0) {
    if (last?.src === src) return last.scan;
    work = 0;
    workLimit = 6 * src.length + 3e4;
    overBudget = false;
    const scan2 = scanShellAt(src, 0, 0);
    last = { src, scan: scan2 };
    return scan2;
  }
  return scanShellAt(src, depth, base3);
}
function scanShellAt(src, depth, base3) {
  const scan2 = { commands: [], errors: [], loopVars: [], bare: [], expandable: [], ansiQuote: false, inert: [] };
  if (depth > MAX_DEPTH) {
    scan2.errors.push("demasiado anidado");
    return scan2;
  }
  work += src.length;
  if (overBudget || work > workLimit) {
    overBudget = true;
    scan2.errors.push("el comando excede el presupuesto de lectura");
    return scan2;
  }
  new Scanner(src, depth, scan2, base3).script();
  return scan2;
}
function emptySimple() {
  return { assigns: [], words: [], redirects: [], heredocs: [] };
}
function unescapeBacktick(src) {
  return src.replace(/\\([`$\\])/g, "$1");
}
function matchParen(s, open, level = 0) {
  const r = matchParenMode(s, open, level, false);
  return r >= 0 ? r : matchParenMode(s, open, level, true);
}
function readHeredocDelim(s, at) {
  let k = at + 2;
  const strip = s[k] === "-";
  if (strip) k++;
  while (s[k] === " " || s[k] === "	") k++;
  let delim = "";
  const start = k;
  while (k < s.length && !/[\s;&|()<>]/.test(s[k])) {
    const c = s[k];
    if (c === "'") {
      const e = s.indexOf("'", k + 1);
      if (e < 0) return void 0;
      delim += s.slice(k + 1, e);
      k = e + 1;
    } else if (c === '"') {
      const e = s.indexOf('"', k + 1);
      if (e < 0) return void 0;
      const part = s.slice(k + 1, e);
      if (/[$`\\]/.test(part)) return void 0;
      delim += part;
      k = e + 1;
    } else if (c === "\\") {
      if (k + 1 >= s.length) return void 0;
      delim += s[k + 1];
      k += 2;
    } else if (c === "$" || c === "`") {
      return void 0;
    } else {
      delim += c;
      k++;
    }
  }
  return k > start ? { delim, strip, end: k } : void 0;
}
function matchParenMode(s, open, level, heredocs) {
  if (level > MAX_NESTING || overBudget) return -1;
  let depth = 0;
  const pending = [];
  for (let k = open; k < s.length; k++) {
    if (++work > workLimit) {
      overBudget = true;
      return -1;
    }
    const c = s[k];
    if (c === "\\") k++;
    else if (c === "'") {
      const end = s.indexOf("'", k + 1);
      if (end < 0) return -1;
      k = end;
    } else if (c === '"') {
      k = skipDouble(s, k + 1, level + 1, heredocs);
      if (k < 0) return -1;
    } else if (heredocs && c === "<" && s[k + 1] === "<" && s[k + 2] === "<") {
      k += 2;
    } else if (heredocs && c === "<" && s[k + 1] === "<") {
      const d = readHeredocDelim(s, k);
      if (!d) return -1;
      pending.push({ delim: d.delim, strip: d.strip });
      k = d.end - 1;
    } else if (heredocs && c === "\n" && pending.length > 0) {
      for (const p of pending) {
        let pos = k + 1;
        for (; ; ) {
          if (pos >= s.length) return -1;
          let end = s.indexOf("\n", pos);
          if (end < 0) end = s.length;
          work += end - pos + 1;
          if (work > workLimit) {
            overBudget = true;
            return -1;
          }
          let line = s.slice(pos, end);
          if (p.strip) line = line.replace(/^\t+/, "");
          pos = end;
          if (line === p.delim) break;
          pos = end + 1;
        }
        k = pos;
      }
      pending.length = 0;
    } else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}
function skipDouble(s, from, level, heredocs = false) {
  for (let k = from; k < s.length; k++) {
    if (++work > workLimit) {
      overBudget = true;
      return -1;
    }
    const c = s[k];
    if (c === "\\") k++;
    else if (c === '"') return k;
    else if (c === "$" && s[k + 1] === "(") {
      const end = matchParenMode(s, k + 1, level + 1, heredocs);
      if (end < 0) return -1;
      k = end;
    }
  }
  return -1;
}
function matchBrace(s, open) {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const c = s[k];
    if (c === "\\") k++;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}
function findBacktick(s, from) {
  for (let k = from; k < s.length; k++) {
    if (s[k] === "\\") k++;
    else if (s[k] === "`") return k;
  }
  return -1;
}
function decodeAnsi(body) {
  const simple = { a: "\x07", b: "\b", e: "\x1B", E: "\x1B", f: "\f", n: "\n", r: "\r", t: "	", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?" };
  let out = "";
  for (let k = 0; k < body.length; k++) {
    const c = body[k];
    if (c !== "\\") {
      out += c;
      continue;
    }
    const n = body[++k];
    if (n === void 0) out += "\\";
    else if (n in simple) out += simple[n];
    else if (n === "x" || n === "u" || n === "U") {
      const max = n === "x" ? 2 : n === "u" ? 4 : 8;
      const m = new RegExp(`^[0-9A-Fa-f]{1,${max}}`).exec(body.slice(k + 1));
      if (m) {
        const cp = parseInt(m[0], 16);
        out += cp === 0 ? "" : String.fromCodePoint(cp > 1114111 ? 65533 : cp);
        k += m[0].length;
      } else out += `\\${n}`;
    } else if (/[0-7]/.test(n)) {
      const m = /^[0-7]{1,3}/.exec(body.slice(k));
      const cp = parseInt(m[0], 8) & 255;
      out += cp === 0 ? "" : String.fromCharCode(cp);
      k += m[0].length - 1;
    } else if (n === "c" && body[k + 1] !== void 0) {
      out += String.fromCharCode(body[++k].charCodeAt(0) & 31);
    } else out += `\\${n}`;
  }
  return out;
}
function findAnsiEnd(s, from) {
  for (let k = from; k < s.length; k++) {
    if (s[k] === "\\") k++;
    else if (s[k] === "'") return k;
  }
  return -1;
}
var MAX_DEPTH, OPERATOR_CHARS, SPACE, ASSIGN, OPENERS, NON_COMMANDS, last, work, workLimit, overBudget, Scanner, MAX_NESTING;
var init_shell_scan = __esm({
  "src/gate/shell-scan.ts"() {
    "use strict";
    MAX_DEPTH = 8;
    OPERATOR_CHARS = /* @__PURE__ */ new Set([";", "&", "|", "(", ")", "<", ">", "\n"]);
    SPACE = /* @__PURE__ */ new Set([" ", "	", "\r"]);
    ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
    OPENERS = /* @__PURE__ */ new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time", "coproc"]);
    NON_COMMANDS = /* @__PURE__ */ new Set(["fi", "done", "esac", "}", "in", "for", "select", "case", ";;"]);
    work = 0;
    workLimit = 0;
    overBudget = false;
    Scanner = class {
      constructor(s, depth, out, base3) {
        this.s = s;
        this.depth = depth;
        this.out = out;
        this.base = base3;
      }
      s;
      depth;
      out;
      base;
      i = 0;
      cur = emptySimple();
      pending = [];
      bare = "";
      exp = "";
      inDouble = false;
      /** Texto leído fuera de comillas (o dentro de comillas dobles, sólo para `expandable`). */
      log(text) {
        this.exp += text;
        if (!this.inDouble) this.bare += text;
      }
      /** Marca `[from, to)` de `this.s` como texto inerte (sólo si se sabe dónde está en el texto del nivel superior). */
      mask(from, to) {
        if (this.base >= 0 && to > from) this.out.inert.push([this.base + from, this.base + to]);
      }
      abs(at) {
        return this.base >= 0 && at >= 0 ? this.base + at : -1;
      }
      script() {
        const s = this.s;
        while (this.i < s.length) {
          const c = s[this.i];
          const from = this.i;
          if (SPACE.has(c)) {
            this.i++;
            this.log(" ");
          } else if (c === "\\" && s[this.i + 1] === "\n") {
            this.i += 2;
          } else if (c === "\n") {
            this.i++;
            this.log("\n");
            this.flush();
            this.readHeredocs();
          } else if (c === "#") {
            while (this.i < s.length && s[this.i] !== "\n") this.i++;
            if (s[from - 1] === "(") this.log(s.slice(from, this.i));
          } else if (c === "(" && this.parenIsWord()) {
            this.addWord(this.word());
          } else if (c === ";" || c === "|" || c === "(" || c === ")") {
            this.i++;
            let pipe = c === "|";
            if ((c === ";" || c === "|") && (s[this.i] === c || s[this.i] === "&")) {
              if (c === "|" && s[this.i] === "|") pipe = false;
              this.i++;
            }
            this.log(s.slice(from, this.i));
            this.flush();
            if (pipe) this.cur.piped = true;
          } else if (c === "&") {
            if (s[this.i + 1] === ">") this.redirect();
            else {
              this.i++;
              if (s[this.i] === "&") this.i++;
              this.log(s.slice(from, this.i));
              this.flush();
            }
          } else if (c === "<" || c === ">") {
            if (s[this.i + 1] === "(") this.addWord(this.word());
            else this.redirect();
          } else {
            const w = this.word();
            if (/^\d+$/.test(w.text) && (s[this.i] === ">" || s[this.i] === "<") && s[this.i + 1] !== "(") {
              this.redirect(w.text);
            } else {
              this.addWord(w);
            }
          }
        }
        this.flush();
        this.readHeredocs();
        this.out.bare.push(this.bare);
        this.out.expandable.push(this.exp);
      }
      flush() {
        if (this.header === "for") this.header = void 0;
        const c = this.cur;
        if (c.piped && c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0) return;
        this.cur = emptySimple();
        if (c.words.length === 0 && c.assigns.length === 0 && c.redirects.length === 0) return;
        this.out.commands.push(c);
      }
      addWord(w) {
        if (this.header) {
          if (this.header === "case" && !w.dynamic && w.text === "in") this.header = void 0;
          else if (this.header === "for" && !this.sawLoopVar) {
            this.sawLoopVar = true;
            this.out.loopVars.push(w.text);
          }
          return;
        }
        if (!w.dynamic && w.text === "{" && (this.cur.words.length > 0 || this.cur.assigns.length > 0)) this.flush();
        const cur = this.cur;
        if (cur.words.length === 0) {
          if (!w.dynamic && OPENERS.has(w.text)) return;
          if (!w.dynamic && (w.text === "case" || w.text === "for" || w.text === "select")) {
            this.header = w.text === "case" ? "case" : "for";
            this.sawLoopVar = false;
            return;
          }
          if (!w.dynamic && NON_COMMANDS.has(w.text)) return;
          const m = ASSIGN.exec(w.text);
          if (m && !w.bareVariable) {
            cur.assigns.push({ name: m[1], value: { ...w, text: w.text.slice(m[0].length) }, append: m[0].endsWith("+=") });
            return;
          }
        }
        cur.words.push(w);
      }
      /** `(` en posición de argumento (ya hay un comando) y que no es el `()` de una función. */
      parenIsWord() {
        if (this.header || this.cur.words.length === 0) return false;
        if (this.cur.words[0].text === "[[") return false;
        let k = this.i + 1;
        while (k < this.s.length && SPACE.has(this.s[k])) k++;
        return this.s[k] !== ")";
      }
      header;
      sawLoopVar = false;
      redirect(fd) {
        const s = this.s;
        let op = "";
        if (s[this.i] === "&") {
          op = "&>";
          this.i += 2;
          if (s[this.i] === ">") {
            op = "&>>";
            this.i++;
          }
        } else {
          const ch = s[this.i];
          op = ch;
          this.i++;
          const next = s[this.i];
          if (ch === ">" && (next === ">" || next === "|" || next === "&")) {
            op += next;
            this.i++;
          } else if (ch === "<" && next === "<") {
            op = "<<";
            this.i++;
            if (s[this.i] === "<") {
              op = "<<<";
              this.i++;
            } else if (s[this.i] === "-") {
              op = "<<-";
              this.i++;
            }
          } else if (ch === "<" && (next === ">" || next === "&")) {
            op += next;
            this.i++;
          }
        }
        this.log(op + " ");
        while (this.i < s.length && SPACE.has(s[this.i])) this.i++;
        const target = this.i < s.length && !OPERATOR_CHARS.has(s[this.i]) ? this.word(op.startsWith("<<") && op !== "<<<") : void 0;
        const fdTarget = op.endsWith("&") && target !== void 0 && /^(\d+|-)$/.test(target.text);
        const writes = !fdTarget && target !== void 0 && [">", ">>", ">|", "&>", "&>>", "<>", ">&"].includes(op);
        const r = { op, writes, ...fd !== void 0 ? { fd } : {}, ...target ? { target } : {} };
        this.cur.redirects.push(r);
        if ((op === "<<" || op === "<<-") && target) {
          this.pending.push({ delim: target.text, strip: op === "<<-", quoted: this.lastWordQuoted, owner: this.cur });
        }
      }
      lastWordQuoted = false;
      /** Hasta acá ninguna `{` abre una expansión de llaves (ya se miró la tanda y no había). */
      braceFreeUntil = 0;
      /**
       * `{a,b}` o `{1..3}` en `this.i`: una tanda de caracteres sin `}` ni espacio con una coma o `..`, y la `}` que la cierra.
       * Lineal: si la tanda no cierra en expansión, ninguna `{` de la misma tanda lo hace (la incluye), y no se vuelve a mirar.
       */
      braceExpansionAt() {
        const s = this.s;
        let e = this.i + 1;
        while (e < s.length && s[e] !== "}" && !SPACE.has(s[e]) && s[e] !== "\n") e++;
        const body = s.slice(this.i + 1, e);
        if (s[e] === "}" && (body.includes(",") || body.includes(".."))) return true;
        this.braceFreeUntil = e;
        return false;
      }
      readHeredocs() {
        const s = this.s;
        for (const p of this.pending) {
          const lines = [];
          let found = false;
          const bodyStart = this.i;
          let bodyEnd = s.length;
          while (this.i < s.length) {
            const lineStart = this.i;
            let end = s.indexOf("\n", this.i);
            if (end < 0) end = s.length;
            let line = s.slice(this.i, end);
            this.i = Math.min(end + 1, s.length);
            if (p.strip) line = line.replace(/^\t+/, "");
            if (line === p.delim) {
              found = true;
              bodyEnd = Math.max(bodyStart, lineStart - 1);
              break;
            }
            lines.push(line);
          }
          if (!found) this.out.errors.push(`heredoc sin cerrar (falta la l\xEDnea ${p.delim})`);
          const body = lines.join("\n");
          if (p.quoted) this.mask(bodyStart, bodyEnd);
          p.owner.heredocs.push({ body, quoted: p.quoted, start: this.abs(bodyStart), end: this.abs(bodyEnd) });
          if (!p.quoted) {
            const raw = s.slice(bodyStart, bodyEnd);
            this.exp += raw;
            this.expansionsIn(raw, bodyStart);
          }
        }
        this.pending = [];
      }
      /** `$(…)` y backticks dentro de un texto que el shell expande; `at` es la posición de `text` en `this.s` (-1 si no se sabe). */
      expansionsIn(text, at) {
        for (let k = 0; k < text.length; k++) {
          const c = text[k];
          if (c === "\\") k++;
          else if (c === "$" && text[k + 1] === "(" && text[k + 2] !== "(") {
            const end = matchParen(text, k + 1);
            if (end < 0) {
              this.out.errors.push("sustituci\xF3n sin cerrar");
              return;
            }
            this.nested(text.slice(k + 2, end), at >= 0 ? at + k + 2 : -1);
            k = end;
          } else if (c === "`") {
            const end = findBacktick(text, k + 1);
            if (end < 0) {
              this.out.errors.push("backtick sin cerrar");
              return;
            }
            this.nested(unescapeBacktick(text.slice(k + 1, end)), -1);
            k = end;
          }
        }
      }
      /** `quiet`: la lectura alternativa de un cierre (bash 3.2): sus comandos cuentan, no sus errores ni sus tramos inertes. */
      nested(src, at, quiet = false) {
        const inner = scanShell(src, this.depth + 1, quiet ? -1 : this.abs(at));
        this.out.bare.push(...inner.bare);
        this.out.expandable.push(...inner.expandable);
        if (inner.ansiQuote) this.out.ansiQuote = true;
        this.out.inert.push(...inner.inert);
        this.out.commands.push(...inner.commands);
        if (!quiet) this.out.errors.push(...inner.errors);
        this.out.loopVars.push(...inner.loopVars);
      }
      /** Una palabra: hasta un espacio u operador sin comillas. */
      word(heredocDelim = false) {
        const s = this.s;
        let text = "";
        let dynamic = false;
        let quotedAny = false;
        let sawLiteral = false;
        let variableParts = 0;
        let opaque = false;
        const start = this.i;
        while (this.i < s.length) {
          const c = s[this.i];
          if (c === "(" && this.parenIsWord()) {
            const close = matchParen(s, this.i);
            const body = close < 0 ? s.slice(this.i + 1) : s.slice(this.i + 1, close);
            if (close < 0) this.out.errors.push("par\xE9ntesis sin cerrar");
            this.nested(body, this.abs(this.i + 1));
            text += close < 0 ? s.slice(this.i) : s.slice(this.i, close + 1);
            dynamic = opaque = sawLiteral = true;
            this.i = close < 0 ? s.length : close + 1;
            continue;
          }
          if (SPACE.has(c) || OPERATOR_CHARS.has(c) && !((c === "<" || c === ">") && s[this.i + 1] === "(")) break;
          if (c === "\\") {
            const n = s[this.i + 1];
            if (n === void 0) {
              this.i++;
            } else if (n === "\n") {
              this.i += 2;
            } else {
              text += n;
              sawLiteral = true;
              quotedAny = true;
              this.i += 2;
            }
          } else if (c === "'") {
            const end = s.indexOf("'", this.i + 1);
            if (end < 0) {
              this.out.errors.push("comilla simple sin cerrar");
              this.i = s.length;
              break;
            }
            text += s.slice(this.i + 1, end);
            this.mask(this.i + 1, end);
            this.log("''");
            sawLiteral = true;
            quotedAny = true;
            this.i = end + 1;
          } else if (c === '"') {
            this.log('""');
            quotedAny = true;
            const r = this.doubleQuoted();
            text += r.text;
            if (r.dynamic) {
              dynamic = true;
              opaque = true;
            }
            if (r.onlyVariable) variableParts++;
            else sawLiteral = true;
          } else if (c === "$" && s[this.i + 1] === "'") {
            const end = findAnsiEnd(s, this.i + 2);
            const body = end < 0 ? s.slice(this.i + 2) : s.slice(this.i + 2, end);
            this.out.ansiQuote = true;
            this.mask(this.i + 2, end < 0 ? s.length : end);
            if (end < 0) this.out.errors.push("comilla $'\u2026' sin cerrar");
            text += decodeAnsi(body);
            sawLiteral = true;
            quotedAny = true;
            this.i = end < 0 ? s.length : end + 1;
          } else if (c === "$" && s[this.i + 1] === '"') {
            this.out.ansiQuote = true;
            this.i++;
          } else if (c === "$" || c === "`" || c === "<" || c === ">") {
            const r = this.expansion();
            text += r.text;
            dynamic = true;
            opaque = true;
            if (r.variable) variableParts++;
            else sawLiteral = true;
          } else {
            if ((c === "*" || c === "?" || c === "[") && !heredocDelim) dynamic = true;
            if (this.i === start && c === "=" && s[this.i + 1] !== void 0 && !SPACE.has(s[this.i + 1]) && !OPERATOR_CHARS.has(s[this.i + 1])) dynamic = opaque = true;
            if (this.i === start && c === "~" && /^~[A-Za-z0-9_+-]/.test(s.slice(this.i, this.i + 2))) dynamic = opaque = true;
            if (c === "{" && this.i >= this.braceFreeUntil && this.braceExpansionAt()) dynamic = true;
            text += c;
            this.log(c);
            sawLiteral = true;
            this.i++;
          }
        }
        this.lastWordQuoted = quotedAny;
        return { text, dynamic, opaque, bareVariable: variableParts === 1 && !sawLiteral };
      }
      /** `$x`, `${x}`, `$(…)`, `$((…))`, `` `…` ``, `<(…)`, `>(…)` fuera de comillas. Devuelve el texto tal cual. */
      expansion() {
        const s = this.s;
        const c = s[this.i];
        const from = this.i;
        if (c === "`") {
          const end = findBacktick(s, this.i + 1);
          if (end < 0) {
            this.out.errors.push("backtick sin cerrar");
            this.i = s.length;
            return { text: s.slice(from), variable: false };
          }
          this.nested(unescapeBacktick(s.slice(this.i + 1, end)), -1);
          this.i = end + 1;
          return { text: s.slice(from, this.i), variable: false };
        }
        if (c === "<" || c === ">" || c === "$" && s[this.i + 1] === "(") {
          const open = c === "$" ? this.i + 1 : this.i + 1;
          if (c === "$" && s[this.i + 2] === "(") {
            const close = matchParen(s, open);
            if (close < 0 || s[close - 1] !== ")") {
              this.out.errors.push("aritm\xE9tica sin cerrar");
              this.i = s.length;
              return { text: s.slice(from), variable: false };
            }
            this.expansionsIn(s.slice(this.i + 3, close - 1), this.i + 3);
            this.i = close + 1;
            return { text: s.slice(from, this.i), variable: false };
          }
          const a = matchParenMode(s, open, 0, false);
          const b = s.indexOf("<<", open) >= 0 ? matchParenMode(s, open, 0, true) : -1;
          if (a < 0 && b < 0) {
            this.out.errors.push("sustituci\xF3n sin cerrar");
            this.i = s.length;
            return { text: s.slice(from), variable: false };
          }
          if (a >= 0 && b >= 0 && a !== b) {
            const q = this.inDouble ? s.indexOf('"', a + 1) : -1;
            if (!(q > b)) this.out.errors.push("heredoc dentro de $(\u2026): bash 3.2 y bash 5 cierran distinto");
            this.nested(s.slice(open + 1, b), open + 1);
            this.nested(s.slice(open + 1, a), open + 1, true);
            this.i = q > b ? b + 1 : a + 1;
            return { text: s.slice(from, this.i), variable: false };
          }
          const end = a >= 0 ? a : b;
          this.nested(s.slice(open + 1, end), open + 1);
          this.i = end + 1;
          return { text: s.slice(from, this.i), variable: false };
        }
        if (s[this.i + 1] === "{") {
          const end = matchBrace(s, this.i + 1);
          if (end < 0) {
            this.out.errors.push("${\u2026} sin cerrar");
            this.i = s.length;
            return { text: s.slice(from), variable: true };
          }
          this.expansionsIn(s.slice(this.i + 2, end), this.i + 2);
          this.i = end + 1;
          const inner = s.slice(from + 2, end);
          const plain = /^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])(?::?-[^${}()`]*)?$/.test(inner);
          this.log(s.slice(from, this.i));
          return { text: s.slice(from, this.i), variable: plain };
        }
        const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i, this.i + 80));
        if (m) {
          this.i += m[0].length;
          const named = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(m[0]);
          this.log(m[0]);
          return { text: named ? `\${${named[1]}}` : m[0], variable: true };
        }
        this.i++;
        this.log("$");
        return { text: "$", variable: false };
      }
      doubleQuoted() {
        const s = this.s;
        this.i++;
        const wasDouble = this.inDouble;
        this.inDouble = true;
        let text = "";
        let dynamic = false;
        let literal = false;
        let vars = 0;
        let run = -1;
        const flush = () => {
          if (run >= 0) this.mask(run, this.i);
          run = -1;
        };
        for (; ; ) {
          if (this.i >= s.length) {
            this.out.errors.push("comilla doble sin cerrar");
            flush();
            break;
          }
          const c = s[this.i];
          if (c === '"') {
            flush();
            this.i++;
            break;
          }
          if (c !== "$" && c !== "`" && run < 0) run = this.i;
          if (c === "\\") {
            const n = s[this.i + 1];
            if (n === "\n") {
              this.i += 2;
            } else if (n !== void 0 && '$`"\\'.includes(n)) {
              text += n;
              literal = true;
              this.i += 2;
            } else {
              text += c;
              literal = true;
              this.i++;
            }
          } else if (c === "$" || c === "`") {
            flush();
            const r = this.expansion();
            text += r.text;
            dynamic = true;
            if (r.variable) vars++;
            else literal = true;
          } else {
            text += c;
            this.log(c);
            literal = true;
            this.i++;
          }
        }
        this.inDouble = wasDouble;
        return { text, dynamic, onlyVariable: vars === 1 && !literal };
      }
    };
    MAX_NESTING = 48;
  }
});

// src/gate/protected-read.ts
function mentionsProtected(command, paths) {
  const has = (s) => paths.some((p) => s.includes(p));
  const scan2 = scanShell(command);
  const decodedHit = scan2.commands.some((c) => has(textOf(c, { kind: "other" })));
  if (!has(command) && !decodedHit) return false;
  if (scan2.errors.length > 0) return true;
  const classes = scan2.commands.map(classify);
  const anyFree = classes.some((c) => c.kind === "free");
  const anyOther = classes.some((c) => c.kind === "other") || scan2.loopVars.length > 0;
  if (!anyOther) {
    return scan2.commands.some((cmd, i) => classes[i].kind === "free" && has(textOf(cmd, classes[i])));
  }
  if (!anyFree) return true;
  return scan2.commands.some((cmd, i) => has(textOf(cmd, classes[i])));
}
function textOf(cmd, cls) {
  const free = cls.kind === "free" ? cls.values : /* @__PURE__ */ new Set();
  const parts = [];
  for (const a of cmd.assigns) parts.push(a.value.text);
  cmd.words.forEach((w, i) => {
    if (!free.has(i)) parts.push(w.text);
  });
  for (const r of cmd.redirects) if (r.target) parts.push(r.target.text);
  if (!(cls.kind === "free" && cls.stdinFree)) for (const h of cmd.heredocs) parts.push(h.body);
  return parts.join("\n");
}
function classify(cmd) {
  const free = freeText(cmd);
  if (free) return free;
  return isSafeRead(cmd) ? { kind: "safe" } : { kind: "other" };
}
function isSafeRead(cmd) {
  if (cmd.assigns.length > 0 || cmd.words.length === 0) return false;
  if (cmd.words.some((w) => w.opaque || SUBST.test(w.text))) return false;
  for (const r of cmd.redirects) {
    if (r.writes && !(r.target && !r.target.dynamic && r.target.text === "/dev/null")) return false;
    if (r.target && (r.target.opaque || SUBST.test(r.target.text))) return false;
  }
  const [name, ...args] = cmd.words.map((w) => w.text);
  if (cmd.words[0].dynamic) return false;
  switch (name) {
    case "cat":
    case "head":
    case "tail":
    case "wc":
    case "ls":
    case "stat":
    case "diff":
    case "grep":
    case "jq":
      return true;
    case "rg":
      return !rgExecutes(args);
    case "file":
      return !args.some((a) => isFileCompile(a));
    case "find":
      return !args.some((a) => FIND_BAD.has(a));
    case "git":
      return isSafeGit(args);
    case "gh":
      return isSafeGh(args);
    default:
      return false;
  }
}
function rgExecutes(args) {
  return args.some((a) => a.startsWith("--pre") || a.startsWith("--hostname-bin"));
}
function isFileCompile(a) {
  if (/^-[A-Za-z]+$/.test(a)) return a.includes("C");
  if (!a.startsWith("--")) return false;
  const name = a.split("=")[0];
  return name.length >= 3 && "--compile".startsWith(name);
}
function flagsOk(args, spec) {
  const value2 = new Set(spec.value);
  const bool = new Set(spec.bool);
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (positional || !a.startsWith("-") || a === "-") continue;
    if (a === "--") {
      positional = true;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (eq < 0 ? bool.has(name) || value2.has(name) : value2.has(name)) continue;
      return false;
    }
    if (spec.numeric && /^-\d+$/.test(a)) continue;
    if (bool.has(a) || a.length <= 2 && value2.has(a)) continue;
    if (a.length > 2 && value2.has(a.slice(0, 2))) continue;
    if (spec.cluster && /^-[A-Za-z]+$/.test(a) && [...a.slice(1)].every((c) => spec.cluster.includes(c))) continue;
    return false;
  }
  return true;
}
function isSafeGit(args) {
  let i = 0;
  for (; ; ) {
    if (args[i] === "--no-pager") i++;
    else if (args[i] === "-C" && args[i + 1] !== void 0) i += 2;
    else break;
  }
  const sub = args[i];
  if (!sub) return false;
  const spec = GIT[sub];
  return !!spec && flagsOk(args.slice(i + 1), spec);
}
function isSafeGh(args) {
  const [area, action, ...rest] = args;
  if (area === "api") return isSafeGhApi([action, ...rest].filter((x) => x !== void 0));
  if (area === "pr" && (action === "view" || action === "diff") || area === "issue" && action === "view") {
    return flagsOk(rest, GH_VIEW);
  }
  return false;
}
function isSafeGhApi(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let m;
    if (a === "-X" || a === "--method") m = args[++i];
    else if (a.startsWith("--method=")) m = a.slice(9);
    else if (a.startsWith("-X")) m = a.slice(2);
    if (a === "-X" || a === "--method" || a.startsWith("--method=") || a.startsWith("-X")) {
      if (m === void 0 || m.toUpperCase() !== "GET") return false;
      continue;
    }
    if (a === "--" || a.startsWith("--header") || a.startsWith("-H") && !a.startsWith("--")) return false;
    rest.push(a);
  }
  if (rest.includes("graphql")) return false;
  return flagsOk(rest, GH_API);
}
function freeText(cmd) {
  if (cmd.assigns.length > 0 || cmd.words.length === 0) return void 0;
  const w = cmd.words.map((x) => x.text);
  if (cmd.words[0].dynamic) return void 0;
  const values = /* @__PURE__ */ new Set();
  let stdinFree = false;
  if (w[0] === "git") {
    let i = 1;
    for (; ; ) {
      if (w[i] === "--no-pager") i++;
      else if (w[i] === "-C" && w[i + 1] !== void 0) i += 2;
      else break;
    }
    if (w[i] !== "commit" && w[i] !== "tag") return void 0;
    for (let k = i + 1; k < w.length; k++) {
      const a = w[k];
      if (a === "--") break;
      const short = /^-[asvneqf]*m(.*)$/.exec(a);
      if (short) {
        if (short[1]) values.add(k);
        else if (w[k + 1] !== void 0) values.add(++k);
      } else if (a === "--message") {
        if (w[k + 1] !== void 0) values.add(++k);
      } else if (a.startsWith("--message=")) values.add(k);
      else if (a === "-F" && w[k + 1] === "-" || a === "-F-" || a === "--file" && w[k + 1] === "-" || a === "--file=-") {
        stdinFree = true;
        if (a === "-F" || a === "--file") k++;
      } else if (COMMIT_VALUE_FLAGS.has(a) || a === "-u" && w[i] === "tag") {
        k++;
      }
    }
  } else if (w[0] === "gh") {
    const [, area, action] = w;
    const ok = (area === "pr" || area === "issue" || area === "release") && (action === "create" || action === "edit" || action === "comment");
    if (!ok) return void 0;
    for (let k = 3; k < w.length; k++) {
      const a = w[k];
      if (["--title", "--body", "--notes", "-t", "-b", "-n"].includes(a)) {
        if (w[k + 1] !== void 0) values.add(++k);
      } else if (/^--(title|body|notes)=/.test(a)) values.add(k);
      else if (/^-[tbn]./.test(a)) values.add(k);
      else if (["--body-file", "-F", "--notes-file"].includes(a) && w[k + 1] === "-") {
        stdinFree = true;
        k++;
      } else if (/^--(body|notes)-file=-$/.test(a)) stdinFree = true;
    }
  } else return void 0;
  return { kind: "free", values, stdinFree };
}
var SUBST, FIND_BAD, DIFF_COMMON, GIT, GH_API, GH_VIEW, COMMIT_VALUE_FLAGS;
var init_protected_read = __esm({
  "src/gate/protected-read.ts"() {
    "use strict";
    init_shell_scan();
    SUBST = /\$\(|`|<\(|>\(/;
    FIND_BAD = /* @__PURE__ */ new Set([
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-delete",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls"
    ]);
    DIFF_COMMON = [
      "--stat",
      "--name-only",
      "--name-status",
      "--shortstat",
      "--numstat",
      "--summary",
      "--raw",
      "-p",
      "--patch",
      "--no-patch",
      "-s",
      "--no-color",
      "--color",
      "-w",
      "--ignore-all-space",
      "-b",
      "--ignore-space-change",
      "--cached",
      "--staged",
      "--check",
      "--quiet",
      "--exit-code",
      "--minimal",
      "--histogram",
      "-M",
      "--no-renames",
      "--oneline",
      "--abbrev-commit",
      "--no-abbrev",
      "--full-index",
      "--stat-only"
    ];
    GIT = {
      show: { bool: DIFF_COMMON, value: ["--format", "--pretty", "--unified", "-U", "--diff-filter", "--abbrev"] },
      diff: { bool: DIFF_COMMON, value: ["--format", "--pretty", "--unified", "-U", "--diff-filter", "--abbrev"] },
      log: {
        bool: [
          ...DIFF_COMMON,
          "--all",
          "--graph",
          "--decorate",
          "--follow",
          "--merges",
          "--no-merges",
          "--first-parent",
          "--reverse",
          "-i",
          "--regexp-ignore-case",
          "--no-decorate",
          "--topo-order",
          "--date-order",
          "--all-match"
        ],
        value: [
          "--format",
          "--pretty",
          "--unified",
          "-U",
          "--diff-filter",
          "--abbrev",
          "-n",
          "--max-count",
          "--since",
          "--until",
          "--after",
          "--before",
          "--author",
          "--committer",
          "--grep",
          "--date",
          "-S",
          "-G"
        ],
        numeric: true
      },
      status: {
        bool: ["-s", "--short", "-b", "--branch", "--porcelain", "--long", "--ignored", "-u", "--untracked-files"],
        value: ["--porcelain", "--untracked-files", "-u", "--ignored"]
      },
      "ls-files": {
        bool: [
          "-s",
          "--stage",
          "-m",
          "--modified",
          "-o",
          "--others",
          "-c",
          "--cached",
          "-d",
          "--deleted",
          "-z",
          "--exclude-standard",
          "--error-unmatch",
          "--full-name",
          "-t"
        ],
        value: []
      },
      "cat-file": { bool: ["-p", "-t", "-s", "-e"], value: [] },
      blame: { bool: ["-l", "-s", "-e", "--porcelain", "--line-porcelain", "-w", "-M", "--show-email"], value: ["-L"] },
      "rev-parse": {
        bool: ["--show-toplevel", "--verify", "--git-dir", "--is-inside-work-tree", "--abbrev-ref", "--symbolic-full-name", "--short"],
        value: ["--short", "--abbrev-ref"]
      },
      grep: {
        bool: [
          "-n",
          "-i",
          "-E",
          "-F",
          "-w",
          "-l",
          "-L",
          "-c",
          "-h",
          "-H",
          "-v",
          "-I",
          "-q",
          "-r",
          "--cached",
          "--line-number",
          "--ignore-case",
          "--extended-regexp",
          "--fixed-strings",
          "--word-regexp",
          "--count",
          "--name-only",
          "--files-with-matches",
          "--recursive",
          "--no-color",
          "--color",
          "--untracked",
          "-a",
          "--text"
        ],
        // `-f <archivo>` lee los patrones de un archivo: es lectura (como `-e`, la forma suelta no consume el argumento siguiente).
        value: ["-e", "-f", "-A", "-B", "-C", "--max-depth"],
        cluster: "niEFwlLchHvIqra"
      }
    };
    GH_API = {
      bool: ["--paginate", "--slurp", "-i", "--include", "--silent", "--verbose", "--cache"],
      value: ["-q", "--jq", "-t", "--template", "--hostname", "--cache"]
    };
    GH_VIEW = {
      bool: ["--comments", "-c", "--patch", "--name-only", "--color"],
      value: ["--json", "-q", "--jq", "-t", "--template", "-R", "--repo", "--color"]
    };
    COMMIT_VALUE_FLAGS = /* @__PURE__ */ new Set([
      "-t",
      "-C",
      "-c",
      "-F",
      "--author",
      "--date",
      "--trailer",
      "--squash",
      "--fixup",
      "--template",
      "--file",
      "--reuse-message",
      "--reedit-message",
      "--cleanup",
      "--local-user"
    ]);
  }
});

// src/gate/git-guard.ts
import { realpathSync as realpathSync3 } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute3, join as join2, resolve as resolve3 } from "node:path";
function mentionsCommitOrPush(text, bounded = true) {
  for (const seg of text.split(/[;&|\n]+/)) {
    const m = bounded ? FIRST_GIT.exec(seg) : UNBOUNDED_GIT.exec(seg);
    if (m && COMMIT_OR_PUSH_AFTER.test(seg.slice(m.index + 3))) return true;
  }
  return false;
}
function sortExecutes(args) {
  return args.some((a) => {
    if (!a.startsWith("--")) return false;
    const name = a.split("=")[0];
    return name.length >= 4 && "--compress-program".startsWith(name);
  });
}
function isInert(name, args) {
  const t = args.map((a) => a.text);
  if (name === "rg") return !rgExecutes(t);
  if (name === "sort") return !sortExecutes(t);
  return INERT.has(name);
}
function textRule(ctx, text) {
  const t = text ?? (ctx.cur ? simpleText(ctx.cur) : "");
  if (mentionsCommitOrPush(t)) ctx.textual = true;
  if (mentionsRelease(t)) ctx.relNested = true;
}
function tagLong(name) {
  const exact = TAG_LONG[name];
  if (exact) return { full: name, kind: exact };
  const cands = Object.keys(TAG_LONG).filter((k) => k.startsWith(name));
  if (cands.length === 0) return void 0;
  const kinds = new Set(cands.map((k) => TAG_LONG[k]));
  if (cands.length === 1 || kinds.size === 1) return { full: cands[0], kind: TAG_LONG[cands[0]] };
  return void 0;
}
function normalizeTagArgs(args) {
  let end = false;
  return args.map((a) => {
    if (end || !a.startsWith("--") || a === "--") {
      if (a === "--") end = true;
      return a;
    }
    const eq = a.indexOf("=");
    const l = tagLong(eq < 0 ? a : a.slice(0, eq));
    return l ? l.full + (eq < 0 ? "" : a.slice(eq)) : a;
  });
}
function tagListsOnly(args, piped = false) {
  let read = false;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      positional ||= i + 1 < args.length;
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const l = tagLong(eq < 0 ? a : a.slice(0, eq));
      if (!l || l.kind === "write") return false;
      if (l.kind === "read") read = true;
      else if (l.kind === "value" && eq < 0) i += 1;
    } else if (a.length > 1 && a.startsWith("-")) {
      const body = a.slice(1).replace(/n\d+/g, "n");
      if (!/^[lnvdi]+$/.test(body)) return false;
      if (/[lnvd]/.test(body)) read = true;
    } else positional = true;
  }
  return read || !piped && !positional;
}
function tagIsRead(rest, piped) {
  const args = [];
  for (const raw of rest.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []) {
    const unq = raw.replace(/"[^"]*"|'[^']*'/g, "");
    const cut = unq.search(/[)`;]/);
    if (cut === 0) break;
    args.push(raw !== unq ? "Q" : cut > 0 ? unq.slice(0, cut) : unq);
    if (cut > 0) break;
  }
  return tagListsOnly(normalizeTagArgs(args), piped);
}
function ghReleaseIsWrite(rest) {
  const re = /(?<![\w.\/-])release(?![\w.\/-])/g;
  for (let m = re.exec(rest); m; m = re.exec(rest)) {
    const before = rest.slice(0, m.index);
    if (/(?:^|\s)(?:-w|--workflow)(?:\s+|=)["']?$/.test(before)) continue;
    const after = rest.slice(m.index + 7).trimStart();
    if (/^["']?(?:view|list|ls|download)(?![\w-])/.test(after)) continue;
    return true;
  }
  return false;
}
function mentionsRelease(text) {
  for (const seg of text.split(/[;&|\n]+/)) {
    const g = /git\b/.exec(seg);
    if (g) {
      const after = seg.slice(g.index + 3);
      const re = /\s(tag|push)\b/g;
      for (let m = re.exec(after); m; m = re.exec(after)) {
        if (m[1] === "push" || !tagIsRead(after.slice(m.index + m[0].length), /\b(?:xargs|parallel)\b/.test(seg.slice(0, g.index)))) return true;
      }
    }
    const h = /gh\b/.exec(seg);
    if (h && ghReleaseIsWrite(seg.slice(h.index + 2))) return true;
  }
  return false;
}
function pointsToDotGit(text, anywhere = false) {
  if (DOT_GIT_PATH.test(text) || GIT_DIR_EXPANSION.test(text)) return true;
  return anywhere && (DOT_GIT_ANYWHERE.test(text) || /\$\{?GIT_(?:COMMON_)?DIR\b|--(?:absolute-)?git-(?:common-)?dir|--git-path/.test(text));
}
function expandBraces(text, budget = 64) {
  const m = /\{([^{}]*)\}/.exec(text);
  if (!m || budget <= 1) return [text];
  const inner = m[1];
  const alts = /^-?\d+\.\.-?\d+$/.test(inner) ? [inner.split("..")[0]] : inner.includes(",") ? inner.split(",") : [inner];
  const out = [];
  for (const a of alts) {
    for (const e of expandBraces(text.slice(0, m.index) + a + text.slice(m.index + m[0].length), budget / alts.length)) {
      out.push(e);
      if (out.length >= 64) return out;
    }
  }
  return out;
}
function globMatches(pat, text) {
  let reach = new Array(text.length + 1).fill(false);
  reach[0] = true;
  for (let p = 0; p < pat.length; p++) {
    const ch = pat[p];
    const next = new Array(text.length + 1).fill(false);
    if (ch === "*") {
      let on = false;
      for (let j = 0; j <= text.length; j++) {
        on = on || reach[j];
        next[j] = on;
      }
    } else {
      let set;
      if (ch === "[") {
        const end = pat.indexOf("]", p + 2);
        if (end < 0) return true;
        let body = pat.slice(p + 1, end);
        const neg = body[0] === "!" || body[0] === "^";
        if (neg) body = body.slice(1);
        set = (c) => classHas(body, c) !== neg;
        p = end;
      } else if (ch === "?") set = () => true;
      else {
        const lit = ch;
        set = (c) => c === lit;
      }
      for (let j = 0; j < text.length; j++) if (reach[j] && set(text[j])) next[j + 1] = true;
    }
    reach = next;
  }
  return reach[text.length];
}
function classHas(body, c) {
  for (let k = 0; k < body.length; k++) {
    if (body[k + 1] === "-" && k + 2 < body.length) {
      if (c >= body[k] && c <= body[k + 2]) return true;
      k += 2;
    } else if (body[k] === c) return true;
  }
  return false;
}
function componentMayBeDotGit(c) {
  if (c === ".git") return true;
  if (!/[*?[]/.test(c)) return false;
  if ((c[0] === "*" || c[0] === "?") && !c.startsWith(".")) return false;
  if (c[0] === "[" && !/^\[[^\]]*\./.test(c)) return false;
  return globMatches(c, ".git");
}
function mayExpandToDotGit(text) {
  const word = text.replace(/^[A-Za-z_]+=/, "");
  if ((word.match(/\{[^{}]*\}/g)?.length ?? 0) > 8) return true;
  return expandBraces(word).some((alt) => alt.split("/").some(componentMayBeDotGit));
}
function scanBash(command, enforce, where = {}) {
  const ctx = {
    enforce,
    push: false,
    commit: false,
    dirs: [],
    sawGit: false,
    textual: false,
    nonInert: false,
    unreadable: false,
    stdinExec: false,
    aliasSeen: false,
    surface: false,
    opaque: 0,
    relNested: false,
    homeAssigned: false,
    cwd: where.cwd ?? UNKNOWN_ROOT,
    tops: where.tops && where.tops.length > 0 ? where.tops : [UNKNOWN_ROOT]
  };
  try {
    scanInto(command, ctx);
  } catch (err) {
    ctx.unreadable = true;
    if (enforce || /\.g|git_dir|git-dir/i.test(command)) {
      deny(ctx, `el gate no pudo leer el comando (${err instanceof Error ? err.name : "error"})`, AMBIGUOUS_NEXT);
    }
  }
  if (ctx.stdinExec && mentionsCommitOrPush(command)) ctx.textual = true;
  return {
    ...ctx.denial ? { denial: ctx.denial } : {},
    push: ctx.push,
    commit: ctx.commit,
    dirs: ctx.dirs,
    textual: ctx.textual,
    nonInert: ctx.nonInert || ctx.unreadable,
    unreadable: ctx.unreadable,
    stdinExec: ctx.stdinExec,
    evalSurface: ctx.surface,
    relNested: ctx.relNested
  };
}
function chainHit(segment, steps) {
  let from = 0;
  for (const re of steps) {
    re.lastIndex = from;
    const m = re.exec(segment);
    if (!m) return false;
    from = m.index + m[0].length;
  }
  return true;
}
function beltHit(command) {
  const decoded = command.replace(/\$'((?:[^'\\]|\\.)*)'/g, (_m, body) => decodeAnsi(body));
  for (const variant of [command, decoded, decoded.replace(/['"\\]/g, "")]) {
    for (const seg of variant.split(/[;&|\n]+/)) {
      if (chainHit(seg, [WORD_GIT, WORD_GREP, SHORT_O]) || chainHit(seg, [WORD_GIT, WORD_DIFFTOOL, SHORT_X])) {
        return "git grep -O / difftool -x";
      }
    }
    const lower = variant.toLowerCase().replace(HOOKS_PATH_READ, "git config --get");
    const hit = BELT.exec(lower);
    if (hit) return hit[0];
    for (const seg of lower.split(/[;&|\n]+/)) {
      if (chainHit(seg, [WORD_GIT, WORD_CONFIG, CONFIG_WRITE_VERB])) return "git config (escribir)";
    }
  }
  return void 0;
}
function scanInto(command, ctx) {
  const { enforce } = ctx;
  if (enforce) {
    if (command.length > MAX_COMMAND_LENGTH) {
      deny(ctx, `el comando es demasiado largo para leerlo (${command.length} caracteres)`, AMBIGUOUS_NEXT);
      return;
    }
    const word = beltHit(command);
    if (word) {
      deny(
        ctx,
        `el comando nombra \xAB${word}\xBB: con el hook de git en enforce no se desactiva ni se redirige el hook, ni se hace que git corra un comando por entorno u opci\xF3n`,
        HOOK_NEXT
      );
      return;
    }
  }
  const scan2 = scanShell(command);
  if (scan2.errors.length > 0) ctx.unreadable = true;
  if (/\$\(\(|(?:^|[;&|(\s])\(\(/.test(command)) ctx.surface = true;
  if (scan2.ansiQuote || scan2.bare.some((t) => GLOB_CODE.test(t)) || // Lo que el lector no cierra no se enmascara: nada de `inert` si hubo un error de lectura.
  GLOB_CODE.test(scan2.errors.length > 0 ? command : maskInert(command, scan2.inert)) || scan2.expandable.some((t) => evaluatingExpansion(t))) {
    ctx.surface = true;
  }
  processScan(scan2, ctx, 0);
  if (ctx.surface) {
    ctx.nonInert = true;
    const decoded = scan2.commands.map(simpleText).join("\n");
    if (surfaceCommit(command) || surfaceCommit(decoded)) ctx.textual = true;
  }
  for (const v of scan2.loopVars) hazardAssign(v, ctx);
  if (!ctx.denial && enforce && ctx.homeAssigned && ctx.sawGit) {
    deny(ctx, "el comando cambia HOME o XDG_CONFIG_HOME y corre git: git leer\xEDa otra config (con otro core.hooksPath)", HOOK_NEXT);
  }
  if (!ctx.denial && enforce && scan2.errors.length > 0) {
    deny(
      ctx,
      `el gate no puede leer el comando (${scan2.errors[0]})`,
      "simplific\xE1 el comando (comillas y par\xE9ntesis balanceados, poco anidamiento; para un mensaje de commit us\xE1 -F <archivo>)"
    );
  }
}
function deny(ctx, reason, next) {
  ctx.denial ??= { reason, next };
}
function processScan(scan2, ctx, depth) {
  if (depth > 8) {
    if (ctx.enforce) deny(ctx, "el comando est\xE1 demasiado anidado para leerlo", AMBIGUOUS_NEXT);
    return;
  }
  for (const c of scan2.commands) {
    processSimple(c, ctx, depth);
    if (ctx.denial) return;
  }
}
function nestedOpaque(src, ctx, depth) {
  ctx.opaque++;
  try {
    nested2(src, ctx, depth);
  } finally {
    ctx.opaque--;
  }
}
function nested2(src, ctx, depth) {
  const inner = scanShell(src, depth + 1);
  if (inner.errors.length > 0) ctx.unreadable = true;
  if (ctx.enforce && inner.errors.length > 0) {
    deny(ctx, `el gate no puede leer un comando anidado (${inner.errors[0]})`, AMBIGUOUS_NEXT);
    return;
  }
  processScan(inner, ctx, depth + 1);
}
function processSimple(sc, ctx, depth) {
  for (const r of sc.redirects) {
    if (!r.writes || !r.target) continue;
    if (pointsToDotGit(r.target.text) || r.target.dynamic && mayExpandToDotGit(r.target.text)) {
      deny(ctx, `una redirecci\xF3n escribe dentro de .git (${clip(r.target.text)})`, DOTGIT_NEXT);
      return;
    }
  }
  for (const a of sc.assigns) {
    hazardAssign(a.name, ctx);
    if (ctx.enforce && pointsToDotGit(a.value.text, true)) {
      deny(ctx, `la variable ${a.name} apunta a .git: un destino armado con ella no se puede verificar`, DOTGIT_NEXT);
    }
  }
  if (ctx.denial) return;
  if (sc.words.length === 0) return;
  let ws = sc.words;
  let peeled = 0;
  for (; ; ) {
    const w = ws[0];
    if (!staticName(w)) {
      ctx.nonInert = true;
      markTextual(sc, ctx);
      if (ws.some((x, k) => k > 0 && GATED_SUB.test(x.text))) {
        ctx.commit = true;
        ctx.push = true;
      }
      if (ctx.enforce) deny(ctx, `el nombre del comando no se puede resolver a un literal (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    const name2 = base(w);
    if (!WRAPPERS2.has(name2)) break;
    if (++peeled > MAX_WRAPPERS) {
      deny(ctx, `m\xE1s de ${MAX_WRAPPERS} envoltorios apilados (env, sudo, xargs\u2026): el gate no puede leer el comando`, AMBIGUOUS_NEXT);
      return;
    }
    if (name2 === "xargs" || name2 === "parallel" || name2 === "watch") ctx.stdinExec = true;
    const rest = ws.slice(1);
    for (const [k, a] of rest.entries()) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.text);
      if (m) hazardAssign(m[1], ctx);
      else if (ctx.enforce && /\s/.test(a.text) && HAZARD_ENV_IN_TEXT.test(a.text)) {
        deny(ctx, "el comando asigna una variable de git que redirige el repo o la config", REPO_NEXT);
      }
      if (name2 === "env") {
        const attached = /^(?:-S|--split-string=)(.+)$/s.exec(a.text);
        if (attached) nested2(attached[1], ctx, depth);
        else if (a.text === "-S" || a.text === "--split-string") {
          const next = rest[k + 1];
          if (next) nested2(next.text, ctx, depth);
        }
      }
    }
    if (ctx.denial) return;
    ws = skipWrapperArgs(rest);
    const head = ws[0];
    if (head && !WRAPPERS2.has(base(head)) && base(head) !== "git" && !SHELLS.has(base(head)) && base(head) !== "eval") {
      const at = ws.findIndex((x) => base(x) === "git" || SHELLS.has(base(x)));
      if (at > 0) ws = ws.slice(at);
    }
    if (ws.length === 0) return;
  }
  const cmd = ws[0];
  const name = base(cmd);
  const args = ws.slice(1);
  const inert = isInert(name, args);
  if (!inert) ctx.nonInert = true;
  if (ASSIGNERS.has(name)) {
    for (const a of args) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(a.text);
      if (m) hazardAssign(m[1], ctx);
    }
    if (ctx.denial) return;
  }
  if (name === "read" || name === "mapfile" || name === "readarray" || name === "printf" || name === "getopts") {
    const names = name === "printf" ? args.slice(args.findIndex((a) => a.text === "-v") + 1, args.findIndex((a) => a.text === "-v") + 2) : args;
    if (name !== "printf" || args.some((a) => a.text === "-v")) {
      for (const a of names) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(a.text)) hazardAssign(a.text, ctx);
    }
    if (ctx.denial) return;
  }
  if (name === "gh" && args[0]?.text === "release" && ctx.opaque > 0) ctx.relNested = true;
  if (name === "git") {
    ctx.sawGit = true;
    ctx.cur = sc;
    if (args.some((a) => a.text.includes("ext::"))) textRule(ctx);
    gitCommand(args, ctx, depth);
    return;
  }
  if (name === "eval") {
    nested2(args.map((a) => a.text).join(" "), ctx, depth);
    return;
  }
  if (name === "alias" && args.some((a) => a.text.includes("="))) ctx.aliasSeen = true;
  if (SURFACE_NAMES.has(name) && !(name === "." && args.length === 0) || name === "set" && args.some((a) => /^-[A-Za-z]*x|^xtrace$/.test(a.text))) ctx.surface = true;
  if (name === "printf" && args.some((a) => a.text === "-v")) ctx.surface = true;
  if (EVAL_BUILTINS.has(name) && args.some((a) => !a.dynamic && /\$\(|`/.test(a.text))) ctx.surface = true;
  if (name === "alias" && ctx.enforce && args.some((a) => a.text.includes("="))) {
    deny(ctx, "el comando define un alias: puede hacer que otro nombre corra git con otras opciones", AMBIGUOUS_NEXT);
    return;
  }
  if (name === "source" || name === ".") {
    const target = args[0];
    if (!target && name === "source" || target && target.dynamic || target && /^[<>]\(|^\/dev\/(?:stdin|fd)/.test(target.text)) ctx.stdinExec = true;
    if (ctx.enforce && target && (target.dynamic || /^[<>]\(/.test(target.text))) {
      deny(ctx, `source lee un script que el gate no puede resolver (${clip(target.text)})`, SHELL_NEXT);
      return;
    }
  }
  let resolved = name === "eval";
  if (SHELLS.has(name)) {
    resolved = shellCommand(name, args, sc, ctx, depth);
    if (ctx.denial) return;
  }
  if (INTERPRETERS.test(name) && (!args.some((a) => !a.text.startsWith("-")) || args.some((a) => a.text === "-"))) {
    ctx.stdinExec = true;
  }
  if (!resolved && name !== "git" && name !== "gh" && !inert) {
    markTextual(sc, ctx);
    if (ctx.aliasSeen && args.some((a) => GATED_SUB.test(a.text))) {
      ctx.commit = true;
      ctx.push = true;
    }
  }
  if (name === "find") {
    const at = args.findIndex((a) => FIND_EXEC.has(a.text));
    if (at >= 0) {
      const end = args.findIndex((a, k) => k > at && (a.text === ";" || a.text === "+"));
      const inner = args.slice(at + 1, end < 0 ? void 0 : end);
      if (inner.length > 0) processSimple({ assigns: [], words: inner, redirects: [], heredocs: [] }, ctx, depth + 1);
      if (ctx.denial) return;
    }
  }
  if (name === "cd" || name === "pushd") {
    if (args.some((a) => pointsToDotGit(a.text) || a.dynamic && mayExpandToDotGit(a.text))) {
      deny(ctx, "el comando entra a .git: ah\xED cualquier escritura relativa cae dentro del repo", DOTGIT_NEXT);
      return;
    }
    const dir = args.find((a) => !a.text.startsWith("-"));
    if (dir && !dir.dynamic) ctx.dirs.push(dir.text);
    if (dir && !dir.opaque) ctx.cwd = resolveIn(ctx.cwd, dir.text);
  }
  const wide = recursiveWrite(name, args, sc, ctx);
  if (wide) {
    deny(ctx, wide, WIDE_NEXT);
    return;
  }
  if (writesNaming(name, args)) {
    const anywhere = INTERPRETERS.test(name);
    const candidates = COPIERS.has(name) ? copyTargets(args) : args;
    const hit = candidates.find((a) => pointsToDotGit(a.text, anywhere) || a.dynamic && mayExpandToDotGit(a.text));
    if (hit) {
      deny(ctx, `el comando ${name} escribe o puede escribir dentro de .git (${clip(hit.text)})`, DOTGIT_NEXT);
      return;
    }
  }
}
function staticName(w) {
  return !w.dynamic || w.text === "[" || w.text === "[[";
}
function shellCommand(name, args, sc, ctx, depth) {
  let script;
  let readsStdin = false;
  let k = 0;
  while (k < args.length) {
    const t = args[k].text;
    if (t === "--") {
      k++;
      break;
    }
    if (!/^[-+]/.test(t)) break;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(t)) {
      let j = k + 1;
      while (j < args.length && (args[j].text === "--" || /^[-+]\w$/.test(args[j].text))) j++;
      script = args[j];
      k = j + 1;
      break;
    }
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(t)) readsStdin = true;
    if (/^[-+][oO]$/.test(t)) k++;
    k++;
  }
  if (script) {
    nested2(script.text, ctx, depth);
    return true;
  }
  const file = args[k];
  const heredocs = sc.heredocs.length > 0 && !sc.redirects.some((r) => r.op === "<<<");
  if (file && !readsStdin && !file.dynamic && !/^[<>]\(/.test(file.text)) return false;
  if (heredocs && !readsStdin) {
    for (const h of sc.heredocs) nested2(h.body, ctx, depth);
    return true;
  }
  ctx.stdinExec = true;
  if (ctx.enforce) {
    deny(ctx, `${name} lee un script por stdin, here-string o process substitution: el gate no lo puede leer`, SHELL_NEXT);
  }
  return false;
}
function simpleText(sc) {
  return [
    ...sc.assigns.map((a) => a.value.text),
    sc.words.map((w) => w.text).join(" "),
    ...sc.redirects.flatMap((r) => r.target ? [r.target.text] : []),
    ...sc.heredocs.map((h) => h.body)
  ].join("\n");
}
function markTextual(sc, ctx) {
  if (mentionsCommitOrPush(simpleText(sc))) ctx.textual = true;
}
function writesNaming(name, args) {
  if (!READ_ONLY.has(name)) return true;
  if (name === "sed") return args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a.text));
  if (name === "find") return args.some((a) => FIND_WRITES.has(a.text) || FIND_EXEC.has(a.text));
  if (name === "sort") return args.some((a) => /^-[A-Za-z]*o|^--o/.test(a.text));
  if (name === "tree") return args.some((a) => /^-[A-Za-z]*o/.test(a.text));
  if (name === "xxd") return shortFlags(args).includes("r") || hasLong(args, "-revert") || positionals(args).length >= 2;
  if (name === "uniq") return positionals(args).length >= 2;
  return false;
}
function resolveIn(cwd, p) {
  const expanded = p === "~" || p.startsWith("~/") ? join2(homedir(), p.slice(1)) : p;
  const abs = resolve3(isAbsolute3(expanded) ? "/" : cwd, expanded);
  try {
    return realpathSync3.native(abs);
  } catch {
    return abs;
  }
}
function coversTree(w, ctx) {
  const t = w.text;
  if (/^\$\{?PWD\}?(?:\/\.?)?$|^"?\$\(\s*(?:pwd|git\s+rev-parse\s+--show-(?:toplevel|cdup))\s*\)"?(?:\/\.?)?$/.test(t)) return true;
  if (pointsToDotGit(t) || w.dynamic && mayExpandToDotGit(t)) return true;
  if (w.opaque) return false;
  const abs = resolveIn(ctx.cwd, t);
  if (abs.split("/").includes(".git")) return true;
  return ctx.tops.some((top) => top === abs || top.startsWith(abs === "/" ? "/" : `${abs}/`));
}
function recursiveWrite(name, args, sc, ctx) {
  if (!ctx.enforce) return void 0;
  const flags = shortFlags(args);
  const dest = (words) => words.find((w) => coversTree(w, ctx));
  const say = (what, w) => `${what} sobre ${clip(w.text)} (el toplevel, un ancestro o algo con .git): puede pisar o borrar .git`;
  switch (name) {
    case "rm":
    case "unlink":
    case "rmdir":
      if (/[rR]/.test(flags) || hasLong(args, "--recursive")) {
        const hit = dest(positionals(args));
        if (hit) return say(`rm recursivo`, hit);
      }
      return void 0;
    case "cp":
    case "rsync":
    case "scp":
      if (/[raR]/.test(flags) || hasLong(args, "--recursive", "--archive")) {
        const hit = dest(copyTargets(args));
        if (hit) return say(`${name} recursivo`, hit);
      }
      return void 0;
    case "ditto": {
      const hit = dest(positionals(args).slice(-1));
      return hit ? say("ditto", hit) : void 0;
    }
    case "chmod":
    case "chown":
    case "chgrp":
      if (/R/.test(flags) || hasLong(args, "--recursive")) {
        const hit = dest(positionals(args));
        if (hit) return say(`${name} -R`, hit);
      }
      return void 0;
    case "tar":
    case "bsdtar":
    case "gtar": {
      const old = args[0] && /^[A-Za-z]+$/.test(args[0].text) ? args[0].text : "";
      if (!/x/.test(flags + old) && !hasLong(args, "--extract", "--get")) return void 0;
      const to = [];
      args.forEach((a, k) => {
        if (a.text === "-C" || a.text === "--directory") to.push(args[k + 1] ?? here(ctx));
        else if (a.text.startsWith("--directory=")) to.push({ ...a, text: a.text.slice("--directory=".length) });
        else if (/^-C.+/.test(a.text)) to.push({ ...a, text: a.text.slice(2) });
      });
      const hit = dest(to.length > 0 ? to : [here(ctx)]);
      return hit ? say("tar -x", hit) : void 0;
    }
    case "unzip": {
      const at = args.findIndex((a) => a.text === "-d");
      const hit = dest([args[at + 1] && at >= 0 ? args[at + 1] : here(ctx)]);
      return hit ? say("unzip", hit) : void 0;
    }
    case "cpio":
    case "pax": {
      if (name === "cpio" ? !/i/.test(flags) && !hasLong(args, "--extract") : !/r/.test(flags)) return void 0;
      const hit = dest([here(ctx)]);
      return hit ? say(name, hit) : void 0;
    }
    case "find": {
      const roots = [];
      for (const a of args) {
        if (/^(?:-[A-Za-z]|\(|!|,)/.test(a.text) && !/^-[HLP]$/.test(a.text)) break;
        if (!/^-[HLP]$/.test(a.text)) roots.push(a);
      }
      const hit = dest(roots.length > 0 ? roots : [here(ctx)]);
      if (!hit) return void 0;
      if (args.some((a) => a.text === "-delete")) return say("find -delete", hit);
      const at = args.findIndex((a) => FIND_EXEC.has(a.text));
      if (at >= 0) {
        const inner = args.slice(at + 1);
        const end = inner.findIndex((a) => a.text === ";" || a.text === "+");
        const cmd = (end < 0 ? inner : inner.slice(0, end))[0];
        const n = cmd ? base(cmd) : "";
        if (WRITERS.has(n) || SHELLS.has(n) || n === "sed" || n === "perl" || n === "xargs") return say(`find -exec ${n}`, hit);
      }
      return void 0;
    }
    default:
      void sc;
      return void 0;
  }
}
function copyTargets(args) {
  const out = [];
  const positional = args.filter((a) => !a.text.startsWith("-"));
  const last2 = positional.at(-1);
  if (last2) out.push(last2);
  args.forEach((a, k) => {
    if (a.text === "-t" || a.text === "--target-directory") {
      const v = args[k + 1];
      if (v) out.push(v);
    } else if (a.text.startsWith("--target-directory=")) {
      out.push({ ...a, text: a.text.slice("--target-directory=".length) });
    }
  });
  return out;
}
function stripHeredocBodies(text, scan2 = scanShell(text)) {
  const ranges = [];
  for (const c of scan2.commands) {
    for (const h of c.heredocs) {
      if (h.quoted && h.start >= 0 && h.end > h.start) ranges.push([h.start, h.end]);
    }
  }
  ranges.sort((a, b) => b[0] - a[0]);
  let out = text;
  let limit = text.length;
  for (const [a, b] of ranges) {
    if (b > limit) continue;
    out = out.slice(0, a) + out.slice(b);
    limit = a;
  }
  return out;
}
function maskInert(text, ranges) {
  if (ranges.length === 0) return text;
  const cut = new Uint8Array(text.length);
  for (const [a, b] of ranges) cut.fill(1, Math.max(0, a), Math.min(text.length, b));
  let out = "";
  for (let i = 0; i < text.length; i++) out += cut[i] ? "x" : text[i];
  return out;
}
function evaluatingExpansion(text) {
  if (ZSH_FLAGGED_PARAM.test(text)) return true;
  let i = text.indexOf("${");
  while (i >= 0) {
    if (!SIMPLE_EXPANSION.test(text.slice(i, i + 200))) return true;
    i = text.indexOf("${", i + 2);
  }
  return false;
}
function hazardAssign(name, ctx) {
  ctx.surface = true;
  if (EXEC_ENV.test(name)) ctx.nonInert = true;
  if (!ctx.enforce) return;
  if (HOME_ENV.has(name)) ctx.homeAssigned = true;
  else if (HAZARD_ENV.test(name)) {
    const hooks = /^GIT_CONFIG/.test(name);
    deny(
      ctx,
      hooks ? `el comando define ${name}: puede desactivar el hook de git (core.hooksPath)` : `el comando define ${name}: redirige el repositorio de git`,
      hooks ? HOOK_NEXT : REPO_NEXT
    );
  }
}
function skipWrapperArgs(rest) {
  let k = 0;
  while (k < rest.length) {
    const t = rest[k].text;
    if (t.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^\d+(?:\.\d+)?[smhd]?$/.test(t)) k++;
    else break;
  }
  return rest.slice(k);
}
function gitCommand(args, ctx, depth) {
  let i = 0;
  while (i < args.length && args[i].text.startsWith("-")) {
    const w = args[i];
    const t = w.text;
    const flag = t.split("=")[0];
    if (t === "-C") {
      const dir = args[i + 1];
      if (dir && !dir.dynamic) ctx.dirs.push(dir.text);
      i += 2;
    } else if (t === "-c") {
      configPair(args[i + 1], ctx, depth);
      i += 2;
    } else if (flag === "--config-env") {
      const value2 = t.includes("=") ? t.slice(t.indexOf("=") + 1) : args[i + 1]?.text;
      configPair(value2 === void 0 ? void 0 : { text: value2, dynamic: w.dynamic, opaque: w.opaque, bareVariable: false }, ctx, depth, true);
      i += t.includes("=") ? 1 : 2;
    } else if (ctx.enforce && /^-c./.test(t)) {
      deny(ctx, `git se corre con una opci\xF3n -c pegada a su valor (${clip(t)}): el gate no la lee`, AMBIGUOUS_NEXT);
      return;
    } else if (ctx.enforce && ["--git-dir", "--work-tree", "--namespace", "--bare", "--exec-path", "--super-prefix"].includes(flag)) {
      deny(ctx, `git se corre con ${flag}: redirige el repositorio`, REPO_NEXT);
      return;
    } else if (ctx.enforce && w.dynamic) {
      deny(ctx, `una opci\xF3n de git antes del subcomando no se puede leer (${clip(t)})`, AMBIGUOUS_NEXT);
      return;
    } else if (["--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path"].includes(t) && args[i + 1]) {
      i += 2;
    } else {
      i++;
    }
    if (ctx.denial) return;
  }
  const sub = args[i];
  if (!sub) return;
  const rest = args.slice(i + 1);
  if (sub.dynamic) {
    ctx.push = true;
    ctx.commit = true;
    if (ctx.enforce) deny(ctx, `el subcomando de git no se puede resolver a un literal (${clip(sub.text)})`, AMBIGUOUS_NEXT);
    return;
  }
  execOptions(sub.text, rest, ctx, depth);
  if (!KNOWN_SUBS.has(sub.text)) textRule(ctx);
  switch (sub.text) {
    case "push":
      if (ctx.opaque > 0) ctx.relNested = true;
      ctx.push = true;
      break;
    case "commit":
      ctx.commit = true;
      break;
    case "tag":
      if (ctx.opaque > 0) ctx.relNested = true;
      break;
    case "config":
      configCommand(rest, ctx, depth);
      break;
    case "remote":
      remoteCommand(rest, ctx);
      break;
    case "init":
      if (ctx.enforce && rest.some((a) => a.text.split("=")[0] === "--separate-git-dir")) {
        deny(ctx, "git init --separate-git-dir mueve el .git del repo: redirige el repositorio", REPO_NEXT);
      }
      break;
    case "submodule":
      if (rest[0]?.text === "foreach") nestedOpaque(rest.slice(1).filter((a) => !a.text.startsWith("-")).map((a) => a.text).join(" "), ctx, depth);
      break;
    case "bisect":
      if (rest[0]?.text === "run" && rest.length > 1) {
        processSimple({ assigns: [], words: rest.slice(1), redirects: [], heredocs: [] }, ctx, depth + 1);
      }
      break;
    case "filter-branch":
      for (const [k, a] of rest.entries()) {
        if (/^--[a-z-]+-filter$/.test(a.text) && rest[k + 1]) nestedOpaque(rest[k + 1].text, ctx, depth);
        else if (/^--[a-z-]+-filter=/.test(a.text)) nestedOpaque(a.text.slice(a.text.indexOf("=") + 1), ctx, depth);
      }
      break;
    default:
  }
}
function execOptions(sub, rest, ctx, depth) {
  const specs = EXEC_OPTIONS[sub];
  if (!specs) return;
  for (const [k, a] of rest.entries()) {
    const t = a.text;
    if (t === "--") break;
    if (t.startsWith("--")) {
      const eq = t.indexOf("=");
      const name = eq < 0 ? t : t.slice(0, eq);
      if (name.length < 3) continue;
      const sp = specs.find((x) => x.long.some((l) => l.startsWith(name)));
      if (!sp) continue;
      if (eq >= 0) value(t.slice(eq + 1), sp, ctx, depth);
      else if (!sp.attachedOnly && rest[k + 1]) value(rest[k + 1].text, sp, ctx, depth);
    } else if (/^-[A-Za-z]/.test(t)) {
      for (const sp of specs) {
        if (!sp.short) continue;
        const valued = SHORT_VALUE[sub] ?? "";
        let at = -1;
        for (let c = 1; c < t.length; c++) {
          if (t[c] === sp.short) {
            at = c;
            break;
          }
          if (valued.includes(t[c])) break;
        }
        if (at < 0) continue;
        const attached = t.slice(at + 1);
        if (attached) value(attached, sp, ctx, depth);
        else if (!sp.attachedOnly && rest[k + 1]) value(rest[k + 1].text, sp, ctx, depth);
      }
    }
  }
}
function value(v, sp, ctx, depth) {
  if (sp.config) configPair({ text: v, dynamic: false, opaque: false, bareVariable: false }, ctx, depth);
  else nestedOpaque(v, ctx, depth);
}
function configPair(w, ctx, depth, fromEnv = false) {
  if (!w) return;
  const eq = w.text.indexOf("=");
  const rawKey = eq < 0 ? w.text : w.text.slice(0, eq);
  const key = rawKey.trim().toLowerCase();
  const value2 = eq < 0 ? "" : w.text.slice(eq + 1);
  if (ctx.enforce) {
    if (/[$`*?[{~]/.test(rawKey) || w.dynamic && eq < 0) {
      deny(ctx, `una clave de git -c no se puede resolver a un literal (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    if (HOOK_KEY(key) || key.includes("hookspath")) {
      deny(ctx, `git se corre con -c ${key}: desactiva o redirige el hook de git`, HOOK_NEXT);
      return;
    }
  }
  if (!HARMLESS_KEY.test(key)) textRule(ctx, w.text);
  if (key.startsWith("alias.") || value2.trimStart().startsWith("!")) ctx.surface = true;
  if (fromEnv) return;
  if (key.startsWith("alias.")) {
    const v = value2.trim();
    if (v.startsWith("!")) nestedOpaque(v.slice(1), ctx, depth);
    else if (/^tag\b/.test(v)) ctx.relNested = true;
    else if (/^push\b/.test(v)) ctx.push = true;
    else if (/^commit\b/.test(v)) ctx.commit = true;
  } else if (EXEC_KEY.test(key)) {
    nestedOpaque(value2.replace(/^!/, ""), ctx, depth);
  }
}
function remoteCommand(args, ctx) {
  if (!ctx.enforce) return;
  const verb = args.find((a) => !a.text.startsWith("-"));
  if (!verb) return;
  if (verb.dynamic || ["set-url", "add", "rename", "remove", "rm"].includes(verb.text)) {
    deny(ctx, `git remote ${clip(verb.text)} cambia o quita el remote del repo (repo_mismatch en el hook de git)`, REMOTE_NEXT);
  }
}
function configCommand(args, ctx, depth) {
  if (!args.some((t) => SUB_READ_VERBS.has(t.text))) {
    const flagsWithArg = /* @__PURE__ */ new Set(["--file", "-f", "--blob", "--type", "-t", "--default", "--comment"]);
    const pos = [];
    for (let k = 0; k < args.length; k++) {
      const t = args[k].text;
      if (flagsWithArg.has(t)) k++;
      else if (!t.startsWith("-")) pos.push(t);
    }
    if (pos[0] === "set" || pos[0] === "unset") pos.shift();
    const key2 = pos[0]?.toLowerCase();
    if (key2 && !["get", "list", "edit"].includes(key2) && !HARMLESS_KEY.test(key2)) textRule(ctx, pos.join(" "));
  }
  if (!ctx.enforce) return;
  if (args.some((t) => SUB_READ_VERBS.has(t.text))) return;
  const positional = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    const t = a.text;
    if (t === "-e" || t === "--edit" || t === "--remove-section" || t === "--rename-section") {
      deny(ctx, `git config ${t} puede quitar o cambiar core.hooksPath`, HOOK_NEXT);
      return;
    }
    if (CONFIG_FLAGS_WITH_ARG.has(t)) {
      k++;
      continue;
    }
    if (!t.startsWith("-")) positional.push(a);
  }
  const verb = positional[0]?.text;
  if (verb === "get" || verb === "list") return;
  if (verb === "edit" || verb === "rename-section" || verb === "remove-section") {
    deny(ctx, `git config ${verb} puede quitar o cambiar core.hooksPath`, HOOK_NEXT);
    return;
  }
  if (verb === "set" || verb === "unset") positional.shift();
  const keyWord = positional[0];
  if (!keyWord) return;
  const key = keyWord.text.toLowerCase();
  if (/[$`*?[{~]/.test(keyWord.text) || keyWord.dynamic) {
    deny(ctx, `git config con una clave que no se puede resolver a un literal (${clip(keyWord.text)})`, AMBIGUOUS_NEXT);
    return;
  }
  if (HOOK_KEY(key) || key.includes("hookspath")) {
    deny(ctx, `git config ${clip(keyWord.text)} cambia el hook de git o la config que se incluye`, HOOK_NEXT);
    return;
  }
  if (/^remote\..+\.(?:push)?url$/.test(key) || /^url\..+\.(?:push)?insteadof$/.test(key)) {
    deny(ctx, `git config ${clip(keyWord.text)} cambia el remote del repo (repo_mismatch en el hook de git)`, REMOTE_NEXT);
    return;
  }
  const value2 = positional[1]?.text ?? "";
  if (key.startsWith("alias.") && value2.trimStart().startsWith("!")) {
    deny(ctx, "git config guarda un alias de shell (!\u2026): git lo correr\xEDa despu\xE9s y el gate no lo ve entonces", HOOK_NEXT);
    return;
  }
  if (EXEC_KEY.test(key)) nestedOpaque(value2.replace(/^!/, ""), ctx, depth);
}
function clip(s) {
  const one = s.replace(/\s+/g, " ");
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}
var COMMIT_OR_PUSH_AFTER, FIRST_GIT, UNBOUNDED_GIT, INERT, surfaceCommit, SURFACE_NAMES, EVAL_BUILTINS, HARMLESS_KEY, KNOWN_SUBS, TAG_LONG, GATED_SUB, HAZARD_ENV, HOME_ENV, HAZARD_ENV_IN_TEXT, MAX_WRAPPERS, WRAPPERS2, ASSIGNERS, SHELLS, INTERPRETERS, READ_ONLY, WRITERS, FIND_WRITES, FIND_EXEC, SUB_READ_VERBS, EXEC_KEY, DOT_GIT_PATH, DOT_GIT_ANYWHERE, GIT_DIR_EXPANSION, base, HOOK_NEXT, REPO_NEXT, DOTGIT_NEXT, AMBIGUOUS_NEXT, SHELL_NEXT, UNKNOWN_ROOT, MAX_COMMAND_LENGTH, BELT, WORD_GIT, WORD_CONFIG, WORD_GREP, WORD_DIFFTOOL, CONFIG_WRITE_VERB, SHORT_O, SHORT_X, HOOKS_PATH_READ, WIDE_NEXT, shortFlags, hasLong, positionals, here, COPIERS, GLOB_CODE, SIMPLE_EXPANSION, ZSH_FLAGGED_PARAM, EXEC_ENV, HOOK_KEY, REMOTE_EXEC, EXEC_OPTIONS, SHORT_VALUE, REMOTE_NEXT, CONFIG_FLAGS_WITH_ARG;
var init_git_guard = __esm({
  "src/gate/git-guard.ts"() {
    "use strict";
    init_protected_read();
    init_shell_scan();
    COMMIT_OR_PUSH_AFTER = /\b(?:commit|push)\b/;
    FIRST_GIT = /\bgit\b/;
    UNBOUNDED_GIT = /git(?![\w.-])/;
    INERT = /* @__PURE__ */ new Set([
      "echo",
      "printf",
      "cat",
      "tee",
      "cp",
      "mv",
      "rm",
      "mkdir",
      "rmdir",
      "touch",
      "ls",
      "head",
      "tail",
      "wc",
      "grep",
      "egrep",
      "fgrep",
      "diff",
      "cmp",
      "stat",
      "file",
      "uniq",
      "cut",
      "ln",
      "chmod",
      "dirname",
      "basename",
      "realpath",
      "readlink",
      "date",
      "pwd",
      "true",
      "false",
      "test",
      "[",
      "[[",
      "cd",
      "pushd",
      "popd",
      "export",
      "unset",
      "set",
      "jq",
      "tr",
      "tree",
      "du",
      "which",
      "whoami"
    ]);
    surfaceCommit = (text) => mentionsCommitOrPush(text, false);
    SURFACE_NAMES = /* @__PURE__ */ new Set(["eval", "trap", "alias", "source", ".", "let", "[["]);
    EVAL_BUILTINS = /* @__PURE__ */ new Set(["unset", "test", "[", "let", "printf", "read", "declare", "typeset", "local", "export"]);
    HARMLESS_KEY = /^(?:user\.(?:name|email|signingkey)|color\.[a-z.-]+|core\.(?:quotepath|autocrlf|safecrlf|filemode|ignorecase|whitespace|abbrev|precomposeunicode|longpaths|commentchar)|advice\.[a-z.-]+|init\.defaultbranch|pull\.(?:rebase|ff)|push\.(?:default|followtags|autosetupremote)|log\.[a-z.-]+|format\.(?:pretty|numbered)|diff\.(?:renames|algorithm|colormoved|context)|merge\.(?:conflictstyle|ff)|status\.[a-z.-]+|branch\.(?:autosetuprebase|sort)|fetch\.(?:prune|prunetags)|commit\.(?:gpgsign|verbose|cleanup)|tag\.(?:sort|gpgsign)|rebase\.(?:autosquash|autostash)|http\.sslverify|submodule\.recurse|grep\.(?:linenumber|extendedregexp)|column\.[a-z.-]+)$/;
    KNOWN_SUBS = /* @__PURE__ */ new Set([
      "commit",
      "push",
      "tag",
      "add",
      "status",
      "diff",
      "log",
      "show",
      "fetch",
      "pull",
      "clone",
      "checkout",
      "switch",
      "branch",
      "merge",
      "rebase",
      "reset",
      "restore",
      "stash",
      "grep",
      "difftool",
      "ls-remote",
      "archive",
      "remote",
      "config",
      "rev-parse",
      "worktree",
      "submodule",
      "bisect",
      "cherry-pick",
      "revert",
      "mv",
      "rm",
      "blame",
      "describe",
      "init",
      "filter-branch",
      "ls-files",
      "for-each-ref",
      "cat-file",
      "rev-list",
      "show-ref",
      "symbolic-ref",
      "update-ref",
      "apply",
      "am",
      "format-patch",
      "clean",
      "gc",
      "reflog",
      "shortlog",
      "notes",
      "diff-tree",
      "diff-index",
      "diff-files",
      "hash-object",
      "count-objects",
      "ls-tree",
      "name-rev",
      "merge-base",
      "var",
      "send-email",
      "instaweb",
      "fetch-pack",
      "send-pack",
      "help",
      "version",
      "whatchanged",
      "range-diff",
      "check-ignore",
      "fsck",
      "commit-graph",
      "verify-commit",
      "verify-tag",
      "maintenance"
    ]);
    TAG_LONG = {
      "--list": "read",
      "--contains": "read",
      "--no-contains": "read",
      "--points-at": "read",
      "--merged": "read",
      "--no-merged": "read",
      "--verify": "read",
      "--delete": "read",
      "--annotate": "write",
      "--sign": "write",
      "--message": "write",
      "--file": "write",
      "--force": "write",
      "--local-user": "write",
      "--edit": "write",
      "--trailer": "write",
      "--no-sign": "write",
      "--sort": "value",
      "--format": "value",
      "--cleanup": "value",
      "--color": "plain",
      "--column": "plain",
      "--no-column": "plain",
      "--ignore-case": "plain",
      "--create-reflog": "plain",
      "--no-create-reflog": "plain"
    };
    GATED_SUB = /^(?:commit|push|tag)$/;
    HAZARD_ENV = /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_CONFIG|GIT_CONFIG_[A-Z]+|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/;
    HOME_ENV = /* @__PURE__ */ new Set(["HOME", "XDG_CONFIG_HOME"]);
    HAZARD_ENV_IN_TEXT = /(?:^|\s)(?:GIT_(?:DIR|COMMON_DIR|NAMESPACE|WORK_TREE|EXEC_PATH|CONFIG[A-Z_0-9]*))=/;
    MAX_WRAPPERS = 32;
    WRAPPERS2 = /* @__PURE__ */ new Set([
      "env",
      "command",
      "exec",
      "sudo",
      "doas",
      "nice",
      "nohup",
      "time",
      "timeout",
      "xargs",
      "setsid",
      "stdbuf",
      "ionice",
      "caffeinate",
      "builtin",
      "unbuffer",
      "watch",
      "parallel",
      "script",
      "noglob",
      "nocorrect",
      "chronic",
      "unshare",
      "chroot",
      "flock",
      "taskset",
      "arch",
      "eatmydata"
    ]);
    ASSIGNERS = /* @__PURE__ */ new Set(["export", "declare", "typeset", "readonly", "local", "env"]);
    SHELLS = /* @__PURE__ */ new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "csh", "tcsh"]);
    INTERPRETERS = /^(?:python[0-9.]*|node|nodejs|deno|bun|perl|ruby|php|lua|awk|gawk|mawk|tclsh|osascript)$/;
    READ_ONLY = /* @__PURE__ */ new Set([
      "cat",
      "ls",
      "head",
      "tail",
      "less",
      "more",
      "grep",
      "egrep",
      "fgrep",
      "rg",
      "wc",
      "stat",
      "file",
      "diff",
      "cmp",
      "du",
      "tree",
      "echo",
      "printf",
      "test",
      "[",
      "[[",
      "realpath",
      "readlink",
      "basename",
      "dirname",
      "sort",
      "uniq",
      "cut",
      "od",
      "xxd",
      "hexdump",
      "strings",
      "md5sum",
      "shasum",
      "sha1sum",
      "sha256sum",
      "true",
      "false",
      "git",
      "sed",
      "find",
      "date",
      "pwd",
      "whoami",
      "which",
      "type"
    ]);
    WRITERS = /* @__PURE__ */ new Set([
      "cp",
      "rsync",
      "install",
      "ln",
      "scp",
      "mv",
      "tee",
      "touch",
      "mkdir",
      "rm",
      "rmdir",
      "truncate",
      "dd",
      "chmod",
      "chown",
      "chgrp",
      "unlink",
      "shred"
    ]);
    FIND_WRITES = /* @__PURE__ */ new Set(["-delete", "-fprint", "-fprint0", "-fls", "-fprintf"]);
    FIND_EXEC = /* @__PURE__ */ new Set(["-exec", "-execdir", "-ok", "-okdir"]);
    SUB_READ_VERBS = /* @__PURE__ */ new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"]);
    EXEC_KEY = /^(?:core\.(?:fsmonitor|pager|editor|sshcommand|askpass|gitproxy)|sequence\.editor|credential\..*helper|diff\.external|gpg\..*program|pager\..+|(?:filter|merge|diff|difftool|mergetool)\..+\.(?:clean|smudge|process|driver|textconv|command|cmd))$/;
    DOT_GIT_PATH = /^(?:[^\s]*[/=:])?\.git(?:\/\S*)?$/;
    DOT_GIT_ANYWHERE = /(?:^|[^A-Za-z0-9._-])\.git(?![A-Za-z0-9._-])/;
    GIT_DIR_EXPANSION = /(?:\$\{?GIT_(?:COMMON_)?DIR\}?|\$\(\s*git\s[^)]*--(?:absolute-)?git-(?:common-)?dir[^)]*\)|\$\(\s*git\s[^)]*--git-path[^)]*\))(?:\/\S*)?$/;
    base = (w) => w.text.split("/").pop() ?? "";
    HOOK_NEXT = "corr\xE9 git sin esa opci\xF3n; la config de los hooks la cambia una persona desde su terminal";
    REPO_NEXT = "us\xE1 `git -C <ruta>` o corr\xE9 desde el worktree, sin GIT_DIR, GIT_COMMON_DIR, GIT_NAMESPACE, GIT_WORK_TREE, --git-dir, --work-tree ni --namespace";
    DOTGIT_NEXT = "cambi\xE1 el repo con comandos de git (commit, branch, update-ref); `.git/` (config, hooks, refs, cach\xE9) no se escribe a mano desde el agente";
    AMBIGUOUS_NEXT = "escrib\xED el comando literal: sin variables, sustituciones, globs ni llaves en el nombre del comando, en las opciones previas al subcomando ni en los destinos de escritura";
    SHELL_NEXT = "pasale el script como archivo, con `-c '\u2026'` o con un heredoc: el gate no puede leer lo que llega por stdin, here-string o process substitution";
    UNKNOWN_ROOT = "/__cwd__";
    MAX_COMMAND_LENGTH = 2e4;
    BELT = /hookspath|git_config_|--config-env|git_dir|git_common_dir|git_namespace|git_work_tree|git_exec_path|git_editor|git_sequence_editor|git_ssh|git_askpass|git_pager|git_external_diff|git-config|--upload-pack|--receive-pack|--exec=|--extcmd|--open-files-in-pager/;
    WORD_GIT = /\bgit\b/g;
    WORD_CONFIG = /\bconfig\b/g;
    WORD_GREP = /\bgrep\b/g;
    WORD_DIFFTOOL = /\bdifftool\b/g;
    CONFIG_WRITE_VERB = /\b(?:set|unset|edit)\b|--edit|--add|--replace-all|--unset(?:-all)?|--rename-section|--remove-section/g;
    SHORT_O = /\s-[A-Za-z]*O/g;
    SHORT_X = /\s-[A-Za-z]*x/g;
    HOOKS_PATH_READ = /\bgit\s+config\s+(?:--(?:local|global|system|worktree)\s+)?--get(?:-all)?\s+core\.hookspath\b/gi;
    WIDE_NEXT = "oper\xE1 sobre un subdirectorio concreto (no el toplevel, un ancestro ni `.git`); lo que cambie refs o hooks pasa por comandos de git";
    shortFlags = (args) => args.filter((a) => /^-[^-]/.test(a.text)).map((a) => a.text.slice(1)).join("");
    hasLong = (args, ...names) => args.some((a) => names.includes(a.text.split("=")[0]));
    positionals = (args) => args.filter((a) => !a.text.startsWith("-"));
    here = (ctx) => ({ text: ctx.cwd, dynamic: false, opaque: false, bareVariable: false });
    COPIERS = /* @__PURE__ */ new Set(["cp", "rsync", "install", "ln", "scp"]);
    GLOB_CODE = /(?:(?:[^\s$<]|\$[$#?!\-_*@0-9])\((?:#q\s*)?|\(#q\s*)[^()\s]*?(?:e[^)]|\+[A-Za-z_])/;
    SIMPLE_EXPANSION = /^\$\{[A-Za-z_][A-Za-z0-9_]*(?::?-[^$`'"\\{}()]*)?\}/;
    ZSH_FLAGGED_PARAM = /\$[~=^][A-Za-z_{]/;
    EXEC_ENV = /^(?:RIPGREP_CONFIG_PATH|PATH|BASH_ENV|ENV|ZDOTDIR|GIT_[A-Z0-9_]+)$/;
    HOOK_KEY = (key) => key === "core.hookspath" || key === "include.path" || key.startsWith("includeif.") || key === "core.worktree";
    REMOTE_EXEC = [{ long: ["--upload-pack", "--receive-pack", "--exec"] }];
    EXEC_OPTIONS = {
      rebase: [{ long: ["--exec"], short: "x" }],
      difftool: [{ long: ["--extcmd"], short: "x" }],
      grep: [{ long: ["--open-files-in-pager"], short: "O", attachedOnly: true }],
      fetch: REMOTE_EXEC,
      pull: REMOTE_EXEC,
      "ls-remote": REMOTE_EXEC,
      push: REMOTE_EXEC,
      "fetch-pack": REMOTE_EXEC,
      "send-pack": REMOTE_EXEC,
      clone: [{ long: ["--upload-pack"], short: "u" }, { long: ["--config"], short: "c", config: true }],
      archive: [{ long: ["--exec"] }],
      "send-email": [{ long: ["--sendmail-cmd", "--to-cmd", "--cc-cmd", "--bcc-cmd", "--header-cmd", "--smtp-server-option"] }],
      instaweb: [{ long: ["--httpd", "--browser"], short: "b" }, { long: [], short: "d" }]
    };
    SHORT_VALUE = {
      difftool: "tO",
      rebase: "sXCSx",
      grep: "efABCm",
      instaweb: "lpm",
      clone: "bojc"
    };
    REMOTE_NEXT = "el remote lo fija `sdlc init` (identidad del repo): si cambi\xF3 de verdad, lo corrige una persona desde su terminal";
    CONFIG_FLAGS_WITH_ARG = /* @__PURE__ */ new Set(["--file", "-f", "--blob", "--type", "-t", "--default", "--comment"]);
  }
});

// src/gate/cli-guard.ts
function unwrap(words) {
  let i = 0;
  while (i < words.length) {
    const name = base2(words[i]);
    if (!WRAPPERS3.has(name)) break;
    i++;
    while (i < words.length) {
      const t = words[i].text;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) i++;
      else if (t.startsWith("-")) i += WRAPPER_VALUE_OPTS.has(t) ? 2 : 1;
      else if (/^\d+(?:\.\d+)?[smhd]?$/.test(t)) i++;
      else break;
    }
  }
  return words.slice(i);
}
function couldBeCliWord(text) {
  if (/sdlc|cli\.mjs|@nigav\//i.test(text)) return true;
  const refs = [...text.matchAll(/\$\{?(?:\([^)]*\))?[=~^#+@]*([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]);
  if (refs.length === 0) return true;
  return refs.some((r) => {
    const values = assignedValues.get(r);
    return values === void 0 || values.some((v) => /sdlc|cli\.mjs|@nigav\//i.test(v));
  });
}
function possibleCli(w) {
  const expands = /[$`]/.test(w.text);
  if (!expands && !readingsInfo(w.text).unknown) return false;
  if (w.bareVariable) {
    const name = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(w.text)?.[1];
    return name !== void 0 && taintedVars.has(name);
  }
  const literal = w.text.replace(/\$\([^()]*\)|`[^`]*`|(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?|\$[@*#?$!0-9-]/g, "").replace(/[*?[\]{}(),!]/g, "").toLowerCase();
  if (!expands && literal.length === 0) return false;
  return literal.length <= 12 && /^[sdlcmjsi.]*$/.test(literal);
}
function cliIndex(words) {
  const first = words[0];
  if (!first) return -1;
  if (CLI_NAME.test(first.text) || possibleCli(first)) return 0;
  const runner = base2(first);
  let from = 1;
  let byName = PACKAGE_RUNNERS.has(runner);
  if (PM_RUNNERS.has(runner)) {
    const verb = words.findIndex((w, k) => k > 0 && !w.text.startsWith("-"));
    if (verb === -1 || !PM_EXEC.has(words[verb].text)) return -1;
    from = verb + 1;
    byName = true;
  } else if (!byName && !RUNNERS.has(runner)) {
    return words.findIndex((w, k) => k > 0 && ANY_POSITION.test(w.text));
  }
  for (let i = from; i < words.length; i++) {
    const t = words[i].text;
    if (CLI_NAME.test(t)) return i;
    if (byName && CLI_PACKAGE.test(t)) return i;
    if (byName && t.startsWith("--package=") && /sdlc/.test(t)) {
      const j = words.findIndex((w, k) => k > i && !w.text.startsWith("-"));
      return j === -1 ? words.length - 1 : j;
    }
  }
  return -1;
}
function check(words) {
  const args = unwrap(words);
  const at = cliIndex(args);
  if (at === -1) return void 0;
  const rest = args.slice(at + 1);
  const sub = rest.find((w) => !w.text.startsWith("-") || w.dynamic);
  const viaDynamic = !CLI_NAME.test(args[at].text) && !CLI_PACKAGE.test(args[at].text) && !ANY_POSITION.test(args[at].text) && possibleCli(args[at]);
  if (viaDynamic) {
    const written = rest.find((w) => readings(w.text).some(isVerbReading));
    if (!written || !couldBeCliWord(args[at].text)) return void 0;
    return { reason: "la palabra del comando puede ser el CLI de sdlc y le sigue init, uninstall, bypass o --git-hook", next: NEXT };
  }
  if (!sub) return void 0;
  const shown = sub.text.length > 40 ? `${sub.text.slice(0, 37)}...` : sub.text;
  if (sub.dynamic) {
    return { reason: `el subcomando del CLI de sdlc no se puede resolver a un literal (${shown})`, next: NEXT };
  }
  const subLower = sub.text.toLowerCase();
  if (ALLOWED.has(subLower)) return void 0;
  if (!readings(sub.text).some(isVerbReading) && rest.slice(rest.indexOf(sub) + 1).length === 1 && ["--help", "-h", "--version"].includes(rest[rest.indexOf(sub) + 1].text)) return void 0;
  const second = ALLOWED_SECOND.get(subLower);
  if (second) {
    const after = rest.slice(rest.indexOf(sub) + 1).find((w) => !w.text.startsWith("-") || w.dynamic);
    if (after && !after.dynamic && second.has(after.text.toLowerCase())) return void 0;
    if (!after) return { reason: `\`sdlc ${sub.text}\` sin un subcomando de s\xF3lo lectura no se puede correr desde el agente`, next: NEXT };
  }
  return { reason: `\`sdlc ${shown}\` no se puede correr desde el agente`, next: NEXT };
}
function executableMention(text, at, hit) {
  const before = text.slice(Math.max(0, at - 60), at);
  const after = text[at + hit.length] ?? "";
  if (/^sdlc$/i.test(hit)) {
    if (/@nigav\/$/i.test(text.slice(Math.max(0, at - 7), at))) return !PACKAGE_NAMED_BEFORE.test(text.slice(Math.max(0, at - 67), at - 7));
    const prev = text[at - 1] ?? "";
    if (prev === "@" || prev === "." || prev === "=") return false;
    if (after === ":" && /^:[A-Za-z0-9]/.test(text.slice(at + hit.length, at + hit.length + 2))) return false;
    if (after === "." && !/^\.mjs(?![A-Za-z0-9_-])/i.test(text.slice(at + hit.length, at + hit.length + 6))) return false;
    if (VALUE_OPTION_BEFORE.test(before)) return false;
    return true;
  }
  if (hit.toLowerCase() === "@nigav/") {
    return !PACKAGE_NAMED_BEFORE.test(before);
  }
  return true;
}
function mentionsIn(text) {
  for (const m of text.matchAll(CLI_MENTION)) if (executableMention(text, m.index, m[0])) return true;
  return false;
}
function decodeEscapes(text) {
  return text.replace(/\\U([0-9a-fA-F]{1,8})/g, (_, h) => safeChar(parseInt(h, 16))).replace(/\\u([0-9a-fA-F]{1,4})/g, (_, h) => safeChar(parseInt(h, 16))).replace(/\\0([0-7]{1,3})/g, (_, o) => safeChar(parseInt(o, 8))).replace(/\\x([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))).replace(/\\n/g, "\n").replace(/\\t/g, "	").replace(/\\r/g, "\r").replace(/\\(["'\\])/g, "$1").replace(/\$'/g, "'").replace(/["']/g, "");
}
function expandDefaults(text) {
  const stack = [];
  let buf = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "$" && text[i + 1] === "{") {
      stack.push(buf);
      buf = "";
      i++;
    } else if (c === "}" && stack.length > 0) {
      const m = DEFAULT_FORM.exec(buf);
      buf = stack.pop() + (m ? m[1] : `\${${buf}}`);
    } else {
      buf += c;
    }
  }
  while (stack.length > 0) buf = `${stack.pop()}\${${buf}`;
  return buf;
}
function textViews(text) {
  const decoded = decodeEscapes(text);
  return [text, decoded, expandDefaults(text), expandDefaults(decoded), stripExpansions(text), stripExpansions(decoded)];
}
function openRange(body) {
  const m = /^([A-Za-z]|\d{1,3})\.\.([A-Za-z]|\d{1,3})$/.exec(body);
  if (!m) return void 0;
  const isNum = /^\d/.test(m[1]);
  if (isNum !== /^\d/.test(m[2])) return void 0;
  const from = isNum ? Number(m[1]) : m[1].charCodeAt(0);
  const to = isNum ? Number(m[2]) : m[2].charCodeAt(0);
  if (Math.abs(to - from) >= MAX_READINGS) return void 0;
  const step = from <= to ? 1 : -1;
  const out = [];
  for (let v = from; ; v += step) {
    out.push(isNum ? String(v) : String.fromCharCode(v));
    if (v === to) break;
  }
  return out;
}
function braceExpand(text) {
  if (text.length > MAX_BRACE_WORD) return { list: [text], unknown: text.includes("{") };
  let results = [text];
  let unknown = false;
  for (let pass = 0; pass < 64; pass++) {
    const next = /* @__PURE__ */ new Set();
    let changed = false;
    for (const s of results) {
      let expanded = false;
      let open = s.indexOf("{");
      while (open !== -1 && !expanded) {
        let j = open + 1;
        while (j < s.length && s[j] !== "{" && s[j] !== "}") j++;
        if (s[j] === "}" && (open === 0 || s[open - 1] !== "$")) {
          const body = s.slice(open + 1, j);
          let alts;
          if (body.includes(",")) alts = body.split(",");
          else if (body.includes("..")) {
            alts = openRange(body);
            if (!alts) unknown = true;
          }
          if (alts) {
            for (const a of alts) next.add(s.slice(0, open) + a + s.slice(j + 1));
            expanded = changed = true;
          }
        }
        open = s.indexOf("{", open + 1);
      }
      if (!expanded) next.add(s);
    }
    if (next.size > MAX_READINGS) {
      unknown = true;
      results = [...next].slice(0, MAX_READINGS);
      break;
    }
    results = [...next];
    if (!changed) break;
    if (pass === 63) unknown = true;
  }
  return { list: results, unknown };
}
function readingsInfo(text) {
  const out = /* @__PURE__ */ new Set();
  let unknown = false;
  const add = (s) => {
    if (out.size < MAX_READINGS) out.add(s.toLowerCase());
    else unknown = true;
  };
  const expanded = braceExpand(text);
  if (expanded.unknown) unknown = true;
  for (const b of expanded.list) {
    const d = expandDefaults(b);
    add(b);
    add(d);
    add(stripVars(b));
    add(stripVars(d));
    add(stripVars(d).replace(/[{}]/g, ""));
    add(stripVars(d).replace(/\(#[^()\n]*\)/g, ""));
    if (/[*?[]/.test(b) || /\$\{/.test(stripVars(b))) unknown = true;
    if ((b.includes("$(") || b.includes("`")) && /[A-Za-z]/.test(b.replace(/\$\([^()]*\)|`[^`]*`/g, ""))) unknown = true;
    if (/[()`]/.test(b)) {
      if (/(?:^|[^$<>={])\(/.test(b)) unknown = true;
      add(stripVars(d).replace(/[()`]/g, ""));
    }
  }
  return { list: [...out], unknown };
}
function wildcardSubstitutions(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "$" && text[i + 1] === "(") {
      let depth = 1;
      i += 2;
      for (; i < text.length && depth > 0; i++) {
        if (text[i] === "(") depth++;
        else if (text[i] === ")") depth--;
      }
      i--;
      out += WILDCARD;
    } else if (c === "`") {
      const end = text.indexOf("`", i + 1);
      i = end === -1 ? text.length : end;
      out += WILDCARD;
    } else out += c;
  }
  return out;
}
function couldBeVerb(text) {
  const { list } = braceExpand(text);
  for (const b of list.length > 0 ? list : [text]) {
    let t = wildcardSubstitutions(expandDefaults(b.toLowerCase()));
    t = t.replace(/\$\{[^{}]*\}?|\$[A-Za-z_][A-Za-z0-9_]*|\$[@*#?$!0-9-]/g, WILDCARD).replace(/\$\{[\s\S]*$/, WILDCARD);
    t = t.replace(/\(#[^()]*\)/g, "").replace(/[@?*+]\(/g, "(").replace(/!\(/g, `${NEGATION}(`);
    const close = /* @__PURE__ */ new Map();
    const stack = [];
    for (let i = 0; i < t.length; i++) {
      if (t[i] === "(") stack.push(i);
      else if (t[i] === ")" && stack.length > 0) close.set(stack.pop(), i);
    }
    const closers = new Set(close.values());
    let re = "";
    let groups = 0;
    for (let i = 0; i < t.length; i++) {
      const c = t[i];
      if (c === NEGATION && t[i + 1] === "(" && close.has(i + 1)) {
        re += ".*";
        i = close.get(i + 1);
      } else if (c === "(" && close.has(i)) {
        re += "(?:";
        groups++;
      } else if (c === ")" && groups > 0 && closers.has(i)) {
        re += ")";
        groups--;
      } else if (c === "|" && groups > 0) re += "|";
      else if (c === WILDCARD || c === "*") re += ".*";
      else if (c === "?") re += ".";
      else if (c === "[") {
        const end = t.indexOf("]", i + 2);
        if (end === -1) re += "\\[";
        else {
          let cls = t.slice(i + 1, end);
          if (cls.startsWith("!")) cls = `^${cls.slice(1)}`;
          re += `[${cls.replace(/[\\\]]/g, "\\$&")}]`;
          i = end;
        }
      } else if (c === "{" || c === "}") re += ".?";
      else re += c.replace(/[.+^$|()\\\]]/g, "\\$&");
    }
    re = re.replace(/(?:\.\*)+/g, ".*");
    if ((re.match(/\\.|[^.*?\\]/g)?.length ?? 0) > 40) continue;
    if ((re.match(/\.\*/g)?.length ?? 0) > 12) return true;
    try {
      const r = new RegExp(`^${re}$`, "is");
      if (VERB_SAMPLES.some((v) => r.test(v))) return true;
    } catch {
      return true;
    }
  }
  return false;
}
function commandPositions(words) {
  const pos = /* @__PURE__ */ new Set([0]);
  const off = words.length - unwrap(words).length;
  pos.add(off);
  for (let i = 0; i < words.length; i++) {
    const b = base2(words[i]);
    if (PROGRAM_AFTER.has(b) || WRAPPERS3.has(b) || SHELL_PREFIXES.has(b)) {
      let j = i + 1;
      while (j < words.length && (/^-/.test(words[j].text) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j].text) || /^\d+(?:\.\d+)?[smhd]?$/.test(words[j].text))) j++;
      pos.add(j);
      pos.add(i + 1);
    }
    if (b === "xargs" || b === "parallel") {
      let j = i + 1;
      while (j < words.length && words[j].text.startsWith("-") && words[j].text !== "--") j += FEED_VALUE_OPTS_POS.has(words[j].text) ? 2 : 1;
      if (words[j]?.text === "--") j++;
      pos.add(j);
    }
  }
  return pos;
}
function cliThenVerb(words, skip, dynamicCounts = true) {
  if (dynamicCounts && benignProgram(words) !== -1) dynamicCounts = false;
  let armed = false;
  let handled = -1;
  if (dynamicCounts) {
    const un = unwrap(words);
    const at = cliIndex(un);
    if (at !== -1) handled = words.length - un.length + at;
  }
  let shaped = false;
  const positions = commandPositions(words);
  for (let i = 0; i < words.length; i++) {
    if (skip?.has(i)) continue;
    const w = words[i];
    const info = readingsInfo(w.text);
    const isValue = i > 0 && VALUE_OPTION_WORDS.has(words[i - 1].text);
    const rs = isValue ? info.list.filter((r) => !isCliReading(r)) : info.list;
    if (armed && (rs.some(isVerbReading) || info.unknown && couldBeVerb(w.text))) return true;
    if (shaped && isDynamicWord(w) && couldBeVerb(w.text) && /^[uninstalbypgho-]+$/i.test(pureLiteral(w.text))) return true;
    if (!armed && (dynamicCounts && isDynamicWord(w) && positions.has(i) && (/[$`]/.test(w.text) || possibleCli(w)) && couldBeCliWord(w.text) || rs.some(isCliReading))) armed = true;
    if (!shaped && dynamicCounts && i !== handled && (rs.some(isCliReading) || !isValue && qualifiesAsCli(w))) shaped = true;
  }
  return false;
}
function wordsOfText(text) {
  return text.split(/[\s;&|<>()]+/).filter((t) => t.length > 0).map((t) => {
    const clean = t.replace(/["'\\]/g, "");
    return { text: clean, dynamic: clean.includes("$") || clean.includes("`"), bareVariable: false, opaque: false };
  });
}
function packageScriptOnly(args) {
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i];
    if (w.text === "--filter" || w.text === "-F" || w.text === "-C" || w.text === "--dir") i++;
    else if (!w.text.startsWith("-")) rest.push(w);
  }
  const sub = rest[0];
  if (!sub || sub.dynamic || !["test", "run", "build", "lint", "typecheck", "exec"].includes(sub.text)) return false;
  if (sub.text !== "exec") return true;
  const prog = rest[1];
  if (!prog || prog.dynamic) return false;
  return DEV_TOOLS.has(prog.text);
}
function safeConsumer(c) {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return true;
  if (["pnpm", "npm", "yarn"].includes(base2(first))) return packageScriptOnly(words.slice(1));
  const name = base2(first);
  const args = words.slice(1);
  if (name === "sed") {
    const opts = args.filter((w) => w.text.startsWith("-") && w.text !== "-");
    const scripts = args.filter((w) => !w.text.startsWith("-") && !w.dynamic);
    const lineScript = /^(?:(?:\d+|\$)(?:,(?:\d+|\$))?[pPdq];?)+$/;
    return opts.every((w) => /^-[nEsr]+$/.test(w.text) && !w.text.includes("s")) && scripts.length >= 1 && lineScript.test(scripts[0].text);
  }
  if (!SAFE_CONSUMERS.has(name)) return false;
  if (args.some((w) => /^--pre(=|$)/.test(w.text))) return false;
  if (args.some((w) => w.text.startsWith("--co") && "--compress-program".startsWith(w.text.split("=")[0]))) return false;
  return true;
}
function knownCommand(k) {
  if (k.cls.kind !== "other") return true;
  const c = k.c;
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return c.redirects.every((r) => !r.writes);
  if (HARMLESS.has(base2(first))) return !c.redirects.some((r) => r.writes);
  if (cliIndex(words) !== -1 && check(c.words) === void 0 && !c.redirects.some((r) => r.writes)) return true;
  return safeConsumer(c);
}
function receivers(command, commands) {
  const opaque = /\|&?\s*[({]|>\(|<\(|\bcoproc\b|\bexec\s+<|\bexec\s+\d*</.test(command);
  return commands.filter((k) => k.cls.kind === "other").map((k) => k.c).filter(
    (c) => opaque || c.piped === true || c.heredocs.length > 0 || c.redirects.some((r) => r.op === "<" || r.op === "<<" || r.op === "<<-" || r.op === "<<<" || r.op === "<>")
  );
}
function feedsUnsafeConsumer(command, commands) {
  const interpreter = (c) => CODE_INTERPRETERS.test(base2(unwrap(c.words)[0] ?? { text: "", dynamic: false, bareVariable: false, opaque: false }));
  return receivers(command, commands).some((c) => !safeConsumer(c) && !interpreter(c));
}
function fragmentedBody(command, commands) {
  if (!/\\|\$|""|''|%s/.test(command)) return false;
  return commands.some((k) => {
    if (k.cls.kind !== "other") return false;
    const words = unwrap(k.c.words);
    const first = words[0];
    if (!first) return false;
    const name = base2(first);
    const runsCode = name === "eval" || SHELLS2.has(name) && words.some((w) => /^-[a-zA-Z]*c$/.test(w.text));
    return runsCode && mentionsCli(textOf(k.c, { kind: "other" }));
  });
}
function readOnlyLiteral(c) {
  const args = unwrap(c.words);
  const at = cliIndex(args);
  if (at === -1 || check(c.words) !== void 0) return false;
  const rest = args.slice(at + 1);
  const sub = rest.find((w) => !w.text.startsWith("-"));
  return sub !== void 0 && (sub.text.toLowerCase() === "doctor" || sub.text.toLowerCase() === "gate");
}
function writesFile(c, docs = false) {
  const toFile = c.redirects.some((r) => r.writes && r.target !== void 0 && r.target.text !== "/dev/null" && (docs || !(!r.target.dynamic && DOC_FILE.test(r.target.text))));
  if (toFile) return true;
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return false;
  const name = base2(first);
  const args = words.slice(1);
  if (name === "uniq" && args.filter((w) => !w.text.startsWith("-") || w.text === "-").length >= 2) return true;
  if (cliIndex(words) !== -1 && check(c.words) === void 0) return false;
  if (CODE_INTERPRETERS.test(name)) return true;
  if (name === "tee") return args.some((w) => !w.text.startsWith("-") && !w.text.startsWith(">(") && w.text !== "/dev/null");
  if (name === "sort") return args.some((w) => /^-[a-zA-Z]*o/.test(w.text) || w.text.startsWith("--o") && "--output".startsWith(w.text.split("=")[0]));
  if (name === "sed" || name === "perl" || name === "ruby") {
    if (!args.some((w) => /^-[a-zA-Z]*i/.test(w.text) || w.text.startsWith("--in-place"))) return false;
    const operands = args.filter((w) => !w.text.startsWith("-") && w.text !== "");
    const files = name === "sed" ? operands.slice(1) : operands;
    return docs || !(files.length > 0 && files.every((w) => !w.dynamic && DOC_FILE.test(w.text)));
  }
  if (name === "dd") return args.some((w) => w.text.startsWith("of="));
  return ["cp", "mv", "ln", "install", "truncate", "touch", "rsync", "chmod"].includes(name);
}
function runsPackage(c) {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first) return false;
  const name = base2(first);
  if (/^\.{1,2}\//.test(first.text) || name === "chmod") return true;
  if ((SHELLS2.has(name) || CODE_INTERPRETERS.test(name)) && words.slice(1).some((w) => !w.text.startsWith("-"))) return true;
  if (["npx", "pnpx", "bunx"].includes(name)) return true;
  if (!["pnpm", "npm", "yarn", "bun"].includes(name)) return false;
  return words.slice(1).some((w) => !w.text.startsWith("-") && ["test", "run", "build", "lint", "typecheck", "exec", "dlx", "x", "start", "install", "i", "ci", "rebuild"].includes(w.text));
}
function launched(words) {
  let w = words;
  for (let guard = 0; guard < 6 && w.length > 0; guard++) {
    const name = base2(w[0]);
    if (name === "corepack") {
      w = w.slice(1);
      continue;
    }
    if (name === "volta" && w[1]?.text === "run") {
      w = w.slice(2);
      continue;
    }
    if (["npx", "pnpx", "bunx"].includes(name)) {
      let i = 1;
      while (i < w.length && w[i].text.startsWith("-") && w[i].text !== "--") i += OPTIONS_WITH_VALUE.has(w[i].text) ? 2 : 1;
      w = w.slice(i);
      if (w[0]?.text === "--") w = w.slice(1);
      continue;
    }
    if (["pnpm", "npm", "yarn", "bun"].includes(name)) {
      let i = 1;
      while (i < w.length && w[i].text.startsWith("-") && w[i].text !== "--") i += OPTIONS_WITH_VALUE.has(w[i].text) ? 2 : 1;
      const sub = w[i];
      if (!sub) return w;
      if (["exec", "dlx", "x"].includes(sub.text)) {
        w = w.slice(i + 1);
        while (w.length > 0 && w[0].text.startsWith("-") && w[0].text !== "--") w = w.slice(OPTIONS_WITH_VALUE.has(w[0].text) ? 2 : 1);
        if (w[0]?.text === "--") w = w.slice(1);
        continue;
      }
      if (name === "bun" && !PM_SUBCOMMANDS.has(sub.text)) return w;
      if (!PM_SUBCOMMANDS.has(sub.text) && !sub.text.startsWith("-")) {
        w = w.slice(i);
        continue;
      }
      return w;
    }
    return w;
  }
  return w;
}
function writeTargets(commands) {
  const out = /* @__PURE__ */ new Set();
  for (const k of commands) {
    if (!writesFile(k.c, true)) continue;
    for (const r of k.c.redirects) if (r.writes && r.target) out.add(normPath(r.target.text));
    const ws = unwrap(k.c.words);
    if (ws[0] && (FILE_INTERPRETERS.test(base2(ws[0])) || SHELLS2.has(base2(ws[0])))) continue;
    for (const w of ws.slice(1)) if (!w.text.startsWith("-")) out.add(normPath(w.text));
  }
  return out;
}
function runsFile(c, targets) {
  const words = launched(unwrap(c.words));
  const first = words[0];
  if (!first) return false;
  const name = base2(first);
  const hits = (w) => w.dynamic || targets.has(normPath(w.text));
  if ((first.text.includes("/") || targets.has(normPath(first.text))) && hits(first)) return true;
  if (name === "source" || first.text === ".") return words.slice(1).some((w) => !w.text.startsWith("-") && hits(w));
  return (SHELLS2.has(name) || FILE_INTERPRETERS.test(name)) && words.slice(1).some((w) => !w.text.startsWith("-") && hits(w));
}
function writeThenRun(commands) {
  const writers = commands.filter((k) => writesFile(k.c));
  const allWriters = commands.filter((k) => writesFile(k.c, true));
  if (allWriters.length === 0) return false;
  const targets = writeTargets(commands);
  return commands.some((k) => {
    if (runsFile(k.c, targets) && !allWriters.every((w) => w.c === k.c)) return true;
    const onlySelf = writers.every((w) => w.c === k.c);
    if (writers.length > 0 && runsPackage(k.c) && !onlySelf) return true;
    const words = unwrap(k.c.words);
    const isCli = cliIndex(words) !== -1;
    return writers.length > 0 && isCli && !readOnlyLiteral(k.c) && !onlySelf;
  });
}
function inertWriter(c) {
  const words = unwrap(c.words);
  const first = words[0];
  if (!first || first.dynamic || /[$`]/.test(first.text)) return false;
  const name = base2(first);
  if (["echo", "printf", "cat", "tee"].includes(name)) return true;
  if (name === "sed") {
    const args = words.slice(1);
    const inPlace = args.some((w) => /^-[A-Za-z]*i/.test(w.text) || w.text.startsWith("--in-place"));
    const scripts = args.filter((w) => !w.text.startsWith("-") && /^s(.).*\1.*\1[gIiMmp0-9]*$/s.test(w.text));
    return inPlace && scripts.length >= 1 && scripts.every((w) => !/^s(.).*\1.*\1[A-Za-z0-9]*[ew]/s.test(w.text));
  }
  return false;
}
function textRule2(command) {
  const scan2 = scanShell(command);
  const unquoted = command.replace(/["'\\]/g, "");
  const decoded = scan2.commands.map((c) => textOf(c, { kind: "other" })).join("\n");
  const readable = scan2.errors.length === 0 && scan2.loopVars.length === 0;
  const whole = readable ? scan2.commands.map((c) => textOf(c, classify(c))).join("\n") : `${command}
${unquoted}
${decoded}
${decodeEscapes(command)}`;
  if (!mentionsCli(whole)) return void 0;
  const all = scan2.commands.map((c) => ({ c, cls: classify(c) }));
  const cands = all.filter((k) => k.cls.kind === "other");
  if (writeThenRun(all)) {
    return {
      reason: "el comando menciona el CLI de sdlc, escribe un archivo y corre un package script o el CLI: lo escrito puede ser lo que se ejecuta",
      next: NEXT
    };
  }
  const unreadable = scan2.errors.length > 0 || scan2.loopVars.length > 0;
  if (cands.length === 0 && !unreadable) return void 0;
  const readsStdin = feedsUnsafeConsumer(command, all);
  const hasUnknown = all.some((k) => !knownCommand(k));
  if (opaqueExecution(all)) {
    return { reason: "el comando menciona el CLI de sdlc y ejecuta un archivo o un texto que no se ve (eval, source, sh <archivo>)", next: NEXT };
  }
  if (!unreadable && (readsStdin && mentionsCli(whole) || fragmentedBody(command, all))) {
    return {
      reason: "el comando menciona el CLI de sdlc y le pasa texto a un shell o int\xE9rprete: no se puede leer qu\xE9 ejecuta",
      next: NEXT
    };
  }
  const wTargets = writeTargets(all);
  const anyPiped = all.some((k) => runsFile(k.c, wTargets)) || all.some((k) => k.c.piped === true && !safeConsumer(k.c)) || /\|&?\s*[({]|>\(|<\(|<<</.test(command);
  const isInterpreter = (c) => CODE_INTERPRETERS.test(base2(unwrap(c.words)[0] ?? { text: "", dynamic: false, bareVariable: false, opaque: false }));
  const text = unreadable ? whole : (readsStdin || hasUnknown ? all : cands).map((k) => {
    const t = textOf(k.c, k.cls);
    if (!anyPiped && inertWriter(k.c)) return "";
    return isInterpreter(k.c) && !adjacentPair(t) ? "" : t;
  }).join("\n");
  if (hasVerb(text)) {
    return {
      reason: "el comando menciona el CLI de sdlc junto con init, uninstall, bypass o --git-hook: no se puede leer qu\xE9 hace",
      next: NEXT
    };
  }
  const dynamic = cands.some((k) => {
    if (!(k.c.words.some((w) => w.dynamic) || k.c.assigns.some((a) => a.value.dynamic))) return false;
    if (readOnlyLiteral(k.c)) return false;
    const prog = unwrap(k.c.words)[0];
    if (prog && !prog.dynamic && (benignProgram(unwrap(k.c.words)) !== -1 || CODE_INTERPRETERS.test(base2(prog)))) return false;
    return mentionsCli(textOf(k.c, { kind: "other" })) || Boolean(k.c.words[0]?.dynamic);
  });
  if (dynamic) {
    return {
      reason: "el comando menciona el CLI de sdlc y arma palabras con variables o sustituciones: no se puede leer qu\xE9 subcomando corre",
      next: NEXT
    };
  }
  return void 0;
}
function benignProgram(words) {
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.dynamic || /[$`]/.test(w.text)) return -1;
    if (SHELL_PREFIXES.has(w.text)) continue;
    return DATA_PROGRAMS.has(w.text) ? i : -1;
  }
  return -1;
}
function fedCli(words) {
  const first = words[0];
  if (!first) return void 0;
  const name = base2(first);
  let args;
  if (name === "xargs" || name === "parallel") args = words.slice(1);
  else if (name === "find") {
    const k2 = words.findIndex((w) => ["-exec", "-execdir", "-ok", "-okdir"].includes(w.text));
    if (k2 !== -1) args = words.slice(k2 + 1);
  }
  if (!args) return void 0;
  let prog = 0;
  if (name !== "find") {
    while (prog < args.length && args[prog].text.startsWith("-") && args[prog].text !== "--") prog += FEED_VALUE_OPTS.has(args[prog].text) ? 2 : 1;
    if (args[prog]?.text === "--") prog++;
  }
  const dataProgram = benignProgram(args.slice(prog)) !== -1;
  if (name === "parallel") {
    const sep3 = args.findIndex((w) => w.text === ":::");
    const tpl = args[prog];
    if (sep3 !== -1 && tpl && /\{[^{}]*\}/.test(tpl.text)) {
      for (const v of args.slice(sep3 + 1, sep3 + 9)) {
        const d = cliDenial(tpl.text.replace(/\{[^{}]*\}/g, () => v.text), 1);
        if (d) return { reason: `\`parallel\` ejecuta el CLI de sdlc con una plantilla que se arma con argumentos`, next: NEXT };
      }
    }
  }
  const k = args.findIndex(
    (w) => CLI_NAME.test(w.text) || CLI_PACKAGE.test(w.text) || ANY_POSITION.test(w.text) || w.text.startsWith("--package=") && /sdlc/i.test(w.text) || !dataProgram && qualifiesAsCli(w)
  );
  if (k === -1) return void 0;
  let runner = -1;
  for (let j = k - 1; j >= 0; j--) {
    const b = base2(args[j]);
    if (PACKAGE_RUNNERS.has(b) || PM_RUNNERS.has(b) || RUNNERS.has(b)) {
      runner = j;
      break;
    }
  }
  for (const j of new Set([0, runner, k].filter((x) => x >= 0))) {
    const rest = args.slice(j);
    const at = cliIndex(rest);
    if (at === -1) continue;
    const sub = rest.slice(at + 1).find((w) => !w.text.startsWith("-") || w.dynamic);
    if (!sub || sub.dynamic || check(rest) !== void 0) {
      return { reason: `\`${name}\` ejecuta el CLI de sdlc con argumentos que no se pueden leer (vienen de stdin o de un archivo)`, next: NEXT };
    }
    return void 0;
  }
  return void 0;
}
function opaqueExecution(commands) {
  return commands.some((k) => {
    const words = unwrap(k.c.words);
    const first = words[0];
    if (!first) return false;
    const name = base2(first);
    if (name === "source" || first.text === ".") return true;
    if (name === "eval") return words.slice(1).some((w) => w.dynamic);
    if (SHELLS2.has(name)) {
      if (words.some((w) => /^-[a-zA-Z]*c$/.test(w.text))) return false;
      return words.slice(1).some((w) => !w.text.startsWith("-"));
    }
    return false;
  });
}
function stripQuotedHeredocs(command) {
  let out = "";
  let from = 0;
  let at = command.indexOf("<<");
  while (at !== -1) {
    const m = /^<<-?[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\(\w+))/.exec(command.slice(at, at + 200));
    if (!m) {
      at = command.indexOf("<<", at + 2);
      continue;
    }
    const delim = m[1] ?? m[2] ?? m[3] ?? "";
    const lineEnd = command.indexOf("\n", at + m[0].length);
    if (lineEnd === -1) break;
    let pos = lineEnd + 1;
    let end = command.length;
    let after = command.length;
    for (; ; ) {
      let nl = command.indexOf("\n", pos);
      if (nl === -1) nl = command.length;
      if (command.slice(pos, nl).trim() === delim) {
        end = pos;
        after = nl;
        break;
      }
      if (nl >= command.length) break;
      pos = nl + 1;
    }
    out += command.slice(from, lineEnd + 1);
    from = after;
    at = command.indexOf("<<", Math.max(after, at + 2));
    if (end === command.length) break;
  }
  return out + command.slice(from);
}
function hasEvaluatedExpansion(command) {
  if (!command.includes("${(")) return false;
  const text = stripQuotedHeredocs(command);
  const open = [];
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") {
      i++;
    } else if (c === "'" && !inDouble) {
      const end = text.indexOf("'", i + 1);
      if (end === -1) break;
      i = end;
    } else if (c === '"') {
      inDouble = !inDouble;
    } else if (c === "$" && text[i + 1] === "{") {
      const nested3 = open.length > 0;
      open.push(nested3);
      i++;
      if (text[i + 1] === "(") {
        const close = text.indexOf(")", i + 2);
        const flags = close === -1 ? text.slice(i + 2, i + 42) : text.slice(i + 2, close);
        if (flags.includes("e") || nested3 && flags.includes("Q")) return true;
      }
    } else if (c === "}" && open.length > 0) {
      open.pop();
    }
  }
  return false;
}
function hasDashC(command) {
  const re = /(?<![\w./-])([\w./-]+)\s+-[A-Za-z]*c(?![\w-])/g;
  let m;
  while ((m = re.exec(command)) !== null) {
    const name = m[1].split("/").pop().toLowerCase();
    if (!HARMLESS_DASH_C.has(name)) return true;
  }
  return false;
}
function substitutionBodies(text) {
  const out = [];
  let at = text.indexOf("$(");
  while (at !== -1) {
    let depth = 1;
    let i = at + 2;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    if (depth !== 0) {
      out.push(text.slice(at + 2));
      break;
    }
    out.push(text.slice(at + 2, i - 1));
    at = text.indexOf("$(", i);
  }
  return out;
}
function hasEvalSurface(command) {
  if (EVAL_WORDS.test(command)) return true;
  if (hasDashC(command)) return true;
  let at = command.indexOf("${(");
  while (at !== -1) {
    const flags = command.slice(at + 3, at + 3 + 40).split(")")[0];
    if (flags.includes("e")) return true;
    at = command.indexOf("${(", at + 3);
  }
  return false;
}
function envSplitDecode(text) {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "#") {
      out += " ";
      continue;
    }
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    const n = text[++i];
    if (n === void 0) out += "$u";
    else if ("_tnvfrc".includes(n)) out += " ";
    else if (`\\#$"'`.includes(n)) out += n === "\\" ? "" : n;
    else out += "$u";
  }
  return out;
}
function cliDenial(command, depth = 0) {
  if (depth === 0) {
    memo = /* @__PURE__ */ new Map();
    rereadBudget = Math.max(REREAD_FLOOR, REREAD_FACTOR * command.length);
    try {
      return cliDenialOnce(command, 0);
    } finally {
      memo = void 0;
    }
  }
  const key = `${depth}\0${command}`;
  if (memo?.has(key)) return memo.get(key);
  rereadBudget -= command.length + REREAD_CALL_COST;
  if (rereadBudget < 0) {
    return { reason: "el comando anida demasiadas relecturas (eval, sh -c, sustituciones) para que el gate lo analice", next: NEXT };
  }
  const r = cliDenialOnce(command, depth);
  memo?.set(key, r);
  return r;
}
function fillLiteralVars(command, assigns) {
  const values = /* @__PURE__ */ new Map();
  const unknown = /* @__PURE__ */ new Set();
  for (const a of assigns) {
    if (a.append || a.value.dynamic || !/^[A-Za-z0-9_.@\/-]*$/.test(a.value.text)) unknown.add(a.name);
    else (values.get(a.name) ?? values.set(a.name, /* @__PURE__ */ new Set()).get(a.name)).add(a.value.text);
  }
  const fill = /* @__PURE__ */ new Map();
  for (const [name, vs] of values) if (!unknown.has(name) && vs.size === 1) fill.set(name, [...vs][0]);
  if (fill.size === 0) return void 0;
  let changed = false;
  const out = command.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?-[^}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, braced, bare) => {
    const v = fill.get(braced ?? bare ?? "");
    if (v === void 0) return m;
    changed = true;
    return v;
  });
  return changed ? out : void 0;
}
function cliDenialOnce(command, depth) {
  const saved = taintedVars;
  const names = /* @__PURE__ */ new Set();
  const pre = scanShell(command);
  for (const c of pre.commands) {
    for (const a of c.assigns) if (a.append || a.value.dynamic || a.value.text.includes("$") || a.value.text.includes("`")) names.add(a.name);
  }
  const savedAssigned = assignedVars;
  taintedVars = names;
  assignedVars = new Set(pre.commands.flatMap((c) => c.assigns.map((a) => a.name)));
  const values = /* @__PURE__ */ new Map();
  for (const c of pre.commands) for (const a of c.assigns) (values.get(a.name) ?? values.set(a.name, []).get(a.name)).push(a.value.text);
  const savedValues = assignedValues;
  assignedValues = values;
  try {
    const d = cliDenialBody(command, depth);
    if (d) return d;
    const filled = fillLiteralVars(command, pre.commands.flatMap((c) => c.assigns));
    return filled === void 0 ? void 0 : cliDenialBody(filled, depth);
  } finally {
    taintedVars = saved;
    assignedVars = savedAssigned;
    assignedValues = savedValues;
  }
}
function cliDenialBody(command, depth) {
  const scan2 = scanShell(command);
  const mentions = mentionsCli(command);
  if (scan2.errors.length > 0 && mentions) {
    return { reason: "el comando menciona el CLI de sdlc y no se puede leer entero (comillas o par\xE9ntesis sin cerrar)", next: NEXT };
  }
  if (depth === 0 && hasEvaluatedExpansion(command)) {
    return { reason: "el gate no analiza las expansiones evaluadas de zsh (`${(e)\u2026}` o `(Q)` anidada): escrib\xED el comando sin ellas", next: NEXT };
  }
  const lits = [];
  const codeLits = [];
  const evalLits = [];
  for (const c of scan2.commands) {
    const cls = classify(c);
    for (const a of c.assigns) {
      lits.push(a.value.text);
      codeLits.push(a.value.text);
    }
    const un = unwrap(c.words);
    const printsOnly = benignProgram(un) !== -1 && ["echo", "printf", "cat"].includes(base2(un[0]));
    const interp = CODE_INTERPRETERS.test(base2(un[0] ?? { text: "", dynamic: false, bareVariable: false, opaque: false }));
    c.words.forEach((w, i) => {
      lits.push(w.text);
      const isText = cls.kind === "safe" || cls.kind === "free" && cls.values.has(i) || i > 0 && printsOnly;
      if (!isText || !/\s/.test(w.text)) codeLits.push(w.text);
      if (!(isText && /\s/.test(w.text)) && !(interp && i > 0 && /\s/.test(w.text))) evalLits.push(w.text);
    });
  }
  if (depth === 0) {
    const foreignCode = /(?:^|\s)-[A-Za-z]*c(?:\s|$)|\balias\b|\bconfig\b/.test(command);
    for (const t of lits) {
      const subst = t.includes("$(");
      if (!subst && !(foreignCode && t.includes("`"))) continue;
      const plain = stripQuotedHeredocs(t);
      if (subst) {
        for (const body of substitutionBodies(plain)) {
          const d = cliDenial(body, 1);
          if (d) return d;
        }
      }
      if (mentionsCli(plain) && codeLits.includes(t)) {
        const code = plain.replace(/=!/g, " ").replace(/^\s*!/, "").replace(/(^|[\s;&|("'`])!(?=\S)/g, "$1");
        const words = code.split(/[\s;&|<>"']+/).filter((x) => x.length > 0).map((x) => ({ text: x, dynamic: x.includes("$") || x.includes("`"), bareVariable: false, opaque: false }));
        if (cliThenVerb(words, void 0, false) || cliDenial(code, 1)) {
          return { reason: "un string con una sustituci\xF3n se puede correr como c\xF3digo y nombra el CLI de sdlc con un verbo que no se resuelve", next: NEXT };
        }
      }
    }
  }
  if (depth === 0 && hasEvalSurface(command)) {
    for (const t of evalLits) {
      if (!/[\s$`]/.test(t)) continue;
      const d = cliDenial(t, 1);
      if (d) return d;
    }
  }
  for (const c of scan2.commands) {
    const words = unwrap(c.words);
    const first = words[0];
    const cls0 = classify(c);
    if (cls0.kind !== "safe" && cliThenVerb(c.words, cls0.kind === "free" ? cls0.values : void 0)) {
      return { reason: "el comando nombra el CLI de sdlc (o algo que no se resuelve) seguido de init, uninstall, bypass o --git-hook", next: NEXT };
    }
    if (depth < 4) {
      const envAt = c.words.findIndex((w) => base2(w) === "env");
      if (envAt !== -1) {
        const j = c.words.findIndex((w, k2) => k2 > envAt && (/^-[A-Za-z]*S/.test(w.text) || w.text.startsWith("--split-string")));
        if (j !== -1) {
          const w = c.words[j];
          const attached = w.text.startsWith("--split-string=") ? w.text.slice(15) : /^-[A-Za-z]*S.+/.test(w.text) ? w.text.replace(/^-[A-Za-z]*S/, "") : void 0;
          const code = attached ?? c.words[j + 1]?.text;
          if (code) {
            const d2 = cliDenial(envSplitDecode(code), depth + 1) ?? cliDenial(code, depth + 1);
            if (d2) return d2;
          }
        }
      }
    }
    if (first && SHELLS2.has(base2(first)) && depth < 4) {
      const k = words.findIndex((w) => w.text === "-c" || /^-[a-z]*c$/.test(w.text));
      const body = k === -1 ? void 0 : words[k + 1];
      if (body) {
        if (body.dynamic && mentions) return { reason: "un `sh -c` con un script din\xE1mico menciona el CLI de sdlc", next: NEXT };
        const d2 = cliDenial(body.text, depth + 1);
        if (d2) return d2;
      }
    }
    if (first && (first.text === "eval" || first.text === "xargs") && depth < 4) {
      const d2 = cliDenial(words.slice(1).map((w) => w.text).join(" "), depth + 1);
      if (d2) return d2;
    }
    if (first && depth < 4) {
      const name = base2(first);
      const code = [];
      if (name === "alias") {
        for (const w of words.slice(1)) {
          const eq = w.text.indexOf("=");
          if (w.text.startsWith("-") || eq === -1) continue;
          const value2 = w.text.slice(eq + 1);
          code.push(value2);
          if (scanShell(value2).commands.some((k) => k.words.some((x) => readings(x.text).some(isCliReading)))) {
            return { reason: "el comando define un alias que apunta al CLI de sdlc", next: NEXT };
          }
        }
      } else if (name === "trap") {
        const body = words.slice(1).find((w) => !w.text.startsWith("-"));
        if (body) code.push(body.text);
      } else if (name === "sched") {
        code.push(words.slice(1).map((w) => w.text).join(" "));
      }
      for (const text of code) {
        const d2 = cliDenial(text, depth + 1);
        if (d2) return d2;
        if (scanShell(text).commands.some((k) => cliThenVerb(k.words))) {
          return { reason: "un alias, trap o sched ejecuta el CLI de sdlc con init, uninstall, bypass o --git-hook", next: NEXT };
        }
      }
    }
    const lit = fedCli(words);
    if (lit) return lit;
    if (classify(c).kind !== "other") continue;
    const d = check(c.words);
    if (d) return d;
  }
  return depth === 0 ? textRule2(command) : void 0;
}
var CLI_NAME, CLI_PACKAGE, RUNNERS, WRAPPERS3, SHELLS2, WRAPPER_VALUE_OPTS, ALLOWED, ALLOWED_SECOND, NEXT, base2, PACKAGE_RUNNERS, PM_RUNNERS, PM_EXEC, ANY_POSITION, taintedVars, assignedVars, assignedValues, referencesAssigned, qualifiesAsCli, CLI_MENTION, VALUE_OPTION_BEFORE, PACKAGE_NAMED_BEFORE, safeChar, DEFAULT_FORM, stripExpansions, mentionsCli, VERB_TOKENS, isVerbReading, isCliReading, MAX_READINGS, MAX_BRACE_WORD, stripVars, readings, isDynamicWord, WILDCARD, NEGATION, VALUE_OPTION_WORDS, VERB_SAMPLES, FEED_VALUE_OPTS_POS, PROGRAM_AFTER, pureLiteral, hasVerb, SAFE_CONSUMERS, DEV_TOOLS, HARMLESS, ADJACENT_PAIR, adjacentPair, CODE_INTERPRETERS, DOC_FILE, PM_SUBCOMMANDS, OPTIONS_WITH_VALUE, FILE_INTERPRETERS, normPath, DATA_PROGRAMS, SHELL_PREFIXES, FEED_VALUE_OPTS, EVAL_WORDS, HARMLESS_DASH_C, memo, rereadBudget, REREAD_FLOOR, REREAD_FACTOR, REREAD_CALL_COST;
var init_cli_guard = __esm({
  "src/gate/cli-guard.ts"() {
    "use strict";
    init_protected_read();
    init_shell_scan();
    CLI_NAME = /(^|\/)(?:sdlc|sdlc\.mjs|cli\.mjs)$/i;
    CLI_PACKAGE = /^(?:@nigav\/sdlc|sdlc)(?:@[^/\s]*)?$/i;
    RUNNERS = /* @__PURE__ */ new Set(["node", "nodejs", "deno", "tsx", "bun"]);
    WRAPPERS3 = /* @__PURE__ */ new Set(["env", "timeout", "sudo", "nohup", "nice", "command", "exec", "time", "doas", "stdbuf", "setsid", "caffeinate"]);
    SHELLS2 = /* @__PURE__ */ new Set(["sh", "bash", "zsh", "dash", "ksh"]);
    WRAPPER_VALUE_OPTS = /* @__PURE__ */ new Set(["-u", "-g", "-n", "-s", "-k", "-C", "-p", "-h", "--user", "--group", "--signal"]);
    ALLOWED = /* @__PURE__ */ new Set(["version", "--version", "doctor", "eval", "catalog", "login", "help", "--help", "-h"]);
    ALLOWED_SECOND = /* @__PURE__ */ new Map([
      ["gate", /* @__PURE__ */ new Set(["status", "repros", "report"])],
      ["server", /* @__PURE__ */ new Set(["doctor"])]
    ]);
    NEXT = "el agente s\xF3lo corre `sdlc doctor`, `sdlc gate status|repros|report`, `sdlc eval`, `sdlc catalog`, `sdlc login`, `sdlc server doctor` y `--version`; `init`, `uninstall`, `bypass` y el resto los corre una persona desde una terminal fuera de la sesi\xF3n del agente";
    base2 = (w) => w.text.split("/").pop() ?? w.text;
    PACKAGE_RUNNERS = /* @__PURE__ */ new Set(["npx", "pnpx", "bunx"]);
    PM_RUNNERS = /* @__PURE__ */ new Set(["pnpm", "yarn", "npm", "bun", "corepack", "volta"]);
    PM_EXEC = /* @__PURE__ */ new Set(["dlx", "exec", "x"]);
    ANY_POSITION = /^@nigav\/sdlc(?:@[^/\s]*)?$/i;
    taintedVars = /* @__PURE__ */ new Set();
    assignedVars = /* @__PURE__ */ new Set();
    assignedValues = /* @__PURE__ */ new Map();
    referencesAssigned = (text) => {
      for (const m of text.matchAll(/\$\{?(?:\([^)]*\))?[=~^#+@]*([A-Za-z_][A-Za-z0-9_]*)/g)) if (assignedVars.has(m[1])) return true;
      return false;
    };
    qualifiesAsCli = (w) => possibleCli(w) && (/[sdlc]/i.test(pureLiteral(w.text)) && !pureLiteral(w.text).startsWith(".") && "sdlc".includes(pureLiteral(w.text).toLowerCase()) && pureLiteral(w.text).length >= 2 || referencesAssigned(w.text) || /[$`]/.test(w.text) && /`|\$\(/.test(w.text) && taintedVars.size > 0);
    CLI_MENTION = /(?<![A-Za-z0-9_-])sdlc(?![A-Za-z0-9_-])|@nigav\/|(?<![A-Za-z0-9_-])cli\.(?:mjs|ts)(?![A-Za-z0-9_-])|(?<![A-Za-z0-9_-])gate(?:-hook)?\.mjs(?![A-Za-z0-9_-])/gi;
    VALUE_OPTION_BEFORE = /(?:^|\s)(?:-[UudD]|--(?:name|user|username|dbname|database|project))\s+$/;
    PACKAGE_NAMED_BEFORE = /(?:^|[\s;&|(])(?:view|info|show|add|remove|rm|update|up|ls|list|outdated|publish|pack|dist-tag|deprecate|uninstall|install|i)\s+(?:-\S+\s+)*$/;
    safeChar = (n) => n >= 0 && n <= 1114111 ? String.fromCodePoint(n) : "";
    DEFAULT_FORM = /^(?:\([^(){}]*\))*[=~^#!+@]*(?:[A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?$!-]|\$\{[^{}]*\})?(?:\[[^\]{}]*\])?:?[-=+?]([\s\S]*)$/;
    stripExpansions = (text) => text.replace(/\$\{[^{}]*\}/g, "");
    mentionsCli = (text) => textViews(text).some(mentionsIn);
    VERB_TOKENS = /* @__PURE__ */ new Set(["uninstall", "init", "bypass"]);
    isVerbReading = (r) => VERB_TOKENS.has(r) || r.startsWith("--git-hook");
    isCliReading = (r) => CLI_NAME.test(r) || CLI_PACKAGE.test(r);
    MAX_READINGS = 32;
    MAX_BRACE_WORD = 512;
    stripVars = (s) => s.replace(/\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*|\$[@*#?$!0-9-]/g, "");
    readings = (text) => readingsInfo(text).list;
    isDynamicWord = (w) => w.dynamic || w.text.includes("$") || w.text.includes("`");
    WILDCARD = "\0";
    NEGATION = "";
    VALUE_OPTION_WORDS = /* @__PURE__ */ new Set(["-U", "-u", "-d", "-D", "--name", "--user", "--username", "--dbname", "--database", "--project"]);
    VERB_SAMPLES = ["init", "uninstall", "bypass", "--git-hook", "--git-hook=off"];
    FEED_VALUE_OPTS_POS = /* @__PURE__ */ new Set(["-I", "-n", "-P", "-L", "-s", "-d", "-a", "-E", "-j", "-S", "-N", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--jobs", "--max-lines", "--max-chars", "--replace", "--eof"]);
    PROGRAM_AFTER = /* @__PURE__ */ new Set(["-exec", "-execdir", "-ok", "-okdir", "exec", "coproc", "nohup", "noglob", "nocorrect", "builtin", "command", "time", "env", "sudo", "doas", "-", "repeat", "then", "do", "else", "if", "while", "until", "!", "{", "("]);
    pureLiteral = (text) => text.replace(/\$\([^()]*\)|`[^`]*`|(?:\$\{[^{}]*\}|\$[A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?|\$[@*#?$!0-9-]/g, "").replace(/[*?[\]{}(),!]/g, "");
    hasVerb = (text) => [text, decodeEscapes(text), text.replace(/\\/g, "")].some(
      (v) => [/[\s'"`;,()&|<>=]+/, /[\s'"`;()&|<>=]+/].some((sep3) => v.split(sep3).some((t) => t.length > 0 && readings(t).some(isVerbReading)))
    );
    SAFE_CONSUMERS = /* @__PURE__ */ new Set([
      "grep",
      "egrep",
      "fgrep",
      "rg",
      "head",
      "tail",
      "wc",
      "sort",
      "uniq",
      "cut",
      "tr",
      "cat",
      "jq",
      "column",
      "nl",
      "diff",
      "comm",
      "tee"
    ]);
    DEV_TOOLS = /* @__PURE__ */ new Set(["vitest", "jest", "tsc", "eslint", "prettier", "biome", "playwright"]);
    HARMLESS = /* @__PURE__ */ new Set(["cd", "pushd", "popd", "true", ":", "false", "echo"]);
    ADJACENT_PAIR = /(?:(?<![A-Za-z0-9_-])sdlc|@nigav\/sdlc(?:@[^\s'"`,;)\]]*)?|(?<![A-Za-z0-9_-])cli\.(?:mjs|ts)|(?<![A-Za-z0-9_-])gate(?:-hook)?\.mjs)(?:[\s'"`,;()[\]+\\]|\.mjs)*(?:uninstall|init|bypass|--git-hook)(?![A-Za-z0-9_-])/i;
    adjacentPair = (text) => textViews(text).some((t) => ADJACENT_PAIR.test(t));
    CODE_INTERPRETERS = /^(?:awk|gawk|mawk|nawk|perl|ruby|python[\d.]*|node|nodejs|deno|bun|php|lua|tclsh|osascript)$/;
    DOC_FILE = /\.(?:md|mdx|txt|log|csv|svg|png|jpe?g|gif|pdf)$/i;
    PM_SUBCOMMANDS = /* @__PURE__ */ new Set(["test", "run", "build", "lint", "typecheck", "start", "install", "i", "ci", "rebuild", "add", "remove", "rm", "update", "up", "publish", "pack", "init", "link", "unlink", "list", "ls", "outdated", "audit", "config", "cache", "store", "prune", "dedupe", "help", "view", "info", "why", "whoami", "login", "logout", "version", "pkg", "set", "get", "deploy", "fetch", "create", "dev", "preview", "watch"]);
    OPTIONS_WITH_VALUE = /* @__PURE__ */ new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w", "--cwd", "--package", "-p", "-c"]);
    FILE_INTERPRETERS = new RegExp(`${CODE_INTERPRETERS.source.slice(0, -2)}|tsx|ts-node|zx|esbuild-register)$`);
    normPath = (t) => (t.split("/").pop() ?? t).toLowerCase();
    DATA_PROGRAMS = /* @__PURE__ */ new Set(["echo", "printf", "cp", "mv", "rm", "ls", "cat", "grep", "head", "tail", "wc", "chmod", "mkdir", "touch", "ln", "diff", "sort", "basename", "dirname", "stat", "du", "tr", "cut"]);
    SHELL_PREFIXES = /* @__PURE__ */ new Set(["noglob", "nocorrect", "builtin", "command", "time"]);
    FEED_VALUE_OPTS = /* @__PURE__ */ new Set(["-I", "-n", "-P", "-L", "-s", "-d", "-a", "-E", "-j", "-S", "-N", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--jobs", "--max-lines", "--max-chars", "--replace", "--eof"]);
    EVAL_WORDS = /\b(?:eval|alias|trap|sched|source|bindkey|zle|fc|emulate)\b|\bprint\s+-z\b|\(e:|\(\+|functions\[|=\(|<\(|>\(|\(\)|(?:^|[\s;&|])\.\s|\b(?:sh|bash|zsh|dash|ksh)\s+-\w*c\b|\bprompt_?(?:subst|bang)\b|\bset\s+-o\s+prompt|\bprint\s+-[a-zA-Z]*[Pv]\b|\b(?:PS[1-4]|PROMPT[2-4]?|RPROMPT|RPS1)\+?=|\$\{\(%/i;
    HARMLESS_DASH_C = /* @__PURE__ */ new Set([
      "git",
      "gh",
      "pnpm",
      "npm",
      "npx",
      "yarn",
      "node",
      "nodejs",
      "deno",
      "bun",
      "tsx",
      "python",
      "python3",
      "psql",
      "mysql",
      "sqlite3",
      "grep",
      "egrep",
      "fgrep",
      "rg",
      "wc",
      "head",
      "tail",
      "cut",
      "uniq",
      "sort",
      "tar",
      "cp",
      "curl",
      "ls",
      "docker",
      "make"
    ]);
    rereadBudget = 0;
    REREAD_FLOOR = 32 * 1024;
    REREAD_FACTOR = 6;
    REREAD_CALL_COST = 256;
  }
});

// src/gate/gh-api.ts
function endpointMayWrite(endpoint) {
  const path = endpoint.split("?")[0].replace(/^\/+/, "");
  const marked = path.replace(DYNAMIC_PART, TOKEN);
  if (!marked.includes(TOKEN)) return WRITE_ENDPOINT.test(path);
  if (marked.replaceAll(TOKEN, "") === "") return true;
  return ["x", "o/r"].some((fill) => WRITE_ENDPOINT.test(marked.replaceAll(TOKEN, fill)));
}
function ghApiWrite(command, depth = 0) {
  if (!/\bgh\b/.test(command) || !/\bapi\b/.test(command)) return void 0;
  const read = scanShell(command);
  for (const simple of read.commands) {
    const words = simple.words;
    const base3 = (i) => (words[i]?.text ?? "").split("/").pop() ?? "";
    for (const pos of commandPositions(words)) {
      let at = pos;
      while (at < words.length && words[at].text.startsWith("-")) at++;
      if (base3(at) !== "gh") continue;
      const why = checkGhArgs(words.slice(at + 1).map((w) => w.text), command);
      if (why) return why;
    }
    if (depth < MAX_DEPTH2) {
      for (let i = 0; i < words.length; i++) {
        const b = base3(i);
        let code;
        if (SHELLS2.has(b)) {
          const c = words.findIndex((w, k) => k > i && /^-[A-Za-z]*c$/.test(w.text));
          if (c >= 0) code = words[c + 1]?.text;
        } else if (b === "eval") code = words.slice(i + 1).map((w) => w.text).join(" ");
        if (code) {
          const why = ghApiWrite(code, depth + 1);
          if (why) return why;
        }
      }
    }
  }
  return void 0;
}
function checkGhArgs(args, command) {
  let a = 0;
  while (a < args.length && args[a].startsWith("-")) a += args[a] === "-R" || args[a] === "--repo" ? 2 : 1;
  if (args[a] !== "api") return void 0;
  const rest = args.slice(a + 1);
  let method;
  let fields = false;
  let endpoint;
  let body = "";
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t === "-X" || t === "--method") method = rest[++k];
    else if (/^-X./.test(t)) method = t.slice(2);
    else if (t.startsWith("--method=")) method = t.slice("--method=".length);
    else if (FIELD_FLAGS.has(t)) {
      fields = true;
      body += ` ${rest[++k] ?? ""}`;
    } else if (/^(?:-f|-F).+/.test(t) || /^--(?:field|raw-field|input)=/.test(t)) {
      fields = true;
      body += ` ${t}`;
    } else if (VALUE_FLAGS.has(t)) k++;
    else if (!t.startsWith("-") && endpoint === void 0) endpoint = t;
  }
  const calculated = method !== void 0 && /[$`*{[]/.test(method);
  const verb = (method ?? (fields ? "POST" : "GET")).toUpperCase();
  if (!calculated && READ_METHODS.has(verb)) return void 0;
  if (endpoint === void 0) return `gh api ${calculated ? "con un m\xE9todo que se calcula" : verb} sin destino en el comando (llega por stdin): no se sabe si escribe contenido o refs`;
  const shown = calculated ? "con un m\xE9todo que se calcula" : verb;
  if (!endpointMayWrite(endpoint)) return void 0;
  if (/graphql$/i.test(endpoint) && !GRAPHQL_WRITES.test(`${body} ${command}`)) return void 0;
  return `gh api ${shown} ${endpoint} puede escribir contenido o refs del repo por la API de GitHub: no pasa por el hook de git`;
}
var WRITE_ENDPOINT, DYNAMIC_PART, TOKEN, FIELD_FLAGS, VALUE_FLAGS, READ_METHODS, GRAPHQL_WRITES, MAX_DEPTH2;
var init_gh_api = __esm({
  "src/gate/gh-api.ts"() {
    "use strict";
    init_cli_guard();
    init_shell_scan();
    WRITE_ENDPOINT = /(?:^|\/)(?:contents|merges|git\/(?:refs|commits|trees|blobs|tags))(?:\/|$)|(?:^|\/)graphql$/i;
    DYNAMIC_PART = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@*#?!-]|`[^`]*`|\{[^{}]*\}|\*|\[[^\]]*\]/g;
    TOKEN = "\0";
    FIELD_FLAGS = /* @__PURE__ */ new Set(["-f", "-F", "--field", "--raw-field", "--input"]);
    VALUE_FLAGS = /* @__PURE__ */ new Set(["-H", "--header", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "-p", "--preview"]);
    READ_METHODS = /* @__PURE__ */ new Set(["GET", "HEAD"]);
    GRAPHQL_WRITES = /createCommitOnBranch|createRef|updateRef|mergeBranch|createBranch|updateBranch/i;
    MAX_DEPTH2 = 3;
  }
});

// src/gate/git-hook/agent.ts
import { existsSync as existsSync2, mkdirSync, readFileSync as readFileSync2, renameSync, statSync as statSync3, writeFileSync } from "node:fs";
var PS;
var init_agent = __esm({
  "src/gate/git-hook/agent.ts"() {
    "use strict";
    PS = existsSync2("/bin/ps") ? "/bin/ps" : existsSync2("/usr/bin/ps") ? "/usr/bin/ps" : "ps";
  }
});

// src/gate/location.ts
import { join as join3, sep } from "node:path";
function locationDeny(tree, config) {
  if (tree.top === tree.mainRoot) {
    const isDefault = tree.branch === config.default_branch;
    const isProtected = !isDefault && (config.protected_branches ?? []).includes(tree.branch);
    if (isDefault || isProtected || tree.branch === "HEAD") {
      const what = tree.branch === "HEAD" ? "un HEAD detached" : isProtected ? `la branch protegida (${tree.branch})` : `la branch default (${config.default_branch})`;
      return {
        reason: `no se trabaja sobre ${what} del checkout principal`,
        next: "cre\xE1 una branch (`git switch -c feat/\u2026`) o un worktree en .claude/worktrees/"
      };
    }
    return void 0;
  }
  const worktrees = join3(tree.mainRoot, ".claude", "worktrees") + sep;
  if (tree.top.startsWith(worktrees)) return void 0;
  return {
    reason: `el worktree ${tree.top} est\xE1 fuera de .claude/worktrees/`,
    next: `cre\xE1 el worktree en ${worktrees}`
  };
}
var init_location = __esm({
  "src/gate/location.ts"() {
    "use strict";
  }
});

// src/credentials.ts
import {
  chmodSync,
  mkdirSync as mkdirSync2,
  openSync,
  closeSync,
  readFileSync as readFileSync3,
  renameSync as renameSync2,
  statSync as statSync4,
  unlinkSync,
  writeFileSync as writeFileSync2
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join4 } from "node:path";
function credentialsDir(env = process.env) {
  return join4(env.XDG_CONFIG_HOME || join4(homedir2(), ".config"), "sdlc");
}
function credentialsPath(env = process.env) {
  return join4(credentialsDir(env), "credentials.json");
}
function serverKey(serverUrl) {
  return serverUrl.replace(/\/+$/, "");
}
function readCredentials(env = process.env) {
  let raw;
  try {
    raw = readFileSync3(credentialsPath(env), "utf8");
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
  mkdirSync2(dir, { recursive: true, mode: 448 });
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
  writeFileSync2(tmp, `${JSON.stringify(current, null, 2)}
`, { mode: 384 });
  chmodSync(tmp, 384);
  renameSync2(tmp, path);
}
async function withCredentialsLock(env, fn) {
  mkdirSync2(credentialsDir(env), { recursive: true, mode: 448 });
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
    return Date.now() - statSync4(lock).mtimeMs > LOCK_STALE_MS;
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
  const base3 = serverUrl.replace(/\/+$/, "");
  async function post(path, body) {
    const signal = AbortSignal.timeout(timeoutMs);
    const token = await withTimeout(getAccessToken(serverUrl), timeoutMs);
    let res;
    try {
      res = await fetch(`${base3}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal
      });
    } catch (err) {
      throw new ServerUnavailableError(`sin respuesta de ${base3} (${err.name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(serverUrl, "el server rechaz\xF3 el token");
    const json = await res.json().catch(() => void 0);
    if (res.status === 400) {
      throw new ServerRejectedError(`el server rechaz\xF3 el pedido (400): ${json?.error ?? "sin detalle"}`);
    }
    if (!res.ok || !json?.ok) {
      throw new ServerUnavailableError(
        `el server respondi\xF3 ${res.status}: ${json?.error ?? "sin detalle"}`
      );
    }
    return json.data;
  }
  return {
    check: (req) => post("/gate/v1/check", req),
    refCheck: (req) => post("/gate/v1/check", req),
    releaseCheck: (req) => post("/gate/v1/release-check", req),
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
var GATE_TIMEOUT_MS, ServerUnavailableError, ServerRejectedError;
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
    ServerRejectedError = class extends ServerUnavailableError {
      constructor(detail) {
        super(detail);
        this.name = "ServerRejectedError";
      }
    };
  }
});

// src/gate/git-hook/refs.ts
var init_refs = __esm({
  "src/gate/git-hook/refs.ts"() {
    "use strict";
  }
});

// src/gate/git-hook/mode-file.ts
import { chmodSync as chmodSync2, mkdirSync as mkdirSync3, readFileSync as readFileSync4, renameSync as renameSync3, rmSync, writeFileSync as writeFileSync3 } from "node:fs";
import { join as join5 } from "node:path";
function isGitHookMode(v) {
  return v === "off" || v === "observe" || v === "enforce";
}
function readModeFile(commonDir) {
  let text;
  try {
    text = readFileSync4(join5(commonDir, "sdlc", MODE_FILE), "utf8");
  } catch (err) {
    return err.code === "ENOENT" ? { kind: "missing" } : { kind: "unreadable" };
  }
  const v = text.trim();
  return isGitHookMode(v) && text.trimEnd().split("\n").length === 1 ? { kind: "ok", mode: v } : { kind: "unreadable" };
}
function modeOrEnforce(read) {
  return read.kind === "ok" ? read.mode : "enforce";
}
function effectiveGitHookMode(commonDir, configMode) {
  let read;
  try {
    read = readModeFile(commonDir);
  } catch {
    return configMode;
  }
  return read.kind === "missing" ? configMode : modeOrEnforce(read);
}
var MODE_FILE;
var init_mode_file = __esm({
  "src/gate/git-hook/mode-file.ts"() {
    "use strict";
    MODE_FILE = "mode";
  }
});

// src/gate/git-hook/ref-check.ts
var init_ref_check = __esm({
  "src/gate/git-hook/ref-check.ts"() {
    "use strict";
    init_location();
    init_server();
    init_refs();
    init_mode_file();
  }
});

// src/gate/git-hook/hook-script.ts
import { spawnSync } from "node:child_process";
function shAcceptsPrivileged() {
  const r = spawnSync("/bin/sh", ["-p", "-c", ":"], { env: {}, stdio: "ignore", timeout: 5e3 });
  return r.status === null || r.status === 0;
}
var PRIVILEGED_SHEBANG, PLAIN_SHEBANG, HOOK_ENV, CLEAN_NODE_ENV, HOOK_MODE_MARK;
var init_hook_script = __esm({
  "src/gate/git-hook/hook-script.ts"() {
    "use strict";
    init_agent();
    init_ref_check();
    PRIVILEGED_SHEBANG = "#!/bin/sh -p";
    PLAIN_SHEBANG = "#!/bin/sh";
    HOOK_ENV = [
      "HOME",
      // credenciales (`~/.config/sdlc`) y config global de git (`safe.directory`)
      "XDG_CONFIG_HOME",
      // lo mismo, si la persona lo movió
      "PATH",
      // el `git` que lanza el hook y el `node` del shebang de `sdlc`
      "SDLC_AGENT",
      // marca de sesión de agente
      // Con éstas el hook NIEGA (repo, árbol o namespace redirigido) o reconoce un push recibido.
      "GIT_DIR",
      "GIT_COMMON_DIR",
      "GIT_WORK_TREE",
      "GIT_NAMESPACE",
      "GIT_QUARANTINE_PATH",
      // Qué config usa git y de quién acepta el repo (`safe.directory`): sin ellas los git del hook pueden rechazar uno
      // que el de afuera aceptó.
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_SYSTEM",
      "GIT_CONFIG_NOSYSTEM",
      "SUDO_UID"
    ];
    CLEAN_NODE_ENV = `/usr/bin/env -i ${HOOK_ENV.map((v) => `\${${v}+"${v}=$${v}"}`).join(" ")}`;
    HOOK_MODE_MARK = "# sdlc gate: modo en sdlc/mode (v2)";
  }
});

// src/gate/hook-installed.ts
import { execFileSync as execFileSync4 } from "node:child_process";
import { readFileSync as readFileSync5, realpathSync as realpathSync4, statSync as statSync5 } from "node:fs";
import { join as join6 } from "node:path";
function installedHook(projectTop, commonDir) {
  try {
    const hooksPath = execFileSync4("git", ["config", "--local", "--no-includes", "--get", "core.hooksPath"], {
      cwd: projectTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (!hooksPath) return void 0;
    const expected = realpathSync4(join6(commonDir, "sdlc", "hooks"));
    const dir = realpathSync4(hooksPath.startsWith("/") ? hooksPath : join6(projectTop, hooksPath));
    if (dir !== expected) return void 0;
    const file = join6(dir, "reference-transaction");
    if ((statSync5(file).mode & 73) === 0) return void 0;
    const script = readFileSync5(file, "utf8");
    const head = script.split("\n").slice(0, 5);
    if (!head.some((l) => l.startsWith(HOOK_MARK))) return void 0;
    return { script, head };
  } catch {
    return void 0;
  }
}
function currentEntry(h) {
  if (!h.head.some((l) => l.startsWith(HOOK_MODE_MARK))) return void 0;
  const shebang = h.head[0];
  if (shebang !== PRIVILEGED_SHEBANG && !(shebang === PLAIN_SHEBANG && !shAcceptsPrivileged())) return void 0;
  const m = new RegExp(
    `^${CLEAN_NODE_ENV.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} '(?:[^']|'\\\\'')*' '((?:[^']|'\\\\'')*)' --stdin(?: <|$)`,
    "m"
  ).exec(h.script);
  return m ? m[1].replace(/'\\''/g, "'") : void 0;
}
function initCommandFor(mode) {
  return mode === void 0 || mode === "off" ? "sdlc init" : `sdlc init --git-hook ${mode}`;
}
function outdatedHookHint(projectTop, commonDir) {
  const h = installedHook(projectTop, commonDir);
  if (!h || currentEntry(h) !== void 0) return void 0;
  let configMode;
  try {
    configMode = readConfig(projectTop).git_hook;
  } catch {
    configMode = void 0;
  }
  const cmd = initCommandFor(effectiveGitHookMode(commonDir, configMode));
  return `el hook de git de este repo es de una versi\xF3n anterior: corr\xE9 \`${cmd}\` desde una terminal`;
}
function harnessTrustsGitHook(_config, projectTop, commonDir) {
  try {
    const h = installedHook(projectTop, commonDir);
    if (!h) return false;
    const entry = currentEntry(h);
    if (entry === void 0) return false;
    if (realpathSync4(entry) !== realpathSync4(join6(commonDir, "sdlc", "gate-hook.mjs"))) return false;
    const mode = readModeFile(commonDir);
    return mode.kind === "ok" && mode.mode === "enforce";
  } catch {
    return false;
  }
}
var HOOK_MARK;
var init_hook_installed = __esm({
  "src/gate/hook-installed.ts"() {
    "use strict";
    init_config();
    init_hook_script();
    init_mode_file();
    HOOK_MARK = "# sdlc gate: hook reference-transaction";
  }
});

// src/gate/glob.ts
function globToRegExp(glob, flags = "") {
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
    } else if (c === "[") {
      const cls = parseClass(glob, i);
      if (cls) {
        re += cls.re;
        i = cls.end;
      } else re += "\\[";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`, flags);
}
function tryGlobToRegExp(glob, flags = "") {
  try {
    return globToRegExp(glob, flags);
  } catch {
    return void 0;
  }
}
function parseClass(glob, start) {
  let i = start + 1;
  const neg = glob[i] === "!" || glob[i] === "^";
  if (neg) i++;
  let body = "";
  const first = i;
  for (; i < glob.length; i++) {
    const c = glob[i];
    if (c === "]" && i > first) {
      if (body === "") return void 0;
      return { re: neg ? `[^/${body}]` : `(?!/)[${body}]`, end: i };
    }
    body += c === "\\" || c === "[" || c === "]" || c === "^" ? `\\${c}` : c;
  }
  return void 0;
}
function matchesAny(relPath, globs) {
  return globs.some((g) => globToRegExp(g).test(relPath));
}
var init_glob = __esm({
  "src/gate/glob.ts"() {
    "use strict";
  }
});

// src/gate/release-cmd.ts
import { execFileSync as execFileSync5 } from "node:child_process";
function tagMatches(pattern, tag) {
  const re = pattern.split("").map((c) => c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\/-]/g, "\\$&")).join("");
  return new RegExp(`^${re}$`).test(tag);
}
function git2(cwd, args, timeout, env) {
  try {
    return execFileSync5("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      ...timeout ? { timeout } : {},
      ...env ? { env } : {}
    }).trim();
  } catch {
    return void 0;
  }
}
function localMatchingTags(cwd, patterns) {
  const out = git2(cwd, ["tag", "--list"]);
  return out === void 0 ? void 0 : out.split("\n").filter((t) => t && matchesAnyTag(patterns, t));
}
function pushRemote(cwd, cmd, remoteName) {
  if (cmd.config.some(([k]) => /pushdefault|pushremote|pushurl|pushinsteadof|\.url$/.test(k))) return void 0;
  if (remoteName) return remoteName;
  const repo = optValue(cmd.args, "--repo");
  if (repo) return repo;
  const branch = git2(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const cfg = (k) => git2(cwd, ["config", "--get", k]) || void 0;
  const remote = branch && cfg(`branch.${branch}.pushRemote`) || cfg("remote.pushDefault") || branch && cfg(`branch.${branch}.remote`) || "origin";
  if (git2(cwd, ["config", "--get", `remote.${remote}.pushurl`])) return void 0;
  if (git2(cwd, ["config", "--get-regexp", "^url\\..*\\.pushinsteadof$"])) return void 0;
  return remote;
}
function annotatedMerged(cwd, patterns, notIn) {
  const out = git2(cwd, [
    "for-each-ref",
    "--merged",
    "HEAD",
    ...notIn ? ["--no-merged", notIn] : [],
    "--format=%(objecttype) %(refname)",
    "refs/tags"
  ]);
  if (out === void 0) return void 0;
  const tags = [];
  for (const line of out.split("\n")) {
    const [type, ref] = line.split(" ");
    const t = ref?.replace(/^refs\/tags\//, "");
    if (type === "tag" && t && matchesAnyTag(patterns, t)) tags.push(t);
  }
  return tags;
}
function lsRemoteEnv(cwd, base3 = process.env) {
  const env = { ...base3, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const ssh = base3.GIT_SSH_COMMAND || git2(cwd, ["config", "--get", "core.sshCommand"]);
  if (ssh) env.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  else if (!base3.GIT_SSH) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  return env;
}
function missingInRemote(cwd, remote, names) {
  if (!remote) return names;
  const env = lsRemoteEnv(cwd);
  const listed = git2(cwd, ["ls-remote", "--tags", remote, ...names.map((t) => `refs/tags/${t}`)], 8e3, env);
  if (listed === void 0) return names;
  const there = new Set(
    listed.split("\n").map((l) => l.split("	")[1]?.replace(/^refs\/tags\//, "").replace(/\^\{\}$/, ""))
  );
  return names.filter((t) => !there.has(t));
}
function followTags(cwd, patterns, remote) {
  const found = /* @__PURE__ */ new Set();
  if (git2(cwd, ["rev-parse", "--verify", "-q", "@{u}"]) !== void 0) {
    const range = git2(cwd, ["rev-list", "--max-count=200", "@{u}..HEAD"]);
    if (range === void 0) return void 0;
    for (const sha of range.split("\n").filter(Boolean)) {
      for (const t of (git2(cwd, ["tag", "--points-at", sha]) ?? "").split("\n")) {
        if (t && matchesAnyTag(patterns, t)) found.add(t);
      }
    }
    const extra = annotatedMerged(cwd, patterns, "@{u}");
    const all = annotatedMerged(cwd, patterns);
    if (!extra || !all) return void 0;
    for (const t of extra) found.add(t);
    const old = all.filter((t) => !found.has(t));
    if (old.length) for (const t of missingInRemote(cwd, remote, old)) found.add(t);
    return [...found];
  }
  return annotatedMerged(cwd, patterns);
}
function positionals2(args, valueOpts, shortValue = "") {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out.push(...args.slice(i + 1));
      break;
    }
    if (valueOpts.has(a)) i += 1;
    else if (shortValue && /^-[A-Za-z]+$/.test(a)) {
      const k = [...a.slice(1)].findIndex((ch) => shortValue.includes(ch));
      if (k >= 0 && k === a.length - 2) i += 1;
    } else if (!a.startsWith("-")) out.push(a);
  }
  return out;
}
function ghRepo(args) {
  let repo;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-R" || a === "--repo") repo = args[++i];
    else if (GH_VALUE_OPTS.has(a)) i += 1;
    else if (a.startsWith("--repo=")) repo = a.slice("--repo=".length);
    else if (a.startsWith("-R") && !a.startsWith("--")) repo = a.slice(2);
  }
  return repo;
}
function optValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === name) return args[i + 1];
    if (a.startsWith(`${name}=`)) return a.slice(name.length + 1);
  }
  return void 0;
}
function expandBraces2(text) {
  const out = [];
  const walk = (t) => {
    if (out.length > 64) return;
    const m = /\{([^{}]*,[^{}]*)\}/.exec(t);
    if (!m) {
      if (t !== "" || text === "") out.push(t);
      return;
    }
    for (const alt of m[1].split(",")) walk(t.slice(0, m.index) + alt + t.slice(m.index + m[0].length));
  };
  walk(text);
  return out.length > 64 ? [`$${text}`] : out;
}
function isTagRef(cwd, name) {
  return git2(cwd, ["rev-parse", "--verify", "-q", `refs/tags/${name}`]) !== void 0;
}
function isBranchRef(cwd, name) {
  return git2(cwd, ["rev-parse", "--verify", "-q", `refs/heads/${name}`]) !== void 0;
}
function scanRelease(command, cwd, patterns) {
  const f = scan(command, cwd, patterns, 0);
  return {
    ops: dedupe(f.ops),
    needsLease: f.needsLease,
    ...f.unresolved ? { unresolved: f.unresolved } : {}
  };
}
function scan(command, cwd, patterns, depth) {
  const out = empty();
  let aliasSeen = false;
  const read = scanShell(command);
  if (read.errors.length > 0 && mentionsRelease(command)) out.unresolved ??= SIMPLE_ONLY;
  for (const simple of read.commands) {
    const dyn = /* @__PURE__ */ new Set();
    const words = [];
    for (const [wi, w] of simple.words.entries()) {
      const parts = w.dynamic && wi > 0 ? expandBraces2(w.text) : [w.text];
      if (w.dynamic && parts.length === 1 && parts[0] === w.text) dyn.add(w.text);
      words.push(...parts);
    }
    const seg = [...simple.assigns.map((a) => `${a.name}=${a.value.text}`), ...words];
    const c = commandOf(seg);
    const raw = seg.join(" ");
    if (!c) {
      if (mentionsCommitOrPush(raw)) out.needsLease = true;
      if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
      continue;
    }
    const base3 = c.name.replace(/^.*\//, "");
    if (base3 === "git") {
      out.sawGit = true;
      const g = parseGit(c.args);
      if (!g) {
        if (mentionsCommitOrPush(raw)) out.needsLease = true;
        if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
        continue;
      }
      if (g.sub === "tag") {
        const targs = normalizeTagArgs(g.args);
        const create = !tagListsOnly(targs);
        const [name, rev] = positionals2(targs, TAG_VALUE_OPTS, "mFu");
        if (create && name && (DYNAMIC.test(name) || dyn.has(name) || name.startsWith("-") || matchesAnyTag(patterns, name)))
          out.ops.push({ tag: name, via: "tag", ...rev ? { rev } : {} });
      } else if (g.sub === "push") {
        const p = scanPush(g, cwd, patterns);
        out.ops.push(...p.ops);
        out.unresolved ??= p.unresolved;
        if (p.branchPush) out.needsLease = true;
      } else if (g.sub === "commit") out.needsLease = true;
      continue;
    }
    if (base3 === "gh") {
      out.sawGit = true;
      const skipOpts = (from) => {
        let j = from;
        while (j < c.args.length && c.args[j].startsWith("-")) j += c.args[j] === "-R" || c.args[j] === "--repo" ? 2 : 1;
        return j;
      };
      const ri = skipOpts(0);
      const vi = c.args[ri] === "release" ? skipOpts(ri + 1) : -1;
      if (vi >= 0 && GH_RELEASE_VERBS.has(c.args[vi] ?? "")) {
        const rest = c.args.slice(vi + 1);
        const [name] = positionals2(rest, GH_VALUE_OPTS);
        const target = optValue(rest, "--target");
        const repo = ghRepo(c.args) ?? c.env.GH_REPO;
        if (name && (DYNAMIC.test(name) || dyn.has(name) || matchesAnyTag(patterns, name)))
          out.ops.push({ tag: name, via: "gh", ...target ? { target } : {}, ...repo ? { repo } : {} });
      }
      continue;
    }
    if (NESTED.test(base3)) {
      const texts = c.args.filter((a) => a !== "-c" && a !== "-lc");
      if (base3 === "eval" || base3 === "xargs") texts.push(c.args.join(" "));
      const mentions = c.args.some((a) => /\b(?:git|gh)\b/.test(a));
      if (depth >= MAX_DEPTH3) {
        if (mentions) out.unresolved ??= "el comando anida int\xE9rpretes m\xE1s de lo que el gate puede leer";
        continue;
      }
      const sub = empty();
      for (const t of texts) {
        const r = scan(t, cwd, patterns, depth + 1);
        sub.ops.push(...r.ops);
        sub.needsLease ||= r.needsLease;
        sub.unresolved ??= r.unresolved;
        sub.sawGit ||= r.sawGit;
      }
      out.ops.push(...sub.ops);
      out.needsLease ||= sub.needsLease;
      out.unresolved ??= sub.unresolved;
      out.sawGit ||= sub.sawGit;
      if (mentions && !sub.sawGit) out.unresolved ??= `no se puede leer el comando anidado (${base3})`;
      continue;
    }
    if (base3 === "alias" && c.args.some((a) => a.includes("="))) aliasSeen = true;
    if (DYNAMIC.test(c.name) || aliasSeen) {
      if (c.args.some((a) => /^(?:commit|push)$/.test(a))) out.needsLease = true;
      if (c.args.some((a) => /^(?:tag|push|release)$/.test(a))) out.unresolved ??= SIMPLE_ONLY;
    }
    if (mentionsCommitOrPush(raw)) out.needsLease = true;
    if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
  }
  return out;
}
function commandOf(seg) {
  let i = 0;
  const env = {};
  while (i < seg.length) {
    const a = seg[i];
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(a);
    if (assign) env[assign[1]] = assign[2];
    else if (!(WRAPPERS4.has(a) || a.startsWith("-") || /^\d+$/.test(a))) break;
    i++;
  }
  return i < seg.length ? { name: seg[i], args: seg.slice(i + 1), env } : void 0;
}
function dedupe(ops) {
  const seen = /* @__PURE__ */ new Set();
  return ops.filter((o) => {
    const k = `${o.via}|${o.tag}|${o.rev ?? ""}|${o.target ?? ""}|${o.repo ?? ""}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
}
function parseGit(args) {
  const config = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-c") {
      const kv = args[++i] ?? "";
      const eq = kv.indexOf("=");
      config.push([(eq < 0 ? kv : kv.slice(0, eq)).toLowerCase(), eq < 0 ? "true" : kv.slice(eq + 1)]);
    } else if (GIT_GLOBAL_VALUE_OPTS.has(a)) i += 1;
    else if (a.startsWith("-")) continue;
    else return { sub: a, args: args.slice(i + 1), config };
  }
  return void 0;
}
function pushConfig(cwd, cmd) {
  const entries = [];
  const raw = git2(cwd, ["config", "--get-regexp", "^(push\\.followtags|remote\\..*\\.(push|mirror))$"]);
  for (const line of (raw ?? "").split("\n")) {
    const sp = line.indexOf(" ");
    if (line) entries.push(sp < 0 ? [line, "true"] : [line.slice(0, sp), line.slice(sp + 1)]);
  }
  entries.push(...cmd.config);
  let followTags2 = false;
  const remotePush = [];
  const mirrorRemotes = /* @__PURE__ */ new Map();
  for (const [k, v] of entries) {
    const mirror = /^remote\.(.*)\.mirror$/.exec(k);
    if (k === "push.followtags") followTags2 = TRUE.test(v);
    else if (/^remote\..*\.push$/.test(k) && v) remotePush.push(v);
    else if (mirror) mirrorRemotes.set(mirror[1].toLowerCase(), TRUE.test(v));
  }
  return { followTags: followTags2, remotePush, mirrorRemotes };
}
function isMirror(mirrorRemotes, remoteName) {
  return remoteName ? mirrorRemotes.get(remoteName.toLowerCase()) === true : [...mirrorRemotes.values()].some(Boolean);
}
function hasDelete(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--delete") return true;
    if (PUSH_VALUE_OPTS.has(a)) i += 1;
    else if (/^-[A-Za-z]+$/.test(a)) {
      for (const c of a.slice(1)) {
        if (c === "d") return true;
        if (c === "o") break;
      }
    }
  }
  return false;
}
function scanPush(cmd, cwd, patterns) {
  const args = cmd.args;
  const ops = [];
  let unresolved;
  const cfg = pushConfig(cwd, cmd);
  const tagsFlag = args.includes("--tags");
  const [remoteName, ...explicit] = positionals2(args, PUSH_VALUE_OPTS);
  const mirror = args.includes("--mirror") || isMirror(cfg.mirrorRemotes, remoteName);
  const follow = args.includes("--follow-tags") || cfg.followTags && !args.includes("--no-follow-tags");
  const refspecs = explicit.length === 0 && !tagsFlag && !mirror ? cfg.remotePush : explicit;
  let branchPush = false;
  const add = (tag, rev) => {
    if (matchesAnyTag(patterns, tag)) ops.push({ tag, via: "push", ...rev ? { rev } : {} });
  };
  const local = () => {
    const t = localMatchingTags(cwd, patterns);
    if (t === void 0) unresolved ??= "git no pudo listar los tags locales";
    return t ?? [];
  };
  if (tagsFlag || mirror) for (const t of local()) add(t);
  if (mirror) branchPush = true;
  if (follow) {
    const t = followTags(cwd, patterns, pushRemote(cwd, cmd, remoteName));
    if (t === void 0) unresolved ??= "git no pudo calcular los tags de --follow-tags";
    for (const x of t ?? []) add(x);
    branchPush = true;
  }
  const deleting = hasDelete(args);
  for (let i = 0; i < refspecs.length; i++) {
    const spec = refspecs[i].replace(/^\+/, "");
    if (deleting) {
      const name = spec.replace(/^refs\/(?:tags|heads)\//, "");
      if (!spec.startsWith("refs/tags/") && !matchesAnyTag(patterns, name)) branchPush = true;
      continue;
    }
    if (spec === "tag" && refspecs[i + 1]) {
      add(refspecs[++i]);
      continue;
    }
    const colon = spec.indexOf(":");
    const src = colon < 0 ? "" : spec.slice(0, colon);
    const dst = colon < 0 ? spec : spec.slice(colon + 1) || src;
    if (colon === 0) continue;
    if (/[*?[]/.test(dst)) {
      for (const t of local()) {
        if (tagMatches(dst, `refs/tags/${t}`) || tagMatches(dst, t)) add(t);
      }
      if (!dst.startsWith("refs/tags/")) branchPush = true;
      continue;
    }
    if (dst.startsWith("refs/tags/")) {
      add(dst.slice("refs/tags/".length), src || void 0);
    } else if (matchesAnyTag(patterns, dst) && !(isBranchRef(cwd, dst) && !isTagRef(cwd, dst))) {
      add(dst, src || void 0);
    } else {
      branchPush = true;
    }
  }
  if (refspecs.length === 0 && !tagsFlag && !mirror) branchPush = true;
  return { ops, branchPush, ...unresolved ? { unresolved } : {} };
}
function releaseSha(cwd, op, defaultBranch = "main") {
  const rev = (r) => git2(cwd, ["rev-parse", "--verify", "-q", `${r}^{commit}`]) || void 0;
  if (op.via === "tag") return rev(op.rev ?? "HEAD");
  if (op.via === "push") return rev(op.rev ?? `refs/tags/${op.tag}`);
  const ref = `refs/tags/${op.tag}`;
  const remote = git2(cwd, ["ls-remote", "--tags", "origin", ref, `${ref}^{}`], 8e3);
  if (remote === void 0) return void 0;
  if (remote) {
    const lines = remote.split("\n").map((l) => l.split("	"));
    return (lines.find((l) => l[1]?.endsWith("^{}")) ?? lines[0])?.[0] || void 0;
  }
  if (op.target && /^[0-9a-f]{7,40}$/i.test(op.target)) return rev(op.target);
  const branch = (op.target ?? defaultBranch).replace(/^refs\/heads\//, "");
  const tip = git2(cwd, ["ls-remote", "origin", `refs/heads/${branch}`], 8e3);
  return tip?.split("\n")[0]?.split("	")[0] || void 0;
}
var SIMPLE_ONLY, MAX_DEPTH3, DYNAMIC, GH_RELEASE_VERBS, matchesAnyTag, TAG_VALUE_OPTS, PUSH_VALUE_OPTS, GH_VALUE_OPTS, GIT_GLOBAL_VALUE_OPTS, WRAPPERS4, empty, TRUE;
var init_release_cmd = __esm({
  "src/gate/release-cmd.ts"() {
    "use strict";
    init_commit_files();
    init_git_guard();
    init_shell_scan();
    SIMPLE_ONLY = "la puerta de release necesita el comando simple (`git push \u2026` / `gh release create \u2026` directo, sin `timeout`, `env -u`, `sudo -u`, `$(\u2026)` ni backticks)";
    MAX_DEPTH3 = 4;
    DYNAMIC = /[$`]/;
    GH_RELEASE_VERBS = /* @__PURE__ */ new Set(["create", "upload", "edit", "delete"]);
    matchesAnyTag = (patterns, tag) => patterns.some((p) => tagMatches(p, tag));
    TAG_VALUE_OPTS = /* @__PURE__ */ new Set(["-m", "-F", "-u", "--message", "--file", "--local-user", "--cleanup", "--sort", "--format", "--trailer"]);
    PUSH_VALUE_OPTS = /* @__PURE__ */ new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
    GH_VALUE_OPTS = /* @__PURE__ */ new Set([
      "-t",
      "--title",
      "-n",
      "--notes",
      "-F",
      "--notes-file",
      "--target",
      "-R",
      "--repo",
      "--discussion-category",
      "--notes-start-tag"
    ]);
    GIT_GLOBAL_VALUE_OPTS = /* @__PURE__ */ new Set(["-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix"]);
    WRAPPERS4 = /* @__PURE__ */ new Set(["env", "exec", "command", "sudo", "time", "nohup", "nice", "builtin"]);
    empty = () => ({ ops: [], needsLease: false, unresolved: void 0, sawGit: false });
    TRUE = /^(?:true|1|yes|on)$/i;
  }
});

// src/gate/session-files.ts
import { createHash } from "node:crypto";
import { mkdirSync as mkdirSync4, readFileSync as readFileSync6, renameSync as renameSync4, rmSync as rmSync2, writeFileSync as writeFileSync4 } from "node:fs";
import { dirname as dirname2, join as join7 } from "node:path";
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
  rmSync2(leasePath(root), { force: true });
  rmSync2(cachePath(root), { force: true });
}
function readJson(path) {
  let text;
  try {
    text = readFileSync6(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return void 0;
    throw err;
  }
  return JSON.parse(text);
}
function writeJsonAtomic(path, value2) {
  mkdirSync4(dirname2(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync4(tmp, JSON.stringify(value2, null, 2) + "\n", { mode: 384 });
  renameSync4(tmp, path);
}
var leasePath, cachePath;
var init_session_files = __esm({
  "src/gate/session-files.ts"() {
    "use strict";
    leasePath = (root) => join7(root, ".claude", "sdlc", "lease.json");
    cachePath = (root) => join7(root, ".claude", "sdlc", "cache.json");
  }
});

// src/gate/lease-index.ts
import { createHash as createHash2 } from "node:crypto";
import { mkdirSync as mkdirSync5, readFileSync as readFileSync7, readdirSync, renameSync as renameSync5, rmSync as rmSync3, writeFileSync as writeFileSync5 } from "node:fs";
import { join as join8 } from "node:path";
function indexFileName(leaseId) {
  return `${createHash2("sha256").update(leaseId).digest("hex").slice(0, 16)}.json`;
}
function writeIndexEntry(commonDir, entry) {
  const dir = leaseIndexDir(commonDir);
  mkdirSync5(dir, { recursive: true });
  const path = join8(dir, indexFileName(entry.lease_id));
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync5(tmp, JSON.stringify(entry, null, 2) + "\n", { mode: 384 });
  renameSync5(tmp, path);
}
function removeIndexEntry(commonDir, leaseId) {
  rmSync3(join8(leaseIndexDir(commonDir), indexFileName(leaseId)), { force: true });
}
function readIndex(commonDir) {
  const dir = leaseIndexDir(commonDir);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const e = JSON.parse(readFileSync7(join8(dir, name), "utf8"));
      if (typeof e.lease_id === "string" && e.lease_id && e.kind === "story" && typeof e.expires_at === "string" && (e.branch === null || typeof e.branch === "string")) {
        out.push({ ...e, claimed_at: typeof e.claimed_at === "string" ? e.claimed_at : "" });
      }
    } catch {
    }
  }
  return out;
}
function pruneExpired(commonDir, now) {
  for (const e of readIndex(commonDir)) {
    if (Date.parse(e.expires_at) <= now.getTime()) removeIndexEntry(commonDir, e.lease_id);
  }
}
function pickFromIndex(entries, tree, now) {
  const live = entries.filter((e) => e.branch !== null && Date.parse(e.expires_at) > now.getTime());
  const byBranch = live.filter((e) => e.branch === tree.branch).sort(newest)[0];
  return byBranch ?? live.filter((e) => e.tree === tree.top).sort(newest)[0];
}
function resolveSessionLease(tree, now = /* @__PURE__ */ new Date()) {
  const legacy = readLease(tree.top);
  if (legacy?.kind === "bypass") return legacy;
  return pickFromIndex(readIndex(tree.commonDir), tree, now) ?? legacy;
}
function entryBranch(fromServer, treeBranch, cfg) {
  const blocked = new Set([cfg?.default_branch, ...cfg?.protected_branches ?? []].filter(Boolean));
  const candidate = typeof fromServer === "string" && fromServer ? fromServer : treeBranch;
  if (!candidate || candidate === "HEAD" || blocked.has(candidate)) return null;
  return candidate;
}
var leaseIndexDir, newest;
var init_lease_index = __esm({
  "src/gate/lease-index.ts"() {
    "use strict";
    init_session_files();
    leaseIndexDir = (commonDir) => join8(commonDir, "sdlc", "leases");
    newest = (a, b) => a.claimed_at < b.claimed_at ? 1 : a.claimed_at > b.claimed_at ? -1 : 0;
  }
});

// src/gate/trigger.ts
function triggerSegment(command, matches) {
  const segments2 = command.split(/[;&|\n]+/).map((s) => s.trim());
  const hit = segments2.find((s) => s !== "" && matches(s));
  return (hit ?? command.trim()).slice(0, RAW_CAP);
}
var RAW_CAP;
var init_trigger = __esm({
  "src/gate/trigger.ts"() {
    "use strict";
    RAW_CAP = 1e3;
  }
});

// src/gate/decide.ts
import { realpathSync as realpathSync5 } from "node:fs";
import { isAbsolute as isAbsolute4, join as join9, posix, relative as relative2, resolve as resolve4, sep as sep2 } from "node:path";
function isBypassCommand(s) {
  const scan2 = scanShell(s);
  if (scan2.errors.length > 0 || scan2.loopVars.length > 0) {
    return cliThenVerb(wordsOfText(s), void 0, false) || cliThenVerb(wordsOfText(decodeEscapes(s)), void 0, false);
  }
  return scan2.commands.some((c) => {
    const cls = classify(c);
    return cls.kind !== "safe" && cliThenVerb(c.words, cls.kind === "free" ? cls.values : void 0, false);
  });
}
function decidePre(event3, projectDir, config) {
  const tool = event3.tool_name;
  const input = event3.tool_input ?? {};
  const cwd = typeof event3.cwd === "string" && event3.cwd ? event3.cwd : projectDir;
  const project = gitTree(projectDir);
  if (!project) throw new Error(`el proyecto ${projectDir} no es un repo git`);
  if (tool === "Bash") return decideBash(String(input.command ?? ""), cwd, project, config);
  if (typeof tool === "string" && EDIT_TOOLS.has(tool)) {
    const raw = input.file_path ?? input.notebook_path;
    if (typeof raw !== "string" || !raw) throw new Error(`${tool} sin ruta destino`);
    return decideEdit(raw, cwd, project, config);
  }
  return deny2(
    `la herramienta ${String(tool)} no est\xE1 prevista por el gate`,
    "revis\xE1 los hooks con `sdlc doctor`"
  );
}
function decideBash(command, cwd, project, config) {
  if (command.length > MAX_COMMAND_LENGTH2) {
    return deny2(
      "comando demasiado largo para que el gate lo analice (m\xE1s de 64 KB)",
      "partilo en comandos m\xE1s cortos; los archivos grandes se escriben con Write, no con un heredoc"
    );
  }
  if (mentionsProtected(command, PROTECTED_IN_COMMANDS)) {
    return deny2(
      "el comando toca archivos protegidos del SDLC",
      "esos archivos s\xF3lo los cambia `sdlc init`; pedile a la persona que lo corra",
      textEvent(project, command, (s) => PROTECTED_IN_COMMANDS.some((p) => s.includes(p)))
    );
  }
  if (isBypassCommand(command)) {
    return deny2(
      "el bypass, `sdlc init` y `sdlc uninstall` no se pueden correr desde el agente",
      "si hace falta un bypass, un init o un uninstall, pedile a la persona que lo corra en su terminal",
      textEvent(project, command, (s) => isBypassCommand(s))
    );
  }
  const cli = cliDenial(command);
  if (cli) return deny2(cli.reason, cli.next, textEvent(project, command, (s) => cliDenial(s) !== void 0));
  const api = ghApiWrite(command);
  if (api) {
    return deny2(api, "cambi\xE1 el repo con git (commit y push desde tu rama) y abr\xED un PR; la API de GitHub no se usa para escribir contenido ni refs");
  }
  const enforce = harnessTrustsGitHook(config, project.top, project.commonDir);
  const sessionTree = gitTree(nearestExistingDir(cwd));
  const gitScan = scanBash(command, enforce, {
    cwd,
    tops: [project.top, project.mainRoot, ...sessionTree ? [sessionTree.top] : []]
  });
  if (gitScan.denial) return deny2(gitScan.denial.reason, gitScan.denial.next);
  if (enforce) {
    const alias = gitScan.dirs.find((d) => sharesRefsWithProject(d, cwd, project));
    if (alias) {
      return deny2(
        `${alias} es un repo cuyas refs son las de este proyecto (symlink): git ah\xED no pasa por el hook de git`,
        "trabaj\xE1 desde este repo o desde uno de sus worktrees; pedile a la persona que revise ese directorio"
      );
    }
  }
  if (config.release && gitScan.nonInert) {
    const { dashC, dir, tree: t, same } = commandTree(command, cwd, project);
    if (t && same) {
      const scan2 = scanRelease(command, dir, config.release.tag_patterns);
      const unresolved = scan2.unresolved ?? // `cd "$(git tag v1)"`, `git -c core.pager='git tag v1' log`, `difftool -x '…'`: un release dentro de un texto que
      // se evalúa o que git ejecuta; la puerta lee el comando, no ese texto.
      (gitScan.relNested || substitutionMentionsRelease(command) ? "un release dentro de una sustituci\xF3n o de un texto que git ejecuta" : void 0) ?? ((gitScan.stdinExec || gitScan.evalSurface) && scan2.ops.length === 0 && mentionsRelease(command) ? "el comando recibe por stdin, o eval\xFAa despu\xE9s, un texto con un tag o un release" : void 0);
      if (unresolved) {
        return deny2(
          `el comando puede crear o pushear un tag de release y el gate no puede leerlo: ${unresolved}`,
          "corr\xE9 `git push`/`git tag`/`gh release create` como comando simple (sin `sh -c`/`eval`/`timeout`/`env -u`/`sudo -u`/`$(\u2026)`/variables) para que el gate verifique la aprobaci\xF3n del release",
          {
            kind: "release.blocked",
            branch: t.branch,
            reason: "release_scan",
            detail: {
              rule: "release_scan",
              trigger: triggerSegment(command, (s) => RELEASE_WORDS.test(s))
            }
          }
        );
      }
      if (scan2.ops.length > 0) {
        let lease;
        if (scan2.needsLease) {
          const full = commitDecision(command, cwd, project, config, !enforce || gitScan.push);
          if (full.decision === "deny") return full;
          if (full.decision === "needs_lease") lease = withTrigger(full, command);
        }
        return {
          decision: "needs_release",
          ops: scan2.ops,
          dir,
          branch: t.branch,
          ...lease ? { lease } : {}
        };
      }
    }
  }
  if (enforce) {
    if (!gitScan.push && !gitScan.commit) return { decision: "allow" };
    return withTrigger(commitDecision(command, cwd, project, config, gitScan.push), command);
  }
  const commitLike = gitScan.commit || gitScan.push || gitScan.textual || gitScan.unreadable && mentionsCommitOrPush(command, false);
  if (!commitLike) return { decision: "allow" };
  return withTrigger(commitDecision(command, cwd, project, config), command);
}
function sharesRefsWithProject(dir, cwd, project) {
  const abs = isAbsolute4(dir) ? dir : resolve4(cwd, dir);
  const tree = gitTree(nearestExistingDir(abs));
  return !!tree && sameRepo(tree.commonDir, project.commonDir) !== true && sharesRefs(tree.commonDir, project.commonDir);
}
function substitutionMentionsRelease(command) {
  for (const m of stripHeredocBodies(command).matchAll(SUBSTITUTION)) {
    if (mentionsRelease(m[1] ?? m[2] ?? "")) return true;
  }
  return false;
}
function textEvent(project, command, matches) {
  return {
    kind: "protected.blocked",
    branch: project.branch,
    reason: "protected_text",
    detail: { rule: "protected_text", trigger: triggerSegment(command, matches) }
  };
}
function withTrigger(d, command) {
  if (d.decision !== "needs_lease" || d.action !== "commit") return d;
  return { ...d, trigger: triggerSegment(command, (s) => mentionsCommitOrPush(s, false)) };
}
function commitDecision(command, cwd, project, config, leaseRules = true) {
  const { dashC, tree, same } = commandTree(command, cwd, project);
  if (!tree || !same) return { decision: "allow" };
  const base3 = leaseRules ? location(tree, config, { action: "commit" }) : { decision: "needs_lease", action: "commit", root: tree.top, branch: tree.branch };
  const none = leaseRules ? base3 : { decision: "allow" };
  const lease = config.lock_repro_tests === true ? resolveSessionLease(tree) : void 0;
  const reproFiles = reproFilesOf(lease);
  const hasProtected = !!config.protected_paths?.length;
  if (!reproFiles.length && !hasProtected) return none;
  const files = commitFiles(tree.top, dashC ?? cwd, command);
  const locked = reproLock(tree, config, "commit", files, reproFiles, lease?.lease_id);
  if (locked) return locked;
  const hit = hasProtected ? firstProtected(files, config, tree.branch) : void 0;
  return hit ? withProtected(base3, tree, hit) : none;
}
function commandTree(command, cwd, project) {
  let dashC = gitDashCDir(command);
  let dir = nearestExistingDir(dashC ?? cwd);
  let tree = gitTree(dir);
  let same = tree && (dashC ? sameRepo(tree.commonDir, project.commonDir) : tree.commonDir === project.commonDir);
  if (dashC && tree && same === false && pushRemoteIsLocal(command, dir)) same = void 0;
  if (dashC && tree && same === void 0) {
    dashC = void 0;
    dir = nearestExistingDir(cwd);
    tree = gitTree(dir);
    same = tree && tree.commonDir === project.commonDir;
  }
  return { dashC, dir, tree, same };
}
function decideEdit(raw, cwd, project, config) {
  const abs = canonical(isAbsolute4(raw) ? raw : resolve4(cwd, raw));
  if ([raw, abs].some((p) => p.split(/[\\/]/).some((c) => c.toLowerCase() === ".git"))) {
    return deny2(
      `${raw} est\xE1 dentro de .git: ah\xED no se escribe desde el agente`,
      "cambi\xE1 el repo con comandos de git; la config y los hooks de git los cambia una persona desde su terminal"
    );
  }
  const tree = gitTree(nearestExistingDir(abs));
  const rels = [tree ? relative2(tree.top, abs) : void 0, relative2(project.top, abs)];
  if (rels.some((r) => r !== void 0 && inside(r) && matchesAny(toPosix(r), PROTECTED))) {
    return deny2(
      "ese archivo est\xE1 protegido",
      "los archivos del SDLC (.claude/settings*, hooks, .claude/sdlc, .mcp.json) s\xF3lo los cambia `sdlc init`"
    );
  }
  if (!tree || tree.commonDir !== project.commonDir) return { decision: "allow" };
  const rel = toPosix(relative2(tree.top, abs));
  if (config.lock_repro_tests === true) {
    const lease = resolveSessionLease(tree);
    const locked = reproLock(tree, config, "edit", [rel], reproFilesOf(lease), lease?.lease_id);
    if (locked) return locked;
  }
  const hit = firstProtected([rel], config, tree.branch);
  if (hit) return withProtected(location(tree, config, { action: "edit", path: rel }), tree, hit);
  if (matchesAny(rel, [...DEFAULT_EXCLUDE, ...config.exclude])) return { decision: "allow" };
  return location(tree, config, { action: "edit", path: rel });
}
function reproFilesOf(lease) {
  const files = lease?.kind === "story" ? lease.repro_files : void 0;
  if (!Array.isArray(files)) return [];
  return files.filter((f) => typeof f === "string" && f !== "").map((f) => posix.normalize(f));
}
function reproLock(tree, config, action, paths, locked, leaseId) {
  if (!locked.length) return void 0;
  const set = new Set(locked);
  const hit = paths.find((p) => set.has(p) && committedOnBranch(tree.top, config.default_branch, p));
  if (!hit) return void 0;
  return {
    decision: "deny",
    reason: `${hit} es el test del repro de este fix y ya est\xE1 commiteado en la branch: no se edita`,
    next: "dej\xE1 el test como est\xE1 y cambi\xE1 el c\xF3digo; si el test est\xE1 mal, pedile a la persona que lo corrija desde su terminal",
    event: {
      kind: "protected.blocked",
      branch: tree.branch,
      ...leaseId ? { lease_id: leaseId } : {},
      reason: "repro_test",
      detail: { rule: "repro_test", path: hit, action }
    }
  };
}
function withProtected(base3, tree, hit) {
  if (base3.decision !== "needs_lease") return base3;
  if (resolveSessionLease(tree)?.kind === "bypass") return { ...base3, protected: hit };
  return {
    decision: "deny",
    reason: `ruta protegida: ${hit.path} (${hit.reason})`,
    next: hit.exception ?? PROTECTED_NEXT,
    event: {
      kind: "protected.blocked",
      branch: hit.branch,
      reason: hit.reason,
      detail: { rule: "path", path: hit.path, glob: hit.glob }
    }
  };
}
function firstProtected(files, config, branch) {
  const rules = config.protected_paths;
  if (!rules?.length || !files.length) return void 0;
  const compiled = rules.flatMap((r) => {
    const re = tryGlobToRegExp(r.path, CASE_INSENSITIVE_FS ? "i" : "");
    return re ? [{ r, re }] : [];
  });
  for (const path of files) {
    for (const { r, re } of compiled) {
      if (re.test(path)) {
        return {
          path,
          glob: r.path,
          reason: r.reason,
          ...r.exception ? { exception: r.exception } : {},
          branch
        };
      }
    }
  }
  return void 0;
}
function location(tree, config, what) {
  const denied = locationDeny(tree, config);
  if (denied) return deny2(denied.reason, denied.next);
  return {
    decision: "needs_lease",
    action: what.action,
    root: tree.top,
    branch: tree.branch,
    ...what.path ? { path: what.path } : {}
  };
}
function deny2(reason, next, event3) {
  return { decision: "deny", reason, next, ...event3 ? { event: event3 } : {} };
}
function canonical(abs) {
  try {
    return realpathSync5.native(abs);
  } catch {
    const dir = nearestExistingDir(abs);
    return join9(realpathSync5.native(dir), relative2(dir, abs));
  }
}
function inside(rel) {
  return rel !== "" && !rel.startsWith("..") && !isAbsolute4(rel);
}
function toPosix(p) {
  return p.split(sep2).join("/");
}
var EDIT_TOOLS, PROTECTED_IN_COMMANDS, MAX_COMMAND_LENGTH2, SUBSTITUTION, RELEASE_WORDS, PROTECTED_NEXT, CASE_INSENSITIVE_FS;
var init_decide = __esm({
  "src/gate/decide.ts"() {
    "use strict";
    init_config();
    init_git();
    init_command_dir();
    init_commit_files();
    init_git_guard();
    init_cli_guard();
    init_gh_api();
    init_hook_installed();
    init_location();
    init_glob();
    init_protected_read();
    init_shell_scan();
    init_release_cmd();
    init_lease_index();
    init_trigger();
    EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    PROTECTED_IN_COMMANDS = [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/sdlc-gate.mjs",
      ".claude/sdlc",
      ".mcp.json"
    ];
    MAX_COMMAND_LENGTH2 = 64 * 1024;
    SUBSTITUTION = /\$\(((?:[^()]|\([^()]*\))*)\)|(?<!\\)`((?:[^`\\]|\\.)*)`/g;
    RELEASE_WORDS = /\b(?:git|gh)\b.*\b(?:push|tag|release)\b|\b(?:push|tag|release)\b.*\b(?:git|gh)\b/;
    PROTECTED_NEXT = "pedile a la persona un bypass (lo crea ella desde su terminal) o que cambie `process.gate.protected_paths`";
    CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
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

// src/gate/lease.ts
async function resolveLease(d, deps) {
  const now = (deps.now ?? (() => /* @__PURE__ */ new Date()))();
  const tree = treeOf(d.root);
  const lease = tree ? resolveSessionLease(tree, now) : readLease(d.root);
  if (!lease) {
    await record(deps, d, now, { kind: blockedKind(d), reason: "no_lease" });
    return deny3(
      "no hay un lease para esta rama",
      d.branch && d.branch !== "HEAD" ? `reclam\xE1 la historia con claim_story pasando branch: ${d.branch}` : "reclam\xE1 una historia con claim_story pasando branch: <rama de trabajo>"
    );
  }
  const hash = hashLease(lease.lease_id);
  if (d.action === "edit" && !d.protected) {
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
    if (DEAD_LEASE.has(res.reason)) {
      if (tree) removeIndexEntry(tree.commonDir, lease.lease_id);
      if (readLegacyId(d.root) === lease.lease_id) clearSession(d.root);
    }
    await record(deps, d, now, {
      kind: blockedKind(d),
      reason: res.reason,
      lease_id: lease.lease_id
    });
    return deny3(`el lease no es v\xE1lido (${res.reason})`, res.next_step);
  }
  if (d.protected && res.kind !== "bypass") {
    await record(deps, d, now, {
      kind: "protected.blocked",
      reason: d.protected.reason,
      lease_id: lease.lease_id
    });
    return deny3(
      `ruta protegida: ${d.protected.path} (${d.protected.reason})`,
      d.protected.exception ?? PROTECTED_NEXT
    );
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
    return why.allow ? why : deny3(`no se pudo registrar el commit en el server (${why.reason})`, why.next);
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
    detail: d.protected ? { rule: "path", path: d.protected.path, glob: d.protected.glob } : {
      action: d.action,
      ...d.path ? { path: d.path } : {},
      // Sólo el bloqueo: un commit permitido no es un falso positivo que medir.
      ...e.kind === "commit.blocked" && d.trigger ? { rule: "commit_regex", trigger: d.trigger } : {}
    },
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
    return deny3("no hay sesi\xF3n con el server sdlc", err.message);
  if (err instanceof ServerUnavailableError) {
    return deny3(
      `server sdlc no disponible (${err.message})`,
      "si es urgente, us\xE1 `sdlc bypass` desde una terminal"
    );
  }
  throw err;
}
function deny3(reason, next) {
  return { allow: false, reason, next };
}
function treeOf(root) {
  try {
    return gitTree(root);
  } catch {
    return void 0;
  }
}
function readLegacyId(root) {
  try {
    return readLease(root)?.lease_id;
  } catch {
    return void 0;
  }
}
var EDIT_CACHE_MS, DEAD_LEASE;
var init_lease = __esm({
  "src/gate/lease.ts"() {
    "use strict";
    init_decide();
    init_server();
    init_git();
    init_lease_index();
    init_session_files();
    EDIT_CACHE_MS = 6e4;
    DEAD_LEASE = /* @__PURE__ */ new Set(["expired", "revoked", "story_inactive", "unknown"]);
  }
});

// src/gate/release.ts
async function resolveRelease(d, deps) {
  const now = (deps.now ?? (() => /* @__PURE__ */ new Date()))();
  const checked = [];
  for (const op of d.ops) {
    if (op.repo && !sameRepoName(op.repo, deps.repo)) {
      return deny4(
        `\`gh release create -R ${op.repo}\` apunta a un repo distinto del del gate (${deps.repo})`,
        "la puerta de release s\xF3lo verifica el repo de este proyecto: corr\xE9 el release desde ese repo, sin `-R`, o con `-R` igual al del config"
      );
    }
    const sha = releaseSha(d.dir, op, deps.config.default_branch);
    if (!sha) {
      return deny4(
        `no puedo determinar el commit del release ${op.tag}`,
        op.via === "gh" ? "pas\xE1 `--target <sha>` a `gh release create` o cre\xE1 y pushe\xE1 el tag antes (el gate necesita saber en qu\xE9 commit se crea)" : `cre\xE1 el tag antes de pushearlo (git tag ${op.tag}) y reintent\xE1`
      );
    }
    let res;
    try {
      res = await deps.server.releaseCheck({
        workspace: deps.config.workspace,
        repo: deps.repo,
        tag: op.tag,
        commit_sha: sha
      });
    } catch (err) {
      if (err instanceof LoginRequiredError)
        return deny4("no hay sesi\xF3n con el server sdlc", err.message);
      if (err instanceof ServerUnavailableError) {
        return deny4(
          `server sdlc no disponible (${err.message}): no se puede verificar la aprobaci\xF3n del release ${op.tag}`,
          "si es urgente, us\xE1 `sdlc bypass` desde una terminal"
        );
      }
      throw err;
    }
    if (!res.valid) {
      return {
        ...deny4(`el release ${op.tag} no est\xE1 aprobado (${res.reason})`, res.next_step),
        event: {
          kind: "release.blocked",
          branch: d.branch,
          reason: res.reason,
          detail: { tag: op.tag, commit_sha: sha, via: op.via }
        }
      };
    }
    checked.push({ tag: op.tag, sha, ...res.approved_by ? { approved_by: res.approved_by } : {} });
  }
  if (d.lease) {
    const lease = await resolveLease(d.lease, deps);
    if (!lease.allow) return lease;
  }
  try {
    await deps.server.events({
      workspace: deps.config.workspace,
      repo: deps.repo,
      events: checked.map(
        (c) => event2(d, now, {
          kind: "release.allowed",
          detail: { tag: c.tag, commit_sha: c.sha, ...c.approved_by ? { approved_by: c.approved_by } : {} }
        })
      )
    });
  } catch (err) {
    return deny4(
      `no se pudo registrar el release en el server (${err.message})`,
      "si es urgente, us\xE1 `sdlc bypass` desde una terminal"
    );
  }
  return { allow: true };
}
function event2(d, now, e) {
  return {
    kind: e.kind,
    branch: d.branch,
    ...e.reason ? { reason: e.reason } : {},
    detail: e.detail,
    at: now.toISOString()
  };
}
function deny4(reason, next) {
  return { allow: false, reason, next };
}
function sameRepoName(given, repoId2) {
  const norm = (r) => r.trim().replace(/^[a-z+]+:\/\//i, "").replace(/^[^@/]+@/, "").replace(/^([^/:]+):(?!\/)/, "$1/").replace(/\.git$/, "").replace(/\/+$/, "").toLowerCase();
  const full = (r) => r.split("/").length === 2 ? `github.com/${r}` : r;
  return full(norm(given)) === full(norm(repoId2));
}
var init_release = __esm({
  "src/gate/release.ts"() {
    "use strict";
    init_lease();
    init_release_cmd();
    init_server();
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
function warnOutput(event3, message) {
  return JSON.stringify({
    systemMessage: message,
    hookSpecificOutput: { hookEventName: event3, additionalContext: message }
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
function extractReproFiles(toolResponse) {
  if (!extractGateLease(toolResponse)) return void 0;
  const block = toolResponse.find(
    (b) => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string"
  );
  try {
    const body = JSON.parse(String(block?.text));
    const files = body.data?.repro_files;
    return Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === "string" && f) ? files : void 0;
  } catch {
    return void 0;
  }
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
function extractStoryId(toolResponse) {
  if (!extractGateLease(toolResponse)) return void 0;
  const block = toolResponse.find(
    (b) => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string"
  );
  try {
    const body = JSON.parse(String(block?.text));
    const id = body.data?.story?.story_id ?? body.data?.story_id;
    return typeof id === "string" && id ? id : void 0;
  } catch {
    return void 0;
  }
}
function extractLeaseBranch(toolResponse) {
  if (!extractGateLease(toolResponse)) return void 0;
  const block = toolResponse.find(
    (b) => typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string"
  );
  try {
    const body = JSON.parse(String(block?.text));
    const branch = body.data?.gate_lease?.branch;
    return typeof branch === "string" && branch ? branch : void 0;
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
function handlePost(event3, projectDir, config, now = /* @__PURE__ */ new Date()) {
  if (typeof event3.tool_name !== "string" || !/(?:^|__)claim_story$/.test(event3.tool_name))
    return void 0;
  const lease = extractGateLease(event3.tool_response);
  if (!lease) return void 0;
  const cwd = typeof event3.cwd === "string" && event3.cwd ? event3.cwd : projectDir;
  const tree = gitTree(nearestExistingDir(cwd));
  const project = gitTree(projectDir);
  if (!tree || !project || tree.commonDir !== project.commonDir) {
    throw new Error(
      "claim_story corri\xF3 fuera del repo del proyecto: no hay d\xF3nde guardar el lease"
    );
  }
  const input = event3.tool_input ?? {};
  const storyId = extractStoryId(event3.tool_response) ?? (typeof input.story_id === "string" ? input.story_id : void 0);
  const branchName = extractBranchName(event3.tool_response);
  const reproFiles = extractReproFiles(event3.tool_response);
  const branch = entryBranch(extractLeaseBranch(event3.tool_response), tree.branch, config);
  pruneExpired(tree.commonDir, now);
  for (const e of readIndex(tree.commonDir)) {
    if (storyId && e.story_id === storyId && e.branch === branch) removeIndexEntry(tree.commonDir, e.lease_id);
  }
  clearSession(tree.top);
  writeIndexEntry(tree.commonDir, {
    lease_id: lease.lease_id,
    kind: "story",
    ...storyId ? { story_id: storyId } : {},
    ...branchName ? { branch_name: branchName } : {},
    ...reproFiles ? { repro_files: reproFiles } : {},
    expires_at: lease.expires_at,
    tree: tree.top,
    ...typeof event3.session_id === "string" && event3.session_id ? { session_id: event3.session_id } : {},
    branch,
    claimed_at: now.toISOString()
  });
  return tree.top;
}
function postWarning(root) {
  const tree = gitTree(root);
  const lease = tree ? readIndex(tree.commonDir).filter((e) => e.tree === tree.top).sort((a, b) => a.claimed_at < b.claimed_at ? 1 : -1)[0] : void 0;
  return tree && lease ? branchKeyWarning(tree.branch, lease.branch_name) : void 0;
}
var init_post = __esm({
  "src/gate/post.ts"() {
    "use strict";
    init_branch_key();
    init_claim_response();
    init_git();
    init_lease_index();
    init_session_files();
  }
});

// src/gate/remote.ts
import { execFileSync as execFileSync6 } from "node:child_process";
function repoId(mainRoot) {
  let url;
  try {
    url = execFileSync6("git", ["remote", "get-url", "origin"], {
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
    SDLC_VERSION = true ? "0.3.0" : "dev";
  }
});

// src/catalog/store.ts
import { createHash as createHash3, randomBytes } from "node:crypto";
import {
  chmodSync as chmodSync3,
  mkdirSync as mkdirSync6,
  readFileSync as readFileSync8,
  renameSync as renameSync6,
  rmSync as rmSync4,
  statSync as statSync6,
  writeFileSync as writeFileSync6
} from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname3, join as join10 } from "node:path";
function sdlcHome(home = homedir3()) {
  return join10(home, ".@nigav-sdlc-mcp");
}
function catalogRoot(home = homedir3()) {
  return join10(sdlcHome(home), "catalog");
}
function digestHex(digest) {
  return typeof digest === "string" ? DIGEST_RE.exec(digest)?.[1] : void 0;
}
function digestDir(home, digest) {
  const hex = digestHex(digest);
  if (!hex) throw new Error(`digest inv\xE1lido: ${String(digest)}`);
  return join10(catalogRoot(home), hex);
}
function isSafeEntryPath(path) {
  if (typeof path !== "string") return false;
  const segments2 = path.split("/");
  return segments2.length >= 2 && segments2.every((s) => SEGMENT_RE.test(s) && s !== "..");
}
function parseManifest(value2) {
  if (typeof value2 !== "object" || value2 === null) return void 0;
  const m = value2;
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
  return createHash3("sha256").update(data).digest("hex");
}
function readText(path) {
  try {
    return readFileSync8(path, "utf8");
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
  const text = readText(join10(catalogRoot(home), "current"))?.trim();
  return digestHex(text) ? text : void 0;
}
function readManifest(home, digest) {
  const m = parseManifest(readJsonOrUndefined(join10(digestDir(home, digest), "manifest.json")));
  return m && m.digest === digest ? m : void 0;
}
function readVerified(home, digest) {
  const v = readJsonOrUndefined(join10(digestDir(home, digest), ".verified"));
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
      bytes = readFileSync8(join10(dir, e.path));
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
  mkdirSync6(root, { recursive: true, mode: 448 });
  chmodSync3(sdlcHome(home), 448);
  chmodSync3(root, 448);
  return root;
}
function writeFileAtomic(path, content) {
  mkdirSync6(dirname3(path), { recursive: true, mode: 448 });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync6(tmp, content, { mode: 384 });
    renameSync6(tmp, path);
  } catch (err) {
    rmSync4(tmp, { force: true });
    throw err;
  }
}
function writeCurrent(home, digest) {
  writeFileAtomic(join10(ensureCatalogRoot(home), "current"), `${digest}
`);
}
function writeVerified(home, digest, files, now) {
  const list = {
    schema: VERIFIED_SCHEMA,
    digest,
    verified_at: now.toISOString(),
    files
  };
  writeFileAtomic(join10(digestDir(home, digest), ".verified"), `${JSON.stringify(list)}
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
  const tmp = join10(root, `.tmp-${hex}-${nonce}`);
  try {
    mkdirSync6(tmp, { mode: 448 });
    for (const e of manifest.entries) {
      const abs = join10(tmp, e.path);
      mkdirSync6(dirname3(abs), { recursive: true, mode: 448 });
      writeFileSync6(abs, files[e.path], { mode: 384 });
    }
    const local = { ...manifest, synced_at: now.toISOString() };
    writeFileSync6(join10(tmp, "manifest.json"), `${JSON.stringify(local, null, 2)}
`, {
      mode: 384
    });
    const verified = {
      schema: VERIFIED_SCHEMA,
      digest: manifest.digest,
      verified_at: now.toISOString(),
      files: manifest.entries.map((e) => ({ path: e.path, sha256: e.sha256 }))
    };
    writeFileSync6(join10(tmp, ".verified"), `${JSON.stringify(verified)}
`, { mode: 384 });
    chmodSync3(tmp, 448);
    const trash = join10(root, `.trash-${hex}-${nonce}`);
    let moved = false;
    try {
      renameSync6(target, trash);
      moved = true;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    try {
      renameSync6(tmp, target);
    } catch (err) {
      if (!readManifest(home, manifest.digest)) {
        if (moved) renameSync6(trash, target);
        throw err;
      }
    }
    if (moved) rmSync4(trash, { recursive: true, force: true });
  } finally {
    rmSync4(tmp, { recursive: true, force: true });
  }
}
function localCatalogClaim(home = homedir3()) {
  const digest = readCurrent(home);
  if (!digest || !readManifest(home, digest)) return void 0;
  const verified = readVerified(home, digest);
  if (!verified) return void 0;
  const dir = digestDir(home, digest);
  let since;
  try {
    since = statSync6(join10(dir, ".verified")).mtimeMs;
  } catch {
    return void 0;
  }
  const have = [];
  for (const f of verified.files) {
    try {
      if (statSync6(join10(dir, f.path)).mtimeMs <= since) have.push(f.sha256);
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
import { homedir as homedir4 } from "node:os";
async function syncCatalog(deps) {
  const home = deps.home ?? homedir4();
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? (() => /* @__PURE__ */ new Date());
  const base3 = deps.serverUrl.replace(/\/+$/, "");
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  async function get(path) {
    let res;
    try {
      res = await doFetch(`${base3}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      throw new CatalogSyncError(`sin respuesta de ${base3} (${err.name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(base3, "el server rechaz\xF3 el token");
    if (res.status === 404 && path !== "/catalog/current") {
      throw new CatalogSyncError("el cat\xE1logo del server cambi\xF3 durante el sync: volv\xE9 a correrlo");
    }
    if (!res.ok) {
      throw new CatalogSyncError(
        res.status === 404 ? `${base3} no expone /catalog (server anterior a optimizer-tokens)` : `${base3}${path} respondi\xF3 ${res.status}`
      );
    }
    try {
      return await res.json();
    } catch {
      throw new CatalogSyncError(`${base3}${path} no devolvi\xF3 JSON`);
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
import { homedir as homedir5 } from "node:os";
async function sendCatalogClaim(deps) {
  const home = deps.home ?? homedir5();
  const claim = localCatalogClaim(home);
  if (!claim) return { sent: false, reason: "no_local_catalog" };
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS2;
  const base3 = deps.serverUrl.replace(/\/+$/, "");
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  const have = claim.have.slice(0, MAX_HAVE);
  let res;
  try {
    res = await (deps.fetch ?? fetch)(`${base3}/catalog/claim`, {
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
    throw new CatalogSyncError(`sin respuesta de ${base3} (${err.name})`);
  }
  if (res.status === 401) throw new LoginRequiredError(base3, "el server rechaz\xF3 el token");
  if (res.status === 404) {
    throw new CatalogSyncError(`${base3} no expone PUT /catalog/claim (server anterior a #131)`);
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
import { homedir as homedir6 } from "node:os";
async function runSessionStart(deps) {
  const home = deps.home ?? homedir6();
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
import { readFileSync as readFileSync9 } from "node:fs";
async function main() {
  const mode = process.argv[2];
  if (mode === "--version") return `${SDLC_VERSION}
`;
  if (mode !== "pre" && mode !== "post") {
    throw new Error(`modo desconocido: ${String(mode)}`);
  }
  if (mode === "pre") memoizeGitTree();
  const event3 = JSON.parse(readFileSync9(0, "utf8"));
  if (typeof event3 !== "object" || event3 === null) {
    throw new Error("el evento del hook no es un objeto");
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error("falta CLAUDE_PROJECT_DIR");
  if (mode === "post") {
    let cfg;
    try {
      cfg = readConfig(projectDir);
    } catch {
    }
    const root = handlePost(event3, projectDir, cfg);
    const warning2 = root ? postWarning(root) : void 0;
    return warning2 ? warnOutput("PostToolUse", warning2) : "";
  }
  const config = readConfig(projectDir);
  const decision = decidePre(event3, projectDir, config);
  if (decision.decision === "allow") return "";
  const withHint = (next) => {
    const p = gitTree(projectDir);
    const hint = p ? outdatedHookHint(p.top, p.commonDir) : void 0;
    return hint ? `${next}
Adem\xE1s: ${hint}.` : next;
  };
  const projectTree = () => {
    const project2 = gitTree(projectDir);
    if (!project2) throw new Error("el proyecto no es un repo git");
    return project2;
  };
  const denied = async (reason, next, event4) => {
    if (event4) {
      const project2 = projectTree();
      await httpGateServer(config.server_url).events({
        workspace: config.workspace,
        repo: repoId(project2.mainRoot),
        events: [{ ...event4, at: (/* @__PURE__ */ new Date()).toISOString() }]
      }).catch(() => void 0);
    }
    return denyOutput(reason, withHint(next));
  };
  if (decision.decision === "deny") return denied(decision.reason, decision.next, decision.event);
  const project = projectTree();
  const deps = {
    server: httpGateServer(config.server_url),
    config,
    repo: repoId(project.mainRoot)
  };
  if (decision.decision === "needs_release") {
    const released = await resolveRelease(decision, deps);
    return released.allow ? "" : denied(released.reason, released.next, "event" in released ? released.event : void 0);
  }
  const outcome = await resolveLease(decision, deps);
  if (!outcome.allow) return denyOutput(outcome.reason, withHint(outcome.next));
  if (decision.action !== "commit") return "";
  const warning = branchKeyWarning(decision.branch, sessionLease(decision.root)?.branch_name);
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
function sessionLease(root) {
  const tree = gitTree(root);
  return tree ? resolveSessionLease(tree) : void 0;
}
var init_run = __esm({
  "src/gate/run.ts"() {
    "use strict";
    init_config();
    init_decide();
    init_git();
    init_branch_key();
    init_lease();
    init_release();
    init_lease_index();
    init_hook_installed();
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
