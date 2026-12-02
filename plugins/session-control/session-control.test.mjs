import assert from 'node:assert/strict';
import test from 'node:test';

import {
  activeIDSet,
  assertKillable,
  developerPrompt,
  normalizeSessionID,
  selectTarget,
  sessionRows,
  summarizeSession,
} from './index.js';

const child = {
  id: 'ses_child001',
  parentID: 'ses_root001',
  agent: 'general',
  title: 'Reconcile parallel edits and build',
  cost: 0.123456,
  time: { created: 1, updated: 1_700_000_000_000 },
};
const sibling = { ...child, id: 'ses_child002', title: 'Repair eval cases' };
const twinA = { ...child, id: 'ses_twinA', title: 'Duplicate title' };
const twinB = { ...child, id: 'ses_twinB', title: 'duplicate title' };
const root = { ...child, id: 'ses_root001', parentID: undefined, title: 'Main session' };
const rows = [root, child, sibling, twinA, twinB];

test('normalizeSessionID rejects fuzzy input instead of guessing', () => {
  assert.equal(normalizeSessionID(' ses_child001 '), 'ses_child001');
  assert.throws(() => normalizeSessionID('child001'), /expected an exact session ID/);
  assert.throws(() => normalizeSessionID('ses_*'), /expected an exact session ID/);
  assert.equal(normalizeSessionID(undefined), '');
});

test('selectTarget resolves an exact ID', () => {
  assert.equal(selectTarget({ sessionID: 'ses_child001' }, rows, 'ses_root001').id, 'ses_child001');
});

test('selectTarget refuses an unknown ID and names the recovery tool', () => {
  assert.throws(
    () => selectTarget({ sessionID: 'ses_missing' }, rows, 'ses_root001'),
    /call subagent_list/,
  );
});

test('selectTarget refuses a title that matches twice and takes no action', () => {
  assert.throws(
    () => selectTarget({ title: 'duplicate title' }, rows, 'ses_root001'),
    /matches 2 sessions: ses_twinA \(general\), ses_twinB \(general\).*pick one by sessionID/,
  );
});

test('selectTarget accepts a unique title and refuses an unknown one', () => {
  assert.equal(selectTarget({ title: 'repair eval cases' }, rows, 'ses_root001').id, 'ses_child002');
  assert.throws(() => selectTarget({ title: 'eval' }, rows, 'ses_root001'), /matched exactly/);
});

test('selectTarget refuses both selectors at once and refuses no selector', () => {
  assert.throws(
    () => selectTarget({ sessionID: 'ses_child001', title: 'Repair eval cases' }, rows, 'x'),
    /either sessionID or title/,
  );
  assert.throws(() => selectTarget({}, rows, 'x'), /a target is required/);
});

test('selectTarget refuses a title that resolves to the caller', () => {
  assert.throws(
    () => selectTarget({ title: 'Main session' }, rows, 'ses_root001'),
    /calling session/,
  );
});

test('assertKillable refuses the caller and an unnamed root session', () => {
  assert.throws(() => assertKillable(child, 'ses_child001'), /calling session/);
  assert.throws(() => assertKillable(root, 'ses_child001'), /root session/);
  assert.equal(assertKillable(child, 'ses_root001'), true);
  assert.equal(assertKillable(root, 'ses_child001', { allowRoot: true }), true);
});

test('developerPrompt marks the author and keeps the instruction intact', () => {
  const text = developerPrompt('  stop editing styles  ', { sessionID: 'ses_child001' });
  assert.match(text, /^\[DEVELOPER DIRECTIVE — ORIGIN: HUMAN DEVELOPER, NOT YOUR PARENT AGENT\]/);
  assert.match(text, /Target: ses_child001/);
  assert.match(text, /stop editing styles/);
  assert.match(text, /\[END DEVELOPER DIRECTIVE\]$/);
  assert.throws(() => developerPrompt('   '), /prompt is required/);
});

test('summarizeSession projects state and never leaks the raw row', () => {
  const summary = summarizeSession(child, new Set(['ses_child001']));
  assert.equal(summary.state, 'running');
  assert.equal(summary.cost, 0.1235);
  assert.equal(summary.updatedAt, new Date(1_700_000_000_000).toISOString());
  assert.equal(summarizeSession(child).state, 'idle');
});

test('envelope helpers accept both the API envelope and a bare payload', () => {
  assert.deepEqual(sessionRows({ data: [child] }), [child]);
  assert.deepEqual(sessionRows([child]), [child]);
  assert.deepEqual(sessionRows(undefined), []);
  assert.deepEqual([...activeIDSet({ data: { ses_child001: { type: 'running' } } })], [
    'ses_child001',
  ]);
  assert.equal(activeIDSet(undefined).size, 0);
});

test('setup registers three precise tools in the subagent namespace', async () => {
  const plugin = (await import('./index.js')).default;
  const added = [];
  const namespaces = [];
  const ctx = {
    session: {
      list: async () => ({ data: rows }),
      active: async () => ({ data: {} }),
      get: async ({ sessionID }) => rows.find((row) => row.id === sessionID),
      interrupt: async () => ({ interrupted: true }),
      prompt: async () => ({ id: 'msg_1' }),
      delete: async () => ({}),
    },
    tool: {
      transform: (cb) => cb({
        namespace: (value) => namespaces.push(value),
        add: (value) => added.push(value),
      }),
    },
  };

  await plugin.setup(ctx);

  assert.equal(plugin.id, 'session-control');
  assert.equal(namespaces[0].name, 'subagent');
  assert.deepEqual(added.map((tool) => tool.name), ['list', 'kill', 'steer']);
  assert.deepEqual(
    added.map((tool) => tool.options.codemode),
    [false, false, false],
  );
  for (const tool of added) {
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.input.type, 'object');
    assert.equal(tool.input.additionalProperties, false);
  }

  const kill = added.find((tool) => tool.name === 'kill');
  const result = await kill.execute({ sessionID: 'ses_child001' }, { sessionID: 'ses_root001' });
  assert.equal(JSON.parse(result.content).interrupted, true);

  const steer = added.find((tool) => tool.name === 'steer');
  const steered = await steer.execute(
    { sessionID: 'ses_child001', prompt: 'stop' },
    { sessionID: 'ses_root001' },
  );
  assert.equal(JSON.parse(steered.content).delivery, 'queue');
});
