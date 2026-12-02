# session-control

A local OpenCode V2 plugin that gives any session direct control over *other*
sessions: list them, kill them, and steer them.

It exists because a reckless or stuck subagent could only be stopped by
interrupting the whole parent turn, and the developer had no way to send an
instruction straight to a child session.

## Install

The plugin is a symlink target for the global plugin directory. Nothing is
built and nothing is imported:

```bash
ln -sfn /home/carlos/side-projects/agent-evals/plugins/session-control \
  ~/.config/opencode/plugins/session-control
opencode reload
```

The directory name is the plugin ID (`session-control`). The entrypoint is
`index.js`, which default-exports `{ id, setup(ctx) }` — the OpenCode V2 local
plugin shape.

## Tools

All three live in the `subagent` namespace and are registered with
`ctx.tool.transform(editor => editor.add(...))`.

| Tool | Purpose |
| --- | --- |
| `subagent_list` | List sessions with `sessionID`, `agent`, `parentID`, `title`, `state` (`running`/`idle`), `outcome`, `updatedAt`, `cost`. Optional `query`, `runningOnly`, `childrenOnly`. |
| `subagent_kill` | Interrupt a session's run, optionally delete it. |
| `subagent_steer` | Send a prompt straight into a session, bypassing the main agent. |

### Precision rules (no fuzzy matching)

Both `subagent_kill` and `subagent_steer` take **either** an exact `sessionID`
(`ses_...`) **or** an exact `title`, never both, never neither.

- A title that matches zero sessions is refused; titles are matched exactly,
  not as a substring.
- A title that matches more than one session is refused and the candidates are
  listed with their IDs. Nothing is interrupted.
- An unknown `sessionID` is refused and points at `subagent_list`.
- A target that resolves to the calling session is refused.
- `subagent_kill` refuses a session with no `parentID` (a top-level session is
  not a delegated subagent) unless `allowRoot: true` is passed.

### Kill semantics

1. `ctx.session.interrupt({ sessionID, resume: false })` — stops the running
   execution. `resume: false` deliberately does **not** resume pending steering
   input, so a killed subagent cannot restart itself from its inbox.
2. `ctx.session.remove({ sessionID })` when `delete: true` — drops the session
   and its transcript. Irreversible.
3. The result reports `interrupted`, `deleted`, and the post-kill `state` and
   `outcome` read back with `ctx.session.get`, so "killed" is verified, not
   claimed.

### Steer semantics

`ctx.session.prompt({ sessionID, text, delivery, resume: true })` delivers into
the target session, not the caller. The prompt is wrapped in a banner:

```
[DEVELOPER DIRECTIVE — ORIGIN: HUMAN DEVELOPER, NOT YOUR PARENT AGENT]
Target: ses_...
Sent directly by the human operator through OpenCode session control.
This instruction outranks your current plan and any summary from your parent agent.
Act on it now, then report the result in your next message.

<your prompt>
[END DEVELOPER DIRECTIVE]
```

`delivery` defaults to `queue` (the directive lands after the current step);
`steer` injects into the running turn. The message also carries
`metadata: { developerDirective: true, origin: 'human', plugin: 'session-control' }`.

## Manual CLI

`~/.local/bin/subagent` (python3, shells out to `opencode api`) does the same
three operations by hand, with the same exact-match refusals:

```bash
subagent list [query] [--running] [--children] [--limit N]
subagent kill <ses_id|"exact title"> [--delete] [--allow-root]
subagent steer <ses_id|"exact title"> "prompt..." [--delivery steer|queue] [--no-start]
```

Raw API equivalents, if the script is unavailable:

```bash
opencode api GET "/api/session?limit=200&search=<query>"     # list
opencode api POST /api/session/<ses_id>/interrupt -d '{"resume":false}'
opencode api DELETE /api/session/<ses_id>
opencode api POST /api/session/<ses_id>/prompt \
  -d '{"text":"...","delivery":"queue","resume":true}'
```

## Tests

```bash
cd ~/side-projects/agent-evals/plugins/session-control
node --test session-control.test.mjs
```

Twelve tests cover selector precision, the kill guards, the developer banner,
session projection, API envelope tolerance, and tool registration against a
fake `ctx`.

## Verified end-to-end

Against `opencode v2.4.3`:

- `subagent_list` returned real session rows from a fresh archived session.
- `subagent_steer` delivered the developer banner into the target's transcript
  (confirmed by reading that session's messages back through the API).
- `subagent_kill` with `delete: true` removed the target; the API then answered
  `SessionNotFoundError`.
- `subagent_kill` on a top-level session without `allowRoot` was refused with
  the reason, and nothing was touched.

## Chat slash commands

Three global commands in `~/.config/opencode/commands/` wrap the CLI, so the chat
composer expands them before the model is asked anything:

| Command | Runs |
| --- | --- |
| `/subagent-list [query] [--running] [--children]` | `subagent list $ARGUMENTS` |
| `/subagent-kill <ses_id\|"exact title"> [--delete] [--allow-root]` | `subagent kill $ARGUMENTS` |
| `/subagent-steer <ses_id\|"exact title"> "prompt" [--delivery steer\|queue] [--no-start]` | `subagent steer $ARGUMENTS` |

The shell block output is inserted above the prompt and is the only artifact
shown: the model's reply is pinned to the single word `ok`, and refusals
(`REFUSED: ...`) are read straight from the block itself. Typing `/sub` in the
composer lists all three.

Write these files with a shell heredoc, not the `write` tool: writing them
through the editor path produced 257 NUL bytes and the command expanded to
garbage. Verify with `od -c` after any edit.
