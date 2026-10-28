import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildColonyRailModel, colonyActivityKnown } from '../src/pages/colony/model.ts';

const row = (thread) => buildColonyRailModel(
  [{ id: 'cursor:x', harness: 'cursor', cwd: '/work', checkout: { missing: false }, lastActivityAt: Date.now(), ...thread }],
  { query: '', harness: [], activity: [], includeHistorical: true },
).rows[0];
const filtered = (thread, activity) => buildColonyRailModel(
  [{ id: 'cursor:x', harness: 'cursor', cwd: '/work', checkout: { missing: false }, lastActivityAt: Date.now(), ...thread }],
  { query: '', harness: [], activity: [activity], includeHistorical: true },
).visible.length;

test('colony rail: an adapter that reports running without an activity string is labelled from its evidence', () => {
  // Regression: the rail required `typeof activity === 'string'`, so every Claude Code, Cursor, Antigravity and
  // Kilo Code row read "Activity unknown" while the inspector, the Status filter and the pinned scene said
  // Working/Quiet/Blocked for the same record.
  assert.equal(row({ running: false, hasError: false }).statusLabel, 'Quiet');
  assert.equal(row({ running: true, hasError: false }).statusLabel, 'Working');
  assert.equal(row({ running: false, hasError: true }).statusLabel, 'Blocked');
  assert.equal(row({ running: false, unread: true }).statusLabel, 'Waiting on you');
  assert.equal(row({ running: false, lastActivityAt: Date.now() - 5 * 86_400_000 }).statusLabel, 'Dormant');
  assert.equal(row({ running: true }).activityKnown, true);
  assert.equal(filtered({ running: true }, 'working'), 1);
});

test('colony rail: no turn evidence stays unknown in the label, the Unknown filter and the counts', () => {
  for (const thread of [{ running: null }, {}, { activity: 'unknown', running: null }, { activity: 'quiet', running: false, stale: true }]) {
    assert.equal(colonyActivityKnown(thread), false, JSON.stringify(thread));
    assert.equal(row(thread).statusLabel, 'Activity unknown', JSON.stringify(thread));
    assert.equal(filtered(thread, 'unknown'), 1, `the Unknown filter must include ${JSON.stringify(thread)}`);
    assert.equal(filtered(thread, 'idle'), 0, `the Quiet filter must exclude ${JSON.stringify(thread)}`);
  }
});

test('colony inspector: Activity uses the same known rule as the rail', () => {
  const source = readFileSync(new URL('../src/pages/colony/inspector.tsx', import.meta.url), 'utf8');
  assert.match(source, /const known = colonyActivityKnown\(thread\);/);
});
