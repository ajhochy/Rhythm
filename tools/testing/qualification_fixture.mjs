import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { provisionQualificationPluginDependencies } from './qualification_plugin_dependencies.mjs';
import { snapshotQualificationHermesRuntime } from '../../apps/electron/src/qualification-hermes-runtime.mjs';
import { resolveHermesBackendArtifact } from '../../apps/electron/src/hermes-backend-artifact.mjs';
import { seedQualificationHermesHistory } from './qualification_hermes_history.mjs';
import { profileKeyFor } from '../../apps/electron/src/colony-preferences.mjs';
import { QUALIFICATION_SANDBOX_PORTS, qualificationRuntimePorts } from '../../apps/shared/qualification-runtime-ports.mjs';
import { assertQualificationModelLoan, provisionQualificationModelLoan,
  provisionQualificationAnthropicModelLoan } from '../../apps/electron/src/qualification-model-loan.mjs';

function owned(file, mode, directory = false) {
  const st = lstatSync(file);
  if (realpathSync(file) !== file || st.isSymbolicLink() || st.uid !== process.getuid()
    || (st.mode & 0o777) !== mode || (directory ? !st.isDirectory() : !st.isFile() || st.nlink !== 1))
    throw new Error('Qualification fixture must use private owned canonical files');
}

/** Read only explicit startup authority; never discover or copy an operator profile. */
export function readQualificationFixture(manifestPath, expectedRevision) {
  if (typeof manifestPath !== 'string' || !manifestPath.startsWith('/private/tmp/') || resolve(manifestPath) !== manifestPath)
    throw new Error('Qualification fixture manifest must be canonical private tmp');
  owned(manifestPath, 0o600);
  const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (m.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(m.sourceRevision) || m.sourceRevision !== expectedRevision
    || !m.fixtureRoot?.startsWith('/private/tmp/') || resolve(m.fixtureRoot) !== m.fixtureRoot
    || manifestPath !== join(m.fixtureRoot, 'manifest.json') || m.dbPath !== join(m.fixtureRoot, 'rhythm.db')
    || !/^[a-f0-9]{64}$/.test(m.tokenSha256) || !Number.isSafeInteger(m.ownerUserId) || m.ownerUserId <= 0
    || m.publicUserSeed?.id !== m.ownerUserId || !m.publicUserSeed.email?.endsWith('.invalid')
    || m.publicUserSeed.googleSub !== `qualification-fixture:${m.ownerId}`
    || m.syntheticActor?.tokenPath !== join(m.fixtureRoot, 'actor-token'))
    throw new Error('Qualification fixture authority binding invalid');
  const ports = qualificationRuntimePorts(m);
  if (ports && m.relayLoopback !== undefined && (m.relayLoopback?.url !== `ws://127.0.0.1:${ports.relay}/relay/uplink`
    || !/^[a-f0-9]{64}$/.test(m.relayLoopback?.bearer)))
    throw new Error('Qualification relay must use the sandbox relay port and a private fixture bearer');
  owned(m.fixtureRoot, 0o700, true);
  const userDataPath = join(m.fixtureRoot, 'electron-user-data');
  owned(userDataPath, 0o700, true);
  owned(m.syntheticActor.tokenPath, 0o600);
  const token = readFileSync(m.syntheticActor.tokenPath, 'utf8');
  const expiresAt = Date.parse(m.syntheticActor.expiresAt);
  if (!/^[a-f0-9]{64}$/.test(token) || createHash('sha256').update(token).digest('hex') !== m.tokenSha256
    || !Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 86_400_000)
    throw new Error('Qualification fixture bearer invalid or expired');
  if (m.secondaryActor !== undefined) {
    const b = m.secondaryActor, seed = b?.publicUserSeed;
    if (b?.tokenPath !== join(m.fixtureRoot, 'actor-b-token') || typeof b.ownerId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.ownerId)
      || b.ownerId === m.ownerId || !Number.isSafeInteger(seed?.id) || seed.id <= 0 || seed.id === m.ownerUserId
      || !seed.email?.endsWith('.invalid') || seed.googleSub !== `qualification-fixture:${b.ownerId}` || !/^[a-f0-9]{64}$/.test(b.tokenSha256))
      throw new Error('Qualification secondary actor binding invalid');
    owned(b.tokenPath, 0o600);
    const second = readFileSync(b.tokenPath, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(second) || second === token || createHash('sha256').update(second).digest('hex') !== b.tokenSha256)
      throw new Error('Qualification secondary actor bearer invalid');
  }
  if (existsSync(m.dbPath)) owned(m.dbPath, 0o600);
  if (m.profileSeedPath) {
    if (m.profileSeedPath !== join(m.fixtureRoot, 'profiles.json')) throw new Error('Qualification profile seed escaped fixture');
    owned(m.profileSeedPath, 0o600);
  }
  if (m.syntheticActor.approvalSigner) {
    const signer = m.syntheticActor.approvalSigner;
    const signerRoot = join(m.fixtureRoot, 'approval-signer');
    if (signer.privateKeyPath !== join(signerRoot, 'key.pk8') || signer.capabilityPath !== join(signerRoot, 'capability'))
      throw new Error('Qualification approval signer escaped fixture');
    owned(signerRoot, 0o700, true); owned(signer.privateKeyPath, 0o600); owned(signer.capabilityPath, 0o600);
    const key = readFileSync(signer.privateKeyPath), capability = readFileSync(signer.capabilityPath, 'utf8');
    const jwk = createPublicKey(createPrivateKey({ key, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' });
    const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
    if (jwk.crv !== 'P-256' || publicKey !== signer.publicKey || !/^[A-Za-z0-9_-]{43}$/.test(capability)
      || createHash('sha256').update(key).digest('hex') !== signer.privateKeySha256
      || createHash('sha256').update(capability).digest('hex') !== signer.capabilitySha256)
      throw new Error('Qualification approval signer bytes differ');
  }
  if (m.syntheticActor.hermesRuntime) {
    const ref = m.syntheticActor.hermesRuntime;
    if (ref.manifestPath !== join(m.fixtureRoot, 'hermes-runtime.json') || !/^[a-f0-9]{64}$/.test(ref.manifestSha256))
      throw new Error('Qualification Hermes runtime manifest escaped fixture');
    owned(ref.manifestPath, 0o600);
    if (createHash('sha256').update(readFileSync(ref.manifestPath)).digest('hex') !== ref.manifestSha256)
      throw new Error('Qualification Hermes runtime manifest changed');
  }
  if (m.syntheticActor.hermesIntentSessions !== undefined) {
    const ids = m.syntheticActor.hermesIntentSessions, nonce = String(ids?.ownedSessionId ?? '').replace(/^smoke-/, '');
    if (!ids || Object.keys(ids).length !== 3 || !/^[0-9a-f-]{36}$/.test(nonce) || ids.ownedSessionId !== `smoke-${nonce}`
      || ids.staleSessionId !== `smoke-stale-${nonce}` || ids.foreignSessionId !== `smoke-foreign-${nonce}`)
      throw new Error('Qualification Hermes intent sessions invalid');
  }
  assertQualificationModelLoan(m);
  return { manifest: m, userDataPath };
}

export function createQualificationFixture(sourceRevision, {
  hermesRuntimeRoot = process.env.RHYTHM_QUALIFICATION_HERMES_RUNTIME_ROOT,
  hermesBackendArtifactRoot = process.env.RHYTHM_QUALIFICATION_HERMES_BACKEND_ARTIFACT_DIR,
} = {}) {
  if (!/^[a-f0-9]{40}$/.test(sourceRevision)) throw new Error('Exact source revision required');
  if (hermesRuntimeRoot && hermesBackendArtifactRoot) throw new Error('Select one Hermes backend source for qualification');
  const relayPort = process.env.RHYTHM_QUALIFICATION_RELAY_LOOPBACK_PORT;
  if (relayPort !== undefined && relayPort !== String(QUALIFICATION_SANDBOX_PORTS.relay))
    throw new Error('Qualification relay must use the approved sandbox port');
  const fixtureRoot = mkdtempSync('/private/tmp/rhythm-ai-fixture-');
  const ownerId = randomUUID();
  const ownerUserId = 1;
  const token = randomBytes(32).toString('hex');
  for (const directory of ['electron-user-data', 'home', 'opencode-config', 'logs']) mkdirSync(join(fixtureRoot, directory), { mode: 0o700 });
  // No hosted model may be reachable without a loan: the engine's keyless built-in `opencode` provider (free hosted
  // models) became Rhythm's managed small_model (keyless = cheap) and is also the engine's own title fallback, so every
  // new chat's title call left the machine. Global config, so engine PATCHes that append disabled_providers keep it.
  mkdirSync(join(fixtureRoot, 'xdg-config', 'opencode'), { recursive: true, mode: 0o700 });
  writeFileSync(join(fixtureRoot, 'xdg-config', 'opencode', 'opencode.json'),
    JSON.stringify({ $schema: 'https://opencode.ai/config.json', disabled_providers: ['opencode'] }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  // A reviewed public package payload is optional; failure leaves this fresh fixture unpublished.
  const pluginDependencies = provisionQualificationPluginDependencies(fixtureRoot);
  const tokenPath = join(fixtureRoot, 'actor-token');
  writeFileSync(tokenPath, token, { mode: 0o600, flag: 'wx' });
  // A second synthetic identity B, signed in only through the in-app account chooser (never at launch).
  const secondOwnerId = randomUUID(), secondToken = randomBytes(32).toString('hex');
  const secondTokenPath = join(fixtureRoot, 'actor-b-token');
  writeFileSync(secondTokenPath, secondToken, { mode: 0o600, flag: 'wx' });
  const profileSeedPath = join(fixtureRoot, 'profiles.json');
  const profiles = ['secretary', 'workflow-orchestrator', 'coding-agent', 'verification-gate'].map(id => ({
    id, revision: 3, label: `[smoke] ${id}`, icon: 'hub', enabled: true, isAgent: true,
    systemPrompt: 'Work only within the explicit disposable qualification workspace. Never send external messages. Ask before commands or edits.',
    allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: '{"read":"allow","edit":"ask","bash":"ask"}',
    allowedDelegatesJson: '[]', modelProvider: 'openai', modelId: 'gpt-6-luna', ocAgent: id,
    sessionSelectable: true, schedulable: true, reasoningEffort: 'low', autoApproveActions: false,
  }));
  // Keep the captured MCP scopes: the one-time obsidian backfill would add an MCP the fixture engine never has.
  writeFileSync(profileSeedPath, JSON.stringify({ profiles, preserveCapturedProfileSemantics: true }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  const signerRoot = join(fixtureRoot, 'approval-signer'); mkdirSync(signerRoot, { mode: 0o700 });
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const privateKey = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64');
  const privateKeyPath = join(signerRoot, 'key.pk8'), capabilityPath = join(signerRoot, 'capability');
  const capability = randomBytes(32).toString('base64url');
  writeFileSync(privateKeyPath, privateKey, { mode: 0o600, flag: 'wx' });
  writeFileSync(capabilityPath, capability, { mode: 0o600, flag: 'wx' });
  const approvalSigner = { privateKeyPath, capabilityPath, publicKey,
    privateKeySha256: createHash('sha256').update(privateKey).digest('hex'),
    capabilitySha256: createHash('sha256').update(capability).digest('hex') };
  const manifest = { schemaVersion: 1, sourceRevision, fixtureRoot, dbPath: join(fixtureRoot, 'rhythm.db'), ownerId, ownerUserId,
    sandboxPorts: { ...QUALIFICATION_SANDBOX_PORTS },
    ...(pluginDependencies ? { pluginDependencies } : {}),
    tokenSha256: createHash('sha256').update(token).digest('hex'), profileSeedPath,
    publicUserSeed: { id: ownerUserId, name: `[smoke] ${ownerId}`, email: `${ownerId}@qualification.invalid`, googleSub: `qualification-fixture:${ownerId}`, timezone: 'UTC' },
    syntheticActor: { tokenPath, expiresAt: new Date(Date.now() + 23 * 3_600_000).toISOString(), approvalSigner },
    secondaryActor: { ownerId: secondOwnerId, tokenPath: secondTokenPath, tokenSha256: createHash('sha256').update(secondToken).digest('hex'),
      publicUserSeed: { id: ownerUserId + 1, name: `[smoke] ${secondOwnerId}`, email: `${secondOwnerId}@qualification.invalid`,
        googleSub: `qualification-fixture:${secondOwnerId}`, timezone: 'UTC' } } };
  // Test-only relay hop (packaged-w5-relay-uplink-hop.spec.ts): the app dials a loopback stub the spec starts on this port.
  if (relayPort !== undefined) {
    manifest.relayLoopback = { url: `ws://127.0.0.1:${relayPort}/relay/uplink`, bearer: randomBytes(32).toString('hex') };
  }
  if (hermesRuntimeRoot) {
    const runtime = snapshotQualificationHermesRuntime(hermesRuntimeRoot);
    manifest.syntheticActor.hermesIntentSessions = seedQualificationHermesHistory(fixtureRoot, runtime);
    const manifestPath = join(fixtureRoot, 'hermes-runtime.json');
    const bytes = JSON.stringify(runtime, null, 2) + '\n';
    writeFileSync(manifestPath, bytes, { mode: 0o600, flag: 'wx' });
    manifest.syntheticActor.hermesRuntime = { manifestPath, manifestSha256: createHash('sha256').update(bytes).digest('hex') };
  }
  if (hermesBackendArtifactRoot) {
    const bundledBackend = resolveHermesBackendArtifact(hermesBackendArtifactRoot);
    manifest.syntheticActor.hermesIntentSessions = seedQualificationHermesHistory(fixtureRoot, bundledBackend, { bundled: true });
  }
  const manifestPath = join(fixtureRoot, 'manifest.json');
  const colonyRoot = join(fixtureRoot, 'electron-user-data', 'colony');
  const colonyProfiles = join(colonyRoot, 'profiles');
  const colonyProfile = join(colonyProfiles, profileKeyFor(`http://127.0.0.1:${manifest.sandboxPorts.api}`, String(ownerUserId)));
  for (const directory of [colonyRoot, colonyProfiles, colonyProfile]) mkdirSync(directory, { mode: 0o700 });
  const colonySources = { rhythm: { enabled: true, paths: { database: manifest.dbPath } } };
  if (hermesRuntimeRoot || hermesBackendArtifactRoot) colonySources.hermes = { enabled: true, paths: { home: join(fixtureRoot, 'hermes-home') } };
  writeFileSync(join(colonyProfile, 'preferences.json'), JSON.stringify({ v: 1, enabled: true, sources: colonySources }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  readQualificationFixture(manifestPath, sourceRevision);
  return manifestPath;
}

/** The only creator-side loan entry point: reuse the full fixture authority before any credential read or write. */
export function provisionQualificationFixtureModelLoan(options) {
  return provisionQualificationModelLoan({ ...options, readFixture: readQualificationFixture });
}

export function provisionQualificationFixtureAnthropicModelLoan(options) {
  return provisionQualificationAnthropicModelLoan({ ...options, readFixture: readQualificationFixture });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.stdout.write(createQualificationFixture(process.argv[2]) + '\n');
