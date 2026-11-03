import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';

const runnerUrl = new URL('../../../tools/testing/run_packaged_ai.mjs', import.meta.url);
const source = readFileSync(runnerUrl, 'utf8');
const baseline = 'e3ce7acd8dac2e0c0cef36e741c20336f0f4ff07';
const shared = 'a018589282e3a25cc778ecd244859742d758bdbb';
const candidate = 'e1231956dba03e3bd7fcecd028125fd1adffe1aa';
const advancedMega = 'd'.repeat(40);
const foreign = 'f'.repeat(40);
const parents = new Map([[baseline, shared], [candidate, baseline], [advancedMega, shared], [foreign, advancedMega]]);

async function run({ sandbox = true, mega = advancedMega, revision = candidate,
  fixture = true, dirty = false, untracked = false, ports = true, model = false } = {}) {
  const launches = [], gitCalls = [], fixtureReads = [];
  let exitCode, error;
  const env = { RHYTHM_PACKAGED_NON_QUALIFYING: '1',
    ...(sandbox ? { RHYTHM_QUALIFICATION_SANDBOX: '1' } : {}),
    ...(fixture ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: '/private/tmp/virtual-fixture/manifest.json' } : {}),
    ...(model ? { RHYTHM_FEATURE_MODEL: '1' } : {}),
  };
  const context = createContext({ console: { log() {}, error() {} }, process: {
    argv: ['node', fileURLToPath(runnerUrl), '--project=no-model', 'packaged-ai-owner-identity.spec.ts'],
    env, execPath: '/virtual/node', exit(code) { exitCode = code; },
  } });
  const forbidden = () => { throw new Error('Unexpected fixture creation or artifact discovery'); };
  const modules = {
    'node:child_process': { execFileSync(command, args) {
      assert.equal(command, 'git'); gitCalls.push([...args]);
      if (args[0] === 'merge-base') {
        assert.equal(args[1], '--is-ancestor');
        const ancestor = args[2] === 'mega/2026-09-29-consolidation' ? mega : args[2];
        let current = args[3];
        while (current && current !== ancestor) current = parents.get(current);
        if (!current) throw Object.assign(new Error('Git ancestry refused'), { status: 1 });
        return '';
      }
      if (args[0] === 'diff') {
        assert.equal(args[1], '--exit-code'); assert.equal(args[2], revision);
        if (dirty) throw Object.assign(new Error('Product source differs'), { status: 1 });
        return '';
      }
      if (args[0] === 'ls-files') return untracked ? 'apps/shared/unreviewed.mjs\n' : '';
      throw new Error('Unexpected Git command');
    } },
    'node:fs': { realpathSync: value => path.resolve(value), readFileSync(file) {
      assert.ok(file.endsWith('/Contents/Resources/api_server/build-identity.json'));
      return JSON.stringify({ schemaVersion: 1, sourceRevision: revision });
    } },
    'node:path': { default: path },
    'node:url': { fileURLToPath },
    './qualification_fixture.mjs': { createQualificationFixture: forbidden,
      readQualificationFixture(manifest, expected) { fixtureReads.push({ manifest, expected }); return { manifest: {} }; } },
    '../../apps/shared/qualification-runtime-ports.mjs': { qualificationRuntimePorts: () => ports ? { api: 4098, engine: 4097, gateway: 4099, relay: 4100 } : null },
    './qualification_owned_command.mjs': { runOwnedCommand: async (...args) => { launches.push(args); return { status: 0, signal: null }; } },
    './qualification_fixture_cleanup.mjs': { captureCreatedFixture: forbidden, cleanupCreatedFixture: forbidden },
    '../../apps/electron/src/hermes-backend-artifact.mjs': { resolveOptionalHermesBackendArtifact: forbidden },
  };
  const module = new SourceTextModule(source, { context, identifier: runnerUrl.href,
    initializeImportMeta(meta) { meta.url = runnerUrl.href; } });
  await module.link(specifier => {
    const exports = modules[specifier]; assert.ok(exports, `Unexpected import: ${specifier}`);
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  try { await module.evaluate(); } catch (caught) { error = caught; }
  return { error, exitCode, launches, gitCalls, fixtureReads };
}

test('sandbox handoff descendant remains runnable when the unrelated mega branch advances', async () => {
  // Bug: a moving branch ref rejected the exact approved handoff descendant before Playwright.
  for (const mega of [baseline, advancedMega]) {
    const result = await run({ mega });
    assert.ifError(result.error);
    assert.equal(result.exitCode, 0); assert.equal(result.launches.length, 1);
    assert.equal(result.fixtureReads[0].expected, candidate);
    assert.ok(result.gitCalls.some(args => args[0] === 'diff' && args.includes('apps/shared')));
  }
});

test('sandbox refuses a foreign revision even when it descends from the current mega branch', async () => {
  const result = await run({ revision: foreign });
  assert.match(result.error?.message ?? '', /Git ancestry refused/);
  assert.equal(result.launches.length, 0); assert.equal(result.fixtureReads.length, 0);
});

test('ordinary mode retains the current mega ancestry requirement', async () => {
  const accepted = await run({ sandbox: false, revision: foreign });
  assert.ifError(accepted.error); assert.equal(accepted.launches.length, 1);
  const refused = await run({ sandbox: false, revision: candidate });
  assert.match(refused.error?.message ?? '', /Git ancestry refused/);
  assert.equal(refused.launches.length, 0);
});

for (const [name, options, message] of [
  ['missing fixture', { fixture: false }, /PACKAGED_SANDBOX_FIXTURE_REQUIRED/],
  ['dirty product source', { dirty: true }, /Product source differs/],
  ['untracked product source', { untracked: true }, /Untracked product sources/],
  ['missing sandbox ports', { ports: false }, /PACKAGED_SANDBOX_PORTS_REQUIRED/],
  ['model gate on a no-model selection', { model: true }, /PACKAGED_NO_MODEL_REFUSED/],
]) test(`sandbox ancestry acceptance preserves refusal for ${name}`, async () => {
  const result = await run({ mega: baseline, ...options });
  assert.match(result.error?.message ?? '', message); assert.equal(result.launches.length, 0);
});
