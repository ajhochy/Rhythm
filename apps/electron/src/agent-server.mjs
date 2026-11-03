// Ports the Electron/React reference client to have Flutter's exact "the desktop app spawns and
// owns the local api_server" behavior (apps/desktop_flutter/lib/app/core/server/
// api_server_service.dart + agent_server_controller.dart) — apps/electron had none of this before;
// every renderer live-mode call previously assumed some OTHER process (usually
// `tools/dev/sandbox.sh`) was already running api_server.
//
// Reuse a healthy Rhythm runtime without taking ownership. Only stop children we spawned.
// Hermetic smoke runs remain isolated by their explicit RHYTHM_LIVE_* URLs plus isolated HOME and
// RHYTHM_SHELL_USER_DATA; main.mjs never starts this service for --smoke runs.
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { normalizeRemoteProductionApiBase } from '../../shared/production-api-base.mjs';
import { capabilityMaterial } from './human-approval-main-signer.mjs';
import { createQualificationApprovalSigner } from './qualification-approval-signer.mjs';
import { assertQualificationModelLoan } from './qualification-model-loan.mjs';
import { qualificationRuntimePorts } from '../../shared/qualification-runtime-ports.mjs';

const run = promisify(execFile);
const electronRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @typedef {'nodeNotFound' | 'bundleNotFound' | 'spawnThrew' | 'healthCheckTimeout' | 'lostConnection' | 'approvalCredentialsUnavailable' | 'portConflict' | 'startupFailed' | 'stopFailed'} AgentServerFailureReason
 * @typedef {'electron' | 'external' | 'none'} AgentServerOwnership
 * @typedef {{ configured: boolean, source: 'preference' | 'environment_override', workstreamsEnabled: boolean, managedContextExports: boolean }} ManualWorkstreamsLaunch
 * @typedef {{ status: 'starting' | 'ready' | 'failed' | 'stopping' | 'stopped', ownership: AgentServerOwnership, owned: boolean, failureReason: AgentServerFailureReason | null, stderrTail: string | null, errorMessage: string | null, manualWorkstreamsLaunch: ManualWorkstreamsLaunch | null }} AgentServerStatus
 * @typedef {{ executable: string, args: string[], workingDir: string, mcpRolesDir: string | undefined }} ServerEntry
 */

/**
 * Prefix every output line, including several lines in one chunk and a line split across chunks.
 * @param {string} prefix
 */
export function linePrefixer(prefix) {
  let atLineStart = true;
  return (/** @type {Buffer | string} */ chunk) => {
    let out = '';
    for (const piece of String(chunk).split(/(?<=\n)/)) {
      if (atLineStart && piece) out += prefix;
      out += piece;
      if (piece) atLineStart = piece.endsWith('\n');
    }
    return out;
  };
}

// Validate the private exact-build authority before selecting any listener or probe.
// An invalid sandbox manifest must never fall back to the operator's runtime.
const qualificationPorts = qualificationRuntimePorts(readQualificationFixtureManifest()?.manifest);
if (process.env.RHYTHM_QUALIFICATION_SANDBOX === '1' && !qualificationPorts) throw new Error('Qualification sandbox ports require explicit synthetic fixture authority');
export const AGENT_SERVER_PORT = qualificationPorts?.api ?? 4001;
export const AGENT_SERVER_ENGINE_PORT = qualificationPorts?.engine ?? 4096;
export const AGENT_SERVER_BASE_URL = `http://127.0.0.1:${AGENT_SERVER_PORT}`;

/** apps/desktop_flutter/lib/app/core/server/api_server_service.dart:487-501 — GUI apps on macOS
 * launch with a minimal PATH, so a bare `which node` misses Homebrew/nvm installs. */
export async function findNode(executablePath = process.execPath) {
  const bundledNode = resolve(dirname(dirname(executablePath)), 'Resources/node/bin/node');
  if (existsSync(bundledNode)) return bundledNode;
  for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
    if (existsSync(candidate)) return candidate;
  }
  for (const shell of ['/bin/zsh', '/bin/bash']) {
    try {
      const { stdout } = await run(shell, ['-l', '-c', 'which node']);
      const path = stdout.trim();
      if (path && existsSync(path)) return path;
    } catch { /* try the next shell */ }
  }
  return null;
}

/** api_server_service.dart:548-590: prefer the detached production payload, otherwise walk up to
 * source only for development. A packaged Rhythm executable fails closed when its payload is
 * missing instead of accidentally depending on a nearby checkout.
 * @param {string} nodePath
 * @param {string} executablePath
 * @returns {ServerEntry | null}
 */
export function findServerEntry(nodePath, executablePath = process.execPath) {
  const resourcesDir = resolve(dirname(dirname(executablePath)), 'Resources');
  const packagedApiServer = resolve(resourcesDir, 'api_server');
  const packagedCandidate = resolve(packagedApiServer, 'dist/server.js');
  if (existsSync(packagedCandidate)) {
    return { executable: nodePath, args: [packagedCandidate], workingDir: packagedApiServer, mcpRolesDir: resolve(packagedApiServer, '.mcp-roles') };
  }
  if (basename(executablePath) === 'Rhythm') return null;
  let candidate = electronRoot;
  for (let depth = 0; depth < 12; depth += 1) {
    const apiServerDir = resolve(candidate, 'apps/api_server');
    if (existsSync(join(apiServerDir, 'src/server.ts'))) {
      const npx = existsSync(join(dirname(nodePath), 'npx')) ? join(dirname(nodePath), 'npx') : 'npx';
      return { executable: npx, args: ['tsx', 'src/server.ts'], workingDir: apiServerDir, mcpRolesDir: undefined };
    }
    const parent = dirname(candidate);
    if (parent === candidate) break;
    candidate = parent;
  }
  return null;
}

/** @param {{manifestPath?: string, buildIdentityPath?: string}} [options] */
function readQualificationFixtureManifest({ manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST, buildIdentityPath = resolve(dirname(dirname(process.execPath)), 'Resources/api_server/build-identity.json') } = {}) {
  if (manifestPath) {
    /** @param {string} p @param {number} mode @param {boolean} [directory] */
    const owned = (p, mode, directory = false) => {
      const st = lstatSync(p);
      if (realpathSync(p) !== p || st.isSymbolicLink() || (directory ? !st.isDirectory() : !st.isFile()) || st.uid !== process.getuid?.() || (!directory && st.nlink!==1) || (st.mode & 0o777) !== mode) throw new Error('qualification fixture ownership invalid');
    };
    if (!manifestPath.startsWith('/private/tmp/') || resolve(manifestPath) !== manifestPath) throw new Error('qualification fixture manifest path invalid');
    owned(dirname(manifestPath), 0o700, true); owned(manifestPath, 0o600);
    const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const build = JSON.parse(readFileSync(buildIdentityPath, 'utf8'));
    if (m.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(m.sourceRevision) || build.schemaVersion !== 1 || build.sourceRevision !== m.sourceRevision ||
        !/^[a-f0-9]{64}$/.test(m.tokenSha256) || !m.ownerId || !Number.isSafeInteger(m.ownerUserId) || m.ownerUserId <= 0 ||
        typeof m.fixtureRoot !== 'string' || !m.fixtureRoot.startsWith('/private/tmp/') || resolve(m.fixtureRoot) !== m.fixtureRoot || m.dbPath !== join(m.fixtureRoot, 'rhythm.db')) throw new Error('qualification fixture build or scope invalid');
    owned(m.fixtureRoot, 0o700, true);
    try { const db=lstatSync(m.dbPath); if(!db.isFile() || db.isSymbolicLink() || realpathSync(m.dbPath)!==m.dbPath || db.uid!==process.getuid?.() || db.nlink!==1 || (db.mode & 0o077)!==0)throw new Error('qualification fixture database ownership invalid'); } catch(e){if(!(e && typeof e==='object' && 'code' in e && e.code==='ENOENT'))throw e;}
    if(m.syntheticActor){
      const actor=m.syntheticActor,expiry=Date.parse(actor.expiresAt);
      if(actor.tokenPath!==join(m.fixtureRoot,'actor-token') || !/^qualification-fixture:[A-Za-z0-9_-]{1,128}$/.test(m.publicUserSeed?.googleSub) ||
        !/^[^@\s]+@[^@\s]+\.invalid$/.test(m.publicUserSeed?.email) || !Number.isFinite(expiry) || expiry<=Date.now() || expiry>Date.now()+86_400_000)
        throw new Error('qualification synthetic actor scope invalid');
      owned(actor.tokenPath,0o600);
      const token=readFileSync(actor.tokenPath,'utf8');
      if(!/^[a-f0-9]{64}$/.test(token) || createHash('sha256').update(token).digest('hex')!==m.tokenSha256)
        throw new Error('qualification synthetic actor token invalid');
      assertQualificationModelLoan(m);
      /** @type {{token:string,userId:number}|undefined} */
      let secondary;
      if(m.secondaryActor!==undefined){
        // Test-only identity B: same private-file rules, distinct user, subject and bearer bytes.
        const b=m.secondaryActor,seed=b?.publicUserSeed;
        if(b?.tokenPath!==join(m.fixtureRoot,'actor-b-token') || typeof b.ownerId!=='string' || !/^[A-Za-z0-9_-]{1,128}$/.test(b.ownerId) || b.ownerId===m.ownerId ||
          !Number.isSafeInteger(seed?.id) || seed.id<=0 || seed.id===m.ownerUserId || seed.googleSub!==`qualification-fixture:${b.ownerId}` ||
          !/^[^@\s]+@[^@\s]+\.invalid$/.test(seed.email) || !/^[a-f0-9]{64}$/.test(b.tokenSha256))
          throw new Error('qualification secondary actor scope invalid');
        owned(b.tokenPath,0o600);
        const second=readFileSync(b.tokenPath,'utf8');
        if(!/^[a-f0-9]{64}$/.test(second) || second===token || createHash('sha256').update(second).digest('hex')!==b.tokenSha256)
          throw new Error('qualification secondary actor token invalid');
        secondary={token:second,userId:seed.id};
      }
      return {manifest:m,token,secondary};
    }
    return {manifest:m,token:null};
  }
  return null;
}

/** @param {{manifestPath?: string, buildIdentityPath?: string, userDataPath?: string}} [options] */
export function loadQualificationSyntheticActor(options = {}) {
  const fixture=readQualificationFixtureManifest(options);
  if(!fixture?.token)return null;
  const userDataPath=options.userDataPath ?? process.env.RHYTHM_SHELL_USER_DATA;
  if(userDataPath!==join(fixture.manifest.fixtureRoot,'electron-user-data'))throw new Error('qualification synthetic actor userData path invalid');
  const userData=lstatSync(userDataPath);
  if(realpathSync(userDataPath)!==userDataPath || !userData.isDirectory() || userData.isSymbolicLink() || userData.uid!==process.getuid?.() || (userData.mode&0o777)!==0o700)
    throw new Error('qualification synthetic actor userData ownership invalid');
  if(['auth-session.bin','remote-attach-grant.bin','server-config.json'].some(name=>existsSync(join(userDataPath,name))))
    throw new Error('qualification synthetic actor userData contains regular account state');
  const approvalSigner=fixture.manifest.syntheticActor.approvalSigner
    ? createQualificationApprovalSigner({
      manifestPath:options.manifestPath ?? process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST ?? '',
      readAuthority:()=>readQualificationFixtureManifest(options),
    }) : undefined;
  const sandboxPorts = qualificationRuntimePorts(fixture.manifest);
  return Object.freeze({token:fixture.token,ownerUserId:fixture.manifest.ownerUserId,fixtureRoot:fixture.manifest.fixtureRoot,
    ...(sandboxPorts ? { sandboxPorts } : {}),
    ...(approvalSigner?{approvalSigner}:{}),...(fixture.secondary?{secondary:Object.freeze(fixture.secondary)}:{})});
}

// TEST-ONLY sign-in for the disposable qualification fixture. Reachable only when main verified a private,
// exact-build synthetic actor (RHYTHM_QUALIFICATION_FIXTURE_MANIFEST); never Google, never a real account.
// The fixture's "account chooser" file picks which synthetic identity the Google button signs in, the same
// choice a human makes in Google's own account picker outside the app.
/** @param {string} fixtureRoot @returns {'A' | 'B'} */
export function qualificationSignInChoice(fixtureRoot) {
  const path = join(fixtureRoot, 'sign-in-actor');
  let stat;
  try { stat = lstatSync(path); } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return 'A';
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.uid !== process.getuid?.()
    || (stat.mode & 0o777) !== 0o600 || realpathSync(path) !== path) throw new Error('qualification account choice ownership invalid');
  const choice = readFileSync(path, 'utf8');
  if (choice !== 'A' && choice !== 'B') throw new Error('qualification account choice invalid');
  return choice;
}

/**
 * @param {{ actor: { token: string, ownerUserId: number, fixtureRoot: string, secondary?: { token: string, userId: number } },
 *   apiBase: string, fetcher: (url: string, init?: RequestInit) => Promise<Response> }} options
 * @returns {Promise<import('./google-oauth-core.mjs').DesktopAuthLoginResponse>}
 */
export async function signInQualificationActor({ actor, apiBase, fetcher }) {
  const choice = qualificationSignInChoice(actor.fixtureRoot);
  const chosen = choice === 'A' ? { token: actor.token, userId: actor.ownerUserId } : actor.secondary;
  if (!chosen) throw new Error('qualification secondary actor unavailable');
  // A's fixture bearer is the authority that makes the chosen synthetic bearer a valid local session.
  const selected = await fetcher(`${apiBase}/qualification-fixtures/actor-session`, {
    method: 'POST', headers: { Authorization: `Bearer ${actor.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ actor: choice }),
  });
  if (!selected.ok) throw new Error('qualification account session unavailable');
  const me = await fetcher(`${apiBase}/auth/me`, { headers: { Authorization: `Bearer ${chosen.token}` } });
  if (!me.ok) throw new Error('qualification synthetic actor session unavailable');
  /** @type {{ user?: import('./google-oauth-core.mjs').DesktopAuthLoginResponse['user'] }} */
  const { user } = await me.json();
  if (user?.id !== chosen.userId || typeof user.email !== 'string' || !user.email.endsWith('.invalid'))
    throw new Error('qualification synthetic actor identity mismatch');
  return { sessionToken: chosen.token, user: /** @type {import('./google-oauth-core.mjs').DesktopAuthLoginResponse['user']} */ (user) };
}

export function electronDbPath() {
  const fixture=readQualificationFixtureManifest();
  if(fixture)return fixture.manifest.dbPath;
  const supportDir = join(homedir(), 'Library/Application Support/Rhythm Electron');
  return join(supportDir, 'rhythm.db');
}
export function legacyFlutterDbPath() { return join(homedir(), 'Library/Application Support/Rhythm/rhythm.db'); }

/**
 * The qualification fixture's optional loopback relay stub (manifest.relayLoopback). Only an exact
 * ws://127.0.0.1:<port>/relay/uplink URL with a 64-hex bearer is honored; anything else leaves the uplink off.
 * @param {any} manifest
 * @returns {{url: string, bearer: string} | null}
 */
export function qualificationRelayLoopback(manifest) {
  const relay = manifest?.relayLoopback;
  if (!relay || typeof relay.url !== 'string' || typeof relay.bearer !== 'string') return null;
  const match = /^ws:\/\/127\.0\.0\.1:(\d{4,5})\/relay\/uplink$/.exec(relay.url);
  const port = match ? Number(match[1]) : 0;
  if (port < 1024 || port > 65535 || !/^[a-f0-9]{64}$/.test(relay.bearer)) return null;
  const sandboxPorts = qualificationRuntimePorts(manifest);
  if (sandboxPorts && port !== sandboxPorts.relay) throw new Error('Qualification relay port differs from sandbox authority');
  return { url: relay.url, bearer: relay.bearer };
}

/** @param {unknown} value */
export function relayUplinkUrlForProductionApiBase(value) {
  const base = new URL(normalizeRemoteProductionApiBase(value));
  base.protocol = 'wss:';
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/relay/uplink`;
  return base.toString();
}

/**
 * Resolve the pair only for a child this process owns. A caller-provided value
 * for either member is an explicit launch override, including explicit-off and
 * intentionally contradictory values; the device preference never repairs it.
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {unknown} configured
 * @returns {ManualWorkstreamsLaunch}
 */
export function manualWorkstreamsLaunchForEnvironment(baseEnv, configured) {
  const hasEnvironmentOverride = Object.hasOwn(baseEnv, 'RHYTHM_WORKSTREAMS_ENABLED')
    || Object.hasOwn(baseEnv, 'RHYTHM_MANAGED_CONTEXT_EXPORTS');
  if (hasEnvironmentOverride) {
    return {
      configured: configured === true,
      source: 'environment_override',
      workstreamsEnabled: baseEnv.RHYTHM_WORKSTREAMS_ENABLED === 'true',
      managedContextExports: baseEnv.RHYTHM_MANAGED_CONTEXT_EXPORTS === '1',
    };
  }
  return {
    configured: configured === true,
    source: 'preference',
    workstreamsEnabled: configured === true,
    managedContextExports: configured === true,
  };
}

/**
 * api_server_service.dart:46-92 field-for-field, adapted to Electron's persisted main-process
 * session. The restored session is paired with only the validated selected API base; explicit relay
 * configuration, including an intentional empty value, never receives it automatically.
 * @param {{ baseEnv: NodeJS.ProcessEnv, port: number, enginePort: number, dbPathValue: string, humanApprovalPublicKey: string, humanApprovalCapabilitySha256: string, bridgeRegistrarSha256?: string | undefined, mcpRolesDir: string | undefined, relaySessionToken?: string | undefined, relayProductionApiBase?: string | undefined, manualWorkstreamsPreference?: boolean | undefined }} options
 */
export function buildEnvironment({ baseEnv, port, enginePort, dbPathValue, humanApprovalPublicKey, humanApprovalCapabilitySha256, bridgeRegistrarSha256, mcpRolesDir, relaySessionToken, relayProductionApiBase, manualWorkstreamsPreference = false }) {
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) if (key.startsWith('HUMAN_APPROVAL_')) delete env[key];
  for (const key of Object.keys(env)) if (key.startsWith('RHYTHM_AGENT_BRIDGE_')) delete env[key];
  env.PORT = String(port);
  env.RHYTHM_OPENCODE_ENGINE_PORT = String(enginePort);
  env.DB_PATH = dbPathValue;
  if(baseEnv.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST){
    const m=readQualificationFixtureManifest({manifestPath:baseEnv.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST})?.manifest;
    if(!m)throw new Error('qualification fixture missing');
    if(electronDbPath()!==dbPathValue)throw new Error('qualification database differs');
    env.DB_CLIENT='sqlite';
    if(m.syntheticActor){
      // These explicit overrides take precedence over HOME/XDG or the signed bundle.
      // Leaving them inherited defeats fixture data and executable custody.
      for (const key of ['OPENCODE_DB', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT',
        'RHYTHM_OPENCODE_BIN', 'RHYTHM_OPENCODE_BIN_DIR', 'RHYTHM_MCP_SERVER_BIN', 'ANTHROPIC_CLI_VERSION',
        'RHYTHM_ENGRAPH_MANAGER_CONFIG_FILE', 'RHYTHM_ENGRAPH_HOME_DIR']) delete env[key];
      const ports = qualificationRuntimePorts(m);
      if (ports) {
        env.PORT = String(ports.api);
        env.RHYTHM_OPENCODE_ENGINE_PORT = String(ports.engine);
        env.RHYTHM_MOBILE_GATEWAY_PORT = String(ports.gateway);
        const apiBase = `http://127.0.0.1:${ports.api}`;
        for (const key of ['RHYTHM_AGENT_URL', 'RHYTHM_API_URL', 'RHYTHM_API_BASE', 'RHYTHM_PRODUCTION_API_URL', 'PROD_API_URL', 'RHYTHM_CLOUD_API_URL']) env[key] = apiBase;
      }
      env.HOME=join(m.fixtureRoot,'home');
      // Engine imports create os.tmpdir()/opencode before command handling.
      // Keep attachments and other temporary work away from the running app.
      const temporary = join(m.fixtureRoot, 'tmp');
      try { mkdirSync(temporary, { mode: 0o700 }); }
      catch (error) { if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error; }
      const temporaryInfo = lstatSync(temporary);
      if (!temporaryInfo.isDirectory() || temporaryInfo.isSymbolicLink() || realpathSync(temporary) !== temporary
        || temporaryInfo.uid !== process.getuid?.() || (temporaryInfo.mode & 0o777) !== 0o700)
        throw new Error('qualification temporary directory ownership invalid');
      env.TMPDIR = temporary;
      env.TMP = temporary;
      env.TEMP = temporary;
      delete env.RHYTHM_RELAY_URLS;delete env.RHYTHM_RELAY_BEARER;
      // Test-only relay hop: a fixture-declared loopback stub, never an inherited or production relay.
      const relay=qualificationRelayLoopback(m);if(relay){env.RHYTHM_RELAY_URLS=relay.url;env.RHYTHM_RELAY_BEARER=relay.bearer;}
      delete env.RHYTHM_ELECTRON_MIGRATE_LEGACY;
      // A fixture must not inherit provider credentials or auth-file pointers from the operator shell.
      for(const key of Object.keys(env))if(/(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|AUTH)(?:_|$)/.test(key) ||
        /^(?:AWS|AZURE|CLOUDSDK|GOOGLE_APPLICATION)_/.test(key))delete env[key];
      if(mcpRolesDir)env.MCP_ROLES_DIR=mcpRolesDir;else delete env.MCP_ROLES_DIR;
    }
    env.XDG_CONFIG_HOME=join(m.fixtureRoot,'xdg-config');
    // The engine derives its data/cache/state dirs (opencode.db, auth.json, logs) from
    // these, else from HOME: config alone left the 0.18.69 qualification engine
    // writing the user's regular ~/.local/share/opencode/opencode.db.
    env.XDG_DATA_HOME=join(m.fixtureRoot,'xdg-data');
    env.XDG_CACHE_HOME=join(m.fixtureRoot,'xdg-cache');
    env.XDG_STATE_HOME=join(m.fixtureRoot,'xdg-state');
    env.RHYTHM_MANAGED_COMMANDS_DIR=join(m.fixtureRoot,'opencode-config','commands');
    env.RHYTHM_API_LOG_PATH=join(m.fixtureRoot,'logs','api_server.log'); // not the user's ~/Library/Logs/Rhythm
    env.OPENCODE_TEST_HOME=join(m.fixtureRoot,'engine-home');
    env.OPENCODE_CONFIG_DIR=join(m.fixtureRoot,'opencode-config');
    env.RHYTHM_MANAGED_SKILLS_DIR=join(env.OPENCODE_CONFIG_DIR,'skills');
    env.RHYTHM_LEGACY_MANAGED_SKILLS_DIR=join(m.fixtureRoot,'legacy-managed-skills');
    env.RHYTHM_OPENCODE_CONFIG_PATH=join(env.OPENCODE_CONFIG_DIR,'opencode.json');
    env.RHYTHM_ORG_INSTRUCTIONS_FILE=join(env.OPENCODE_CONFIG_DIR,'rhythm-org-instructions.md');
    env.MEMORY_VAULT_PATH=join(m.fixtureRoot,'memory');env.MEMORY_VAULT_SUBDIR='';
    env.LIVE_ARTIFACT_STORAGE_DIR=join(m.fixtureRoot,'live-artifacts');
    env.RHYTHM_DECISION_ROUTER_FILE=join(m.fixtureRoot,'decision-router.json');
    env.RHYTHM_ACCOUNTS_FILE=join(m.fixtureRoot,'anthropic-accounts.json');env.RHYTHM_OPENAI_ACCOUNTS_FILE=join(m.fixtureRoot,'openai-accounts.json');
  }
  env.AGENT_LOCAL = 'true';
  env.RHYTHM_LOCAL_RENDERER_ORIGINS = 'rhythm://app';
  // Research Projects are on for the Electron desktop; an explicit caller value still wins.
  if (!Object.hasOwn(baseEnv, 'RHYTHM_RESEARCH_PROJECTS_ENABLED')) env.RHYTHM_RESEARCH_PROJECTS_ENABLED = 'true';
  const manualWorkstreamsLaunch = manualWorkstreamsLaunchForEnvironment(baseEnv, manualWorkstreamsPreference);
  // The saved device choice only fills a wholly absent launch pair. Any explicit
  // environment value, including an explicit-off or contradictory pair, is the
  // launch authority and remains byte-for-byte intact in the child environment.
  if (manualWorkstreamsLaunch.source === 'preference' && manualWorkstreamsLaunch.workstreamsEnabled) {
    env.RHYTHM_WORKSTREAMS_ENABLED = 'true';
    env.RHYTHM_MANAGED_CONTEXT_EXPORTS = '1';
  }
  env.HUMAN_APPROVAL_PUBLIC_KEY = humanApprovalPublicKey;
  env.HUMAN_APPROVAL_CAPABILITY_SHA256 = humanApprovalCapabilitySha256;
  if (typeof bridgeRegistrarSha256 === 'string' && /^[a-f0-9]{64}$/.test(bridgeRegistrarSha256)) {
    env.RHYTHM_AGENT_BRIDGE_REGISTRAR_SHA256 = bridgeRegistrarSha256;
  }
  if (mcpRolesDir && !env.MCP_ROLES_DIR) env.MCP_ROLES_DIR = mcpRolesDir;
  const hasExplicitRelayConfiguration = Object.hasOwn(baseEnv, 'RHYTHM_RELAY_URLS') || Object.hasOwn(baseEnv, 'RHYTHM_RELAY_BEARER');
  if (!hasExplicitRelayConfiguration && typeof relaySessionToken === 'string' && relaySessionToken.length > 0 && typeof relayProductionApiBase === 'string') {
    try {
      env.RHYTHM_RELAY_URLS = relayUplinkUrlForProductionApiBase(relayProductionApiBase);
      env.RHYTHM_RELAY_BEARER = relaySessionToken;
    } catch {
      // Invalid persisted config disables only the relay; the local runtime still starts.
    }
  }
  return env;
}

/** @param {string} baseUrl @param {AbortSignal} [signal] */
export async function checkHealth(baseUrl, signal = AbortSignal.timeout(2_000)) {
  try {
    const response = await fetch(`${baseUrl}/health`, { signal });
    return response.ok;
  } catch { return false; }
}

/** Recognize Rhythm, rather than treating an arbitrary HTTP 200 as a usable server. */
export async function runningRhythmRuntime(signal = AbortSignal.timeout(2_000)) {
  try {
    const [apiResponse, engineResponse] = await Promise.all([
      fetch(`${AGENT_SERVER_BASE_URL}/health`, { signal }),
      fetch(`http://127.0.0.1:${AGENT_SERVER_ENGINE_PORT}/global/health`, { signal }),
    ]);
    if (!apiResponse.ok || !engineResponse.ok) return false;
    const [api, engine] = await Promise.all([apiResponse.json(), engineResponse.json()]);
    return api?.service === 'rhythm-api-server' && api?.status === 'ok'
      && engine?.healthy === true && typeof engine.version === 'string';
  } catch { return false; }
}

/** Why the readiness probe is failing, for the give-up log line. Only runs once, on timeout:
 * the health probe itself is a boolean by design and a failure used to name neither half. */
export async function describeRuntimeProbe(signal = AbortSignal.timeout(2_000)) {
  const describe = async (/** @type {string} */ url) => {
    try {
      const response = await fetch(url, { signal });
      if (!response.ok) return `HTTP ${response.status}`;
      return JSON.stringify(await response.json()).slice(0, 200);
    } catch (error) { return `unreachable (${error instanceof Error ? error.message : String(error)})`; }
  };
  const [api, engine] = await Promise.all([
    describe(`${AGENT_SERVER_BASE_URL}/health`),
    describe(`http://127.0.0.1:${AGENT_SERVER_ENGINE_PORT}/global/health`),
  ]);
  return `api :${AGENT_SERVER_PORT} -> ${api}; engine :${AGENT_SERVER_ENGINE_PORT} -> ${engine}`;
}

/** Bind rather than HTTP-probe: even a non-HTTP listener is a conflict. No PID discovery.
 * @param {number} port @returns {Promise<boolean>} */
export async function portAvailable(port) {
  // macOS can permit a wildcard bind beside a loopback listener; check both families explicitly.
  for (const host of ['127.0.0.1', '::1']) {
    const available = await new Promise((resolvePromise, reject) => {
    const probe = createServer();
    probe.once('error', (error) => {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EADDRINUSE') resolvePromise(false);
      else reject(error);
    });
      probe.listen({ port, host, exclusive: true }, () => probe.close((error) => error ? reject(error) : resolvePromise(true)));
    });
    if (!available) return false;
  }
  return true;
}

const STDERR_MAX_LINES = 20;
const STDERR_MAX_LINE_CHARS = 200;

export class AgentServerService {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #process;
  #usingExisting = false;
  /** @type {AgentServerOwnership} */
  #ownership = 'none';
  #shuttingDown = false;
  /** @type {string[]} */
  #stderrLines = [];
  /** @type {AgentServerStatus['status']} */
  #status = 'starting';
  /** @type {Promise<AgentServerStatus> | undefined} */
  #starting;
  /** @type {Promise<void> | undefined} */
  #stopping;
  /** @type {Promise<{ ok: true } | { ok: false, reason: string, code?: string, status?: AgentServerStatus }> | undefined} */
  #restarting;
  #generation = 0;
  /** A freshly installed, freshly signed bundle's FIRST launch is far slower than a warm one
   * (Gatekeeper scan, Keychain ACL prompts, cold Chromium network service). 8s killed a runtime
   * that was in fact healthy 5s before the deadline — see
   * docs/ai/runs/2026-09-21-desktop-agents-never-start.md. Env override exists for tests. */
  #readyBudgetMs = Number(process.env.RHYTHM_AGENT_READY_BUDGET_MS) || 45_000;
  /** Every pre-spawn await is bounded: a step wedged behind a macOS prompt fails visibly instead of
   * leaving a windowless app. The approval helper keeps its own 120s Keychain window plus slack. */
  #preSpawnBudgetMs = Number(process.env.RHYTHM_AGENT_PRESPAWN_BUDGET_MS) || 15_000;
  #capabilityBudgetMs = Number(process.env.RHYTHM_AGENT_PRESPAWN_BUDGET_MS) || 125_000;
  #abort = new AbortController();
  #release = () => {};
  /** @type {AgentServerFailureReason | undefined} */
  #failureReason;
  /** @type {string | undefined} */
  #errorMessage;
  /** @type {Set<(status: AgentServerStatus) => void>} */
  #listeners = new Set();
  /** @type {(() => Promise<{ token?: string, productionApiBase?: string } | undefined> | { token?: string, productionApiBase?: string } | undefined) | undefined} */
  #relayConfigurationProvider;
  /** @type {string | undefined} */
  #bridgeRegistrarSecret;
  /** @type {ManualWorkstreamsLaunch | undefined} */
  #manualWorkstreamsLaunch;
  /** @type {(() => Promise<boolean | undefined> | boolean | undefined) | undefined} */
  #manualWorkstreamsPreferenceProvider;

  /** @param {{ relayConfigurationProvider?: (() => Promise<{ token?: string, productionApiBase?: string } | undefined> | { token?: string, productionApiBase?: string } | undefined) | undefined, manualWorkstreamsPreferenceProvider?: (() => Promise<boolean | undefined> | boolean | undefined) | undefined }} [options] */
  constructor({ relayConfigurationProvider, manualWorkstreamsPreferenceProvider } = {}) {
    this.#relayConfigurationProvider = relayConfigurationProvider;
    this.#manualWorkstreamsPreferenceProvider = manualWorkstreamsPreferenceProvider;
  }

  /** @returns {AgentServerStatus} */
  get status() {
    return {
      status: this.#status,
      ownership: this.#ownership,
      owned: this.#ownership === 'electron',
      failureReason: this.#failureReason ?? null,
      stderrTail: this.#stderrTail(),
      errorMessage: this.#errorMessage ?? null,
      manualWorkstreamsLaunch: this.#ownership === 'electron' ? this.#manualWorkstreamsLaunch ?? null : null,
    };
  }

  bridgeRegistrar() {
    if (this.#usingExisting || this.#status !== 'ready' || !this.#process || !this.#bridgeRegistrarSecret) return undefined;
    return { secret: this.#bridgeRegistrarSecret, baseUrl: AGENT_SERVER_BASE_URL, port: AGENT_SERVER_PORT };
  }

  /** @param {(status: AgentServerStatus) => void} listener */
  onStatusChange(listener) { this.#listeners.add(listener); return () => this.#listeners.delete(listener); }

  #emit() { const snapshot = this.status; for (const listener of this.#listeners) listener(snapshot); }

  /** @param {string} line */
  #appendStderr(line) {
    this.#stderrLines.push(line.slice(0, STDERR_MAX_LINE_CHARS));
    if (this.#stderrLines.length > STDERR_MAX_LINES) this.#stderrLines.shift();
  }

  #stderrTail() { return this.#stderrLines.length ? this.#stderrLines.join('\n') : null; }

  /** @param {AgentServerFailureReason} reason @param {string} errorMessage */
  #setFailed(reason, errorMessage) {
    this.#status = 'failed';
    this.#failureReason = reason;
    this.#errorMessage = errorMessage;
    this.#emit();
  }

  start() {
    if (this.#shuttingDown) return Promise.resolve(this.status);
    if (this.#starting) return this.#starting;
    if (this.#process || this.#usingExisting || this.#stopping) return Promise.resolve(this.status);
    this.#abort = new AbortController();
    this.#starting = this.#start(this.#generation).catch((error) => {
      this.reportStartupFailure(error);
      return this.status;
    }).finally(() => { this.#starting = undefined; });
    return this.#starting;
  }

  /** @param {unknown} error */
  reportStartupFailure(error) {
    this.#appendStderr(error instanceof Error ? error.message : String(error));
    const stalled = /** @type {{ stalledStep?: string } | undefined} */ (error)?.stalledStep;
    this.#setFailed('startupFailed', stalled
      ? `Rhythm's local runtime startup stalled while ${stalled}. Answer any pending macOS prompt, then Retry.`
      : 'Rhythm could not start its local runtime. Check disk permissions, then quit and reopen Rhythm to retry.');
  }

  /** @template T @param {Promise<T> | T} step @param {string} label @param {number} [budgetMs] @returns {Promise<T>} */
  #bounded(step, label, budgetMs = this.#preSpawnBudgetMs) {
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    const stalled = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`startup stalled ${label} after ${budgetMs}ms`), { stalledStep: label })), budgetMs);
    });
    return /** @type {Promise<T>} */ (Promise.race([step, stalled])).finally(() => clearTimeout(timer));
  }

  /** @param {number} generation */
  async #start(generation) {
    this.#stderrLines = [];
    this.#status = 'starting';
    this.#failureReason = undefined;
    this.#errorMessage = undefined;
    this.#bridgeRegistrarSecret = undefined;
    this.#manualWorkstreamsLaunch = undefined;
    this.#emit();

    const qualificationFixture=Boolean(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST);
    if(qualificationFixture)electronDbPath(); // Validate the immutable exact-build authority before probing or adopting anything.
    const actor=qualificationFixture ? loadQualificationSyntheticActor() : null;
    const syntheticActor=Boolean(actor);

    const occupied = [];
    for (const port of [AGENT_SERVER_PORT, AGENT_SERVER_ENGINE_PORT, ...(qualificationPorts ? [qualificationPorts.gateway] : [])]) {
      if (!await this.#bounded(portAvailable(port), `checking port ${port}`)) occupied.push(port);
    }
    if (occupied.length) {
      if(qualificationFixture){
        this.#setFailed('portConflict', `Qualification fixture requires vacant API and engine ports ${occupied.join(' / ')}.`);
        return this.status;
      }
      const healthy = await runningRhythmRuntime();
      if (generation !== this.#generation) return this.status;
      if (healthy) {
        this.#usingExisting = true;
        this.#ownership = 'external';
        this.#status = 'ready';
        this.#emit();
      } else {
        this.#setFailed('portConflict', `Local runtime port ${occupied.join(' / ')} is in use, but the Rhythm API and engine are not both healthy. Quit the conflicting server, then reopen Rhythm. Nothing was stopped.`);
      }
      return this.status;
    }
    if (generation !== this.#generation) return this.status;

    let material={humanApprovalPublicKey:'',humanApprovalCapabilitySha256:''};
    if(actor?.approvalSigner){
      try {
        material=await this.#bounded(actor.approvalSigner.capabilityMaterial(), 'reading the qualification approval identity', this.#capabilityBudgetMs);
      } catch(error){
        this.#appendStderr(error instanceof Error ? error.message : String(error));
        this.#setFailed('approvalCredentialsUnavailable','The private qualification approval identity is unavailable.');
        return this.status;
      }
    }else if(!syntheticActor){
      try {
        material = await this.#bounded(capabilityMaterial(), 'reading the approval identity', this.#capabilityBudgetMs);
      } catch (error) {
        this.#appendStderr(error instanceof Error ? error.message : String(error));
        this.#setFailed('approvalCredentialsUnavailable', 'Rhythm could not access its approval identity. Complete any macOS Keychain authorization, then retry.');
        return this.status;
      }
    }

    const nodePath = await this.#bounded(findNode(), 'locating Node.js');
    if (!nodePath) {
      this.#setFailed('nodeNotFound', "Couldn't find Node.js on this Mac. Install Node 20 or newer from nodejs.org and try again.");
      return this.status;
    }

    const serverInfo = findServerEntry(nodePath);
    if (!serverInfo) {
      this.#setFailed('bundleNotFound', 'The CLI server bundle is missing from this Rhythm install. Please reinstall Rhythm from the latest release.');
      return this.status;
    }

    const targetDbPath = electronDbPath();
    await this.#bounded(mkdir(dirname(targetDbPath), { recursive: true }), 'creating the data folder');
    const legacyDb = legacyFlutterDbPath();
    if (!qualificationFixture && !existsSync(targetDbPath) && process.env.RHYTHM_ELECTRON_MIGRATE_LEGACY === '1' && existsSync(legacyDb)) {
      const migrationScript = resolve(serverInfo.workingDir, 'scripts/migrate_desktop_db.mjs');
      await run(nodePath, [migrationScript, legacyDb, targetDbPath, resolve(dirname(targetDbPath), 'migration-receipt.json')], { cwd: serverInfo.workingDir, timeout: 120_000, maxBuffer: 256 * 1024 });
    }
    if (generation !== this.#generation) return this.status;

    let relayConfiguration;
    try {
      relayConfiguration = await this.#bounded(this.#relayConfigurationProvider?.(), 'reading relay settings');
    } catch {
      // A failed secure-store/config read leaves the uplink disabled; never log bearer material.
      relayConfiguration = undefined;
    }
    if (generation !== this.#generation) return this.status;

    let manualWorkstreamsPreference = false;
    try {
      manualWorkstreamsPreference = (await this.#bounded(this.#manualWorkstreamsPreferenceProvider?.(), 'reading manual workstreams preference')) === true;
    } catch {
      // A local preference read failure is safely equivalent to the default off.
      manualWorkstreamsPreference = false;
    }
    if (generation !== this.#generation) return this.status;
    const manualWorkstreamsLaunch = manualWorkstreamsLaunchForEnvironment(process.env, manualWorkstreamsPreference);

    const env = buildEnvironment({
      baseEnv: process.env,
      port: AGENT_SERVER_PORT,
      enginePort: AGENT_SERVER_ENGINE_PORT,
      dbPathValue: targetDbPath,
      humanApprovalPublicKey: material.humanApprovalPublicKey,
      humanApprovalCapabilitySha256: material.humanApprovalCapabilitySha256,
      bridgeRegistrarSha256: (() => {
        this.#bridgeRegistrarSecret = randomBytes(32).toString('base64url');
        return createHash('sha256').update(this.#bridgeRegistrarSecret).digest('hex');
      })(),
      mcpRolesDir: serverInfo.mcpRolesDir,
      relaySessionToken: relayConfiguration?.token,
      relayProductionApiBase: relayConfiguration?.productionApiBase,
      manualWorkstreamsPreference,
    });

    try {
      this.#process = spawn(serverInfo.executable, [...serverInfo.args, `--parent-pid=${process.pid}`], {
        cwd: serverInfo.workingDir,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.#ownership = 'electron';
      this.#manualWorkstreamsLaunch = manualWorkstreamsLaunch;
    } catch (error) {
      this.#appendStderr(error instanceof Error ? error.message : String(error));
      this.#setFailed('spawnThrew', "Couldn't start the local runtime process. Quit and reopen Rhythm to retry. See technical details below.");
      return this.status;
    }

    const proc = this.#process;
    const prefixOut = linePrefixer('[api_server] ');
    const prefixErr = linePrefixer('[api_server] ');
    const stdout = (/** @type {Buffer} */ chunk) => { process.stdout.write(prefixOut(chunk)); };
    const stderr = (/** @type {Buffer} */ chunk) => {
      process.stderr.write(prefixErr(chunk));
      for (const line of String(chunk).split('\n')) if (line.trim()) this.#appendStderr(line);
    };
    const onError = (/** @type {Error} */ error) => {
      this.#appendStderr(error.message);
      if (!proc.pid) this.#release();
      this.#setFailed('spawnThrew', 'The local runtime process failed. Quit and reopen Rhythm to retry.');
    };
    const onExit = (/** @type {number | null} */ code) => {
      const stopping = this.#status === 'stopping';
      this.#release();
      if (stopping) { this.#status = 'stopped'; this.#emit(); }
      else this.#setFailed('lostConnection', `The local runtime exited (${code}). Quit and reopen Rhythm to retry.`);
    };
    this.#release = () => {
      proc.stdout?.off('data', stdout); proc.stderr?.off('data', stderr);
      proc.off('exit', onExit); proc.off('error', onError);
      if (this.#process === proc) this.#process = undefined;
      this.#bridgeRegistrarSecret = undefined;
      this.#manualWorkstreamsLaunch = undefined;
      this.#abort.abort();
    };
    proc.on('error', onError); proc.on('exit', onExit);
    proc.stdout?.on('data', stdout); proc.stderr?.on('data', stderr);

    const ready = await this.#waitForReady();
    if (generation !== this.#generation || this.#process !== proc || this.#status !== 'starting') return this.status;
    if (!ready) {
      this.#appendStderr(`health probe at give-up: ${await describeRuntimeProbe().catch((error) => String(error))}`);
      await this.stopGracefully();
      this.#setFailed('healthCheckTimeout', `The local runtime did not respond within ${Math.round(this.#readyBudgetMs / 1000)} seconds. Quit and reopen Rhythm to retry.`);
      return this.status;
    }
    this.#status = 'ready';
    this.#emit();
    return this.status;
  }

  /** Bounded wall-clock health budget, including requests (a naive 40 x (200ms + 2s) could take
   * 88s). Owned-child shutdown can add up to 4s after timeout. No automatic restart. */
  async #waitForReady() {
    const deadline = Date.now() + this.#readyBudgetMs;
    while (this.#process && this.#status === 'starting' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(200, deadline - Date.now())));
      const remaining = deadline - Date.now();
      if (remaining <= 0 || this.#abort.signal.aborted) break;
      if (await runningRhythmRuntime(AbortSignal.any([this.#abort.signal, AbortSignal.timeout(Math.min(2_000, remaining))]))) return true;
    }
    return false;
  }

  markLostConnection() {
    if (this.#status === 'ready') this.#setFailed('lostConnection', 'The agent server stopped responding. Restart to bring it back.');
  }

  /** Restart only a child this service spawned; adopted runtimes are never signaled. */
  restart() {
    if (this.#restarting) return this.#restarting;
    if (this.#usingExisting || this.#ownership === 'external') {
      return Promise.resolve({ ok: false, reason: 'adopted', code: 'runtime_unowned' });
    }
    if (this.#shuttingDown) {
      return Promise.resolve({ ok: false, reason: 'shutting_down', code: 'shutting_down' });
    }
    const starting = this.#starting;
    const hadOwnedChild = Boolean(this.#process);
    // A timed-out owned child is already stopped, but its engine grandchild can still hold 4096.
    const waitForPorts = hadOwnedChild || this.#ownership === 'electron';
    this.#restarting = (async () => {
      if (hadOwnedChild || starting) await this.stopGracefully();
      await starting?.catch(() => {});
      if (this.#shuttingDown) return { ok: false, reason: 'shutting_down', code: 'shutting_down' };
      if (waitForPorts && !await this.#waitForRuntimePortsReleased()) {
        this.#setFailed('portConflict', 'The previous local runtime is still releasing its ports. Wait a moment, then Retry local runtime.');
        return { ok: false, reason: 'ports_not_released', code: 'ports_not_released', status: this.status };
      }
      if (this.#shuttingDown) return { ok: false, reason: 'shutting_down', code: 'shutting_down' };
      const status = await this.start();
      /** @type {{ ok: true } | { ok: false, reason: string, status: AgentServerStatus }} */
      const result = status.status === 'ready'
        ? { ok: true }
        : { ok: false, reason: 'startup_failed', status };
      return result;
    })().finally(() => { this.#restarting = undefined; });
    return this.#restarting;
  }

  async #waitForRuntimePortsReleased() {
    const deadline = Date.now() + (Number(process.env.RHYTHM_AGENT_RESTART_PORT_BUDGET_MS) || 5_000);
    while (Date.now() < deadline) {
      if (await portAvailable(AGENT_SERVER_PORT) && await portAvailable(AGENT_SERVER_ENGINE_PORT)) return true;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(100, deadline - Date.now())));
    }
    return portAvailable(AGENT_SERVER_PORT).then(async (apiFree) => apiFree && await portAvailable(AGENT_SERVER_ENGINE_PORT));
  }

  stopForQuit() {
    this.#shuttingDown = true;
    return this.stopGracefully();
  }

  /** Signal only the exact ChildProcess spawned here; retain ownership until observed exit. */
  stopGracefully() {
    if (this.#stopping) return this.#stopping;
    this.#stopping = this.#stopOwned().finally(() => { this.#stopping = undefined; });
    return this.#stopping;
  }

  async #stopOwned() {
    this.#generation++;
    this.#abort.abort();
    if (this.#usingExisting) {
      this.#usingExisting = false;
      this.#ownership = 'none';
      this.#bridgeRegistrarSecret = undefined;
      this.#status = 'stopped';
      this.#emit();
      return;
    }
    const proc = this.#process;
    if (!proc) {
      if (this.#status === 'starting') { this.#status = 'stopped'; this.#emit(); }
      return;
    }
    this.#status = 'stopping'; this.#failureReason = undefined; this.#errorMessage = undefined; this.#emit();
    for (const signal of /** @type {const} */ (['SIGTERM', 'SIGKILL'])) {
      if (this.#process !== proc) return;
      await new Promise((resolvePromise) => {
        const finish = () => { clearTimeout(timer); proc.off('exit', finish); resolvePromise(undefined); };
        const timer = setTimeout(finish, 2_000);
        proc.once('exit', finish);
        try { proc.kill(signal); } catch (error) { this.#appendStderr(String(error)); finish(); }
      });
    }
    if (this.#process === proc) this.#setFailed('stopFailed', 'The owned local runtime did not exit. Quit Rhythm and check the process before reopening.');
  }

  stop() {
    this.#generation++;
    this.#abort.abort();
    if (this.#usingExisting) {
      this.#usingExisting = false;
      this.#ownership = 'none';
      this.#bridgeRegistrarSecret = undefined;
      this.#status = 'stopped';
      this.#emit();
      return;
    }
    if (!this.#process) return;
    this.#status = 'stopping'; this.#emit();
    try { this.#process.kill('SIGTERM'); }
    catch (error) { this.#appendStderr(String(error)); this.#setFailed('stopFailed', 'The owned runtime could not be stopped. Quit Rhythm and check the process before reopening.'); }
  }
}
