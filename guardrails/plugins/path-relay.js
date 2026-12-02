import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";

/**
 * path-relay — resolve Windows paths pasted into a prompt.
 *
 * A pasted `C:\<user>\...\shot.png` is invisible to the model and needs a skill
 * load plus a `/mnt/c` translation before `read` can work. This plugin does it
 * in the prompt hook, before attachment and skill resolution: the file is
 * attached (media only) and one `[path-relay]` line records the translation, so
 * the model sees the image immediately and never loads the image-access skill.
 *
 * Non-media paths are rewritten in place in the prompt text, because the model
 * can read them directly. Media paths are kept as authored and attached, so a
 * rejected attachment still leaves the resolvable /mnt path in the log line.
 *
 * A throwing prompt hook blocks prompt admission, so every hook body catches.
 *
 * Debug: PATH_RELAY_DEBUG=1 appends to /tmp/opencode/path-relay.log.
 */

const DEBUG = process.env.PATH_RELAY_DEBUG === "1";
const LOG_PATH = "/tmp/opencode/path-relay.log";
const WINDOWS_PATH_RE = /[A-Za-z]:\\[^\s"'`<>|]+/g;
const MEDIA_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "svg",
  "pdf",
  "mp4",
  "mov",
  "webm",
]);
const MIME_TYPES = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
};
const CONTEXT_INSTRUCTION =
  "[path-relay] Lines starting with `[path-relay]` are pre-resolved: the Windows path was already translated to its WSL `/mnt/<drive>/...` path and any media file was attached to this prompt. Do not load an image or path skill, do not re-translate the path, and do not read the file merely to locate it — use the attachment, or the given `/mnt` path directly.";

/** Sessions that have already had at least one path relayed. */
const relayedSessions = new Set();

function log(line) {
  if (!DEBUG) return;
  try {
    mkdirSync("/tmp/opencode", { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* never let logging break a prompt */
  }
}

function extensionOf(p) {
  const name = p.slice(p.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readHead(path, size = 65536) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(size);
    const read = readSync(fd, buffer, 0, size, 0);
    return buffer.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** PNG IHDR: width at offset 16, height at 20, both big endian. */
function pngDimensions(buffer) {
  if (buffer.length < 24) return null;
  if (buffer[0] !== 0x89 || buffer.toString("latin1", 1, 4) !== "PNG") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** GIF logical screen descriptor: width/height little endian at 6 and 8. */
function gifDimensions(buffer) {
  if (buffer.length < 10) return null;
  const signature = buffer.toString("latin1", 0, 3);
  if (signature !== "GIF") return null;
  return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/** JPEG SOFn segment: precision at +4, height at +5, width at +7. */
function jpegDimensions(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) return null;
    const marker = buffer[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (offset + 9 > buffer.length) return null;
      return {
        width: buffer.readUInt16BE(offset + 7),
        height: buffer.readUInt16BE(offset + 5),
      };
    }
    offset += 2 + length;
  }
  return null;
}

function dimensionsOf(path, extension) {
  try {
    const head = readHead(path);
    if (extension === "png") return pngDimensions(head);
    if (extension === "gif") return gifDimensions(head);
    if (extension === "jpg" || extension === "jpeg") return jpegDimensions(head);
    return null;
  } catch {
    return null;
  }
}

/**
 * `C:\a\b` -> `/mnt/c/a/b`. Returns null when the input is not a Windows
 * absolute path (a bare `/mnt/c/...` path is left alone by the caller).
 *
 * Doubled separators are collapsed: a path quoted into a shell command
 * (`C:\\Users\\...`) or an escaped JSON string arrives with `\\`, which would
 * otherwise translate to `/mnt/c//Users//...`.
 */
export function translateWindowsPath(winPath) {
  const match = /^([A-Za-z]):\\(.*)$/.exec(winPath);
  if (!match) return null;
  const rest = match[2].replaceAll("\\", "/").replaceAll(/\/{2,}/g, "/");
  return `/mnt/${match[1].toLowerCase()}/${rest}`.replaceAll(/\/{2,}/g, "/").replace(/\/$/, "");
}

/** Drop punctuation a sentence leaves glued to a pasted path. */
export function trimPathCandidate(raw) {
  return raw.replace(/[.,;:!?)\]}>'"]+$/, "");
}

/**
 * Probe one candidate: translated path, existence, media kind, size, dims.
 * Returns null when the candidate is not a Windows path or does not exist.
 */
export function probePath(rawPath) {
  const translated = translateWindowsPath(rawPath);
  if (!translated) return null;
  let stat;
  try {
    if (!existsSync(translated)) return null;
    stat = statSync(translated);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const extension = extensionOf(translated);
  const media = MEDIA_EXTENSIONS.has(extension);
  const dimensions = media ? dimensionsOf(translated, extension) : null;
  return {
    original: rawPath,
    translated,
    media,
    mime: MIME_TYPES[extension] || null,
    bytes: stat.size,
    dimensions,
  };
}

/** One line for the prompt text, e.g. `[path-relay] C:\… → /mnt/c/… (image/png, 1194x537, 24.1 KB) attached`. */
export function relayLine(info) {
  const parts = [`[path-relay] ${info.original} → ${info.translated}`];
  if (info.media) {
    const extras = [];
    if (info.mime) extras.push(info.mime);
    if (info.dimensions) extras.push(`${info.dimensions.width}x${info.dimensions.height}`);
    const size = formatBytes(info.bytes);
    if (size) extras.push(size);
    parts.push(`(${extras.join(", ")}) attached`);
  } else {
    const size = formatBytes(info.bytes);
    parts.push(size ? `(file, ${size})` : "(file)");
  }
  return parts.join(" ");
}

function collectResolved(text) {
  const resolved = [];
  const seen = new Set();
  for (const raw of text.match(WINDOWS_PATH_RE) || []) {
    const candidate = trimPathCandidate(raw);
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    const info = probePath(candidate);
    if (info) resolved.push(info);
  }
  return resolved;
}

async function handlePrompt(event) {
  const prompt = event?.prompt;
  if (!prompt || typeof prompt.text !== "string" || !prompt.text) return;

  const resolved = collectResolved(prompt.text);
  if (!resolved.length) return;

  let text = prompt.text;
  const lines = [];
  const attached = new Set(
    (Array.isArray(prompt.files) ? prompt.files : [])
      .map((file) => (file && typeof file.uri === "string" ? file.uri : null))
      .filter(Boolean),
  );

  for (const info of resolved) {
    lines.push(relayLine(info));
    if (info.media) {
      const uri = `file://${info.translated}`;
      if (!attached.has(uri)) {
        prompt.files ??= [];
        prompt.files.push({ uri });
        attached.add(uri);
      }
    } else {
      text = text.split(info.original).join(info.translated);
    }
  }

  prompt.text = `${text}\n${lines.join("\n")}`;
  relayedSessions.add(event?.sessionID || "default");
  log(`prompt relayed=${resolved.length} media=${resolved.filter((i) => i.media).length}`);
}

function handleContext(event) {
  const alreadyMentioned =
    typeof event?.system === "string" && event.system.includes("[path-relay]");
  if (!alreadyMentioned && !relayedSessions.has(event?.sessionID || "default")) return;
  const prefix = typeof event?.system === "string" && event.system ? `${event.system}\n` : "";
  event.system = `${prefix}${CONTEXT_INSTRUCTION}`;
}

/**
 * V2 plugin entry point. OpenCode calls setup once and the hooks stay registered.
 */
export async function setup(ctx) {
  log(`loaded dir=${ctx?.location?.directory || process.cwd()}`);

  await ctx.session.hook("prompt", async (event) => {
    try {
      await handlePrompt(event);
    } catch (error) {
      log(`prompt-hook-error ${error?.message || error}`);
    }
  });

  await ctx.session.hook("context", (event) => {
    try {
      handleContext(event);
    } catch (error) {
      log(`context-hook-error ${error?.message || error}`);
    }
  });
}

export default {
  id: "path-relay",
  setup,
};
