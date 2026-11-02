import assert from 'node:assert/strict';
import { chmodSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createQualificationFixture, readQualificationFixture } from './qualification_fixture.mjs';
import { qualificationHermesHostOptions } from '../../apps/electron/src/qualification-hermes-runtime.mjs';
import { resolveHermesBackendArtifact } from '../../apps/electron/src/hermes-backend-artifact.mjs';
import { profileKeyFor } from '../../apps/electron/src/colony-preferences.mjs';

test('sandbox fixture declares approved runtime ports and scopes Colony to its API', (t) => {
  // Bug: a new synthetic fixture still launches against or seeds a profile for the user's runtime.
  const revision = 'a'.repeat(40);
  const manifestPath = createQualificationFixture(revision, { hermesRuntimeRoot: null, hermesBackendArtifactRoot: null });
  const root = dirname(manifestPath);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest } = readQualificationFixture(manifestPath, revision);
  assert.deepEqual(manifest.sandboxPorts, { api: 4098, engine: 4097, gateway: 4099, relay: 4100 });
  const profile = join(root, 'electron-user-data', 'colony', 'profiles', profileKeyFor(`http://127.0.0.1:${manifest.sandboxPorts.api}`, '1'));
  assert.equal(JSON.parse(readFileSync(join(profile, 'preferences.json'), 'utf8')).sources.rhythm.paths.database, manifest.dbPath);
});

test('sandbox fixture rejects redirected ports and a relay outside its approved slot', (t) => {
  // Bug: a modified manifest silently redirects fixture traffic into an existing runtime.
  const revision = 'a'.repeat(40);
  const manifestPath = createQualificationFixture(revision, { hermesRuntimeRoot: null, hermesBackendArtifactRoot: null });
  t.after(() => rmSync(dirname(manifestPath), { recursive: true, force: true }));
  const original = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const patch of [
    { sandboxPorts: { api: 4098, engine: 4098, gateway: 4099, relay: 4100 } },
    { relayLoopback: { url: 'ws://127.0.0.1:47123/relay/uplink', bearer: 'b'.repeat(64) } },
  ]) {
    writeFileSync(manifestPath, JSON.stringify({ ...original, ...patch }));
    assert.throws(() => readQualificationFixture(manifestPath, revision), /port|relay/i);
  }
});

test('fixture readback stays bound to private exact-build bytes on every read', (t) => {
  const revision = 'a'.repeat(40), manifestPath = createQualificationFixture(revision, {
    hermesRuntimeRoot: null, hermesBackendArtifactRoot: null,
  }), root = dirname(manifestPath);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = () => readQualificationFixture(manifestPath, revision);
  assert.equal(read().manifest.dbPath, join(root, 'rhythm.db'));
  // Regression caught: the keyless hosted `opencode` provider left enabled, so no-model chats sent title calls off-machine.
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'xdg-config', 'opencode', 'opencode.json'), 'utf8')).disabled_providers, ['opencode']);
  const colony = JSON.parse(readFileSync(join(root, 'electron-user-data', 'colony', 'profiles', profileKeyFor(`http://127.0.0.1:${read().manifest.sandboxPorts.api}`, '1'), 'preferences.json'), 'utf8'));
  assert.deepEqual(colony, { v: 1, enabled: true, sources: { rhythm: { enabled: true, paths: { database: join(root, 'rhythm.db') } } } });
  assert.throws(() => readQualificationFixture(manifestPath, 'b'.repeat(40)), /binding/);
  const tokenPath = join(root, 'actor-token');
  chmodSync(tokenPath, 0o644); assert.throws(read, /private owned/); chmodSync(tokenPath, 0o600);
  const token = readFileSync(tokenPath); rmSync(tokenPath);
  writeFileSync(join(root, 'other-token'), token, { mode: 0o600 }); symlinkSync(join(root, 'other-token'), tokenPath);
  assert.throws(read, /private owned/);
  rmSync(tokenPath); writeFileSync(tokenPath, token, { mode: 0o600 });
  // Regression caught: a forged intent provenance (unrelated ids) is accepted as fixture-seeded foreign/stale rows.
  const intents = read().manifest;
  intents.syntheticActor.hermesIntentSessions = { ownedSessionId: 'smoke-x', foreignSessionId: 'other', staleSessionId: 'smoke-x' };
  writeFileSync(manifestPath, JSON.stringify(intents)); assert.throws(read, /intent sessions/);
  delete intents.syntheticActor.hermesIntentSessions; writeFileSync(manifestPath, JSON.stringify(intents));
  const m = read().manifest; m.syntheticActor.expiresAt = new Date(Date.now() - 1).toISOString();
  writeFileSync(manifestPath, JSON.stringify(m)); assert.throws(read, /expired/);
});

test('fixture mints a distinct second synthetic identity B bound to its own private bearer', (t) => {
  const revision = 'a'.repeat(40), manifestPath = createQualificationFixture(revision, {
    hermesRuntimeRoot: null, hermesBackendArtifactRoot: null,
  }), root = dirname(manifestPath);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = () => readQualificationFixture(manifestPath, revision);
  const { manifest } = read(), b = manifest.secondaryActor;
  // Bug caught: B shares A's id, bearer or Google subject, so an "account switch" never changes identity.
  assert.equal(b.tokenPath, join(root, 'actor-b-token'));
  assert.notEqual(b.ownerId, manifest.ownerId);
  assert.notEqual(b.publicUserSeed.id, manifest.ownerUserId);
  assert.equal(b.publicUserSeed.googleSub, `qualification-fixture:${b.ownerId}`);
  assert.match(b.publicUserSeed.email, /\.invalid$/);
  assert.notEqual(readFileSync(b.tokenPath, 'utf8'), readFileSync(join(root, 'actor-token'), 'utf8'));
  chmodSync(b.tokenPath, 0o644); assert.throws(read, /private owned/); chmodSync(b.tokenPath, 0o600);
  const forged = { ...manifest, secondaryActor: { ...b, tokenSha256: manifest.tokenSha256 } };
  writeFileSync(manifestPath, JSON.stringify(forged)); assert.throws(read, /secondary actor bearer/);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, secondaryActor: { ...b, publicUserSeed: { ...b.publicUserSeed, id: manifest.ownerUserId } } }));
  assert.throws(read, /secondary actor binding/);
});

function assertIntentSessions(manifest, root) {
  const { ownedSessionId, staleSessionId, foreignSessionId } = manifest.syntheticActor.hermesIntentSessions;
  assert.match(ownedSessionId, /^smoke-[0-9a-f-]{36}$/);
  assert.equal(staleSessionId, ownedSessionId.replace('smoke-', 'smoke-stale-'));
  assert.equal(foreignSessionId, ownedSessionId.replace('smoke-', 'smoke-foreign-'));
  assert.equal(statSync(join(root, 'hermes-foreign-home', 'state.db')).isFile(), true);
}

test('attested private Hermes runtime seeds a normal two-message history read', {
  skip: !process.env.RHYTHM_QUALIFICATION_HERMES_RUNTIME_ROOT,
}, (t) => {
  const revision = 'a'.repeat(40);
  const manifestPath = createQualificationFixture(revision, { hermesRuntimeRoot: process.env.RHYTHM_QUALIFICATION_HERMES_RUNTIME_ROOT });
  const root = dirname(manifestPath);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest } = readQualificationFixture(manifestPath, revision);
  assert.equal(qualificationHermesHostOptions(root).backendExecutablePath,
    join(process.env.RHYTHM_QUALIFICATION_HERMES_RUNTIME_ROOT, '.venv', 'bin', 'hermes'));
  assert.equal(statSync(join(root, 'hermes-home', 'state.db')).isFile(), true);
  assertIntentSessions(manifest, root);
});

test('bundled backend seeds private Hermes history without an external runtime grant', {
  skip: !process.env.RHYTHM_QUALIFICATION_HERMES_BACKEND_ARTIFACT_DIR,
}, (t) => {
  const revision = 'a'.repeat(40);
  const backend = resolveHermesBackendArtifact(process.env.RHYTHM_QUALIFICATION_HERMES_BACKEND_ARTIFACT_DIR);
  const manifestPath = createQualificationFixture(revision, { hermesRuntimeRoot: null, hermesBackendArtifactRoot: backend.root });
  const root = dirname(manifestPath);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { manifest } = readQualificationFixture(manifestPath, revision);
  assert.equal(manifest.syntheticActor.hermesRuntime, undefined);
  assert.equal(qualificationHermesHostOptions(root, undefined, backend.backendExecutablePath).backendExecutablePath,
    backend.backendExecutablePath);
  assert.equal(statSync(join(root, 'hermes-home', 'state.db')).isFile(), true);
  assertIntentSessions(manifest, root);
});
