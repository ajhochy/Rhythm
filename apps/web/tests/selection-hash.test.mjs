import assert from 'node:assert/strict';
import test from 'node:test';

import { selectionHash } from '../src/components/selection-hash.ts';

test('selection hash: a list selection writes its key on its own route', () => {
  assert.equal(selectionHash('#/tools/research', 'researchProjectId', 'p1', 'tools'), '#/tools/research?researchProjectId=p1');
  assert.equal(selectionHash('#/tools/research?researchProjectId=p1&x=2', 'researchProjectId', null, 'tools'), '#/tools/research?x=2');
});

test('selection hash: a late auto-select after navigating away never writes onto the next page', () => {
  // Regression: opening a magazine from Research went to #/dashboard?artifactId=a, then the research list's
  // auto-select effect wrote researchProjectId onto the Dashboard URL with replaceState.
  assert.equal(selectionHash('#/dashboard?artifactId=a', 'researchProjectId', 'p1', 'tools'), null);
});
