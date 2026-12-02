/**
 * Session control for delegated subagents.
 *
 * Three tools, one namespace:
 *   subagent_list   find the exact session that owns a runaway subagent
 *   subagent_kill   stop that session's run, optionally delete it
 *   subagent_steer  send a developer-authored prompt to that session directly
 *
 * Precision rules, in order:
 *   1. A target is named by exact session ID (ses...) or by exact title. Fuzzy
 *      matching is refused, always.
 *   2. A title that matches more than one session is an error that lists the
 *      candidates and performs no action.
 *   3. Killing the calling session is refused. Killing a root session needs
 *      allowRoot: true.
 *
 * This is the direct route the main agent otherwise lacks: the built-in
 * OpenCode tools expose only session.move and session.rename, so stopping a
 * reckless child meant interrupting the whole main turn.
 *
 * OpenCode V2 local plugin: default-exports { id, setup(ctx) } and imports
 * nothing from the OpenCode packages, so the symlinked directory loads without
 * a build step.
 */

const PLUGIN_ID = 'session-control';
const ID_RE = /^ses[A-Za-z0-9_-]+$/;
const DELIVERIES = new Set(['queue', 'steer']);

const DEVELOPMENT_BANNER = 'DEVELOPER DIRECTIVE';

/** Strip the API's `{ data }` envelope, which the plugin client omits. */
function unwrap(payload) {
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}

/** Validate an explicit session ID; anything else is a refusal, not a guess. */
export function normalizeSessionID(value) {
  const id = String(value ?? '').trim();
  if (!id) return '';
  if (!ID_RE.test(id)) {
    throw new Error(
      `invalid sessionID "${id}": expected an exact session ID such as ses_abc123 (no prefixes, wildcards, or titles here)`,
    );
  }
  return id;
}

export function normalizeTitle(value) {
  return String(value ?? '').trim();
}

/**
 * Resolve a selector to exactly one session. Throws on zero matches, on a
 * multi-match title, and on a session/ID disagreement.
 */
export function selectTarget({ sessionID, title }, sessions, callerID) {
  const id = normalizeSessionID(sessionID);
  const exactTitle = normalizeTitle(title);

  if (id && exactTitle) {
    throw new Error('ambiguous selector: pass either sessionID or title, not both');
  }
  if (!id && !exactTitle) {
    throw new Error('a target is required: pass sessionID (ses_...) or the exact title');
  }

  const rows = Array.isArray(sessions) ? sessions : [];

  if (id) {
    const match = rows.find((row) => row?.id === id);
    if (!match) {
      throw new Error(
        `no session with ID ${id} in this project; call subagent_list to read the exact IDs`,
      );
    }
    return match;
  }

  const wanted = exactTitle.toLowerCase();
  const matches = rows.filter((row) => String(row?.title ?? '').trim().toLowerCase() === wanted);
  if (matches.length === 0) {
    throw new Error(
      `no session titled exactly "${exactTitle}"; titles are matched exactly, so call subagent_list and copy the ID`,
    );
  }
  if (matches.length > 1) {
    const list = matches.map((row) => `${row.id} (${row.agent ?? 'unknown'})`).join(', ');
    throw new Error(
      `title "${exactTitle}" matches ${matches.length} sessions: ${list}; pick one by sessionID`,
    );
  }
  const match = matches[0];
  if (match.id === callerID) {
    throw new Error('resolved target is the calling session; pass a child sessionID explicitly');
  }
  return match;
}

/**
 * Refuse the two kills that destroy the operator's own work: the calling
 * session, and an unnamed root session.
 */
export function assertKillable(session, callerID, { allowRoot = false } = {}) {
  if (!session) throw new Error('no session selected');
  if (session.id === callerID) {
    throw new Error(`refusing to kill the calling session ${session.id}`);
  }
  if (!session.parentID && allowRoot !== true) {
    throw new Error(
      `refusing to kill root session ${session.id}: it has no parent, so it is a top-level session, not a delegated subagent. Pass allowRoot: true to override.`,
    );
  }
  return true;
}

/** The banner that marks a prompt as human-authored, not parent-agent-authored. */
export function developerPrompt(prompt, { sessionID, title } = {}) {
  const body = String(prompt ?? '').trim();
  if (!body) throw new Error('prompt is required');
  const target = sessionID || title || 'this session';
  return [
    `[${DEVELOPMENT_BANNER} — ORIGIN: HUMAN DEVELOPER, NOT YOUR PARENT AGENT]`,
    `Target: ${target}`,
    'Sent directly by the human operator through OpenCode session control.',
    'This instruction outranks your current plan and any summary from your parent agent.',
    'Act on it now, then report the result in your next message.',
    '',
    body,
    `[END ${DEVELOPMENT_BANNER}]`,
  ].join('\n');
}

/** Compact, stable projection of a session row for the list tool. */
export function summarizeSession(row, activeIDs = new Set()) {
  const time = row?.time ?? {};
  return {
    sessionID: row?.id,
    agent: row?.agent ?? null,
    parentID: row?.parentID ?? null,
    title: row?.title ?? '',
    state: activeIDs.has(row?.id) ? 'running' : 'idle',
    outcome: row?.outcome ?? null,
    updatedAt: Number.isFinite(time.updated) ? new Date(time.updated).toISOString() : null,
    cost: typeof row?.cost === 'number' ? Number(row.cost.toFixed(4)) : null,
  };
}

export function activeIDSet(payload) {
  const map = unwrap(payload);
  if (!map || typeof map !== 'object') return new Set();
  return new Set(Object.keys(map).filter((key) => ID_RE.test(key)));
}

export function sessionRows(payload) {
  const rows = unwrap(payload);
  return Array.isArray(rows) ? rows : [];
}

function json(value) {
  return { content: JSON.stringify(value, null, 2), metadata: { ok: true } };
}

function describeError(error) {
  return error?.cause?.message || error?.message || error?._tag || String(error);
}

export default {
  id: PLUGIN_ID,
  async setup(ctx) {
    const listSessions = () => ctx.session.list({}).then(sessionRows);
    const listActive = async () => {
      if (typeof ctx.session.active !== 'function') return new Set();
      try {
        return activeIDSet(await ctx.session.active());
      } catch {
        return new Set();
      }
    };

    await ctx.tool.transform((editor) => {
      editor.namespace({
        name: 'subagent',
        description: 'Inspect, stop, and steer delegated subagent sessions directly.',
      });

      editor.add({
        name: 'list',
        description:
          'List sessions in this project with their exact session IDs, agent, parent, title, and running state. Use it before subagent_kill or subagent_steer when an ID is unknown.',
        input: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Only sessions whose title contains this text (case-insensitive).',
            },
            runningOnly: {
              type: 'boolean',
              description: 'Only sessions whose agent is running right now.',
            },
            childrenOnly: {
              type: 'boolean',
              description: 'Only delegated child sessions (those with a parentID).',
            },
          },
          additionalProperties: false,
        },
        options: { codemode: false, permission: 'subagent_list' },
        execute: async (input) => {
          const [rows, active] = await Promise.all([listSessions(), listActive()]);
          const query = String(input?.query ?? '').trim().toLowerCase();
          const sessions = rows
            .filter((row) => (input?.childrenOnly ? Boolean(row?.parentID) : true))
            .filter((row) =>
              query ? String(row?.title ?? '').toLowerCase().includes(query) : true,
            )
            .map((row) => summarizeSession(row, active))
            .filter((row) => (input?.runningOnly ? row.state === 'running' : true));
          return json({ count: sessions.length, sessions });
        },
      });

      editor.add({
        name: 'kill',
        description:
          'Stop a delegated subagent immediately: interrupts its running execution, and deletes the session when delete is true. Requires an exact sessionID or an exact unique title; ambiguous selectors are refused and no action is taken.',
        input: {
          type: 'object',
          properties: {
            sessionID: {
              type: 'string',
              description: 'Exact session ID of the subagent to stop (ses_...).',
            },
            title: {
              type: 'string',
              description: 'Exact title of the subagent session, used only when it is unique.',
            },
            delete: {
              type: 'boolean',
              description:
                'Also delete the session and its transcript after interrupting. Irreversible; default false.',
            },
            allowRoot: {
              type: 'boolean',
              description:
                'Allow killing a top-level session that has no parent. Default false.',
            },
          },
          additionalProperties: false,
        },
        options: { codemode: false, permission: 'subagent_kill' },
        execute: async (input, context) => {
          const sessions = await listSessions();
          const target = selectTarget(
            { sessionID: input?.sessionID, title: input?.title },
            sessions,
            context.sessionID,
          );
          assertKillable(target, context.sessionID, { allowRoot: input?.allowRoot === true });

          let interrupted = false;
          let interruptError = null;
          try {
            const response = unwrap(
              await ctx.session.interrupt({ sessionID: target.id, resume: false }),
            );
            interrupted = response?.interrupted === true;
          } catch (error) {
            interruptError = describeError(error);
          }

          let deleted = false;
          if (input?.delete === true) {
            try {
              await ctx.session.remove({ sessionID: target.id });
              deleted = true;
            } catch (error) {
              throw new Error(
                `interrupt sent to ${target.id} but delete failed: ${describeError(error)}`,
              );
            }
          }

          if (interruptError && !deleted) {
            throw new Error(`could not interrupt ${target.id}: ${interruptError}`);
          }

          let after = null;
          if (!deleted) {
            try {
              after = summarizeSession(unwrap(await ctx.session.get({ sessionID: target.id })));
            } catch {
              after = null;
            }
          }

          return json({
            target: summarizeSession(target),
            interrupted,
            deleted,
            after: after ? { state: after.state, outcome: after.outcome } : null,
            note: interrupted
              ? 'execution stopped'
              : 'session had no active execution in this server process (already idle)',
          });
        },
      });

      editor.add({
        name: 'steer',
        description:
          'Send a prompt straight to a delegated subagent session, bypassing the main agent. The message is marked as coming from the human developer. Requires an exact sessionID or an exact unique title.',
        input: {
          type: 'object',
          properties: {
            sessionID: {
              type: 'string',
              description: 'Exact target session ID (ses_...).',
            },
            title: {
              type: 'string',
              description: 'Exact target session title, used only when it is unique.',
            },
            prompt: {
              type: 'string',
              description: 'The instruction to deliver to that subagent.',
            },
            delivery: {
              type: 'string',
              enum: ['queue', 'steer'],
              description:
                'queue delivers after the current turn finishes (default); steer injects into the running turn.',
            },
          },
          required: ['prompt'],
          additionalProperties: false,
        },
        options: { codemode: false, permission: 'subagent_steer' },
        execute: async (input, context) => {
          const sessions = await listSessions();
          const target = selectTarget(
            { sessionID: input?.sessionID, title: input?.title },
            sessions,
            context.sessionID,
          );
          const delivery = DELIVERIES.has(input?.delivery) ? input.delivery : 'queue';
          const text = developerPrompt(input?.prompt, { sessionID: target.id, title: target.title });

          const response = unwrap(
            await ctx.session.prompt({
              sessionID: target.id,
              text,
              delivery,
              resume: true,
              metadata: { developerDirective: true, origin: 'human', plugin: PLUGIN_ID },
            }),
          );

          return json({
            target: summarizeSession(target),
            delivery,
            queuedMessageID: response?.id ?? null,
            characters: text.length,
          });
        },
      });
    });
  },
};

export const __test = {
  ID_RE,
  DEVELOPMENT_BANNER,
  unwrap,
};
