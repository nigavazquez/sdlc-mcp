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
function resolves(cwd, ref) {
  try {
    git(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}
function committedOnBranch(top, defaultBranch, path) {
  const base2 = [defaultBranch, `origin/${defaultBranch}`].find((r) => resolves(top, r));
  const range = base2 ? [`${base2}..HEAD`] : ["HEAD"];
  return git(top, ["log", "-n1", "--format=%H", ...range, "--", path]).trim() !== "";
}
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
    const base2 = g.dirs.length ? resolve2(cwd, ...g.dirs) : cwd;
    if (g.sub === "add") adds.push({ specs: parseAdd(g.args), base: base2 });
    else if (g.sub === "commit") picks.push({ ...parseCommit(g.args), base: base2 });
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
  const bySpec = (specs, base2) => {
    for (const spec of specs) {
      if (GLOBBY.test(spec)) return everything();
      const rel = relative(top, isAbsolute2(spec) ? spec : resolve2(base2, spec)).replace(/\\/g, "/");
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
function scanShell(src, depth = 0) {
  const scan2 = { commands: [], errors: [], loopVars: [] };
  if (depth > MAX_DEPTH) {
    scan2.errors.push("demasiado anidado");
    return scan2;
  }
  new Scanner(src, depth, scan2).script();
  return scan2;
}
function emptySimple() {
  return { assigns: [], words: [], redirects: [], heredocs: [] };
}
function unescapeBacktick(src) {
  return src.replace(/\\([`$\\])/g, "$1");
}
function matchParen(s, open, level = 0) {
  if (level > MAX_NESTING) return -1;
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const c = s[k];
    if (c === "\\") k++;
    else if (c === "'") {
      const end = s.indexOf("'", k + 1);
      if (end < 0) return -1;
      k = end;
    } else if (c === '"') {
      k = skipDouble(s, k + 1, level + 1);
      if (k < 0) return -1;
    } else if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}
function skipDouble(s, from, level) {
  for (let k = from; k < s.length; k++) {
    const c = s[k];
    if (c === "\\") k++;
    else if (c === '"') return k;
    else if (c === "$" && s[k + 1] === "(") {
      const end = matchParen(s, k + 1, level + 1);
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
var MAX_DEPTH, OPERATOR_CHARS, SPACE, ASSIGN, OPENERS, NON_COMMANDS, Scanner, MAX_NESTING;
var init_shell_scan = __esm({
  "src/gate/shell-scan.ts"() {
    "use strict";
    MAX_DEPTH = 8;
    OPERATOR_CHARS = /* @__PURE__ */ new Set([";", "&", "|", "(", ")", "<", ">", "\n"]);
    SPACE = /* @__PURE__ */ new Set([" ", "	", "\r"]);
    ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
    OPENERS = /* @__PURE__ */ new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time", "coproc"]);
    NON_COMMANDS = /* @__PURE__ */ new Set(["fi", "done", "esac", "}", "in", "for", "select", "case", ";;"]);
    Scanner = class {
      constructor(s, depth, out) {
        this.s = s;
        this.depth = depth;
        this.out = out;
      }
      s;
      depth;
      out;
      i = 0;
      cur = emptySimple();
      pending = [];
      script() {
        const s = this.s;
        while (this.i < s.length) {
          const c = s[this.i];
          if (SPACE.has(c)) {
            this.i++;
          } else if (c === "\\" && s[this.i + 1] === "\n") {
            this.i += 2;
          } else if (c === "\n") {
            this.i++;
            this.flush();
            this.readHeredocs();
          } else if (c === "#") {
            while (this.i < s.length && s[this.i] !== "\n") this.i++;
          } else if (c === ";" || c === "|" || c === "(" || c === ")") {
            this.i++;
            if ((c === ";" || c === "|") && (s[this.i] === c || s[this.i] === "&")) this.i++;
            this.flush();
          } else if (c === "&") {
            if (s[this.i + 1] === ">") this.redirect();
            else {
              this.i++;
              if (s[this.i] === "&") this.i++;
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
      }
      flush() {
        if (this.header === "for") this.header = void 0;
        const c = this.cur;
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
            cur.assigns.push({ name: m[1], value: { ...w, text: w.text.slice(m[0].length) } });
            return;
          }
        }
        cur.words.push(w);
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
      readHeredocs() {
        const s = this.s;
        for (const p of this.pending) {
          const lines = [];
          let found = false;
          while (this.i < s.length) {
            let end = s.indexOf("\n", this.i);
            if (end < 0) end = s.length;
            let line = s.slice(this.i, end);
            this.i = Math.min(end + 1, s.length);
            if (p.strip) line = line.replace(/^\t+/, "");
            if (line === p.delim) {
              found = true;
              break;
            }
            lines.push(line);
          }
          if (!found) this.out.errors.push(`heredoc sin cerrar (falta la l\xEDnea ${p.delim})`);
          const body = lines.join("\n");
          p.owner.heredocs.push({ body, quoted: p.quoted });
          if (!p.quoted) this.expansionsIn(body);
        }
        this.pending = [];
      }
      /** `$(…)` y backticks dentro de un texto que el shell expande (cuerpo de heredoc, comillas dobles). */
      expansionsIn(text) {
        for (let k = 0; k < text.length; k++) {
          const c = text[k];
          if (c === "\\") k++;
          else if (c === "$" && text[k + 1] === "(" && text[k + 2] !== "(") {
            const end = matchParen(text, k + 1);
            if (end < 0) {
              this.out.errors.push("sustituci\xF3n sin cerrar");
              return;
            }
            this.nested(text.slice(k + 2, end));
            k = end;
          } else if (c === "`") {
            const end = findBacktick(text, k + 1);
            if (end < 0) {
              this.out.errors.push("backtick sin cerrar");
              return;
            }
            this.nested(unescapeBacktick(text.slice(k + 1, end)));
            k = end;
          }
        }
      }
      nested(src) {
        const inner = scanShell(src, this.depth + 1);
        this.out.commands.push(...inner.commands);
        this.out.errors.push(...inner.errors);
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
            sawLiteral = true;
            quotedAny = true;
            this.i = end + 1;
          } else if (c === '"') {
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
            if (end < 0) this.out.errors.push("comilla $'\u2026' sin cerrar");
            text += decodeAnsi(body);
            sawLiteral = true;
            quotedAny = true;
            this.i = end < 0 ? s.length : end + 1;
          } else if (c === "$" && s[this.i + 1] === '"') {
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
            if (c === "{" && /^\{[^}\s]*(,|\.\.)[^}\s]*\}/.test(s.slice(this.i))) dynamic = true;
            text += c;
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
          this.nested(unescapeBacktick(s.slice(this.i + 1, end)));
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
            this.expansionsIn(s.slice(this.i + 3, close - 1));
            this.i = close + 1;
            return { text: s.slice(from, this.i), variable: false };
          }
          const end = matchParen(s, open);
          if (end < 0) {
            this.out.errors.push("sustituci\xF3n sin cerrar");
            this.i = s.length;
            return { text: s.slice(from), variable: false };
          }
          this.nested(s.slice(open + 1, end));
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
          this.expansionsIn(s.slice(this.i + 2, end));
          this.i = end + 1;
          return { text: s.slice(from, this.i), variable: true };
        }
        const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/.exec(s.slice(this.i, this.i + 80));
        if (m) {
          this.i += m[0].length;
          return { text: m[0], variable: true };
        }
        this.i++;
        return { text: "$", variable: false };
      }
      doubleQuoted() {
        const s = this.s;
        this.i++;
        let text = "";
        let dynamic = false;
        let literal = false;
        let vars = 0;
        for (; ; ) {
          if (this.i >= s.length) {
            this.out.errors.push("comilla doble sin cerrar");
            break;
          }
          const c = s[this.i];
          if (c === '"') {
            this.i++;
            break;
          }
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
            const r = this.expansion();
            text += r.text;
            dynamic = true;
            if (r.variable) vars++;
            else literal = true;
          } else {
            text += c;
            literal = true;
            this.i++;
          }
        }
        return { text, dynamic, onlyVariable: vars === 1 && !literal };
      }
    };
    MAX_NESTING = 48;
  }
});

// src/gate/git-guard.ts
import { realpathSync as realpathSync3 } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute as isAbsolute3, join as join2, resolve as resolve3 } from "node:path";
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
    homeAssigned: false,
    cwd: where.cwd ?? UNKNOWN_ROOT,
    tops: where.tops && where.tops.length > 0 ? where.tops : [UNKNOWN_ROOT]
  };
  try {
    scanInto(command, ctx);
  } catch (err) {
    if (enforce || /\.g|git_dir|git-dir/i.test(command)) {
      deny(ctx, `el gate no pudo leer el comando (${err instanceof Error ? err.name : "error"})`, AMBIGUOUS_NEXT);
    }
  }
  return { ...ctx.denial ? { denial: ctx.denial } : {}, push: ctx.push, commit: ctx.commit, dirs: ctx.dirs };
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
  processScan(scan2, ctx, 0);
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
function nested2(src, ctx, depth) {
  const inner = scanShell(src, depth + 1);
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
  for (; ; ) {
    const w = ws[0];
    if (!staticName(w)) {
      if (ctx.enforce) deny(ctx, `el nombre del comando no se puede resolver a un literal (${clip(w.text)})`, AMBIGUOUS_NEXT);
      return;
    }
    const name2 = base(w);
    if (!WRAPPERS2.has(name2)) break;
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
  if (name === "git") {
    ctx.sawGit = true;
    gitCommand(args, ctx, depth);
    return;
  }
  if (name === "eval") {
    nested2(args.map((a) => a.text).join(" "), ctx, depth);
    return;
  }
  if (name === "alias" && ctx.enforce && args.some((a) => a.text.includes("="))) {
    deny(ctx, "el comando define un alias: puede hacer que otro nombre corra git con otras opciones", AMBIGUOUS_NEXT);
    return;
  }
  if (name === "source" || name === ".") {
    const target = args[0];
    if (ctx.enforce && target && (target.dynamic || /^[<>]\(/.test(target.text))) {
      deny(ctx, `source lee un script que el gate no puede resolver (${clip(target.text)})`, SHELL_NEXT);
      return;
    }
  }
  if (SHELLS.has(name)) {
    shellCommand(name, args, sc, ctx, depth);
    if (ctx.denial) return;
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
    return;
  }
  const file = args[k];
  const heredocs = sc.heredocs.length > 0 && !sc.redirects.some((r) => r.op === "<<<");
  if (file && !readsStdin && !file.dynamic && !/^[<>]\(/.test(file.text)) return;
  if (heredocs && !readsStdin) {
    for (const h of sc.heredocs) nested2(h.body, ctx, depth);
    return;
  }
  if (ctx.enforce) {
    deny(ctx, `${name} lee un script por stdin, here-string o process substitution: el gate no lo puede leer`, SHELL_NEXT);
  }
}
function writesNaming(name, args) {
  if (!READ_ONLY.has(name)) return true;
  if (name === "sed") return args.some((a) => /^-[A-Za-z]*i|^--in-place/.test(a.text));
  if (name === "find") return args.some((a) => FIND_WRITES.has(a.text) || FIND_EXEC.has(a.text));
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
  const last = positional.at(-1);
  if (last) out.push(last);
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
function hazardAssign(name, ctx) {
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
      const value = t.includes("=") ? t.slice(t.indexOf("=") + 1) : args[i + 1]?.text;
      configPair(value === void 0 ? void 0 : { text: value, dynamic: w.dynamic, opaque: w.opaque, bareVariable: false }, ctx, depth, true);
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
  switch (sub.text) {
    case "push":
      ctx.push = true;
      break;
    case "commit":
      ctx.commit = true;
      break;
    case "config":
      configCommand(rest, ctx, depth);
      break;
    case "init":
      if (ctx.enforce && rest.some((a) => a.text.split("=")[0] === "--separate-git-dir")) {
        deny(ctx, "git init --separate-git-dir mueve el .git del repo: redirige el repositorio", REPO_NEXT);
      }
      break;
    case "rebase":
      execOption(rest, ["--exec", "-x"], ctx, depth);
      break;
    case "submodule":
      if (rest[0]?.text === "foreach") nested2(rest.slice(1).filter((a) => !a.text.startsWith("-")).map((a) => a.text).join(" "), ctx, depth);
      break;
    case "bisect":
      if (rest[0]?.text === "run" && rest.length > 1) {
        processSimple({ assigns: [], words: rest.slice(1), redirects: [], heredocs: [] }, ctx, depth + 1);
      }
      break;
    case "filter-branch":
      for (const [k, a] of rest.entries()) {
        if (/^--[a-z-]+-filter$/.test(a.text) && rest[k + 1]) nested2(rest[k + 1].text, ctx, depth);
        else if (/^--[a-z-]+-filter=/.test(a.text)) nested2(a.text.slice(a.text.indexOf("=") + 1), ctx, depth);
      }
      break;
    default:
  }
}
function execOption(rest, flags, ctx, depth) {
  for (const [k, a] of rest.entries()) {
    const eq = a.text.indexOf("=");
    if (flags.includes(a.text) && rest[k + 1]) nested2(rest[k + 1].text, ctx, depth);
    else if (eq > 0 && flags.includes(a.text.slice(0, eq))) nested2(a.text.slice(eq + 1), ctx, depth);
  }
}
function configPair(w, ctx, depth, fromEnv = false) {
  if (!w) return;
  const eq = w.text.indexOf("=");
  const rawKey = eq < 0 ? w.text : w.text.slice(0, eq);
  const key = rawKey.trim().toLowerCase();
  const value = eq < 0 ? "" : w.text.slice(eq + 1);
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
  if (fromEnv) return;
  if (key.startsWith("alias.")) {
    const v = value.trim();
    if (v.startsWith("!")) nested2(v.slice(1), ctx, depth);
    else if (/^push\b/.test(v)) ctx.push = true;
    else if (/^commit\b/.test(v)) ctx.commit = true;
  } else if (EXEC_KEY.test(key)) {
    nested2(value.replace(/^!/, ""), ctx, depth);
  }
}
function configCommand(args, ctx, depth) {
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
  const value = positional[1]?.text ?? "";
  if (key.startsWith("alias.") && value.trimStart().startsWith("!")) {
    deny(ctx, "git config guarda un alias de shell (!\u2026): git lo correr\xEDa despu\xE9s y el gate no lo ve entonces", HOOK_NEXT);
    return;
  }
  if (EXEC_KEY.test(key)) nested2(value.replace(/^!/, ""), ctx, depth);
}
function clip(s) {
  const one = s.replace(/\s+/g, " ");
  return one.length > 80 ? `${one.slice(0, 77)}...` : one;
}
var HAZARD_ENV, HOME_ENV, HAZARD_ENV_IN_TEXT, WRAPPERS2, ASSIGNERS, SHELLS, INTERPRETERS, READ_ONLY, WRITERS, FIND_WRITES, FIND_EXEC, SUB_READ_VERBS, EXEC_KEY, DOT_GIT_PATH, DOT_GIT_ANYWHERE, GIT_DIR_EXPANSION, base, HOOK_NEXT, REPO_NEXT, DOTGIT_NEXT, AMBIGUOUS_NEXT, SHELL_NEXT, UNKNOWN_ROOT, MAX_COMMAND_LENGTH, BELT, WORD_GIT, WORD_CONFIG, WORD_GREP, WORD_DIFFTOOL, CONFIG_WRITE_VERB, SHORT_O, SHORT_X, HOOKS_PATH_READ, WIDE_NEXT, shortFlags, hasLong, positionals, here, COPIERS, HOOK_KEY, CONFIG_FLAGS_WITH_ARG;
var init_git_guard = __esm({
  "src/gate/git-guard.ts"() {
    "use strict";
    init_shell_scan();
    HAZARD_ENV = /^(?:GIT_DIR|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_WORK_TREE|GIT_EXEC_PATH|GIT_CONFIG|GIT_CONFIG_[A-Z]+|GIT_CONFIG_(?:KEY|VALUE)_\d+)$/;
    HOME_ENV = /* @__PURE__ */ new Set(["HOME", "XDG_CONFIG_HOME"]);
    HAZARD_ENV_IN_TEXT = /(?:^|\s)(?:GIT_(?:DIR|COMMON_DIR|NAMESPACE|WORK_TREE|EXEC_PATH|CONFIG[A-Z_0-9]*))=/;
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
    HOOK_KEY = (key) => key === "core.hookspath" || key === "include.path" || key.startsWith("includeif.") || key === "core.worktree";
    CONFIG_FLAGS_WITH_ARG = /* @__PURE__ */ new Set(["--file", "-f", "--blob", "--type", "-t", "--default", "--comment"]);
  }
});

// src/gate/hook-installed.ts
import { execFileSync as execFileSync4 } from "node:child_process";
import { readFileSync as readFileSync2, realpathSync as realpathSync4, statSync as statSync3 } from "node:fs";
import { join as join3 } from "node:path";
function harnessTrustsGitHook(config, projectTop, commonDir) {
  if (config.git_hook !== "enforce") return false;
  try {
    const hooksPath = execFileSync4("git", ["config", "--local", "--no-includes", "--get", "core.hooksPath"], {
      cwd: projectTop,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    if (!hooksPath) return false;
    const expected = realpathSync4(join3(commonDir, "sdlc", "hooks"));
    const dir = realpathSync4(hooksPath.startsWith("/") ? hooksPath : join3(projectTop, hooksPath));
    if (dir !== expected) return false;
    const file = join3(dir, "reference-transaction");
    if ((statSync3(file).mode & 73) === 0) return false;
    const script = readFileSync2(file, "utf8");
    if (!script.split("\n").slice(0, 4).some((l) => l.startsWith(HOOK_MARK))) return false;
    const m = /^'(?:[^']|'\\'')*' '((?:[^']|'\\'')*)' --stdin(?: <|$)/m.exec(script);
    if (!m) return false;
    return realpathSync4(m[1].replace(/'\\''/g, "'")) === realpathSync4(join3(commonDir, "sdlc", "gate-hook.mjs"));
  } catch {
    return false;
  }
}
var HOOK_MARK;
var init_hook_installed = __esm({
  "src/gate/hook-installed.ts"() {
    "use strict";
    HOOK_MARK = "# sdlc gate: hook reference-transaction";
  }
});

// src/gate/location.ts
import { join as join4, sep } from "node:path";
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
  const worktrees = join4(tree.mainRoot, ".claude", "worktrees") + sep;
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
function mentionsRelease(raw) {
  return GIT_PUSH.test(raw) || GH_RELEASE.test(raw);
}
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
function lsRemoteEnv(cwd, base2 = process.env) {
  const env = { ...base2, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  const ssh = base2.GIT_SSH_COMMAND || git2(cwd, ["config", "--get", "core.sshCommand"]);
  if (ssh) env.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  else if (!base2.GIT_SSH) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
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
    if (valueOpts.has(a)) i += 1;
    else if (shortValue && /^-[A-Za-z]+$/.test(a) && shortValue.includes(a[a.length - 1])) i += 1;
    else if (!a.startsWith("-")) out.push(a);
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
  for (const seg of segments(command)) {
    const c = commandOf(seg);
    const raw = seg.join(" ");
    if (!c) {
      if (COMMIT_OR_PUSH.test(raw)) out.needsLease = true;
      if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
      continue;
    }
    const base2 = c.name.replace(/^.*\//, "");
    if (base2 === "git") {
      out.sawGit = true;
      const g = parseGit(c.args);
      if (!g) {
        if (COMMIT_OR_PUSH.test(raw)) out.needsLease = true;
        if (mentionsRelease(raw)) out.unresolved ??= SIMPLE_ONLY;
        continue;
      }
      if (g.sub === "tag") {
        const create = !g.args.some((a) => TAG_NON_CREATE.has(a));
        const [name, rev] = positionals2(g.args, TAG_VALUE_OPTS, "mFu");
        if (create && name && matchesAnyTag(patterns, name))
          out.ops.push({ tag: name, via: "tag", ...rev ? { rev } : {} });
      } else if (g.sub === "push") {
        const p = scanPush(g, cwd, patterns);
        out.ops.push(...p.ops);
        out.unresolved ??= p.unresolved;
        if (p.branchPush) out.needsLease = true;
      } else if (g.sub === "commit") out.needsLease = true;
      continue;
    }
    if (base2 === "gh") {
      out.sawGit = true;
      if (c.args[0] === "release" && c.args[1] === "create") {
        const rest = c.args.slice(2);
        const [name] = positionals2(rest, GH_VALUE_OPTS);
        const target = optValue(rest, "--target");
        const repo = ghRepo(rest) ?? c.env.GH_REPO;
        if (name && matchesAnyTag(patterns, name))
          out.ops.push({ tag: name, via: "gh", ...target ? { target } : {}, ...repo ? { repo } : {} });
      }
      continue;
    }
    if (NESTED.test(base2)) {
      const texts = c.args.filter((a) => a !== "-c" && a !== "-lc");
      if (base2 === "eval" || base2 === "xargs") texts.push(c.args.join(" "));
      const mentions = c.args.some((a) => /\b(?:git|gh)\b/.test(a));
      if (depth >= MAX_DEPTH2) {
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
      if (mentions && !sub.sawGit) out.unresolved ??= `no se puede leer el comando anidado (${base2})`;
      continue;
    }
    if (COMMIT_OR_PUSH.test(raw)) out.needsLease = true;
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
    else if (!(WRAPPERS3.has(a) || a.startsWith("-") || /^\d+$/.test(a))) break;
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
var COMMIT_OR_PUSH, GIT_PUSH, GH_RELEASE, SIMPLE_ONLY, MAX_DEPTH2, matchesAnyTag, TAG_VALUE_OPTS, TAG_NON_CREATE, PUSH_VALUE_OPTS, GH_VALUE_OPTS, GIT_GLOBAL_VALUE_OPTS, WRAPPERS3, empty, TRUE;
var init_release_cmd = __esm({
  "src/gate/release-cmd.ts"() {
    "use strict";
    init_commit_files();
    COMMIT_OR_PUSH = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;
    GIT_PUSH = /\bgit\b[\s\S]*\bpush\b/;
    GH_RELEASE = /\bgh\b[\s\S]*\brelease\b/;
    SIMPLE_ONLY = "la puerta de release necesita el comando simple (`git push \u2026` / `gh release create \u2026` directo, sin `timeout`, `env -u`, `sudo -u`, `$(\u2026)` ni backticks)";
    MAX_DEPTH2 = 4;
    matchesAnyTag = (patterns, tag) => patterns.some((p) => tagMatches(p, tag));
    TAG_VALUE_OPTS = /* @__PURE__ */ new Set(["-m", "-F", "-u", "--message", "--file", "--local-user", "--cleanup", "--sort", "--format"]);
    TAG_NON_CREATE = /* @__PURE__ */ new Set(["-l", "--list", "-d", "--delete", "-v", "--verify", "-n", "--contains", "--merged", "--no-merged", "--points-at"]);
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
    WRAPPERS3 = /* @__PURE__ */ new Set(["env", "exec", "command", "sudo", "time", "nohup", "nice", "builtin"]);
    empty = () => ({ ops: [], needsLease: false, unresolved: void 0, sawGit: false });
    TRUE = /^(?:true|1|yes|on)$/i;
  }
});

// src/gate/session-files.ts
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync as readFileSync3, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname as dirname2, join as join5 } from "node:path";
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
  mkdirSync(dirname2(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 384 });
  renameSync(tmp, path);
}
var leasePath, cachePath;
var init_session_files = __esm({
  "src/gate/session-files.ts"() {
    "use strict";
    leasePath = (root) => join5(root, ".claude", "sdlc", "lease.json");
    cachePath = (root) => join5(root, ".claude", "sdlc", "cache.json");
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
import { isAbsolute as isAbsolute4, join as join6, posix, relative as relative2, resolve as resolve4, sep as sep2 } from "node:path";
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
  if (PROTECTED_IN_COMMANDS.some((p) => command.includes(p))) {
    return deny2(
      "el comando toca archivos protegidos del SDLC",
      "esos archivos s\xF3lo los cambia `sdlc init`; pedile a la persona que lo corra",
      textEvent(project, command, (s) => PROTECTED_IN_COMMANDS.some((p) => s.includes(p)))
    );
  }
  if (BYPASS_COMMAND.test(command)) {
    return deny2(
      "`sdlc bypass` no se puede correr desde el agente",
      "si hace falta un bypass, pedile a la persona que lo corra en su terminal",
      textEvent(project, command, (s) => BYPASS_COMMAND.test(s))
    );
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
  if (config.release) {
    const { dashC, dir, tree: t, same } = commandTree(command, cwd, project);
    if (t && same) {
      const scan2 = scanRelease(command, dir, config.release.tag_patterns);
      if (scan2.unresolved) {
        return deny2(
          `el comando puede crear o pushear un tag de release y el gate no puede leerlo: ${scan2.unresolved}`,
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
  if (!COMMIT_OR_PUSH2.test(command)) return { decision: "allow" };
  return withTrigger(commitDecision(command, cwd, project, config), command);
}
function sharesRefsWithProject(dir, cwd, project) {
  const abs = isAbsolute4(dir) ? dir : resolve4(cwd, dir);
  const tree = gitTree(nearestExistingDir(abs));
  return !!tree && sameRepo(tree.commonDir, project.commonDir) !== true && sharesRefs(tree.commonDir, project.commonDir);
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
  return { ...d, trigger: triggerSegment(command, (s) => COMMIT_OR_PUSH2.test(s)) };
}
function commitDecision(command, cwd, project, config, leaseRules = true) {
  const { dashC, tree, same } = commandTree(command, cwd, project);
  if (!tree || !same) return { decision: "allow" };
  const base2 = leaseRules ? location(tree, config, { action: "commit" }) : { decision: "needs_lease", action: "commit", root: tree.top, branch: tree.branch };
  const none = leaseRules ? base2 : { decision: "allow" };
  const lease = config.lock_repro_tests === true ? readLease(tree.top) : void 0;
  const reproFiles = reproFilesOf(lease);
  const hasProtected = !!config.protected_paths?.length;
  if (!reproFiles.length && !hasProtected) return none;
  const files = commitFiles(tree.top, dashC ?? cwd, command);
  const locked = reproLock(tree, config, "commit", files, reproFiles, lease?.lease_id);
  if (locked) return locked;
  const hit = hasProtected ? firstProtected(files, config, tree.branch) : void 0;
  return hit ? withProtected(base2, tree, hit) : none;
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
    const lease = readLease(tree.top);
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
function withProtected(base2, tree, hit) {
  if (base2.decision !== "needs_lease") return base2;
  if (readLease(tree.top)?.kind === "bypass") return { ...base2, protected: hit };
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
    return join6(realpathSync5.native(dir), relative2(dir, abs));
  }
}
function inside(rel) {
  return rel !== "" && !rel.startsWith("..") && !isAbsolute4(rel);
}
function toPosix(p) {
  return p.split(sep2).join("/");
}
var EDIT_TOOLS, PROTECTED_IN_COMMANDS, BYPASS_COMMAND, COMMIT_OR_PUSH2, RELEASE_WORDS, PROTECTED_NEXT, CASE_INSENSITIVE_FS;
var init_decide = __esm({
  "src/gate/decide.ts"() {
    "use strict";
    init_config();
    init_git();
    init_command_dir();
    init_commit_files();
    init_git_guard();
    init_hook_installed();
    init_location();
    init_glob();
    init_release_cmd();
    init_session_files();
    init_trigger();
    EDIT_TOOLS = /* @__PURE__ */ new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
    PROTECTED_IN_COMMANDS = [
      ".claude/settings.json",
      ".claude/settings.local.json",
      ".claude/hooks/sdlc-gate.mjs",
      ".claude/sdlc",
      ".mcp.json"
    ];
    BYPASS_COMMAND = /\b(?:sdlc|cli\.mjs)\b[^;&|\n]*\bbypass\b/;
    COMMIT_OR_PUSH2 = /\bgit\b[^;&|\n]*\b(?:commit|push)\b/;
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

// src/credentials.ts
import {
  chmodSync,
  mkdirSync as mkdirSync2,
  openSync,
  closeSync,
  readFileSync as readFileSync4,
  renameSync as renameSync2,
  statSync as statSync4,
  unlinkSync,
  writeFileSync as writeFileSync2
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { join as join7 } from "node:path";
function credentialsDir(env = process.env) {
  return join7(env.XDG_CONFIG_HOME || join7(homedir2(), ".config"), "sdlc");
}
function credentialsPath(env = process.env) {
  return join7(credentialsDir(env), "credentials.json");
}
function serverKey(serverUrl) {
  return serverUrl.replace(/\/+$/, "");
}
function readCredentials(env = process.env) {
  let raw;
  try {
    raw = readFileSync4(credentialsPath(env), "utf8");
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
  const base2 = serverUrl.replace(/\/+$/, "");
  async function post(path, body) {
    const signal = AbortSignal.timeout(timeoutMs);
    const token = await withTimeout(getAccessToken(serverUrl), timeoutMs);
    let res;
    try {
      res = await fetch(`${base2}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal
      });
    } catch (err) {
      throw new ServerUnavailableError(`sin respuesta de ${base2} (${err.name})`);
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

// src/gate/lease.ts
async function resolveLease(d, deps) {
  const now = (deps.now ?? (() => /* @__PURE__ */ new Date()))();
  const lease = readLease(d.root);
  if (!lease) {
    await record(deps, d, now, { kind: blockedKind(d), reason: "no_lease" });
    return deny3("no hay un lease para esta sesi\xF3n", "reclam\xE1 una historia con claim_story");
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
    if (DEAD_LEASE.has(res.reason)) clearSession(d.root);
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
var EDIT_CACHE_MS, DEAD_LEASE;
var init_lease = __esm({
  "src/gate/lease.ts"() {
    "use strict";
    init_decide();
    init_server();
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
var init_claim_response = __esm({
  "src/gate/claim-response.ts"() {
    "use strict";
  }
});

// src/gate/post.ts
function handlePost(event3, projectDir) {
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
  clearSession(tree.top);
  writeLease(tree.top, {
    lease_id: lease.lease_id,
    kind: "story",
    ...storyId ? { story_id: storyId } : {},
    ...branchName ? { branch_name: branchName } : {},
    ...reproFiles ? { repro_files: reproFiles } : {},
    expires_at: lease.expires_at,
    tree: tree.top,
    ...typeof event3.session_id === "string" && event3.session_id ? { session_id: event3.session_id } : {}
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
    SDLC_VERSION = true ? "0.2.1" : "dev";
  }
});

// src/catalog/store.ts
import { createHash as createHash2, randomBytes } from "node:crypto";
import {
  chmodSync as chmodSync2,
  mkdirSync as mkdirSync3,
  readFileSync as readFileSync5,
  renameSync as renameSync3,
  rmSync as rmSync2,
  statSync as statSync5,
  writeFileSync as writeFileSync3
} from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname3, join as join8 } from "node:path";
function sdlcHome(home = homedir3()) {
  return join8(home, ".@nigav-sdlc-mcp");
}
function catalogRoot(home = homedir3()) {
  return join8(sdlcHome(home), "catalog");
}
function digestHex(digest) {
  return typeof digest === "string" ? DIGEST_RE.exec(digest)?.[1] : void 0;
}
function digestDir(home, digest) {
  const hex = digestHex(digest);
  if (!hex) throw new Error(`digest inv\xE1lido: ${String(digest)}`);
  return join8(catalogRoot(home), hex);
}
function isSafeEntryPath(path) {
  if (typeof path !== "string") return false;
  const segments2 = path.split("/");
  return segments2.length >= 2 && segments2.every((s) => SEGMENT_RE.test(s) && s !== "..");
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
    return readFileSync5(path, "utf8");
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
  const text = readText(join8(catalogRoot(home), "current"))?.trim();
  return digestHex(text) ? text : void 0;
}
function readManifest(home, digest) {
  const m = parseManifest(readJsonOrUndefined(join8(digestDir(home, digest), "manifest.json")));
  return m && m.digest === digest ? m : void 0;
}
function readVerified(home, digest) {
  const v = readJsonOrUndefined(join8(digestDir(home, digest), ".verified"));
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
      bytes = readFileSync5(join8(dir, e.path));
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
  writeFileAtomic(join8(ensureCatalogRoot(home), "current"), `${digest}
`);
}
function writeVerified(home, digest, files, now) {
  const list = {
    schema: VERIFIED_SCHEMA,
    digest,
    verified_at: now.toISOString(),
    files
  };
  writeFileAtomic(join8(digestDir(home, digest), ".verified"), `${JSON.stringify(list)}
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
  const tmp = join8(root, `.tmp-${hex}-${nonce}`);
  try {
    mkdirSync3(tmp, { mode: 448 });
    for (const e of manifest.entries) {
      const abs = join8(tmp, e.path);
      mkdirSync3(dirname3(abs), { recursive: true, mode: 448 });
      writeFileSync3(abs, files[e.path], { mode: 384 });
    }
    const local = { ...manifest, synced_at: now.toISOString() };
    writeFileSync3(join8(tmp, "manifest.json"), `${JSON.stringify(local, null, 2)}
`, {
      mode: 384
    });
    const verified = {
      schema: VERIFIED_SCHEMA,
      digest: manifest.digest,
      verified_at: now.toISOString(),
      files: manifest.entries.map((e) => ({ path: e.path, sha256: e.sha256 }))
    };
    writeFileSync3(join8(tmp, ".verified"), `${JSON.stringify(verified)}
`, { mode: 384 });
    chmodSync2(tmp, 448);
    const trash = join8(root, `.trash-${hex}-${nonce}`);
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
function localCatalogClaim(home = homedir3()) {
  const digest = readCurrent(home);
  if (!digest || !readManifest(home, digest)) return void 0;
  const verified = readVerified(home, digest);
  if (!verified) return void 0;
  const dir = digestDir(home, digest);
  let since;
  try {
    since = statSync5(join8(dir, ".verified")).mtimeMs;
  } catch {
    return void 0;
  }
  const have = [];
  for (const f of verified.files) {
    try {
      if (statSync5(join8(dir, f.path)).mtimeMs <= since) have.push(f.sha256);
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
  const base2 = deps.serverUrl.replace(/\/+$/, "");
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  async function get(path) {
    let res;
    try {
      res = await doFetch(`${base2}${path}`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (err) {
      throw new CatalogSyncError(`sin respuesta de ${base2} (${err.name})`);
    }
    if (res.status === 401) throw new LoginRequiredError(base2, "el server rechaz\xF3 el token");
    if (res.status === 404 && path !== "/catalog/current") {
      throw new CatalogSyncError("el cat\xE1logo del server cambi\xF3 durante el sync: volv\xE9 a correrlo");
    }
    if (!res.ok) {
      throw new CatalogSyncError(
        res.status === 404 ? `${base2} no expone /catalog (server anterior a optimizer-tokens)` : `${base2}${path} respondi\xF3 ${res.status}`
      );
    }
    try {
      return await res.json();
    } catch {
      throw new CatalogSyncError(`${base2}${path} no devolvi\xF3 JSON`);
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
  const base2 = deps.serverUrl.replace(/\/+$/, "");
  const token = await withTimeout2(
    (deps.getToken ?? ((s) => getAccessToken(s)))(deps.serverUrl),
    timeoutMs
  );
  const have = claim.have.slice(0, MAX_HAVE);
  let res;
  try {
    res = await (deps.fetch ?? fetch)(`${base2}/catalog/claim`, {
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
    throw new CatalogSyncError(`sin respuesta de ${base2} (${err.name})`);
  }
  if (res.status === 401) throw new LoginRequiredError(base2, "el server rechaz\xF3 el token");
  if (res.status === 404) {
    throw new CatalogSyncError(`${base2} no expone PUT /catalog/claim (server anterior a #131)`);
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
import { readFileSync as readFileSync6 } from "node:fs";
async function main() {
  const mode = process.argv[2];
  if (mode === "--version") return `${SDLC_VERSION}
`;
  if (mode !== "pre" && mode !== "post") {
    throw new Error(`modo desconocido: ${String(mode)}`);
  }
  const event3 = JSON.parse(readFileSync6(0, "utf8"));
  if (typeof event3 !== "object" || event3 === null) {
    throw new Error("el evento del hook no es un objeto");
  }
  const projectDir = process.env.CLAUDE_PROJECT_DIR;
  if (!projectDir) throw new Error("falta CLAUDE_PROJECT_DIR");
  if (mode === "post") {
    const root = handlePost(event3, projectDir);
    const warning2 = root ? postWarning(root) : void 0;
    return warning2 ? warnOutput("PostToolUse", warning2) : "";
  }
  const config = readConfig(projectDir);
  const decision = decidePre(event3, projectDir, config);
  if (decision.decision === "allow") return "";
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
    return denyOutput(reason, next);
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
    init_release();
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
