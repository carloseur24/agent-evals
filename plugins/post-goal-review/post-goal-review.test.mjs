import assert from 'node:assert/strict';
import test from 'node:test';

import plugin, {
  __test,
  commandOf,
  createState,
  hydrateState,
  reviewPrompt,
  serializeState,
  shouldReview,
} from './index.js';

function state(overrides = {}) {
  return Object.assign(createState('optimize a video to 50 MB'), overrides);
}

test('the plugin exposes a setup entry point', () => {
  assert.equal(plugin.id, 'post-goal-review');
  assert.equal(typeof plugin.setup, 'function');
});

test('a substantial turn with a file change is reviewed', () => {
  const value = state({ tools: 8, mutations: 1 });
  assert.equal(shouldReview(value, 8), true);
  value.tools = 7;
  assert.equal(shouldReview(value, 8), false);
});

test('a substantial turn that loaded a skill is reviewed even without edits', () => {
  const value = state({ tools: 9, mutations: 0 });
  value.skills.add('media-ffmpeg');
  assert.equal(shouldReview(value, 8), true);
});

test('research-only turns without a skill are not reviewed', () => {
  const value = state({ tools: 20, mutations: 0 });
  assert.equal(shouldReview(value, 8), false);
});

test('child, suppressed and already-reviewed sessions never fire', () => {
  assert.equal(shouldReview(state({ tools: 20, mutations: 2, child: true }), 8), false);
  assert.equal(shouldReview(state({ tools: 20, mutations: 2, suppress: true }), 8), false);
  assert.equal(shouldReview(state({ tools: 20, mutations: 2, reviewed: true }), 8), false);
});

test('an empty goal cannot trigger a review', () => {
  assert.equal(shouldReview(state({ tools: 20, mutations: 2, goal: '  ' }), 8), false);
});

test('commandOf reads string and argv shell inputs only', () => {
  assert.equal(commandOf({ tool: 'shell', input: { command: 'ffmpeg -i a b' } }), 'ffmpeg -i a b');
  assert.equal(commandOf({ tool: 'bash', input: { command: ['ls', '-l'] } }), 'ls -l');
  assert.equal(commandOf({ tool: 'read', input: { command: 'x' } }), '');
  assert.equal(commandOf({ tool: 'shell', input: {} }), '');
});

test('mutating shell commands are detected and read-only shell is not', () => {
  assert.equal(__test.MUTATING_SHELL.test('cp a.mp4 b.mp4'), true);
  assert.equal(__test.MUTATING_SHELL.test('ffmpeg -i a.mp4 out.mp4'), false);
  assert.equal(__test.MUTATING_SHELL.test('ffmpeg -i a.mp4 out.mp4 2> log'), true);
});

test('the queued prompt carries the marker, skill and subagent names', () => {
  const value = state({ tools: 12, mutations: 3 });
  value.skills.add('media-ffmpeg');
  const text = reviewPrompt(value);
  assert.match(text, /^\[harness:post-goal-review\]/);
  assert.match(text, /ops-post-goal-review/);
  assert.match(text, /goal-reviewer/);
  assert.match(text, /skills loaded: media-ffmpeg/);
  assert.match(text, /tool calls: 12/);
  assert.match(text, /One review only/);
});

test('the prompt says none when no skill was loaded', () => {
  assert.match(reviewPrompt(state({ tools: 9, mutations: 1 })), /skills loaded: none/);
});

test('state round-trips through storage as JSON without losing the set', () => {
  const value = state({ tools: 12, mutations: 3, turn: 4 });
  value.skills.add('media-ffmpeg');
  const raw = JSON.parse(JSON.stringify(serializeState(value)));
  const back = hydrateState(raw);
  assert.equal(back.turn, 4);
  assert.equal(back.tools, 12);
  assert.equal(back.mutations, 3);
  assert.ok(back.skills instanceof Set);
  assert.deepEqual([...back.skills], ['media-ffmpeg']);
  assert.equal(back.reviewed, false);
});

test('missing storage state hydrates to null', () => {
  assert.equal(hydrateState(undefined), null);
  assert.equal(hydrateState(null), null);
  assert.equal(hydrateState('nope'), null);
});

function eventQueue() {
  const items = [];
  let wake = null;
  return {
    push(event) {
      items.push(event);
      if (wake) {
        const resolve = wake;
        wake = null;
        resolve();
      }
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) yield items.shift();
        else await new Promise((resolve) => (wake = resolve));
      }
    },
  };
}

function fakeCtx(storage, queue, events, parentID = null) {
  const hooks = {};
  return {
    location: { directory: '/repo' },
    storage: {
      async get(key) {
        return storage.get(key);
      },
      async set(key, value) {
        storage.set(key, value);
      },
      async remove(key) {
        storage.delete(key);
      },
    },
    session: {
      async get() {
        return { parentID };
      },
      async hook(name, fn) {
        hooks[name] = fn;
      },
      async prompt(input) {
        events.push(input);
      },
    },
    tool: {
      async hook(name, fn) {
        hooks[name] = fn;
      },
    },
    event: {
      subscribe() {
        return queue;
      },
    },
    hooks,
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

test('two plugin instances share turn state and queue exactly one review', async () => {
  const storage = new Map();
  const eventsA = [];
  const eventsB = [];
  const queueA = eventQueue();
  const queueB = eventQueue();
  const a = fakeCtx(storage, queueA, eventsA);
  const b = fakeCtx(storage, queueB, eventsB);
  await plugin.setup(a);
  await plugin.setup(b);

  const sessionID = `ses_test_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await a.hooks.prompt({
    sessionID,
    prompt: { text: 'optimize a video' },
    metadata: {},
  });
  // Tool calls are handled by the other instance.
  for (let i = 0; i < 8; i += 1) {
    await b.hooks['execute.before']({
      sessionID,
      tool: 'edit',
      input: {},
    });
  }

  queueA.push({ type: 'session.idle', data: { sessionID } });
  queueB.push({ type: 'session.idle', data: { sessionID } });
  await tick();
  await tick();

  const queued = [...eventsA, ...eventsB];
  assert.equal(queued.length, 1);
  assert.equal(queued[0].metadata.postGoalReview, true);
  assert.match(queued[0].text, /goal-reviewer/);
});

test('a child session never queues a review', async () => {
  const storage = new Map();
  const events = [];
  const queue = eventQueue();
  const child = fakeCtx(storage, queue, events, 'ses_parent');
  await plugin.setup(child);

  const sessionID = `ses_child_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await child.hooks.prompt({
    sessionID,
    prompt: { text: 'review this' },
    metadata: {},
  });
  for (let i = 0; i < 8; i += 1) {
    await child.hooks['execute.before']({
      sessionID,
      tool: 'edit',
      input: {},
    });
  }
  queue.push({ type: 'session.idle', data: { sessionID } });
  await tick();
  await tick();
  assert.equal(events.length, 0);
});
