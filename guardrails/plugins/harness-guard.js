import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * Global harness guard.
 *
 * Fast changes: a short prompt naming one file plus a UI value gets a fixed
 * number of lookups. The next lookup is rejected; edit or ask instead.
 *
 * Plan execution: code edits require one subagent call per plan phase. Phases
 * are read from markdown checkboxes (## Phase 1 ... - [ ] task). Plan files may
 * be ticked directly. Child sessions are never gated, so a delegated executor
 * can edit normally.
 *
 * Protected branches: a git write (commit, push, merge) is refused while the
 * current branch is main or master, in every session including child sessions.
 * A push that names main or master as its refspec is refused from any branch.
 * A write also requires a conforming branch name:
 *   <prefix>/<type>-<short-description>
 * where <type> is feat, fix, chore, docs, test, refactor, perf, ci, build, or
 * style. The prefix is the repository folder name (resolved from the common git
 * dir), the name of a project directory inside the repository's apps/, libs/ or
 * packages/ folders, or that project's short label (api, cobranza, ...), so
 * per-project work can use its own prefix (for example cobranza/fix-...) while
 * the repository name stays reserved for repository-wide changes. Creating a
 * branch with git switch -c or git checkout -b is allowed only when the new name
 * matches. Read-only git commands are unaffected.
 *
 * Shell wrappers are unwrapped before the git check: `bash -c "git commit"`,
 * `sh -c`, `env git commit`, `sudo git ...`, and `... | xargs git commit` are
 * judged as the git command they run. The repository is resolved from an
 * explicit workdir, `git -C <dir>`, or a leading `cd <dir>`, then the session
 * directory, so a command is judged against the repo it actually touches.
 *
 * This is a constraint, not advice. Prose cannot enforce any invariant.
 *
 * Modes: HARNESS_GUARD=enforce (default), log, off.
 * Fast budget: HARNESS_GUARD_FAST_MAX (default 4).
 */

const STATE_ROOT = resolve(
  process.env.AGENT_EVALS_STATE || join(homedir(), ".local", "state", "agent-evals"),
);
const LOG_PATH = join(STATE_ROOT, "harness-guard.log");
const EVENTS_PATH = join(
  homedir(),
  ".local",
  "state",
  "opencode",
  "harness",
  "events.jsonl",
);
const FAST_MAX = Number.parseInt(process.env.HARNESS_GUARD_FAST_MAX || "4", 10);
const PROTECTED_BRANCHES = new Set(["main", "master"]);
const BRANCH_TYPES = [
  "feat",
  "fix",
  "chore",
  "docs",
  "test",
  "refactor",
  "perf",
  "ci",
  "build",
  "style",
];
const GIT_WRITE_RE =
  /^\s*(?:\(\s*)?(?:(?:[A-Za-z_]\w*=\S*)\s+)*(?:command\s+|exec\s+)?git(?:\s+(?:-C\s+(?:\S+|"[^"]*"|'[^']*')|-c\s+(?:\S+|"[^"]*"|'[^']*')|--?[\w-]+(?:=\S+)?))*\s+(commit|push|merge)\b/;
const GIT_CREATE_RE =
  /^\s*(?:\(\s*)?(?:(?:[A-Za-z_]\w*=\S*)\s+)*(?:command\s+|exec\s+)?git(?:\s+(?:-C\s+(?:\S+|"[^"]*"|'[^']*')|-c\s+(?:\S+|"[^"]*"|'[^']*')|--?[\w-]+(?:=\S+)?))*\s+(?:switch|checkout)\s+(?:-[\w-]+\s+)*(?:-c|-C|-b|-B|--create|--force-create|--branch)\s+(\S+)/;
const GIT_SWITCH_RE =
  /^\s*(?:\(\s*)?(?:(?:[A-Za-z_]\w*=\S+)\s+)*(?:command\s+|exec\s+)?git(?:\s+(?:-C\s+(?:\S+|"[^"]*"|'[^']*')|-c\s+(?:\S+|"[^"]*"|'[^']*')|--?[\w-]+(?:=\S+)?))*\s+(?:switch|checkout)\s+(.*)$/;
const GH_PR_MERGE_RE =
  /\bgh\b.*\bpr\s+merge\b|\bgh\s+api\b.*(?:\/pulls\/[^/\s]+\/merge\b|mergePullRequest\b)/i;
// Squash merges are forbidden even when the owner authorizes a merge: history
// reaches main through a merge commit only (`gh pr merge --merge`).
const GH_PR_MERGE_SQUASH_FLAG_RE = /(?:^|\s)(?:--squash|-[A-Za-z]*s[A-Za-z]*)(?=\s|$)/;
const GH_API_SQUASH_RE = /merge_method\s*["']?\s*[:=]\s*["']?\s*squash/i;
const MERGE_AUTH_RE =
  /\b(?:merge|mergea|mergear|mergealo|mergeala|squash|fusiona|fusionar)\b/i;
const MERGE_DENY_RE =
  /\b(?:do\s+not|don't|never)\s+merge\b|\bno\s+(?:lo\s+)?merge\b|\bsin\s+merge(?:ar)?\b/i;
const COMMAND_TOOLS = new Set(["shell", "bash"]);
const GIT_PUSH_RE =
  /^\s*git(?:\s+(?:-C\s+(?:\S+|"[^"]*"|'[^']*')|-c\s+(?:\S+|"[^"]*"|'[^']*')|--?[\w-]+(?:=\S+)?))*\s+push\b/;
// The pre-push hook is the only free gate before code reaches the remote.
// `--no-verify` and the hook's own bypasses may only be used when the owner
// explicitly asks in the current prompt.
const BYPASS_AUTH_RE =
  /\bno-verify\b|\bSKIP_CHECKS\b|\bskip(?:ping)?\s+(?:the\s+)?(?:pre-?push|hooks?|checks?)\b|\b(?:bypass|omit|omitir|saltar)\b[^\n]{0,40}\b(?:pre-?push|hook|checks?)\b/i;
const BYPASS_DENY_RE =
  /\b(?:do\s+not|don't|never)\b[^\n]{0,40}(?:--no-verify|SKIP_CHECKS|skip\s+(?:the\s+)?(?:pre-?push|hooks?|checks?))\b/i;
const GIT_RESET_RE =
  /^\s*git(?:\s+(?:-C\s+(?:\S+|"[^"]*"|'[^']*')|-c\s+(?:\S+|"[^"]*"|'[^']*')|--?[\w-]+(?:=\S+)?))*\s+reset\b/;
const SECRET_PATH_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "apply_patch",
  "patch",
]);
const PATH_ARG_KEYS = ["filePath", "path", "filepath", "file_path"];

const FILE_RE =
  /(?:^|[\s`"'(])((?:[\w.-]+\/)*[\w.-]+\.(?:php|css|scss|js|mjs|cjs|ts|tsx|jsx|md|json|html|vue|svelte))(?=$|[\s`"'),:])/i;
const UI_RE =
  /\b(?:px|rem|em|vh|vw|color|background|padding|margin|gap|border|font|width|height|display|opacity|selector|class|copy|label|text)\b/i;
const PLAN_PATH_RE =
  /(?:^|[\s`"'(])((?:[^\s`"')]*\/)?plans\/[^\s`"')]+\.md)\b/i;
const PLAN_FILE_RE = /(?:^|\/)(?:plans|\.omo\/plans|\.sisyphus\/plans)\//i;
const PHASE_RE =
  /^#{1,4}\s+(?:phase|fase|etapa|stage|paso)\s+([\w.-]+)\s*[:.\-]?\s*(.*)$/i;
const TASK_RE = /^\s*[-*]\s+\[([ xX])\]\s+/;
const EXECUTION_RE = /\b(?:execute|implement|work through|continue|resume|run)\b/i;
const THIS_PLAN_RE = /\b(?:this|the)\s+(?:plan|roadmap)\b/i;
const PLAN_WORD_RE = /\b(?:plan|roadmap)\b/i;
const PLAN_EXECUTOR_RE = /plan-executor/i;
const LOOKUP_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "shell",
  "bash",
  "execute",
  "webfetch",
  "search",
  "skill",
]);
const DELEGATION_TOOLS = new Set(["subagent", "task"]);
const DIRECT_MUTATION_TOOLS = new Set(["edit", "write", "apply_patch", "patch"]);
const MUTATING_SHELL_RE =
  /\b(?:sed\s+-i|perl\s+-[a-z]*i|tee\b|truncate\b|rm\b|mv\b|cp\b|touch\b|mkdir\b|chmod\b|chown\b|git\s+apply|git\s+checkout\s+--|git\s+reset\b|git\s+clean\b)\b|\s>{1,2}\s*\S/;
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish"]);
const WRAPPER_COMMANDS = new Set([
  "env",
  "command",
  "exec",
  "nohup",
  "time",
  "sudo",
  "xargs",
  "builtin",
  "stdbuf",
]);

let baseDir = process.cwd();
const sessions = new Map();
const sessionDirs = new Map();

function currentMode() {
  return (process.env.HARNESS_GUARD || "enforce").toLowerCase();
}

function log(line) {
  try {
    mkdirSync(STATE_ROOT, { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never break a tool call.
  }
}

function normalizePath(path) {
  if (!path) return "";
  const value = String(path).replace(/\\/g, "/");
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return resolve(homedir(), value.slice(2));
  return value;
}

function absolutePath(path, cwd = baseDir) {
  const value = normalizePath(path);
  return isAbsolute(value) ? value : resolve(cwd, value);
}

function commandSegments(command) {
  return String(command || "").split(/\r?\n|;|&&|\|\||\|/);
}

function shellWords(text) {
  const words = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    words.push(match[1] ?? match[2] ?? match[3]);
  }
  return words;
}

/**
 * Expand one command segment into every command it can actually run. Shell
 * interpreters (`bash -c "<script>"`) and pass-through wrappers (`env`,
 * `command`, `exec`, `nohup`, `time`, `sudo`, `xargs`, ...) are unwrapped so a
 * git write cannot hide behind them.
 */
function commandCandidates(segment) {
  const candidates = [];
  const visit = (text, depth) => {
    const value = String(text || "").trim();
    if (!value || depth > 4) return;

    const words = shellWords(value);
    if (words.length === 0) return;

    let index = 0;
    while (index < words.length && /^[A-Za-z_]\w*=/.test(words[index])) index += 1;
    const head = words[index];
    if (!head) return;

    if (SHELL_INTERPRETERS.has(head)) {
      const flagIndex = words.findIndex(
        (word, position) =>
          position > index && /^-[A-Za-z]*c[A-Za-z]*$/.test(word),
      );
      const script = flagIndex === -1 ? "" : words[flagIndex + 1];
      if (script) {
        candidates.push(script);
        visit(script, depth + 1);
      }
      return;
    }

    if (WRAPPER_COMMANDS.has(head)) {
      let position = index + 1;
      while (
        position < words.length &&
        (words[position].startsWith("-") || /^[A-Za-z_]\w*=/.test(words[position]))
      ) {
        position += 1;
      }
      const rest = words.slice(position).join(" ");
      if (rest) {
        candidates.push(rest);
        visit(rest, depth + 1);
      }
      return;
    }

    candidates.push(words.slice(index).join(" "));
  };

  visit(segment, 0);
  return candidates;
}

function stripQuotes(value) {
  return String(value || "").replace(/^["']|["']$/g, "");
}

/** Directory named by `git -C <dir>`, if any. */
function gitDirFromCommand(command) {
  const match = String(command || "").match(/\bgit\s+-C\s+("[^"]+"|'[^']*'|\S+)/);
  return match ? stripQuotes(match[1]) : null;
}

/** Directory named by a leading `cd <dir>` in the command, if any. */
function cdDirFromCommand(command) {
  const match = String(command || "").match(
    /(?:^|\n|;|&&)\s*cd\s+("[^"]+"|'[^']*'|\S+)/,
  );
  return match ? stripQuotes(match[1]) : null;
}

function protectedRefspec(refspec) {
  const value = String(refspec || "").replace(/^\+/, "");
  const destination = value.includes(":") ? value.split(":").pop() : value;
  const name = destination.replace(/^refs\/heads\//, "");
  return PROTECTED_BRANCHES.has(name) ? name : null;
}

/** Drop shell redirections so `2>&1` / `> file` never read as refspecs. */
function stripRedirections(text) {
  return String(text || "")
    .replace(/(?:^|\s)\d*>&\d+(?=\s|$)/g, " ")
    .replace(/(?:^|\s)(?:\d*>>?|\d*<<?|&>>?)(?:\s*(?:"[^"]*"|'[^']*'|\S+))?/g, " ");
}

function pushTargetsProtected(tail) {
  const words = shellWords(stripRedirections(tail));
  if (words.includes("--all") || words.includes("--mirror")) {
    return "all branches, including protected ones";
  }
  const positionals = words.filter((word) => !word.startsWith("-"));
  // The first positional is the remote; every later one is a refspec.
  for (const refspec of positionals.slice(1)) {
    const branch = protectedRefspec(refspec);
    if (branch) return `protected branch "${branch}"`;
  }
  return null;
}

/**
 * Branch names a push would create or update on the remote. Covers explicit
 * refspecs (`src:dst`, `refs/heads/name`) and skips tags and `HEAD` (whose
 * destination is the current branch, already checked separately).
 */
function pushTargetNames(tail, repoDir) {
  const words = shellWords(stripRedirections(tail));
  if (
    words.includes("--all") ||
    words.includes("--mirror") ||
    words.includes("--tags") ||
    words.includes("--follow-tags")
  ) {
    return [];
  }
  const positionals = words.filter((word) => !word.startsWith("-"));
  const names = [];
  for (const refspec of positionals.slice(1)) {
    const value = refspec.replace(/^\+/, "");
    if (value.startsWith("refs/tags/") || value === "tag") continue;
    const destination = value.includes(":") ? value.split(":").pop() : value;
    if (!destination || destination === "HEAD") {
      const current = currentBranch(repoDir);
      if (current) names.push(current);
      continue;
    }
    const name = destination.replace(/^refs\/heads\//, "");
    if (name) names.push(name);
  }
  return names;
}

/**
 * True when the repo dir is the main checkout rather than a linked worktree.
 * `git rev-parse --git-dir` and `--git-common-dir` point at the same directory
 * in a main checkout, and at different directories inside a linked worktree.
 * Unknown repositories are treated as non-main (fail-open).
 */
function isMainCheckout(repoDir) {
  for (const useAbsolute of [true, false]) {
    const extra = useAbsolute ? ["--path-format=absolute"] : [];
    const gitDir = gitOutput(repoDir, ["rev-parse", ...extra, "--git-dir"]);
    const commonDir = gitOutput(repoDir, ["rev-parse", ...extra, "--git-common-dir"]);
    if (!gitDir || !commonDir) continue;
    return resolve(repoDir, gitDir) === resolve(repoDir, commonDir);
  }
  return false;
}

/** A target whose removal would take the filesystem or the home directory. */
function dangerousRemoveTarget(target) {
  const raw = stripQuotes(String(target || "").trim());
  if (!raw) return null;
  if (raw === "/*") return raw;
  let value = raw;
  if (value.startsWith("${HOME}")) {
    value = `${homedir()}${value.slice("${HOME}".length)}`;
  } else if (value === "$HOME" || value.startsWith("$HOME/")) {
    value = `${homedir()}${value.slice("$HOME".length)}`;
  }
  const absolute = absolutePath(value);
  if (absolute === "/" || absolute === homedir()) return raw;
  return null;
}

/** Deny a recursive force delete of `/`, `~`, `$HOME`, `${HOME}` or `/*`. */
function destructiveShellViolation(command) {
  for (const segment of commandSegments(command)) {
    for (const candidate of commandCandidates(segment)) {
      const words = shellWords(candidate);
      let index = 0;
      while (index < words.length && /^[A-Za-z_]\w*=/.test(words[index])) index += 1;
      const head = words[index];
      if (!head) continue;

      if (head === "rm") {
        let recursive = false;
        let force = false;
        const targets = [];
        for (const word of words.slice(index + 1)) {
          if (word === "--") continue;
          if (word.startsWith("--")) {
            if (word === "--recursive") recursive = true;
            if (word === "--force") force = true;
            continue;
          }
          if (/^-[A-Za-z]+$/.test(word)) {
            if (/[rR]/.test(word)) recursive = true;
            if (word.includes("f")) force = true;
            continue;
          }
          targets.push(word);
        }
        if (recursive && force) {
          for (const target of targets) {
            const danger = dangerousRemoveTarget(target);
            if (danger) {
              return `destructive-shell: refusing "rm -r -f ${danger}". A recursive force delete of / or the home directory is unrecoverable; name the exact subdirectory you intend to remove.`;
            }
          }
        }
      }

      const reset = candidate.match(GIT_RESET_RE);
      if (
        reset &&
        shellWords(candidate.slice(reset.index + reset[0].length)).includes("--hard")
      ) {
        const repoDir = repoDirFor({ command: candidate });
        if (isMainCheckout(repoDir)) {
          return `destructive-shell: refusing "git reset --hard" in the main checkout "${repoDir}". Uncommitted and untracked work cannot be recovered there; run it inside a linked worktree or commit first.`;
        }
      }
    }
  }
  return null;
}

/**
 * Deny any push carrying a force flag or a refspec whose source starts with
 * `+`, from any branch. A force push rewrites remote history, which is a
 * different failure mode from pushing a protected ref.
 */
function forcePushViolation(command) {
  for (const segment of commandSegments(command)) {
    for (const candidate of commandCandidates(segment)) {
      const match = candidate.match(GIT_PUSH_RE);
      if (!match) continue;
      const words = shellWords(
        stripRedirections(candidate.slice(match.index + match[0].length)),
      );
      const positionals = [];
      for (const word of words) {
        if (word.startsWith("-")) {
          const force =
            word === "--force" ||
            word.startsWith("--force-with-lease") ||
            word === "--force-if-includes" ||
            /^-[A-Za-z]*f[A-Za-z]*$/.test(word);
          if (force) {
            return `force-push: "git push" uses ${word}. A force push rewrites a remote branch and can erase another author's commits; push a normal commit or open a pull request.`;
          }
          continue;
        }
        positionals.push(word);
      }
      for (const refspec of positionals.slice(1)) {
        if (refspec.startsWith("+")) {
          return `force-push: refspec "${refspec}" starts with "+", which forces the remote update. Remove the "+" and push a normal commit.`;
        }
      }
    }
  }
  return null;
}

/** Every path argument a write/read tool names. */
function pathArgs(args = {}) {
  const values = [];
  for (const key of PATH_ARG_KEYS) {
    if (typeof args[key] === "string" && args[key].trim()) values.push(args[key]);
  }
  return values;
}

/** Deny a read or write of a credential file or a key material path. */
function secretPathViolation(rawPath) {
  const absolute = absolutePath(rawPath);
  const name = basename(absolute);
  if (name.endsWith(".env.example")) return null;
  if (name === ".env" || name.startsWith(".env.")) {
    return `secret-path: refusing to access "${rawPath}". Environment files hold credentials; read the .env.example template and refer to variables by name.`;
  }
  if (/\.(?:pem|key|p12|pfx)$/i.test(name) || /(?:^|\.)netrc$/i.test(name)) {
    return `secret-path: refusing to access "${rawPath}". Key and credential files must never be read, written, or copied.`;
  }
  if (/^id_(?:rsa|ed25519)/.test(name)) {
    return `secret-path: refusing to access "${rawPath}". Private SSH keys are off limits.`;
  }
  for (const dir of [".ssh", ".aws"]) {
    const root = join(homedir(), dir);
    if (absolute === root || absolute.startsWith(`${root}/`)) {
      return `secret-path: refusing to access "${rawPath}". ~/${dir} holds credentials and keys.`;
    }
  }
  return null;
}

/**
 * Opt-in write scope. `HARNESS_GUARD_SCOPE` is a `:`-separated list of absolute
 * path prefixes. Unset means no restriction; any parse error fails open.
 */
function offScopeViolation(rawPath) {
  const raw = process.env.HARNESS_GUARD_SCOPE;
  if (!raw) return null;
  let prefixes;
  try {
    prefixes = raw
      .split(":")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => resolve(normalizePath(value)));
  } catch {
    return null;
  }
  if (prefixes.length === 0) return null;
  const target = resolve(absolutePath(rawPath));
  const inside = prefixes.some(
    (prefix) => target === prefix || target.startsWith(`${prefix.replace(/\/$/, "")}/`),
  );
  if (inside) return null;
  return `off-scope: "${rawPath}" is outside HARNESS_GUARD_SCOPE (${prefixes.join(":")}). Edit only the files this phase declares.`;
}

function gitOutput(repoDir, args) {
  try {
    return execFileSync("git", ["-C", repoDir, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5000,
    }).trim();
  } catch {
    return "";
  }
}

function currentBranch(repoDir) {
  for (const args of [
    ["branch", "--show-current"],
    ["rev-parse", "--abbrev-ref", "HEAD"],
  ]) {
    const branch = gitOutput(repoDir, args);
    if (branch && branch !== "HEAD") return branch;
  }
  return null;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Project name inferred from existing branch names. A checkout directory is
 * often just an install location (`.agents`, `src`, a worktree), while the
 * project's own name lives in its branch history as `<project>/<type>-<desc>`.
 */
function inferredRepoName(repoDir) {
  const branches = gitOutput(repoDir, [
    "for-each-ref",
    "--format=%(refname:short)",
    "refs/heads",
    "refs/remotes",
  ]);
  if (!branches) return null;
  const pattern = new RegExp(`^([^/]+)/(?:${BRANCH_TYPES.join("|")})-[a-z0-9][a-z0-9-]*$`);
  const counts = new Map();
  for (const branch of branches.split("\n")) {
    const name = branch.trim().replace(/^origin\//, "");
    const match = pattern.exec(name);
    if (!match) continue;
    const prefix = match[1];
    if (prefix === "." || prefix.startsWith(".")) continue;
    counts.set(prefix, (counts.get(prefix) || 0) + 1);
  }
  let best = null;
  for (const [prefix, count] of counts) {
    if (!best || count > best[1] || (count === best[1] && prefix < best[0])) {
      best = [prefix, count];
    }
  }
  return best ? best[0] : null;
}

/**
 * Repository name used as the branch prefix. Prefers the name recorded in the
 * branch history, since the checkout directory may just be an install path.
 * The common git dir keeps this correct inside a worktree.
 */
function repoName(repoDir) {
  const inferred = inferredRepoName(repoDir);
  if (inferred) return inferred;
  for (const args of [
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ["rev-parse", "--show-toplevel"],
  ]) {
    const location = gitOutput(repoDir, args);
    if (!location) continue;
    // A checkout such as ~/.agents yields a dot-leading name, which git cannot
    // use as a branch prefix at all. Strip leading dots so the convention stays
    // satisfiable (`agents/<type>-<slug>`).
    const name = basename(location.replace(/[\\/]\.git$/, "").replace(/\.git$/, ""))
      .replace(/^\.+/, "");
    if (name) return name;
  }
  return basename(resolve(repoDir));
}

/**
 * Project directory names that may be used as a branch prefix, so work scoped
 * to one app or library does not have to borrow the repository name. The
 * repository name itself stays valid for repository-wide changes.
 *
 * A dotted project directory also exposes its leading label, so
 * `apps/api.dataemergencia.com` can use `api/...` and
 * `apps/cobranza.dataemergencia.com` can use `cobranza/...` — the short prefix
 * people actually say out loud. The full directory name stays valid.
 */
function projectPrefixes(repoDir) {
  const root = gitOutput(repoDir, ["rev-parse", "--show-toplevel"]) || repoDir;
  const names = new Set();
  for (const group of ["apps", "libs", "packages"]) {
    let entries = [];
    try {
      entries = readdirSync(join(root, group), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z0-9][a-z0-9._-]*$/.test(entry.name)) continue;
      names.add(entry.name);
      const short = entry.name.split(".")[0];
      if (short !== entry.name && /^[a-z0-9][a-z0-9._-]*$/.test(short)) {
        names.add(short);
      }
    }
  }
  return names;
}

function branchConvention(repoDir) {
  const repo = repoName(repoDir);
  const prefixes = new Set([repo, ...projectPrefixes(repoDir)]);
  const prefixPattern = [...prefixes]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  return {
    pattern: new RegExp(
      `^(?:${prefixPattern})/(?:${BRANCH_TYPES.join("|")})-[a-z0-9][a-z0-9-]*$`,
    ),
    description: `${repo}/<type>-<short-description> or <project>/<type>-<short-description>`,
    types: BRANCH_TYPES.join(", "),
  };
}

function repoDirFor(args = {}, context = {}) {
  const workdir = args.cwd || args.workdir;
  const command = shellCommand("shell", args);
  const gitDir = gitDirFromCommand(command);
  if (gitDir) return absolutePath(gitDir, workdir);
  const cdDir = cdDirFromCommand(command);
  if (cdDir) return absolutePath(cdDir, workdir);
  if (workdir) return absolutePath(workdir);
  // Several project plugins can be installed at once, and each module keeps
  // its own load-time baseDir. A shell call without an explicit workdir runs
  // in the session's directory, not in this module's baseDir, so trusting
  // baseDir here judges another project's branch (a false "protected branch
  // main"). Prefer the session directory; fall back to baseDir only when the
  // hook cannot supply one.
  if (context.directory) return absolutePath(context.directory);
  return baseDir;
}

function shellCommand(tool, args = {}) {
  if (!COMMAND_TOOLS.has(tool)) return "";
  return String(args.command || args.cmd || "");
}

function conventionReason(name, convention) {
  return `branch "${name}" does not match ${convention.description} (allowed types: ${convention.types}). Switch to a conforming branch before writing to git.`;
}

/** True when a local branch or its origin remote-tracking branch exists. */
function branchExists(repoDir, branch) {
  const clean = String(branch || "")
    .replace(/^refs\/heads\//, "")
    .replace(/^origin\//, "");
  if (!clean) return false;
  for (const ref of [`refs/heads/${clean}`, `refs/remotes/origin/${clean}`]) {
    try {
      execFileSync("git", ["-C", repoDir, "show-ref", "--verify", "--quiet", ref], {
        stdio: "ignore",
        timeout: 5000,
      });
      return true;
    } catch {
      // ref absent; try the next one
    }
  }
  return false;
}

/**
 * Refuse switching onto an existing non-conforming branch (for example a
 * parked `wip/...` ref). The convention applies to every branch an agent
 * works on, not only branches it creates. Protected branches stay switchable
 * for read-only work.
 */
function switchBranchViolation(candidate, convention, repoDir) {
  const match = candidate.match(GIT_SWITCH_RE);
  if (!match) return null;
  const words = shellWords(stripRedirections(match[1]));
  let target = null;
  for (const word of words) {
    if (word === "--") break;
    if (word === "-t" || word === "--track") continue;
    if (word.startsWith("-")) continue;
    target = word;
    break;
  }
  if (!target || target === "-" || target === "@{-1}") return null;
  const name = target.replace(/^origin\//, "");
  if (PROTECTED_BRANCHES.has(name)) return null;
  if (convention.pattern.test(name)) return null;
  if (!branchExists(repoDir, target)) return null;
  return `switching to "${target}": ${conventionReason(target, convention)}`;
}

/**
 * A PR merge is a remote merge into the protected branch. The /ship contract
 * ends at an open pull request; only an explicit owner merge request in the
 * current prompt unlocks `gh pr merge`. Squash merges stay refused even when
 * authorized: history reaches main through a merge commit only.
 */
function prMergeViolation(command, prompt) {
  const text = String(prompt || "");
  const authorized = MERGE_AUTH_RE.test(text) && !MERGE_DENY_RE.test(text);
  for (const segment of commandSegments(command)) {
    for (const candidate of commandCandidates(segment)) {
      if (!GH_PR_MERGE_RE.test(candidate)) continue;
      if (!authorized) {
        return `PR merge: "${candidate.trim()}" is refused. /ship ends at an open PR; merge only when the owner explicitly asks to merge in the current turn.`;
      }
      if (
        /\bgh\s+pr\s+merge\b/i.test(candidate) &&
        GH_PR_MERGE_SQUASH_FLAG_RE.test(candidate)
      ) {
        return `Squash merge: "${candidate.trim()}" is forbidden. Merge PRs with a merge commit (gh pr merge --merge); --squash and -s are not allowed.`;
      }
      if (/\bgh\s+api\b/i.test(candidate) && GH_API_SQUASH_RE.test(candidate)) {
        return `Squash merge: "${candidate.trim()}" is forbidden. Use merge_method=merge; squash is not allowed.`;
      }
    }
  }
  return null;
}

/**
 * Refuse hook bypasses (`--no-verify`, `git commit -n`, `SKIP_CHECKS=1`,
 * `branch.*.skipPrePush`) on a git write unless the owner's current prompt
 * explicitly asks for the bypass. The pre-push hook is the only gate that
 * runs before a push, so skipping it needs consent in the same turn.
 */
function hookBypassViolation(command, prompt) {
  const text = String(prompt || "");
  const authorized = BYPASS_AUTH_RE.test(text) && !BYPASS_DENY_RE.test(text);
  if (authorized) return null;

  for (const segment of commandSegments(command)) {
    for (const candidate of commandCandidates(segment)) {
      const match = candidate.match(GIT_WRITE_RE);
      if (!match) continue;
      const verb = match[1].toLowerCase();
      const words = shellWords(stripRedirections(candidate));
      const noVerify =
        words.includes("--no-verify") ||
        (verb === "commit" && words.some((word) => word === "-n"));
      if (noVerify) {
        return `hook bypass: "${candidate.trim()}" uses --no-verify, which skips the pre-push checks. Use --no-verify only when the owner explicitly requests it in the current turn.`;
      }
    }
  }

  if (/\bSKIP_CHECKS\s*=\s*["']?1\b/.test(command) && /\bgit\b[\s\S]*\bpush\b/.test(command)) {
    return `hook bypass: SKIP_CHECKS=1 skips the pre-push checks. Use it only when the owner explicitly requests it in the current turn.`;
  }
  if (/\bgit\b[\s\S]*\bconfig\b[\s\S]*\bskipPrePush\b/.test(command)) {
    return `hook bypass: setting branch.*.skipPrePush skips the pre-push checks. Use it only when the owner explicitly requests it in the current turn.`;
  }

  return null;
}

/**
 * Returns a denial reason for a git write on a protected branch or a branch
 * that breaks the naming convention, and for creation of a non-conforming
 * branch. An unknown branch (not a repo, detached HEAD) is not blocked.
 */
function gitBranchViolation(command, repoDir) {
  const convention = branchConvention(repoDir);
  for (const segment of commandSegments(command)) {
    for (const candidate of commandCandidates(segment)) {
      const create = candidate.match(GIT_CREATE_RE);
      if (create) {
        const name = stripQuotes(create[1]);
        if (!convention.pattern.test(name)) return conventionReason(name, convention);
        continue;
      }

      const switched = switchBranchViolation(candidate, convention, repoDir);
      if (switched) return switched;

      const match = candidate.match(GIT_WRITE_RE);
      if (!match) continue;
      const verb = match[1].toLowerCase();
      if (verb === "push") {
        const tail = candidate.slice(match.index + match[0].length);
        const target = pushTargetsProtected(tail);
        if (target) {
          return `git push targets ${target}. Push a feature branch or open a pull request.`;
        }
        for (const name of pushTargetNames(tail, repoDir)) {
          if (!convention.pattern.test(name)) {
            return `git push targets "${name}": ${conventionReason(name, convention)}`;
          }
        }
      }
      const branch = currentBranch(repoDir);
      if (!branch) continue;
      if (PROTECTED_BRANCHES.has(branch)) {
        return `protected branch "${branch}" (${repoDir}): git ${verb} is blocked. Switch to a feature branch before writing to git.`;
      }
      if (!convention.pattern.test(branch)) return conventionReason(branch, convention);
    }
  }
  return null;
}

export function extractPlanPath(text) {
  const match = String(text || "").match(PLAN_PATH_RE);
  return match ? match[1] : null;
}

export function isPlanFile(args = {}) {
  const path = normalizePath(args.filePath || args.path || "");
  return path.endsWith(".md") && PLAN_FILE_RE.test(path);
}

/**
 * Parse a markdown plan into phases and checkbox tasks.
 * A plan with no phase headings, or no checkboxes at all, becomes one
 * unstructured phase that requires one delegation for the whole plan.
 */
export function parsePlan(text) {
  const lines = String(text || "").split(/\r?\n/);
  const phases = [];
  let current = null;
  let hasTasks = false;

  for (const line of lines) {
    const heading = line.match(PHASE_RE);
    if (heading) {
      current = {
        id: heading[1],
        title: (heading[2] || "").trim(),
        tasks: [],
        complete: false,
      };
      phases.push(current);
      continue;
    }

    const task = line.match(TASK_RE);
    if (!task) continue;

    if (!current) {
      current = { id: "plan", title: "", tasks: [], complete: false };
      phases.push(current);
    }

    current.tasks.push({ checked: task[1].toLowerCase() === "x" });
    hasTasks = true;
  }

  if (phases.length === 0) {
    phases.push({ id: "plan", title: "", tasks: [], complete: false });
  }

  if (!hasTasks) {
    return [{ id: "plan", title: "", tasks: [], complete: false, unstructured: true }];
  }

  for (const phase of phases) {
    phase.complete =
      phase.tasks.length === 0 ||
      phase.tasks.every((task) => task.checked);
  }

  return phases;
}

function firstIncomplete(phases) {
  return phases.findIndex((phase) => !phase.complete);
}

function loadPlan(planPath) {
  if (!planPath) {
    return [{ id: "plan", title: "", tasks: [], complete: false, unstructured: true }];
  }
  try {
    return parsePlan(readFileSync(absolutePath(planPath), "utf8"));
  } catch (error) {
    log(`plan-read-failed path=${planPath} error=${error?.message || error}`);
    return [{ id: "plan", title: "", tasks: [], complete: false, unstructured: true }];
  }
}

function refreshPlan(state) {
  if (!state.plan) return;
  state.phases = loadPlan(state.planPath);
  state.currentPhase = firstIncomplete(state.phases);
}

function sessionFor(sessionID) {
  let state = sessions.get(sessionID);
  if (!state) {
    state = {
      prompt: "",
      fast: false,
      plan: false,
      fastLookups: 0,
      fastDone: false,
      delegated: false,
      planPath: null,
      phases: [],
      currentPhase: -1,
      delegatedPhases: new Set(),
    };
    sessions.set(sessionID, state);
  }
  return state;
}

function resetSession(sessionID, text, isChild = false) {
  const fast = !isChild && isFastPrompt(text);
  const plan = !isChild && isPlanPrompt(text);
  const planPath = plan ? extractPlanPath(text) : null;
  const phases = plan ? loadPlan(planPath) : [];

  sessions.set(sessionID, {
    prompt: String(text || ""),
    fast,
    plan,
    fastLookups: 0,
    fastDone: false,
    delegated: false,
    planPath,
    phases,
    currentPhase: plan ? firstIncomplete(phases) : -1,
    delegatedPhases: new Set(),
  });
  log(
    `start session=${sessionID} fast=${fast} plan=${plan} child=${isChild} phase=${plan ? firstIncomplete(phases) + 1 : 0} mode=${currentMode()} chars=${String(text || "").length}`,
  );
}

export function isFastPrompt(text) {
  const value = String(text || "").trim();
  if (!value || value.length > 700) return false;
  if (PLAN_EXECUTOR_RE.test(value)) return false;
  if (PLAN_WORD_RE.test(value) || /\b(?:delegate|subagent|architecture|refactor|migration|schema)\b/i.test(value)) {
    return false;
  }
  return FILE_RE.test(value) && UI_RE.test(value);
}

export function isPlanPrompt(text) {
  const value = String(text || "");
  if (PLAN_EXECUTOR_RE.test(value)) return true;
  if (extractPlanPath(value) && EXECUTION_RE.test(value)) return true;
  return EXECUTION_RE.test(value) && THIS_PLAN_RE.test(value);
}

export function isDirectMutation(tool, args = {}) {
  if (DIRECT_MUTATION_TOOLS.has(tool)) return true;
  if (tool === "shell" || tool === "bash") {
    const command = String(args.command || args.cmd || "");
    return MUTATING_SHELL_RE.test(command);
  }
  return false;
}

function recordEvent({ sessionID, agent, rule, command, cwd }) {
  try {
    mkdirSync(dirname(EVENTS_PATH), { recursive: true });
    appendFileSync(
      EVENTS_PATH,
      `${JSON.stringify({
        ts: new Date().toISOString(),
        sessionID,
        agent,
        rule,
        command,
        cwd,
      })}\n`,
    );
  } catch {
    // Telemetry must never break a tool call.
  }
}

function deny(sessionID, reason, meta = {}) {
  const rule = meta.rule || "unspecified";
  const toolName = meta.tool || "unknown";
  const target = meta.target || "";
  const command = meta.command || (target ? `${toolName} ${target}` : toolName);
  const cwd = meta.cwd || baseDir;
  const agent = meta.agent || "unknown";
  recordEvent({ sessionID, agent, rule, command, cwd });
  const message = `HarnessGuard: ${reason}`;
  if (currentMode() === "log") {
    log(`would_block session=${sessionID} ${reason}`);
    return;
  }
  log(`block session=${sessionID} ${reason}`);
  throw new Error(message);
}

/** Which stable rule id a git branch violation belongs to. */
function gitViolationRule(reason) {
  return /protected branch/.test(reason) ? "protected-branch" : "branch-convention";
}

function explicitPhase(args = {}) {
  const raw = args.phase ?? args.phaseNumber ?? args.phase_number;
  if (raw === undefined || raw === null || raw === "") return null;
  const match = String(raw).match(/(\d+)/);
  if (!match) return null;
  return Number.parseInt(match[1], 10) - 1;
}

/**
 * True when the delegation call itself names the phase it executes. An explicit
 * `phase` argument always counts; otherwise the description/prompt/title must
 * mention `Phase N` (or the Spanish/alternate spellings). This stops an
 * unrelated subagent call from unlocking the current phase.
 */
function delegationTargetsPhase(args = {}, index) {
  if (index < 0) return false;
  if (explicitPhase(args) !== null) return true;

  const number = index + 1;
  const text = ["description", "prompt", "title", "message", "name"]
    .filter((key) => typeof args[key] === "string")
    .map((key) => args[key])
    .join("\n");
  if (!text) return false;

  return new RegExp(
    `\\b(?:phase|fase|etapa|stage|paso)\\s*#?\\s*${number}\\b`,
    "i",
  ).test(text);
}

/**
 * Pure policy decision point. Returns true when the call must be blocked.
 * Kept separate from the hook so it is testable without OpenCode.
 */
export function shouldBlock(sessionID, tool, args = {}, context = {}) {
  if (currentMode() === "off") return false;
  const state = sessionFor(sessionID);
  const agent = args.agent || context?.agent || "unknown";

  if (DELEGATION_TOOLS.has(tool)) {
    state.delegated = true;
    state.fastDone = true;
    if (state.plan) {
      refreshPlan(state);
      const phase = explicitPhase(args);
      const target = phase === null ? state.currentPhase : phase;
      const phaseID = target >= 0 ? String(state.phases[target]?.id ?? "") : "";
      const structured = /^\d+$/.test(phaseID);
      const targetsCurrent = delegationTargetsPhase(args, state.currentPhase);
      if (target >= 0 && target < state.phases.length && (!structured || targetsCurrent)) {
        state.delegatedPhases.add(target);
        log(`delegated session=${sessionID} tool=${tool} phase=${target + 1}`);
      } else if (target >= 0 && target < state.phases.length) {
        log(
          `delegated session=${sessionID} tool=${tool} phase=unmatched current=${state.currentPhase + 1}`,
        );
      } else {
        log(`delegated session=${sessionID} tool=${tool} phase=none`);
      }
    } else {
      log(`delegated session=${sessionID} tool=${tool}`);
    }
    return false;
  }

  const command = shellCommand(tool, args);
  const targets = pathArgs(args);
  if (command) {
    const repoDir = repoDirFor(args, context);
    const force = forcePushViolation(command);
    if (force) {
      deny(sessionID, force, { rule: "force-push", command, cwd: repoDir, agent });
      return currentMode() !== "log";
    }

    const destructive = destructiveShellViolation(command);
    if (destructive) {
      deny(sessionID, destructive, {
        rule: "destructive-shell",
        command,
        cwd: repoDir,
        agent,
      });
      return currentMode() !== "log";
    }

    const merge = prMergeViolation(command, state.prompt);
    if (merge) {
      deny(sessionID, merge, { rule: "pr-merge", command, cwd: repoDir, agent });
      return currentMode() !== "log";
    }

    const bypass = hookBypassViolation(command, state.prompt);
    if (bypass) {
      deny(sessionID, bypass, { rule: "hook-bypass", command, cwd: repoDir, agent });
      return currentMode() !== "log";
    }

    const violation = gitBranchViolation(command, repoDir);
    if (violation) {
      deny(sessionID, violation, {
        rule: gitViolationRule(violation),
        command,
        cwd: repoDir,
        agent,
      });
      return currentMode() !== "log";
    }
  }

  if (SECRET_PATH_TOOLS.has(tool)) {
    for (const target of targets) {
      const secret = secretPathViolation(target);
      if (secret) {
        deny(sessionID, secret, {
          rule: "secret-path",
          command: `${tool} ${target}`,
          cwd: baseDir,
          agent,
        });
        return currentMode() !== "log";
      }
    }
  }

  if (tool === "edit" || tool === "write") {
    for (const target of targets) {
      const offScope = offScopeViolation(target);
      if (offScope) {
        deny(sessionID, offScope, {
          rule: "off-scope",
          command: `${tool} ${target}`,
          cwd: baseDir,
          agent,
        });
        return currentMode() !== "log";
      }
    }
  }

  if (state.plan) {
    refreshPlan(state);
    if (isDirectMutation(tool, args) && !isPlanFile(args)) {
      const phase = state.currentPhase;
      if (phase >= 0 && !state.delegatedPhases.has(phase)) {
        deny(
          sessionID,
          `plan phase ${phase + 1} is not delegated. Call the subagent tool for this phase before editing files.`,
          { rule: "plan-not-delegated", tool, target: targets[0], cwd: baseDir, agent },
        );
        return currentMode() !== "log";
      }
    }
  }

  if (state.fast && !state.fastDone) {
    if (tool === "edit" || tool === "write") {
      state.fastDone = true;
      return false;
    }
    if (tool === "question") {
      state.fastDone = true;
      return false;
    }
    if (LOOKUP_TOOLS.has(tool)) {
      state.fastLookups += 1;
      if (state.fastLookups > FAST_MAX) {
        deny(
          sessionID,
          `fast-change budget exhausted after ${FAST_MAX} lookups. Make the edit now or ask one concrete question.`,
          { rule: "fast-budget", tool, target: targets[0], cwd: baseDir, agent },
        );
        return currentMode() !== "log";
      }
    }
  }

  return false;
}

function partsText(parts = []) {
  return parts
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

/**
 * V2 plugin entry point. OpenCode calls setup once and the hooks stay registered.
 */
export async function setup(ctx) {
  baseDir = ctx.location?.directory || process.cwd();
  log(`loaded mode=${currentMode()} fastMax=${FAST_MAX} dir=${baseDir}`);

  await ctx.session.hook("prompt", async (event) => {
    const text = event?.prompt?.text;
    if (typeof text !== "string" || !text.trim()) return;
    const sessionID = event.sessionID || "default";

    let isChild = false;
    try {
      const session = unwrapSession(await ctx.session.get({ sessionID }));
      isChild = Boolean(session?.parentID);
      const directory = sessionDirectoryOf(session);
      if (directory && !sessionDirs.has(sessionID)) sessionDirs.set(sessionID, directory);
    } catch (error) {
      log(`session-get-failed session=${sessionID} error=${error?.message || error}`);
    }

    resetSession(sessionID, text, isChild);
  });

  await ctx.tool.hook("execute.before", async (event) => {
    const sessionID = event.sessionID || "default";
    const directory = await sessionDirectory(ctx, sessionID);
    shouldBlock(sessionID, event.tool, event.input || {}, { ...event, directory });
  });
}

/**
 * Unwrap the API's `{ data }` envelope when the plugin client keeps it.
 * Some client paths return the session directly.
 */
function unwrapSession(session) {
  if (session && typeof session === "object" && "data" in session) return session.data;
  return session;
}

/**
 * Working directory of a V2 session. The SDK Session puts `directory` at the
 * top level; some command responses nest it under `location`. Accept both so
 * a schema difference can never make the guard fall back to a stale baseDir.
 */
function sessionDirectoryOf(session) {
  const row = unwrapSession(session);
  const directory = row?.location?.directory || row?.directory;
  return directory ? String(directory) : null;
}

/** Session working directory, cached per session; null when unavailable. */
async function sessionDirectory(ctx, sessionID) {
  const cached = sessionDirs.get(sessionID);
  if (cached) return cached;
  let directory = null;
  try {
    const session = await ctx.session.get({ sessionID });
    directory = sessionDirectoryOf(session);
  } catch (error) {
    log(`session-get-failed session=${sessionID} error=${error?.message || error}`);
  }
  if (directory) sessionDirs.set(sessionID, directory);
  return directory;
}

/**
 * V1 compatibility entry point. V1 loads the named export and calls it.
 */
export async function HarnessGuard() {
  log(`loaded-v1 mode=${currentMode()} fastMax=${FAST_MAX}`);
  return {
    "chat.message": async (input, output) => {
      const text = partsText(output?.parts || []);
      const role = output?.message?.role;
      if ((!role || role === "user") && text.trim()) {
        resetSession(input.sessionID, text);
      }
    },
    "tool.execute.before": async (input, output) => {
      shouldBlock(input.sessionID, input.tool, output?.args || {}, input);
    },
  };
}

export default {
  id: "harness-guard",
  setup,
};
