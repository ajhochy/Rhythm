import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { artifactBridgeIdentity } from '../src/pages/dashboard/liveArtifactBridgeIdentity.ts';

const detail = {
  id: '9b0f6d3e-1c2a-4b5d-8e7f-0a1b2c3d4e5f', currentBundleRevision: 1, currentBundleHash: 'a'.repeat(64),
  currentStateRevision: 1, declaredCapabilities: ['pco.services.read'], state: { seed: 1 },
};

test('live-artifact bridge: a state.update revision bump keeps the same bridge identity', () => {
  // Regression: the host re-keyed its bridge effect on every tab.detail change, so the revision bump
  // from the document's own state.update closed its MessagePort and the next request was dropped.
  assert.equal(artifactBridgeIdentity({ ...detail, currentStateRevision: 2, state: { marker: 2 } }), artifactBridgeIdentity(detail));
  assert.equal(artifactBridgeIdentity({ ...detail, declaredCapabilities: [...detail.declaredCapabilities] }), artifactBridgeIdentity(detail));
});

test('live-artifact bridge: artifact, bundle and capability changes still revoke the bridge', () => {
  const base = artifactBridgeIdentity(detail);
  for (const changed of [
    { ...detail, id: '0c1d2e3f-4a5b-4c6d-9e8f-1a2b3c4d5e6f' },
    { ...detail, currentBundleRevision: 2 },
    { ...detail, currentBundleHash: 'b'.repeat(64) },
    { ...detail, declaredCapabilities: [] },
  ]) assert.notEqual(artifactBridgeIdentity(changed), base);
  assert.equal(artifactBridgeIdentity(null), null);
});

test('live-artifact bridge: the host effect is keyed on the identity, not the detail object', () => {
  const source = readFileSync(new URL('../src/pages/dashboard/LiveArtifactsShell.tsx', import.meta.url), 'utf8');
  const deps = source.match(/\n  \}, \[(tab\.id, tab\.status[^\]]*)\]\);/)?.[1];
  assert.ok(deps, 'bridge effect dependency list not found');
  assert.ok(!deps.split(/,\s*/).includes('tab.detail'), `bridge effect must not re-run on tab.detail: [${deps}]`);
  assert.ok(deps.includes('bridgeIdentity'), `bridge effect must revoke on identity changes: [${deps}]`);
});
