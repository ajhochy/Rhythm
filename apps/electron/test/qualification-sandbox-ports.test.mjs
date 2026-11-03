import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import test from 'node:test';

const sandboxPorts = Object.freeze({ api: 4098, engine: 4097, gateway: 4099, relay: 4100 });
const sandboxApi = `http://127.0.0.1:${sandboxPorts.api}`;
const sourceUrl = new URL('../src/agent-server.mjs', import.meta.url);
const forbidden = () => { throw new Error('Sandbox contract forbids processes, listeners, and native credentials'); };

/** Evaluate the real host with private startup authority; never start its service. */
async function loadAgentServer({ root, manifestPath }) {
  const context = createContext({
    process: {
      env: manifestPath ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath } : {},
      execPath: join(root, 'Contents', 'MacOS', 'Rhythm'),
      getuid: process.getuid,
    },
    AbortController, AbortSignal, Promise, setTimeout, clearTimeout, URL, console,
    fetch: forbidden,
  });
  const module = new SourceTextModule(await readFile(sourceUrl, 'utf8'), {
    context, initializeImportMeta(meta) { meta.url = sourceUrl.href; },
  });
  await module.link(async (name) => {
    let values;
    if (name === 'node:child_process') values = { execFile: forbidden, spawn: forbidden };
    else if (name === 'node:net') values = { createServer: forbidden };
    else if (name === './human-approval-main-signer.mjs') values = { capabilityMaterial: forbidden };
    else if (name === './qualification-approval-signer.mjs') values = { createQualificationApprovalSigner: forbidden };
    else values = { ...await import(name.startsWith('.') ? new URL(name, sourceUrl).href : name) };
    return new SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

function fixture(t, { ports = sandboxPorts, synthetic = true, manifest = true } = {}) {
  const root = mkdtempSync('/private/tmp/rhythm-sandbox-port-contract-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const resources = join(root, 'Contents', 'Resources', 'api_server');
  mkdirSync(resources, { recursive: true });
  for (const name of ['home', 'electron-user-data']) mkdirSync(join(root, name), { mode: 0o700 });
  const sourceRevision = 'a'.repeat(40);
  writeFileSync(join(resources, 'build-identity.json'), JSON.stringify({ schemaVersion: 1, sourceRevision }));
  if (!manifest) return { root };
  const token = randomBytes(32).toString('hex');
  const tokenPath = join(root, 'actor-token');
  writeFileSync(tokenPath, token, { mode: 0o600 });
  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1, sourceRevision, fixtureRoot: root, dbPath: join(root, 'rhythm.db'),
    ownerId: 'sandbox-port-owner', ownerUserId: 123,
    tokenSha256: createHash('sha256').update(token).digest('hex'),
    publicUserSeed: { id: 123, name: 'Sandbox port owner', email: 'sandbox@example.invalid',
      googleSub: 'qualification-fixture:sandbox-port-owner', timezone: 'UTC' },
    ...(synthetic ? { syntheticActor: { tokenPath, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } } : {}),
    sandboxPorts: ports,
  }), { mode: 0o600 });
  return { root, manifestPath };
}

function childEnvironment(ns, authority, inherited = {}) {
  return ns.buildEnvironment({
    baseEnv: {
      ...(authority.manifestPath ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: authority.manifestPath } : {}),
      ...inherited,
    },
    port: ns.AGENT_SERVER_PORT,
    enginePort: ns.AGENT_SERVER_ENGINE_PORT,
    dbPathValue: join(authority.root, 'rhythm.db'),
    humanApprovalPublicKey: '', humanApprovalCapabilitySha256: '', mcpRolesDir: undefined,
  });
}

test('sandbox-port-c1: a synthetic fixture selects its isolated API port', async (t) => {
  // Bug: the qualification app adopts or conflicts with the running user's API listener.
  const ns = await loadAgentServer(fixture(t));
  assert.equal(ns.AGENT_SERVER_PORT, sandboxPorts.api);
});

test('sandbox-port-c2: a synthetic fixture selects its isolated engine port', async (t) => {
  // Bug: startup stale-port reclamation reaches the user's engine instead of the fixture engine.
  const ns = await loadAgentServer(fixture(t));
  assert.equal(ns.AGENT_SERVER_ENGINE_PORT, sandboxPorts.engine);
});

test('sandbox-port-c3: the host API base follows the synthetic fixture', async (t) => {
  // Bug: host health probes or renderer requests still address the user's API.
  const ns = await loadAgentServer(fixture(t));
  assert.equal(ns.AGENT_SERVER_BASE_URL, sandboxApi);
});

test('sandbox-port-c4: the API child receives the isolated API and engine ports', async (t) => {
  // Bug: correct host constants conceal a child environment left on production ports.
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const child = childEnvironment(ns, authority, { PORT: '4001', RHYTHM_OPENCODE_ENGINE_PORT: '4096' });
  assert.equal(child.PORT, String(sandboxPorts.api));
  assert.equal(child.RHYTHM_OPENCODE_ENGINE_PORT, String(sandboxPorts.engine));
});

test('sandbox-port-c5: the mobile gateway follows the synthetic fixture', async (t) => {
  // Bug: an isolated API still starts its secondary mobile listener on the user's gateway.
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const child = childEnvironment(ns, authority, { RHYTHM_MOBILE_GATEWAY_PORT: '4002' });
  assert.equal(child.RHYTHM_MOBILE_GATEWAY_PORT, String(sandboxPorts.gateway));
});

for (const [index, key] of ['RHYTHM_AGENT_URL', 'RHYTHM_API_URL', 'RHYTHM_PRODUCTION_API_URL', 'PROD_API_URL'].entries()) {
  test(`sandbox-port-c${index + 6}: ${key} cannot escape the synthetic API`, async (t) => {
    // Bug: an inherited URL sends a fixture child, bridge, or mirror request into live state.
    const authority = fixture(t);
    const ns = await loadAgentServer(authority);
    const child = childEnvironment(ns, authority, { [key]: 'http://127.0.0.1:4001' });
    assert.equal(child[key], sandboxApi);
  });
}

test('sandbox-port-c10: an ordinary launch keeps the existing desktop ports', async (t) => {
  // Bug: qualification configuration silently changes the user's normal startup defaults.
  const ns = await loadAgentServer(fixture(t, { manifest: false }));
  assert.equal(ns.AGENT_SERVER_PORT, 4001);
  assert.equal(ns.AGENT_SERVER_ENGINE_PORT, 4096);
  assert.equal(ns.AGENT_SERVER_BASE_URL, 'http://127.0.0.1:4001');
});

test('sandbox-port-c11: a non-synthetic manifest cannot activate sandbox ports', async (t) => {
  // Bug: an ordinary actor acquires test-only routing authority merely by adding manifest fields.
  const authority = fixture(t, { synthetic: false });
  let ns;
  try {
    ns = await loadAgentServer(authority);
    childEnvironment(ns, authority);
  } catch (error) {
    assert.match(String(error?.message), /synthetic|sandbox|qualification.*port/i);
    return;
  }
  assert.equal(ns.AGENT_SERVER_PORT, 4001);
  assert.equal(ns.AGENT_SERVER_ENGINE_PORT, 4096);
  assert.equal(ns.AGENT_SERVER_BASE_URL, 'http://127.0.0.1:4001');
});

const invalidPorts = [
  ['duplicate listeners', { ...sandboxPorts, gateway: sandboxPorts.api }],
  ['live API listener', { ...sandboxPorts, api: 4001 }],
  ['live engine listener', { ...sandboxPorts, engine: 4096 }],
  ['live gateway listener', { ...sandboxPorts, gateway: 4002 }],
  ['live relay listener', { ...sandboxPorts, relay: 4001 }],
  ['missing relay field', { api: sandboxPorts.api, engine: sandboxPorts.engine, gateway: sandboxPorts.gateway }],
  ['missing API field', { engine: sandboxPorts.engine, gateway: sandboxPorts.gateway, relay: sandboxPorts.relay }],
  ['missing engine field', { api: sandboxPorts.api, gateway: sandboxPorts.gateway, relay: sandboxPorts.relay }],
  ['missing gateway field', { api: sandboxPorts.api, engine: sandboxPorts.engine, relay: sandboxPorts.relay }],
];
for (const [index, [description, ports]] of invalidPorts.entries()) {
  test(`sandbox-port-c${index + 12}: ${description} fails closed`, async (t) => {
    // Bug: invalid sandbox authority silently falls back to or collides with a live listener.
    const authority = fixture(t, { ports });
    await assert.rejects(async () => {
      const ns = await loadAgentServer(authority);
      childEnvironment(ns, authority);
    }, /port/i);
  });
}

test('sandbox-port-c21: explicit legacy port arguments cannot escape the fixture', async (t) => {
  // Bug: an old launch call site bypasses manifest routing by passing its previous constants.
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  let child;
  try {
    child = ns.buildEnvironment({
      baseEnv: { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: authority.manifestPath },
      port: 4001, enginePort: 4096, dbPathValue: join(authority.root, 'rhythm.db'),
      humanApprovalPublicKey: '', humanApprovalCapabilitySha256: '', mcpRolesDir: undefined,
    });
  } catch (error) {
    assert.match(String(error?.message), /port/i);
    return;
  }
  assert.equal(child.PORT, String(sandboxPorts.api));
  assert.equal(child.RHYTHM_OPENCODE_ENGINE_PORT, String(sandboxPorts.engine));
});

test('sandbox-port-c22: inherited engine telemetry API base cannot reach the live runtime', async (t) => {
  // Regression: engine plugins prefer RHYTHM_API_BASE, which server startup only defaults when absent.
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const child = childEnvironment(ns, authority, { RHYTHM_API_BASE: 'http://127.0.0.1:4001' });
  assert.equal(child.RHYTHM_API_BASE, sandboxApi);
});

test('sandbox-port-c23: inherited cloud identity API base stays inside the fixture', async (t) => {
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const child = childEnvironment(ns, authority, { RHYTHM_CLOUD_API_URL: 'http://127.0.0.1:4001' });
  assert.equal(child.RHYTHM_CLOUD_API_URL, sandboxApi);
});

for (const [index, key] of ['OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT',
  'RHYTHM_OPENCODE_BIN', 'RHYTHM_OPENCODE_BIN_DIR', 'RHYTHM_MCP_SERVER_BIN', 'ANTHROPIC_CLI_VERSION'].entries()) {
  test(`sandbox-port-c${index + 24}: inherited ${key} cannot bypass fixture custody`, async (t) => {
    // Regression: explicit database/config/executable settings override HOME and signed bundle defaults.
    const authority = fixture(t);
    const ns = await loadAgentServer(authority);
    const child = childEnvironment(ns, authority, { [key]: '/operator-runtime/must-not-be-used' });
    assert.equal(child[key], undefined);
    assert.equal(child.XDG_DATA_HOME, join(authority.root, 'xdg-data'));
    assert.equal(child.OPENCODE_CONFIG_DIR, join(authority.root, 'opencode-config'));
  });
}

test('sandbox-port-c31: validated synthetic actor carries native coexistence authority', async (t) => {
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const actor = ns.loadQualificationSyntheticActor({
    manifestPath: authority.manifestPath,
    userDataPath: join(authority.root, 'electron-user-data'),
  });
  assert.deepEqual(actor.sandboxPorts, sandboxPorts);
});

for (const [index, key] of ['RHYTHM_ENGRAPH_MANAGER_CONFIG_FILE', 'RHYTHM_ENGRAPH_HOME_DIR'].entries()) {
  test(`sandbox-port-c${index + 32}: inherited ${key} cannot escape fixture HOME`, async (t) => {
    // Regression: Engraph's startup hook reads explicit config/home overrides before any test runs.
    const authority = fixture(t);
    const ns = await loadAgentServer(authority);
    const child = childEnvironment(ns, authority, { [key]: '/operator-runtime/must-not-be-used' });
    assert.equal(child[key], undefined);
    assert.equal(child.HOME, join(authority.root, 'home'));
  });
}

test('sandbox-port-c34: ordinary launches preserve explicit Engraph configuration', async (t) => {
  const authority = fixture(t, { manifest: false });
  const ns = await loadAgentServer(authority);
  const inherited = {
    RHYTHM_ENGRAPH_MANAGER_CONFIG_FILE: '/operator-config-unused.json',
    RHYTHM_ENGRAPH_HOME_DIR: '/operator-home-unused',
  };
  const child = childEnvironment(ns, authority, inherited);
  for (const [key, value] of Object.entries(inherited)) assert.equal(child[key], value);
});

test('sandbox-port-c35: inherited temporary paths cannot escape the synthetic fixture', async (t) => {
  // Regression: the engine eagerly uses os.tmpdir()/opencode, even for --version.
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  const inherited = { TMPDIR: '/operator-runtime/tmpdir', TMP: '/operator-runtime/tmp', TEMP: '/operator-runtime/temp' };
  const child = childEnvironment(ns, authority, inherited);
  for (const key of Object.keys(inherited)) assert.equal(child[key], join(authority.root, 'tmp'));
});

test('sandbox-port-c36: synthetic temporary storage exists privately before the child starts', async (t) => {
  const authority = fixture(t);
  const ns = await loadAgentServer(authority);
  childEnvironment(ns, authority);
  const temporary = join(authority.root, 'tmp');
  const info = lstatSync(temporary);
  assert.equal(info.isDirectory(), true);
  assert.equal(info.isSymbolicLink(), false);
  assert.equal(info.mode & 0o777, 0o700);
  assert.equal(info.uid, process.getuid());
  assert.equal(realpathSync(temporary), temporary);
  // A normal owned restart accepts the same directory rather than replacing it.
  assert.equal(childEnvironment(ns, authority).TMPDIR, temporary);
});

test('sandbox-port-c37: ordinary launches preserve temporary settings without creating fixture storage', async (t) => {
  const authority = fixture(t, { manifest: false });
  const ns = await loadAgentServer(authority);
  const inherited = { TMPDIR: '/ordinary/tmpdir', TMP: '/ordinary/tmp', TEMP: '/ordinary/temp' };
  const child = childEnvironment(ns, authority, inherited);
  for (const [key, value] of Object.entries(inherited)) assert.equal(child[key], value);
  assert.equal(existsSync(join(authority.root, 'tmp')), false);
});

test('sandbox-port-c38: a symlinked synthetic temporary directory is refused', async (t) => {
  // Regression: an existing fixture/tmp link can defeat the environment's lexical containment.
  const authority = fixture(t);
  const target = join(authority.root, 'alternate');
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, join(authority.root, 'tmp'));
  const ns = await loadAgentServer(authority);
  assert.throws(() => childEnvironment(ns, authority), /qualification temporary directory/i);
  assert.equal(lstatSync(target).mode & 0o777, 0o700);
});

test('sandbox-port-c39: non-private synthetic temporary storage is refused rather than adopted', async (t) => {
  const authority = fixture(t);
  mkdirSync(join(authority.root, 'tmp'), { mode: 0o755 });
  chmodSync(join(authority.root, 'tmp'), 0o755);
  const ns = await loadAgentServer(authority);
  assert.throws(() => childEnvironment(ns, authority), /qualification temporary directory/i);
});
