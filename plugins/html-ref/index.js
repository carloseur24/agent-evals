/**
 * html-ref — locate the source of an HTML snippet.
 *
 * A developer pastes rendered markup ("the logo used everywhere is outdated,
 * replace it") and the model burns turns grepping for a line that does not
 * exist in the source: templates call helpers such as
 * `picture('assets/images/logo', ...)`, asset URLs gain cache-busting query
 * strings, and absolute hosts are added at render time.
 *
 * This plugin extracts the stable signals from the snippet (class names, ids,
 * alt text, asset file stems, routes, data attributes, visible text), scans the
 * project's markup files, and ranks the files that produce them. It exposes one
 * tool (`html_ref`) and a prompt hook that appends the top references to the
 * prompt before the model takes its first step.
 *
 * OpenCode V2 local plugin: default-exports { id, setup(ctx) } and imports
 * nothing from the OpenCode packages, so the symlinked directory loads without
 * a build step.
 *
 * Knobs (environment):
 *   HTML_REF_BUDGET_MS        scan budget per query (default 2000)
 *   HTML_REF_MAX_FILES        files visited per query (default 20000)
 *   HTML_REF_MAX_FILE_BYTES   file size ceiling (default 524288)
 *   HTML_REF_LIMIT            tool result count (default 5)
 *   HTML_REF_PROMPT_LIMIT     references injected into a prompt (default 3)
 *   HTML_REF_DEBUG=1          append decisions to /tmp/opencode/html-ref.log
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

const DEBUG = process.env.HTML_REF_DEBUG === "1";
const LOG_PATH = "/tmp/opencode/html-ref.log";

const MARKUP_EXTENSIONS = new Set([
  "php", "phtml", "html", "htm", "xhtml", "twig", "blade", "tpl",
  "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte", "astro",
  "ejs", "hbs", "handlebars", "mustache", "erb", "haml", "slim", "jsp",
  "aspx", "cshtml", "liquid", "njk",
]);

const SKIP_DIRECTORIES = new Set([
  "node_modules", ".git", ".hg", ".svn", "vendor", "bower_components",
  "dist", "build", "out", "coverage", "test-results", "playwright-report",
  "storage", "tmp", "temp", "cache", ".cache", ".next", ".nuxt",
  ".svelte-kit", ".turbo", ".parcel-cache", ".venv", "venv", "__pycache__",
  "jspm_packages", ".idea", ".vscode", ".terraform", ".yarn",
]);

/** Bootstrap/utility classes carry no location signal: they repeat everywhere. */
const GENERIC_CLASS =
  /^(?:row|container(?:-fluid)?|col(?:-\w+)*|m[trblxy]?-\w+|p[trblxy]?-\w+|text-\w+|d-\w+|justify-content-\w+|align-(?:items|self|content)-\w+|w-\d+|h-\d+|g[xy]?-\w+|border(?:-\w+)?|rounded(?:-\w+)?|shadow(?:-\w+)?|btn(?:-\w+)?|form-\w+|input-group|navbar(?:-\w+)?|nav(?:-\w+)?|dropdown(?:-\w+)?|collapse(?:-\w+)?|active|show|fade|clearfix|sr-only|visually-hidden|img-fluid|img-responsive)$/;

const TAG_RE = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_RE = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const HTML_LINE_RE = /<\/?[a-z][^>]*>/i;
const MARKUP_HINT_RE =
  /<[a-z][^>]*\b(?:class|id|src|srcset|href|alt|poster|data-[a-z-]+)\s*=/i;
const TEMPLATE_SYNTAX_RE = /[<>$?{}]/;

const SIGNAL_WEIGHT = { id: 3, alt: 2.5, class: 2, asset: 2, attr: 1.5, text: 1, route: 1 };
const SIGNAL_LABEL = {
  id: "id",
  alt: "alt",
  class: "class",
  asset: "asset",
  attr: "attribute",
  text: "text",
  route: "route",
};

function numberFromEnv(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const BUDGET_MS = numberFromEnv("HTML_REF_BUDGET_MS", 2000);
const MAX_FILES = numberFromEnv("HTML_REF_MAX_FILES", 20000);
const MAX_FILE_BYTES = numberFromEnv("HTML_REF_MAX_FILE_BYTES", 512 * 1024);
const RESULT_LIMIT = numberFromEnv("HTML_REF_LIMIT", 5);
const PROMPT_LIMIT = numberFromEnv("HTML_REF_PROMPT_LIMIT", 3);

function log(line) {
  if (!DEBUG) return;
  try {
    mkdirSync("/tmp/opencode", { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging must never break a prompt or a tool call */
  }
}

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)));
}

/** Lowercase, collapse runs of whitespace, and close the gap between tags. */
export function normalizeHtml(value) {
  return decodeEntities(String(value ?? ""))
    .replace(/\s+/g, " ")
    .replace(/>\s+</g, "><")
    .trim()
    .toLowerCase();
}

function assetStem(value) {
  const clean = String(value ?? "").split(/[?#]/)[0];
  const name = clean.slice(clean.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "";
  const stem = name.slice(0, dot);
  if (stem.length < 3 || TEMPLATE_SYNTAX_RE.test(stem)) return "";
  return stem;
}

function routeToken(value) {
  const clean = String(value ?? "").split(/[?#]/)[0];
  if (!clean || clean === "#" || clean.startsWith("javascript:") || /^[a-z]+:/i.test(clean)) {
    return "";
  }
  const segment = clean.split("/").filter(Boolean).pop() || "";
  if (segment.length < 3 || TEMPLATE_SYNTAX_RE.test(segment)) return "";
  if (!/^[a-z0-9][a-z0-9._~-]*$/i.test(segment)) return "";
  return segment;
}

/**
 * Stable, searchable facts in a snippet, deduplicated. A rendered line and the
 * template that produced it share these even when the raw markup differs.
 */
export function extractSignals(html) {
  const text = String(html ?? "");
  const out = [];
  const seen = new Set();

  const push = (kind, rawValue, weight) => {
    const value = String(rawValue ?? "").replace(/\s+/g, " ").trim();
    if (value.length < 3 || TEMPLATE_SYNTAX_RE.test(value)) return;
    const key = `${kind}:${value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, value, weight: weight ?? SIGNAL_WEIGHT[kind] ?? 1 });
  };

  for (const tag of text.matchAll(TAG_RE)) {
    const attrs = tag[2] || "";
    const classes = [];
    for (const attr of attrs.matchAll(ATTR_RE)) {
      const name = attr[1].toLowerCase();
      const value = attr[2] ?? attr[3] ?? attr[4] ?? "";
      if (!value) continue;
      if (name === "class") {
        classes.push(value);
      } else if (name === "id") {
        push("id", value, SIGNAL_WEIGHT.id);
      } else if (name === "alt") {
        push("alt", value, SIGNAL_WEIGHT.alt);
      } else if (name === "src" || name === "poster") {
        push("asset", assetStem(value), SIGNAL_WEIGHT.asset);
      } else if (name === "srcset" || name === "imagesrcset") {
        for (const part of value.split(",")) {
          const candidate = part.trim().split(/\s+/)[0];
          push("asset", assetStem(candidate), SIGNAL_WEIGHT.asset);
        }
      } else if (name === "href") {
        push("asset", assetStem(value), SIGNAL_WEIGHT.asset);
        push("route", routeToken(value), SIGNAL_WEIGHT.route);
      } else if (
        name.startsWith("data-") ||
        name === "aria-label" ||
        name === "placeholder" ||
        name === "title"
      ) {
        push("attr", value, SIGNAL_WEIGHT.attr);
      }
    }
    for (const rawClass of classes.join(" ").split(/\s+/)) {
      if (!rawClass || GENERIC_CLASS.test(rawClass)) continue;
      push("class", rawClass, SIGNAL_WEIGHT.class);
    }
  }

  const visible = decodeEntities(text.replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
  if (visible.length >= 4 && visible.length <= 160 && /[a-z]/i.test(visible)) {
    push("text", visible, SIGNAL_WEIGHT.text);
  }

  return out;
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function lineContentAt(text, index) {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const endBreak = text.indexOf("\n", index);
  return text.slice(start, endBreak === -1 ? text.length : endBreak).trim();
}

function excerpt(line, max = 240) {
  const clean = String(line ?? "").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** Depth-first markup file walk, with symlinks skipped and a hard budget. */
export function collectFiles(root, options = {}) {
  const files = [];
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const deadline = options.deadline ?? Date.now() + (options.budgetMs ?? BUDGET_MS);
  const stack = [resolve(root)];

  while (stack.length) {
    if (files.length >= maxFiles || Date.now() > deadline) break;
    const directory = stack.pop();
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const name = entry.name;
      if (name.startsWith(".")) continue;
      const full = join(directory, name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(name)) continue;
        stack.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      const dot = name.lastIndexOf(".");
      if (dot <= 0) continue;
      if (!MARKUP_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) continue;
      files.push(full);
    }
  }
  return files;
}

function keyOf(signal) {
  return `${signal.kind}:${signal.value.toLowerCase()}`;
}

/**
 * Scan `root` and rank the files that most likely render `html`.
 * Returns { matches, scanned, truncated, elapsedMs, signals, reason? }.
 */
export function findReferences(root, html, options = {}) {
  const started = Date.now();
  const budgetMs = options.budgetMs ?? BUDGET_MS;
  const deadline = started + budgetMs;
  const signals = options.signals ?? extractSignals(html);
  const base = {
    root: resolve(root),
    signals,
    matches: [],
    scanned: 0,
    truncated: false,
    elapsedMs: 0,
  };
  if (!signals.length) {
    return { ...base, reason: "the snippet has no distinctive HTML signals" };
  }

  const files = collectFiles(root, { deadline, maxFiles: options.maxFiles });
  const entries = [];
  let scanned = 0;
  let truncated = false;

  for (const file of files) {
    if (Date.now() > deadline) {
      truncated = true;
      break;
    }
    let text;
    try {
      if (statSync(file).size > MAX_FILE_BYTES) continue;
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    scanned += 1;
    const lower = text.toLowerCase();
    const matched = [];
    for (const signal of signals) {
      const index = lower.indexOf(signal.value.toLowerCase());
      if (index === -1) continue;
      matched.push({ ...signal, index, line: lineNumberAt(text, index) });
    }
    if (matched.length) entries.push({ file, text, lower, matched });
  }

  const docFreq = new Map();
  for (const entry of entries) {
    for (const match of entry.matched) {
      docFreq.set(keyOf(match), (docFreq.get(keyOf(match)) || 0) + 1);
    }
  }
  const corpus = Math.max(entries.length, 1);
  const idf = (signal) =>
    Math.log(1 + corpus / (docFreq.get(keyOf(signal)) || 1));

  const normalizedQuery = normalizeHtml(html);
  const matches = [];

  for (const entry of entries) {
    let score = 0;
    const kinds = new Set();
    for (const match of entry.matched) {
      score += match.weight * idf(match);
      kinds.add(match.kind);
    }

    // An exact (whitespace-insensitive) hit is the strongest possible signal.
    if (normalizedQuery.length >= 12 && normalizeHtml(entry.text).includes(normalizedQuery)) {
      score += 12;
    }
    // A file named after the asset it renders (Logo.php, logo.twig) is a strong hint.
    const name = basename(entry.file).toLowerCase();
    for (const match of entry.matched) {
      if (match.kind === "asset" && name.includes(match.value.toLowerCase())) score += 3;
    }
    if (score < 1.5) continue;

    const byLine = new Map();
    for (const match of entry.matched) {
      byLine.set(match.line, (byLine.get(match.line) || 0) + match.weight);
    }
    const bestLine = [...byLine.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
    const sourceLine =
      bestLine > 0 ? findLine(entry.text, bestLine) : lineContentAt(entry.text, entry.matched[0].index);

    matches.push({
      file: entry.file,
      line: bestLine,
      excerpt: excerpt(sourceLine),
      score: Math.round(score * 100) / 100,
      matched: entry.matched.map((match) => `${match.kind} ${JSON.stringify(match.value)}`),
      kinds: kinds.size,
    });
  }

  matches.sort(
    (a, b) =>
      b.score - a.score ||
      b.kinds - a.kinds ||
      a.file.localeCompare(b.file),
  );

  const limit = options.limit ?? RESULT_LIMIT;
  return {
    ...base,
    matches: matches.slice(0, limit),
    scanned,
    truncated,
    elapsedMs: Date.now() - started,
  };
}

function findLine(text, lineNumber) {
  let start = 0;
  for (let current = 1; current < lineNumber; current += 1) {
    const next = text.indexOf("\n", start);
    if (next === -1) return text.slice(start).trim();
    start = next + 1;
  }
  const end = text.indexOf("\n", start);
  return text.slice(start, end === -1 ? text.length : end).trim();
}

/** One reference per line, path relative to `root` when possible. */
function referenceLine(root, match) {
  const path = match.file.startsWith(root)
    ? match.file.slice(root.length).replace(/^[/\\]/, "")
    : match.file;
  return `${path}:${match.line}`;
}

/** Human/model readable result used by the html_ref tool. */
export function formatReferences(result, options = {}) {
  const root = result.root;
  const limit = options.limit ?? result.matches.length;
  const shown = result.matches.slice(0, limit);
  if (!shown.length) {
    const signals = result.signals.map((s) => s.value).join(", ") || "none";
    return `html_ref: no source reference found (${result.reason || "no file matched"}). signals: ${signals} · scanned ${result.scanned} files${result.truncated ? " (budget reached)" : ""}`;
  }
  const head = `html_ref: ${shown.length} candidate(s) · scanned ${result.scanned} files · ${result.elapsedMs}ms${result.truncated ? " (budget reached)" : ""}`;
  const body = shown.map((match, index) => {
    const details = [...new Set(match.matched)].slice(0, 5).join(" · ");
    return `${index + 1}. ${referenceLine(root, match)}  score ${match.score}\n   matched: ${details}\n   > ${match.excerpt}`;
  });
  return [head, ...body].join("\n");
}

/**
 * Markup blocks in a prompt: runs of tag-bearing lines, blank lines tolerated,
 * plain prose ends the block. Prose-only and generic blocks are dropped.
 */
export function extractSnippets(text, options = {}) {
  const max = options.max ?? 3;
  const maxChars = options.maxChars ?? 4000;
  const lines = String(text ?? "").split(/\r?\n/);
  const blocks = [];
  let current = null;
  let gap = 0;

  for (const line of lines) {
    const hasTag = HTML_LINE_RE.test(line);
    if (hasTag) {
      if (!current) current = [];
      current.push(line);
      gap = 0;
    } else if (current && line.trim() === "" && gap < 1) {
      gap += 1;
    } else if (current) {
      blocks.push(current.join("\n"));
      current = null;
      gap = 0;
    }
  }
  if (current) blocks.push(current.join("\n"));

  return blocks
    .map((block) => block.trim().slice(0, maxChars))
    .filter((block) => MARKUP_HINT_RE.test(block))
    .filter((block) => extractSignals(block).length > 0)
    .slice(0, max);
}

/**
 * Prompt block appended before the model starts: the resolved file references
 * plus the rule that keeps it from grepping for rendered markup again.
 */
export function formatPromptReferences(entries) {
  if (!entries.length) return "";
  const lines = entries.map(
    (entry) =>
      `- ${entry.reference} — ${[...new Set(entry.matched)].slice(0, 3).join("; ")}`,
  );
  return [
    "[html-ref] The pasted HTML was located in this project. Open these files first; do not grep the repository for this markup:",
    ...lines,
    "These references are pre-resolved: rendered asset URLs, absolute hosts, and cache-busting query strings are produced by the template line above, so an exact search for the pasted URL will not match.",
  ].join("\n");
}

function resolveRoot(ctx) {
  const candidates = [
    ctx?.location?.directory,
    ctx?.directory,
    ctx?.project?.directory,
    ctx?.worktree,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return resolve(candidate);
  }
  return process.cwd();
}

async function handlePrompt(event, root) {
  const prompt = event?.prompt;
  if (!prompt || typeof prompt.text !== "string" || !prompt.text) return;
  if (prompt.text.length > 200_000) return;

  const snippets = extractSnippets(prompt.text, { max: PROMPT_LIMIT });
  if (!snippets.length) return;

  const entries = [];
  const seen = new Set();
  const deadline = Date.now() + BUDGET_MS;
  for (const snippet of snippets) {
    const remaining = deadline - Date.now();
    if (remaining <= 50) break;
    let result;
    try {
      result = findReferences(root, snippet, { limit: 1, budgetMs: remaining });
    } catch (error) {
      log(`scan-error ${error?.message || error}`);
      continue;
    }
    for (const match of result.matches) {
      const reference = referenceLine(result.root, match);
      if (seen.has(reference)) continue;
      seen.add(reference);
      entries.push({ reference, matched: match.matched });
    }
  }

  if (!entries.length) {
    log(`prompt no-reference root=${root} snippets=${snippets.length}`);
    return;
  }

  const block = formatPromptReferences(entries);
  prompt.text = `${prompt.text}\n\n${block}`;
  log(`prompt references=${entries.length} root=${root}`);
}

export const __test = { resolveRoot, referenceLine, assetStem, routeToken };

export default {
  id: "html-ref",
  async setup(ctx) {
    const root = resolveRoot(ctx);
    log(`loaded root=${root}`);

    if (typeof ctx?.session?.hook === "function") {
      await ctx.session.hook("prompt", async (event) => {
        try {
          await handlePrompt(event, resolveRoot(ctx));
        } catch (error) {
          log(`prompt-hook-error ${error?.message || error}`);
        }
      });
    }

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "html_ref",
        description:
          "Find the source file and line that renders an HTML snippet (template, component, or partial). Use it when the user pastes markup from the page, names a component, or asks where an element or asset is rendered — instead of grepping for the rendered HTML.",
        input: {
          type: "object",
          properties: {
            html: {
              type: "string",
              description: "The HTML snippet or exact rendered line to locate in the source.",
            },
            path: {
              type: "string",
              description: "Project root to search. Defaults to the current session directory.",
            },
            limit: {
              type: "number",
              description: `Maximum candidates to return (default ${RESULT_LIMIT}).`,
            },
          },
          required: ["html"],
          additionalProperties: false,
        },
        options: { codemode: false, permission: "html_ref" },
        execute: async (input) => {
          const html = String(input?.html ?? "");
          if (!html.trim()) throw new Error("html_ref: html is required");
          const searchRoot = input?.path
            ? isAbsolute(input.path)
              ? input.path
              : resolve(root, input.path)
            : root;
          const result = findReferences(searchRoot, html, {
            limit: Number.isFinite(input?.limit) && input.limit > 0 ? input.limit : RESULT_LIMIT,
          });
          return {
            content: formatReferences(result),
            metadata: {
              ok: result.matches.length > 0,
              matches: result.matches.length,
              scanned: result.scanned,
              truncated: result.truncated,
              score: result.matches[0]?.score ?? 0,
            },
          };
        },
      });
    });
  },
};
