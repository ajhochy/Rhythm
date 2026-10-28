import assert from 'node:assert/strict';
import test from 'node:test';

import { closedArtifactHash, selectionHash } from '../src/components/selection-hash.ts';

test('selection hash: a list selection writes its key on its own route', () => {
  assert.equal(selectionHash('#/tools/research', 'researchProjectId', 'p1', 'tools'), '#/tools/research?researchProjectId=p1');
  assert.equal(selectionHash('#/tools/research?researchProjectId=p1&x=2', 'researchProjectId', null, 'tools'), '#/tools/research?x=2');
});

test('selection hash: a late auto-select after navigating away never writes onto the next page', () => {
  // Regression: opening a magazine from Research went to #/dashboard?artifactId=a, then the research list's
  // auto-select effect wrote researchProjectId onto the Dashboard URL with replaceState.
  assert.equal(selectionHash('#/dashboard?artifactId=a', 'researchProjectId', 'p1', 'tools'), null);
});

test('selection hash: closing a tab opened by an artifact link consumes that link', () => {
  // Regression (packaged-w4-sessions-artifact-sharing:244): closing the tab saved artifactTabIds [], then the
  // reload replayed #/dashboard?artifactId=<id>, reopened the tab and saved it again.
  const id = '668bdfcf-04f8-4b3c-a090-0be7d0c9ec0f';
  assert.equal(closedArtifactHash(`#/dashboard?artifactId=${id}`, id), '#/dashboard');
  assert.equal(closedArtifactHash(`#/dashboard?artifactId=${id}&anchor=trade-targets&state=x`, id), '#/dashboard?state=x');
  // A different tab, or no link at all, leaves the URL alone.
  assert.equal(closedArtifactHash(`#/dashboard?artifactId=${id}`, 'other'), null);
  assert.equal(closedArtifactHash('#/dashboard', id), null);
});
