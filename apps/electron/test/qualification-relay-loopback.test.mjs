import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import test from 'node:test';

/** agent-server.mjs evaluated with process.execPath inside a throwaway bundle, so the fixture reader accepts it. */
async function loadAgentServer(root, manifestPath) {
  const context = createContext({
    process: { env: { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath }, execPath: join(root, 'Contents', 'MacOS', 'Rhythm'), getuid: process.getuid },
    AbortController, AbortSignal, Promise, setTimeout, clearTimeout, URL, console,
  });
  const source = await readFile(new URL('../src/agent-server.mjs', import.meta.url), 'utf8');
  const module = new SourceTextModule(source, { context, initializeImportMeta(meta) { meta.url = new URL('../src/agent-server.mjs', import.meta.url).href; } });
  await module.link(async (name) => {
    let values;
    if (name === './human-approval-main-signer.mjs') values = { capabilityMaterial: async () => { throw new Error('real Keychain must not be touched'); } };
    else if (name === './qualification-approval-signer.mjs') values = { createQualificationApprovalSigner: () => { throw new Error('unused'); } };
    else if (name === '../../shared/production-api-base.mjs') values = { normalizeRemoteProductionApiBase: (value) => value };
    else values = { ...await import(name.startsWith('.') ? new URL(name, new URL('../src/', import.meta.url)).href : name) };
    return new SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

function fixture(t, relayLoopback) {
  const root = mkdtempSync('/private/tmp/rhythm-relay-loopback-fixture-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tokenPath = join(root, 'actor-token'), resources = join(root, 'Contents', 'Resources', 'api_server');
  mkdirSync(join(root, 'home'), { mode: 0o700 }); mkdirSync(resources, { recursive: true });
  const token = randomBytes(32).toString('hex');
  writeFileSync(tokenPath, token, { mode: 0o600 });
  writeFileSync(join(resources, 'build-identity.json'), JSON.stringify({ schemaVersion: 1, sourceRevision: 'a'.repeat(40) }));
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, sourceRevision: 'a'.repeat(40), fixtureRoot: root, dbPath: join(root, 'rhythm.db'),
    ownerId: 'invented-owner', ownerUserId: 123, tokenSha256: createHash('sha256').update(token).digest('hex'),
    publicUserSeed: { id: 123, name: 'Invented owner', email: 'invented@example.invalid', googleSub: 'qualification-fixture:owner', timezone: 'UTC' },
    syntheticActor: { tokenPath, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    ...(relayLoopback ? { relayLoopback } : {}) }), { mode: 0o600 });
  return { root, manifestPath };
}

const bearer = 'b'.repeat(64);
const env = (ns, root, manifestPath, baseEnv = {}) => ns.buildEnvironment({ baseEnv: { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath, ...baseEnv },
  port: 4001, enginePort: 4096, dbPathValue: join(root, 'rhythm.db'), humanApprovalPublicKey: '', humanApprovalCapabilitySha256: '', mcpRolesDir: undefined });

test('a fixture-declared loopback relay stub reaches the api_server child; the inherited relay never does', async (t) => {
  // Bug caught: the qualification build can never exercise the relay hop (uplink stripped unconditionally), or a
  // fixture launch inherits the operator's real relay URL/bearer.
  const { root, manifestPath } = fixture(t, { url: 'ws://127.0.0.1:47123/relay/uplink', bearer });
  const ns = await loadAgentServer(root, manifestPath);
  const child = env(ns, root, manifestPath, { RHYTHM_RELAY_URLS: 'wss://real.example/relay/uplink', RHYTHM_RELAY_BEARER: 'real-relay' });
  assert.equal(child.RHYTHM_RELAY_URLS, 'ws://127.0.0.1:47123/relay/uplink');
  assert.equal(child.RHYTHM_RELAY_BEARER, bearer);
});

test('without relayLoopback a fixture launch keeps the uplink off', async (t) => {
  const { root, manifestPath } = fixture(t);
  const ns = await loadAgentServer(root, manifestPath);
  const child = env(ns, root, manifestPath, { RHYTHM_RELAY_URLS: 'wss://real.example/relay/uplink', RHYTHM_RELAY_BEARER: 'real-relay' });
  assert.equal(child.RHYTHM_RELAY_URLS, undefined);
  assert.equal(child.RHYTHM_RELAY_BEARER, undefined);
});

test('only an exact loopback ws URL with a hex bearer is honored', async (t) => {
  const { root, manifestPath } = fixture(t);
  const { qualificationRelayLoopback } = await loadAgentServer(root, manifestPath);
  assert.equal(JSON.stringify(qualificationRelayLoopback({ relayLoopback: { url: 'ws://127.0.0.1:47123/relay/uplink', bearer } })),
    JSON.stringify({ url: 'ws://127.0.0.1:47123/relay/uplink', bearer }));
  for (const relayLoopback of [
    { url: 'wss://relay.example/relay/uplink', bearer },
    { url: 'ws://localhost:47123/relay/uplink', bearer },
    { url: 'ws://127.0.0.1:47123/relay/uplink?x=1', bearer },
    { url: 'ws://127.0.0.1:80/relay/uplink', bearer },
    { url: 'ws://127.0.0.1:47123/relay/uplink', bearer: 'short' },
    { url: 'ws://127.0.0.1:47123/relay/uplink' },
  ]) assert.equal(qualificationRelayLoopback({ relayLoopback }), null, JSON.stringify(relayLoopback));
  assert.equal(qualificationRelayLoopback({}), null);
});
