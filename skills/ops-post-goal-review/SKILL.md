---
name: ops-post-goal-review
description: >
  Audit a finished goal and improve the harness for next time. Use after a
  substantial task completes — especially one that used a skill, changed files,
  or produced media/code — when the question is "did we use the right skill, is
  this skill still the best way, and can we make it faster next time". Triggers
  on "post-goal review", "review the flow", "harness improvement", "skill gap",
  "what should we have used", "make this faster next time", and on the
  [harness:post-goal-review] hand-off from the post-goal-review plugin. Not for
  reviewing code changes (use review-correctness) or plans (use plan-executor).
---

# Post-goal review

A finished goal is evidence. This skill turns that evidence into a better
harness: the same class of task should be cheaper, more deterministic, or
higher quality the next time it appears.

The review is **one pass** and produces **one applied improvement**. It never
redoes the task and never edits the delivered artifacts.

## Inputs

The caller passes a digest. Fill gaps only with cheap reads; do not reconstruct
the whole session.

```text
goal          the user's constraint, in one sentence
flow          commands/tools that mattered, in order
skills        skills loaded, and skills that should have been loaded
artifacts     files or media produced
evidence      measurements, gates, checksums, screenshots
unresolved    anything that needed a retry, guess or manual fix
cwd           project directory
```

## 1. Skill-fit verdict

Pick exactly one:

| Verdict | Meaning | Action |
|---|---|---|
| `used-right` | The loaded skill owned the task and was followed | Update only if a step was measurably improvable |
| `used-wrong` | A skill was loaded, but a better one exists | Point the routing at the better skill; fix the description/triggers |
| `missing` | No skill owns this class of task | Create the skill |
| `stale` | The skill exists, but what worked is better | Update the steps with the measured method |
| `no-op` | The flow was already optimal and the skill is current | Stop; report `no-op` |

Find candidates before deciding:

```bash
grep -il "<keyword>" ~/.agents/skills/*/SKILL.md
ls <project>/.opencode/skills 2>/dev/null
```

Project-local skills live in `<project>/.opencode/skills/<name>/SKILL.md`; they
win for project-only workflows. Global skills live in
`~/.agents/skills/<category>-<name>/SKILL.md`.

## 2. Apply the improvement

Choose the smallest change that removes the most future work.

### Update an existing skill

Edit only the sections the evidence touches:

- the exact command that worked (flags, order, values),
- measured numbers and the threshold that justified them,
- pitfalls and the symptom that reveals each one,
- the verification step that proves success.

Keep the frontmatter `name` equal to the directory name. Keep the description
trigger-rich; do not rewrite it for style.

### Create a missing skill

```text
~/.agents/skills/<category>-<name>/
  SKILL.md          required
  scripts/<tool>    optional, only if deterministic
```

Categories come from `~/.agents/scripts/skill-names.json`: `backend-`, `deploy-`,
`docs-`, `frontend-`, `git-`, `legacy-`, `media-`, `ops-`, `plan-`, `research-`,
`review-`, `sonder-`, `test-`. Pick the prefix by what the skill owns, not by the
tool it mentions.

Frontmatter:

```markdown
---
name: media-example
description: >
  What it does in one line. Use when ... . Trigger on "..." and "...".
---
```

Rules for the body:

- Start with the goal and the success condition.
- Give the **actual command** with placeholders in `UPPER_CASE`.
- Record the measured decision point (for example: target bitrate = bytes × 8 ÷
  duration − audio), not a vibe.
- Add a **Verify** section with the exact check and the expected result.
- Add **Gotchas** with symptom → fix pairs.
- Under 250 lines. No secrets, no machine-specific absolute paths, no licensed
  media.

### Add a helper script

Only when the step is deterministic and repeated. It belongs inside the owning
skill's `scripts/` folder, takes `--help`, and exits non-zero on a failed check.
Run it once after writing it.

### Propose, do not apply

Do not edit project source, config defaults, or delivered media in a review.
Write a one-paragraph proposal with `file:line` evidence and the expected gain.

## 3. Verify

```bash
cd ~/.agents && node scripts/lint-skill-names.mjs
```

If lint reports a skill **unrelated to this review**, record it under `next:` and
validate your own skill directly (do not rename someone else's skill in a
review):

```bash
dir=~/.agents/skills/<category>-<name>
test "$(basename "$dir")" = "$(sed -n 's/^name:[[:space:]]*//p' "$dir/SKILL.md" | head -1)"
```

Then:

- run every command you changed in `--help` or dry-run form,
- if a helper script was added, run it on the smallest real input,
- confirm `git status` shows only skill/harness files,
- confirm the delivered artifacts are untouched.

If lint fails, fix the name or frontmatter before reporting. A skill that fails
lint is not an improvement.

## 4. Report

```text
verdict:  used-right | used-wrong | missing | stale | no-op
skill:    <name> (path)
action:   created | updated | no-op | proposed
changed:  <files>
verified: <command> -> <result>
next:     <one concrete future improvement, or "none">
```

Keep the report under 12 lines. The caller applies it to the session; do not
repeat the whole audit.

## Why this exists

The expensive failure is not a wrong command. It is solving the same class of
problem twice because the first solution was never written down where the next
agent looks. A review that ends with a verified skill edit is worth more than a
review that ends with advice.
