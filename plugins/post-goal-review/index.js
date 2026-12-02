import { appendFileSync, closeSync, mkdirSync, openSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Post-goal review harness.
 *
 * A finished goal leaves evidence about how it was solved. This plugin makes the
 * harness learn from it: once per substantial turn, when the session goes idle,
 * it queues one prompt that asks the agent to run the `ops-post-goal-review`
 * skill and the `goal-reviewer` subagent. The reviewer upgrades or creates the
 * skill that should own that class of task, then verifies the change.
 *
 * A "substantial" turn is at least POST_GOAL_MIN_TOOLS tool calls (default 8)
 * and either a file-changing call or a skill load. That keeps greetings,
 * questions and fast edits out of the loop.
 *
 * Modes: POST_GOAL_REVIEW=on (default), log, off.
 * The plugin fires at most once per user turn, never in child sessions, and the
 * queue metadata prevents the review turn from triggering another review.
 */

const PLUGIN_ID = "post-goal-review";
const MARKER = "[harness:post-goal-review]";
const MUTATING_TOOLS = new Set(["edit", "write", "apply_patch", "patch"]);
const MUTATING_SHELL =
  /\b(?:sed\s+-i|perl\s+-[a-z]*i|tee\b|truncate\b|rm\b|mv\b|cp\b|touch\b|mkdir\b|chmod\b|ln\b|git\s+apply)\b|(?:^|\s|\d)>{1,2}\s*\S/;
const STATE_ROOT = process.env.AGENT_EVALS_STATE || join(homedir(), ".local", "state", "agent-evals");
const LOG_PATH = join(STATE_ROOT, "post-goal-review.log");

function log(line) {
  try {
    mkdirSync(STATE_ROOT, { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    // Logging must never break a session.
  }
}

const STATE_PREFIX = "postGoal/state/";

// Storage reads/writes are not compare-and-set, so two plugin instances can
// both see "reviewed false" and both queue. An exclusive file create is atomic
// across processes on the same machine and gives exactly one winner.
function claimTurn(sessionID, turn) {
  try {
    const dir = join(STATE_ROOT, "claims");
    mkdirSync(dir, { recursive: true });
    const fd = openSync(join(dir, `${sessionID}-${turn}.lock`), "wx");
    closeSync(fd);
    return true;
  } catch {
    return false;
  }
}

export function serializeState(state) {
  return {
    goal: state.goal,
    turn: state.turn ?? 0,
    tools: state.tools,
    mutations: state.mutations,
    skills: [...(state.skills || [])],
    reviewed: state.reviewed,
    suppress: state.suppress,
    child: state.child,
  };
}

export function hydrateState(raw) {
  if (!raw || typeof raw !== "object") return null;
  const state = createState(raw.goal || "");
  return {
    ...state,
    ...raw,
    skills: new Set(Array.isArray(raw.skills) ? raw.skills : []),
  };
}

// OpenCode loads a plugin once per process/instance. Turn state must live in
// the shared storage, or the prompt hook writes to one map and the idle handler
// reads another (observed: zero reviews with three instances loaded).
async function readState(ctx, sessionID) {
  try {
    return hydrateState(await ctx.storage.get(STATE_PREFIX + sessionID));
  } catch {
    return null;
  }
}

async function writeState(ctx, sessionID, state) {
  try {
    await ctx.storage.set(STATE_PREFIX + sessionID, serializeState(state));
  } catch {
    // A storage failure must not break the turn; the next tool call retries.
  }
}

function mode() {
  return (process.env.POST_GOAL_REVIEW || "on").toLowerCase();
}

function minTools() {
  const parsed = Number.parseInt(process.env.POST_GOAL_MIN_TOOLS || "8", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 8;
}

export function createState(goal = "") {
  return {
    goal: String(goal || "").slice(0, 1200),
    turn: 0,
    tools: 0,
    mutations: 0,
    skills: new Set(),
    reviewed: false,
    suppress: false,
    child: false,
  };
}

export function commandOf(event = {}) {
  if (event.tool !== "shell" && event.tool !== "bash") return "";
  const command = event.input?.command;
  if (typeof command === "string") return command;
  if (Array.isArray(command)) return command.join(" ");
  return "";
}

export function shouldReview(state, min = 8) {
  if (!state || state.child || state.reviewed || state.suppress) return false;
  if (!state.goal || !state.goal.trim()) return false;
  if (state.tools < min) return false;
  return state.mutations > 0 || state.skills.size > 0;
}

export function reviewPrompt(state) {
  const skills = state?.skills?.size
    ? [...state.skills].join(", ")
    : "none";
  const goal = String(state?.goal || "").replace(/\s+/g, " ").trim();
  return `${MARKER}
A goal just completed in this session. Run the post-goal harness review now.

Digest:
- user goal: ${goal}
- tool calls: ${state?.tools ?? 0}
- file-changing calls: ${state?.mutations ?? 0}
- skills loaded: ${skills}

Do this, in order:
1. Load the \`ops-post-goal-review\` skill.
2. Call the \`goal-reviewer\` subagent with this digest plus the cwd, the commands that mattered, the artifacts produced and the verification evidence.
3. Apply the smallest improvement it returns (create or update a skill, or add its helper script) and run its verification.
4. Report: skill-fit verdict, action taken with paths, verification result, and proposals not applied.

Do not redo the goal and do not touch the delivered artifacts. One review only.`;
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    log(`loaded mode=${mode()} minTools=${minTools()} dir=${ctx.location?.directory || "?"}`);

    await ctx.session.hook("prompt", async (event) => {
      const sessionID = event.sessionID || "default";
      const metadata = event.metadata || {};
      const previous = await readState(ctx, sessionID);

      // The review turn itself: never queue a second review.
      if (metadata.postGoalReview === true) {
        if (previous) {
          previous.suppress = true;
          previous.reviewed = true;
          await writeState(ctx, sessionID, previous);
        }
        return;
      }

      const text =
        typeof event?.prompt?.text === "string" ? event.prompt.text : "";
      let child = false;
      try {
        const session = await ctx.session.get({ sessionID });
        child = Boolean(session?.parentID);
      } catch {
        // An unknown session is treated as a root session.
      }
      const state = createState(text);
      state.turn = Number(previous?.turn || 0) + 1;
      state.child = child;
      await writeState(ctx, sessionID, state);
      log(`turn session=${sessionID} turn=${state.turn} child=${child} chars=${text.length}`);
    });

    await ctx.tool.hook("execute.before", async (event) => {
      const sessionID = event.sessionID || "default";
      const state = await readState(ctx, sessionID);
      if (!state) return;
      state.tools += 1;
      if (MUTATING_TOOLS.has(event.tool)) state.mutations += 1;
      const command = commandOf(event);
      if (command && MUTATING_SHELL.test(command)) state.mutations += 1;
      if (event.tool === "skill") {
        const id = event.input?.id || event.input?.skill || event.input?.name;
        if (id) state.skills.add(String(id));
      }
      await writeState(ctx, sessionID, state);
    });

    const controller = new AbortController();
    if (typeof ctx.event?.subscribe !== "function") return undefined;

    log(`subscribed dir=${ctx.location?.directory || "?"}`);
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.idle"],
          signal: controller.signal,
        })) {
          if (event?.type !== "session.idle") continue;
          const sessionID = event?.data?.sessionID || event?.sessionID;
          if (!sessionID) continue;
          const state = await readState(ctx, sessionID);
          if (!state) {
            log(`idle_skip session=${sessionID} reason=no-state`);
            continue;
          }

          // The review turn went idle: clear the marker and stay quiet.
          if (state.suppress) {
            state.suppress = false;
            await writeState(ctx, sessionID, state);
            log(`idle_suppressed session=${sessionID}`);
            continue;
          }
          if (!shouldReview(state, minTools())) {
            log(
              `idle_skip session=${sessionID} reason=gate tools=${state.tools} mutations=${state.mutations} child=${state.child} reviewed=${state.reviewed} skills=${[...state.skills].join("|") || "none"}`,
            );
            continue;
          }

          state.reviewed = true;
          await writeState(ctx, sessionID, state);
          if (mode() === "off") continue;
          if (mode() === "log") {
            log(
              `would_review session=${sessionID} turn=${state.turn} tools=${state.tools} mutations=${state.mutations} skills=${[...state.skills].join("|") || "none"}`,
            );
            continue;
          }

          // Other plugin instances share storage and the filesystem; only one
          // may queue this turn.
          if (!claimTurn(sessionID, state.turn)) {
            log(`claim_skip session=${sessionID} turn=${state.turn}`);
            continue;
          }

          try {
            await ctx.session.prompt({
              sessionID,
              delivery: "queue",
              metadata: { postGoalReview: true },
              text: reviewPrompt(state),
            });
            log(
              `queued session=${sessionID} turn=${state.turn} tools=${state.tools} mutations=${state.mutations} skills=${[...state.skills].join("|") || "none"}`,
            );
          } catch (error) {
            // Allow a later idle to retry once the queue accepts prompts.
            state.reviewed = false;
            await writeState(ctx, sessionID, state);
            log(`queue_failed session=${sessionID} error=${error?.message || error}`);
          }
        }
      } catch {
        // Plugin unloaded: the abort ends the event stream.
      }
    })();

    return () => controller.abort();
  },
};

export const __test = {
  MARKER,
  MUTATING_SHELL,
  commandOf,
  createState,
  minTools,
  reviewPrompt,
  shouldReview,
};
