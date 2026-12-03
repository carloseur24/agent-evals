import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import plugin, {
  collectFiles,
  extractSignals,
  extractSnippets,
  findReferences,
  formatPromptReferences,
  formatReferences,
} from "./index.js";

const RENDERED = [
  '<strong class="brand-logo m-0"><a href="en/home"><picture>',
  '<source srcset="https://example.com/assets/images/brand-logo.avif?v=1" type="image/avif">',
  '<source srcset="https://example.com/assets/images/brand-logo.webp?v=2" type="image/webp">',
  '<img src="https://example.com/assets/images/brand-logo.webp?v=2" alt="brand logo" loading="lazy" decoding="async">',
  "</picture></a></strong>",
].join("");

function makeProject(files) {
  const root = mkdtempSync(join(tmpdir(), "html-ref-"));
  for (const [name, content] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, content);
  }
  return root;
}

const PROJECT = {
  "templates/header.php": [
    "<?php // site header",
    "?>",
    '<strong class="brand-logo m-0"><a href="<?= $lang ?>/home"><?php picture(\'assets/images/brand-logo\', \'png\', \'brand logo\'); ?></a></strong>',
  ].join("\n"),
  "templates/footer.php":
    '<div class="brand-footer"><img src="/assets/images/old-brand.png" alt="company logo here"></div>\n',
  "docs/theme.php": "// brand-logo is mentioned here once\n",
  "node_modules/pkg/snippet.html": `${RENDERED}\n`,
};

test("extractSignals keeps distinctive markup and drops utility classes", () => {
  const signals = extractSignals(RENDERED);
  const values = signals.map((signal) => `${signal.kind}:${signal.value}`);

  assert.ok(values.includes("class:brand-logo"));
  assert.ok(values.includes("alt:brand logo"));
  assert.ok(values.includes("asset:brand-logo"));
  assert.ok(values.includes("route:home"));
  assert.ok(!values.includes("class:m-0"));
  assert.ok(!values.includes("class:col-6"));
  assert.equal(values.filter((value) => value === "asset:brand-logo").length, 1);
});

test("generic bootstrap markup carries no signals", () => {
  assert.deepEqual(extractSignals('<div class="col-6 text-left m-0">Hello</div>').filter(
    (signal) => signal.kind === "class",
  ), []);
});

test("findReferences matches a rendered line against the template that renders it", () => {
  const root = makeProject(PROJECT);
  try {
    const result = findReferences(root, RENDERED);
    assert.ok(result.matches.length >= 1);
    assert.ok(result.matches[0].file.endsWith("templates/header.php"));
    assert.equal(result.matches[0].line, 3);
    assert.match(result.matches[0].excerpt, /brand-logo/);
    assert.ok(result.scanned > 0);
    assert.equal(result.truncated, false);

    const paths = result.matches.map((match) => match.file);
    assert.ok(!paths.some((file) => file.includes("node_modules")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("findReferences ranks the full match above a single-class mention", () => {
  const root = makeProject(PROJECT);
  try {
    const result = findReferences(root, RENDERED);
    assert.ok(result.matches[0].file.endsWith("templates/header.php"));
    const docs = result.matches.find((match) => match.file.endsWith("docs/theme.php"));
    assert.ok(!docs || docs.score < result.matches[0].score);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact static snippet gets the inline boost and its line number", () => {
  const root = makeProject({
    "pages/home.html": `<html>\n<body>\n<div class="promo-banner"><span>Open now</span></div>\n</body>\n</html>\n`,
  });
  try {
    const result = findReferences(root, '<div class="promo-banner"><span>Open now</span></div>');
    assert.ok(result.matches.length >= 1);
    assert.ok(result.matches[0].file.endsWith("pages/home.html"));
    assert.equal(result.matches[0].line, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a snippet with no distinctive signals returns a reason instead of noise", () => {
  const root = makeProject({ "templates/a.php": '<div class="row"><div class="col-6">x</div></div>\n' });
  try {
    const result = findReferences(root, '<div class="row"><div class="col-6">x</div></div>');
    assert.deepEqual(result.matches, []);
    assert.match(result.reason, /no distinctive HTML signals/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collectFiles skips dependencies, hidden, and non-markup files", () => {
  const root = makeProject({
    "src/view.php": "<?php\n",
    "src/styles.css": ".x { color: red }\n",
    "src/.hidden.php": "<?php\n",
    "vendor/lib/view.php": "<?php\n",
  });
  try {
    const files = collectFiles(root).map((file) => file.slice(root.length + 1));
    assert.deepEqual(files, ["src/view.php"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("extractSnippets pulls markup out of prose and ignores prose alone", () => {
  const prompt = [
    "The footer logo is low quality. Here is the markup:",
    '<div class="brand-footer">',
    '<img src="/assets/images/brand-footer.png" alt="brand footer">',
    "</div>",
    "",
    "Also the button is wrong.",
  ].join("\n");
  const snippets = extractSnippets(prompt);
  assert.equal(snippets.length, 1);
  assert.match(snippets[0], /brand-footer/);
  assert.deepEqual(extractSnippets("No markup here, just a sentence."), []);
  assert.deepEqual(extractSnippets('<div class="col-6"></div>'), []);
});

test("formatPromptReferences states the file and the do-not-grep rule", () => {
  const text = formatPromptReferences([
    { reference: "templates/header.php:3", matched: ['class "brand-logo"', 'asset "brand-logo"'] },
  ]);
  assert.match(text, /templates\/header\.php:3/);
  assert.match(text, /do not grep/i);
  assert.match(text, /pre-resolved/);
});

test("formatReferences reports scanned files and the reference path", () => {
  const root = makeProject(PROJECT);
  try {
    const result = findReferences(root, RENDERED);
    const text = formatReferences(result);
    assert.match(text, /^html_ref: \d+ candidate/);
    assert.match(text, /templates\/header\.php:3/);
    assert.match(text, /scanned \d+ files/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("setup registers html_ref and injects references into the prompt", async () => {
  const root = makeProject(PROJECT);
  try {
    const hooks = {};
    const tools = [];
    const ctx = {
      location: { directory: root },
      session: { hook: (name, handler) => { hooks[name] = handler; } },
      tool: {
        transform: async (register) => {
          await register({ add: (tool) => tools.push(tool), namespace: () => {} });
        },
      },
    };

    await plugin.setup(ctx);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].name, "html_ref");

    const event = { prompt: { text: `Please replace this markup:\n${RENDERED}\nThanks.` } };
    await hooks.prompt(event);
    assert.match(event.prompt.text, /\[html-ref\]/);
    assert.match(event.prompt.text, /templates\/header\.php:3/);

    const result = await tools[0].execute({ html: RENDERED });
    assert.match(result.content, /templates\/header\.php:3/);
    assert.equal(result.metadata.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
