import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// The renderer source uses bundler-style extensionless imports; resolve them to .ts for this node test.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});
const { publishMagazine } = await import('../src/research/magazineArtifact.ts');

const project = { id: 'p1', name: 'Week 4', magazineArtifactId: 'a1' };
const runs = { old: { id: 'old', createdAt: '2026-10-01T10:00:00.000Z' }, new: { id: 'new', createdAt: '2026-10-01T11:00:00.000Z' } };
const setup = () => {
  const writes = [];
  const research = { magazine: async (_p, runId) => `<html><body><article><h2 id="x">${runId}</h2></article></body></html>`, getRun: async (_p, runId) => runs[runId] };
  const liveArtifacts = {
    get: async () => ({ id: 'a1', title: 'Week 4 — research magazine', deletedAt: null, currentBundleHash: 'h', currentBundleRevision: 1, currentStateRevision: 1,
      state: { kind: 'research-magazine', projectId: 'p1', runId: 'new', versions: [{ version: 1, runId: 'new', createdAt: '2026-10-01T11:05:00.000Z', headings: [] }], comments: [] } }),
    updateBundle: async () => { writes.push('bundle'); }, updateState: async (_id, _rev, state) => { writes.push(['state', state.runId, state.versions.length]); }, patch: async () => { writes.push('patch'); },
  };
  return { writes, research, liveArtifacts };
};

test('research magazine: publishing an older run leaves the newer magazine untouched', async () => {
  // Regression: selecting an older run in history republished it, overwriting the current report and
  // appending the old run as the newest version.
  const { writes, research, liveArtifacts } = setup();
  assert.equal(await publishMagazine(research, liveArtifacts, project, runs.old), 'a1');
  assert.deepEqual(writes, []);
});

test('research magazine: a newer run still publishes as the next version', async () => {
  const { writes, research, liveArtifacts } = setup();
  research.getRun = async (_p, runId) => (runId === 'new' ? runs.old : runs.new); // current is older than the incoming run
  await publishMagazine(research, liveArtifacts, project, { id: 'newest', createdAt: '2026-10-01T12:00:00.000Z' });
  assert.deepEqual(writes, ['bundle', ['state', 'newest', 2]]);
});
