import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { withColonyArchive } from '../src/pages/colony/archive.ts';

test('colony list: the owned Colony archive mark decides Archive/Restore after a reload', () => {
  // Regression: list-only rows kept only the harness flag, so a Colony-archived Rhythm task showed
  // Archive enabled and Restore disabled after reload and could not be restored from the list.
  assert.equal(withColonyArchive({ id: 'rhythm:a', archived: false, colonyArchived: true }).archived, true);
  assert.equal(withColonyArchive({ id: 'hermes:main:b', archived: true, colonyArchived: false }).archived, false);
  // Without a mark from main the harness flag stands.
  assert.equal(withColonyArchive({ id: 'rhythm:c', archived: true }).archived, true);
  assert.equal(withColonyArchive({ id: 'rhythm:d' }).archived, undefined);
});

test('colony list: inventory threads pass through the archive merge', () => {
  const source = readFileSync(new URL('../src/pages/colony/index.tsx', import.meta.url), 'utf8');
  assert.match(source, /walk\.collected\.push\(\.\.\.\(page\.records as ColonyThread\[\]\)\.map\(withColonyArchive\)\)/);
});
