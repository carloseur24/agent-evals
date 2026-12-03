# html-ref

An OpenCode V2 local plugin that turns a pasted HTML snippet into the source
file and line that renders it.

It exists because a rendered line is usually absent from the source. Templates
call helpers (`picture('assets/images/brand-logo', 'img', 'brand logo')`), the
renderer adds an absolute host, and asset URLs carry cache-busting query
strings. `grep` for the pasted markup returns nothing, so the agent spends turns
guessing.

## What it does

Two surfaces, one matcher:

| Surface | When it runs | Output |
| --- | --- | --- |
| `html_ref` tool | The model calls it with an HTML snippet | Ranked `file:line` candidates with the matching source line |
| Prompt hook | Before a prompt is admitted, when it contains markup | The top references appended as an `[html-ref]` block |

The prompt hook is the speed-up: the model starts with the references already
attached and is told not to grep for the rendered markup.

## How the match works

The snippet is reduced to stable signals, then the project's markup files are
scanned and ranked:

- **classes** — non-utility tokens only; `col-6`, `m-0`, `text-left`, `row`,
  and other Bootstrap/utility classes are discarded because they repeat
  everywhere;
- **ids** — strongest single signal;
- **alt text**, `aria-label`, `title`, `placeholder`, and `data-*` values;
- **asset stems** — `.../brand-logo.webp?v=2` becomes `brand-logo`, which also
  matches the extensionless argument passed to a template helper;
- **routes** — the last segment of an internal link such as `en/home` → `home`;
- **visible text** — short text-only content.

Files are scored with inverse document frequency (a signal that appears in one
file outweighs one that appears in fifty), plus a large bonus for an exact
whitespace-insensitive hit and a smaller bonus when the file name contains the
asset stem. The result points at the line with the highest signal weight.

Scanned extensions are markup and template sources only (`php`, `phtml`, `html`,
`twig`, `blade`, `jsx`, `tsx`, `vue`, `svelte`, `astro`, `erb`, `hbs`,
`liquid`, …). Directories such as `node_modules`, `vendor`, `dist`, `build`,
`coverage`, `storage`, caches, and hidden directories are skipped, as are files
over 512 KB and symlinks.

## Install

The installer publishes every entry in `plugins/` as one link, so no per-plugin
step is needed:

```bash
bash scripts/install.sh
opencode reload
```

The plugin identifier is the directory name (`html-ref`); the entrypoint is
`index.js`, which default-exports `{ id, setup(ctx) }` and imports nothing from
the OpenCode packages.

## Tool

```json
{
  "html": "<strong class=\"brand-logo m-0\">…</strong>",
  "path": "optional/project/directory",
  "limit": 5
}
```

Example output:

```text
html_ref: 1 candidate(s) · scanned 412 files · 31ms
1. templates/header.php:3  score 6.62
   matched: class "brand-logo" · route "home" · asset "brand-logo" · alt "brand logo"
   > <strong class="brand-logo m-0"><a href="<?= $lang ?>/home"><?php picture('assets/images/brand-logo', 'png', 'brand logo'); ?></a></strong>
```

A snippet made only of utility classes has no distinctive signal and returns a
reason instead of a guess.

## Knobs

| Variable | Default | Meaning |
| --- | --- | --- |
| `HTML_REF_BUDGET_MS` | `2000` | Scan budget per query |
| `HTML_REF_MAX_FILES` | `20000` | Files visited per query |
| `HTML_REF_MAX_FILE_BYTES` | `524288` | File size ceiling |
| `HTML_REF_LIMIT` | `5` | Tool result count |
| `HTML_REF_PROMPT_LIMIT` | `3` | References injected into a prompt |
| `HTML_REF_DEBUG` | unset | `1` appends decisions to `/tmp/opencode/html-ref.log` |

## Tests

```bash
node --test plugins/html-ref/html-ref.test.mjs
```

The suite covers signal extraction and utility-class filtering, rendered-line to
template matching, ranking against decoys, exact static hits, dependency and
non-markup exclusion, prompt snippet extraction, output formatting, and
registration against a fake `ctx`.
