import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import * as url from 'node:url';
import * as util from 'node:util';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';
import { assertForkWorkspaceResolution, createForkBuildInputAttestation } from '../../../tools/build/assert-fork-workspace-resolution.mjs';

const repo = path.resolve(import.meta.dirname, '../../..');
const packageSource = fs.readFileSync(path.join(repo, 'apps/electron/scripts/package-mac.mjs'), 'utf8');
const identitySource = fs.readFileSync(path.join(repo, 'tools/testing/write_org_evaluation_live_identity.mjs'), 'utf8');
const guardSource = fs.readFileSync(path.join(repo, 'tools/build/assert-fork-workspace-resolution.mjs'), 'utf8');
const revision = 'a'.repeat(40);
const tree = 'b'.repeat(40);
const refusal = /workspace|fork|canonical|outside|source|resolution|symlink|dependency/i;

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function link(target, destination) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  try { fs.unlinkSync(destination); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  fs.symlinkSync(target, destination, 'dir');
}

function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'fork-resolution-contract-')));
  // The qualification runner supplies its private TMPDIR and retains these small
  // owned metadata fixtures as evidence. This contract performs no recursive cleanup.
  const repoRoot = path.join(root, 'checkout');
  const fork = path.join(repoRoot, 'apps/opencode_fork');
  const manifests = {
    core: { name: '@opencode-ai/core', exports: { './*': './src/*.ts' } },
    plugin: { name: '@opencode-ai/plugin', dependencies: { '@opencode-ai/sdk': 'workspace:*' } },
    script: { name: '@opencode-ai/script', exports: { '.': './src/index.ts' } },
    'sdk/js': { name: '@opencode-ai/sdk' },
    app: { name: '@opencode-ai/app', scripts: { build: 'vite build' }, devDependencies: { vite: '1.0.0' },
      dependencies: { '@opencode-ai/core': 'workspace:*', '@opencode-ai/sdk': 'workspace:*' } },
    opencode: { name: 'opencode', devDependencies: { '@opencode-ai/core': 'workspace:*' }, dependencies: {
      '@opencode-ai/plugin': 'workspace:*',
      '@opencode-ai/script': 'workspace:*', '@opencode-ai/sdk': 'workspace:*', 'fixture-auth-plugin': '1.0.0',
    } },
  };
  const packages = Object.fromEntries(Object.entries(manifests).map(([relative, manifest]) => [manifest.name, path.join(fork, 'packages', relative)]));
  // The real fork root shares the engine's package name. SDK matches overlapping globs.
  const rootManifest = { name: 'opencode', private: true, workspaces: ['packages/*', 'packages/sdk/*', 'packages/sdk/js'],
    devDependencies: { '@opencode-ai/script': 'workspace:*', '@opencode-ai/plugin': 'workspace:*', '@opencode-ai/sdk': 'workspace:*' } };
  write(path.join(fork, 'package.json'), JSON.stringify(rootManifest));
  for (const [relative, manifest] of Object.entries(manifests)) {
    const directory = path.join(fork, 'packages', relative);
    write(path.join(directory, 'package.json'), JSON.stringify(manifest));
    write(path.join(directory, 'src/index.ts'), `export const fixture = ${JSON.stringify(manifest.name)};\n`);
    fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
  }
  const coreSource = path.join(packages['@opencode-ai/core'], 'src/util/effect-flock.ts');
  write(coreSource, 'export const fixtureLockPolicy = "owned";\n');
  for (const [directory, manifest] of [[fork, rootManifest], ...Object.entries(manifests).map(([relative, manifest]) => [path.join(fork, 'packages', relative), manifest])]) {
    fs.mkdirSync(path.join(directory, 'node_modules'), { recursive: true });
    for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) {
      if (packages[name]) link(packages[name], path.join(directory, 'node_modules', name));
    }
  }
  const externalModules = path.join(root, 'installed-dependencies/auth-container/node_modules');
  const external = path.join(externalModules, 'fixture-auth-plugin');
  write(path.join(external, 'package.json'), JSON.stringify({ name: 'fixture-auth-plugin', version: '1.0.0', dependencies: { '@opencode-ai/plugin': '*' } }));
  write(path.join(external, 'index.js'), 'export const installedFixture = true;\n');
  link(packages['@opencode-ai/plugin'], path.join(externalModules, '@opencode-ai/plugin'));
  link(external, path.join(packages.opencode, 'node_modules/fixture-auth-plugin'));
  const vite = path.join(root, 'installed-dependencies/vite-container/node_modules/vite');
  write(path.join(vite, 'package.json'), JSON.stringify({ name: 'vite', version: '1.0.0', bin: { vite: 'bin/vite.js' } }));
  write(path.join(vite, 'bin/vite.js'), '// Inert Vite fixture; never executed.\n');
  fs.chmodSync(path.join(vite, 'bin/vite.js'), 0o755);
  link(vite, path.join(packages['@opencode-ai/app'], 'node_modules/vite'));
  const viteBin = path.join(packages['@opencode-ai/app'], 'node_modules/.bin/vite');
  fs.mkdirSync(path.dirname(viteBin), { recursive: true });
  fs.symlinkSync(path.join(vite, 'bin/vite.js'), viteBin);
  const electronRoot = path.join(repoRoot, 'apps/electron');
  fs.mkdirSync(electronRoot, { recursive: true });
  const resources = path.join(root, 'Rhythm.app/Contents/Resources');
  const engine = path.join(packages.opencode, 'dist/opencode-darwin-arm64/bin/opencode');
  const destination = path.join(resources, 'opencode_bin/opencode');
  const identity = path.join(repoRoot, 'apps/api_server/dist/org-evaluation-live-build-identity.json');
  for (const entry of ['org_evaluation_runtime', 'org_evaluation_worker_entry']) {
    write(path.join(repoRoot, `apps/api_server/src/services/${entry}.ts`), 'export {};\n');
    write(path.join(repoRoot, `apps/api_server/dist/services/${entry}.js`), 'module.exports = {};\n');
  }
  write(identity, 'previous identity must survive refusal\n');
  return { root, repoRoot, fork, packages, coreSource, externalModules, external, vite, viteBin, electronRoot, resources, engine, destination, identity };
}

function foreignPackage(f, name, { divergent = false } = {}) {
  const original = f.packages[name];
  const destination = path.join(f.root, 'foreign-checkout', name.replaceAll('/', '_'));
  fs.cpSync(original, destination, { recursive: true, dereference: false });
  if (divergent) write(path.join(destination, 'src/index.ts'), 'export const fixture = "foreign source";\n');
  return destination;
}

function replaceCore(f, options) {
  link(foreignPackage(f, '@opencode-ai/core', options), path.join(f.packages.opencode, 'node_modules/@opencode-ai/core'));
}

// Regression caught: a provenance-stamped binary can silently bundle another checkout.
test('fork resolution accepts exact local workspaces, overlapping globs, shared root name and an external dependency', (t) => {
  const f = fixture(t);
  const first = assertForkWorkspaceResolution({ repoRoot: f.repoRoot });
  assert.equal(typeof first, 'object');
  assert.notEqual(first, null);
  assert.equal(JSON.stringify(first), JSON.stringify(assertForkWorkspaceResolution({ repoRoot: f.repoRoot })));
});

test('fork resolution records a dangling AGENTS.md documentation link without following it', (t) => {
  const f = fixture(t);
  fs.symlinkSync('missing-documentation.md', path.join(f.fork, 'AGENTS.md'));
  const receipt = assertForkWorkspaceResolution({ repoRoot: f.repoRoot });
  assert.deepEqual(receipt.workspaceSymlinks.find(({ path: entry }) => entry === 'AGENTS.md'), {
    path: 'AGENTS.md', link: 'missing-documentation.md', target: null,
  });
});

for (const divergent of [false, true]) {
  test(`fork resolution rejects ${divergent ? 'divergent' : 'byte-identical'} foreign core despite matching package name`, (t) => {
    const f = fixture(t);
    replaceCore(f, { divergent });
    assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
  });

  test(`fork resolution follows a shared node_modules link and rejects its ${divergent ? 'divergent' : 'same-byte'} foreign core`, (t) => {
    const f = fixture(t);
    const installed = path.join(f.packages.opencode, 'node_modules');
    const sharedModules = path.join(f.root, 'foreign-installed-node_modules');
    fs.renameSync(installed, sharedModules);
    fs.symlinkSync(sharedModules, installed, 'dir');
    link(foreignPackage(f, '@opencode-ai/core', { divergent }), path.join(sharedModules, '@opencode-ai/core'));
    assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
  });
}

for (const [label, importer, name] of [
  ['root script', null, '@opencode-ai/script'],
  ['root sdk', null, '@opencode-ai/sdk'],
  ['engine script', 'opencode', '@opencode-ai/script'],
  ['app core', '@opencode-ai/app', '@opencode-ai/core'],
  ['plugin sdk', '@opencode-ai/plugin', '@opencode-ai/sdk'],
]) {
  test(`fork resolution rejects ${label} escape`, (t) => {
    const f = fixture(t);
    link(foreignPackage(f, name), path.join(importer ? f.packages[importer] : f.fork, 'node_modules', name));
    assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
  });
}

test('fork resolution rejects a transitive external auth package workspace escape', (t) => {
  const f = fixture(t);
  link(foreignPackage(f, '@opencode-ai/plugin'), path.join(f.externalModules, '@opencode-ai/plugin'));
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution rejects external dependency ancestor fallback into foreign workspace', (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.externalModules, '@opencode-ai/plugin'));
  link(foreignPackage(f, '@opencode-ai/plugin'), path.join(f.root, 'installed-dependencies/node_modules/@opencode-ai/plugin'));
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution does not bypass a nearest foreign shadow with a valid root link', (t) => {
  const f = fixture(t);
  link(f.packages['@opencode-ai/core'], path.join(f.fork, 'node_modules/@opencode-ai/core'));
  replaceCore(f);
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution refuses a dangling nearest workspace link rather than falling through', (t) => {
  const f = fixture(t);
  link(f.packages['@opencode-ai/core'], path.join(f.fork, 'node_modules/@opencode-ai/core'));
  link(path.join(f.root, 'missing-core'), path.join(f.packages.opencode, 'node_modules/@opencode-ai/core'));
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution rejects duplicate declared workspace names', (t) => {
  const f = fixture(t);
  write(path.join(f.fork, 'packages/duplicate-core/package.json'), JSON.stringify({ name: '@opencode-ai/core' }));
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution refuses a missing required workspace devDependency', (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.packages.opencode, 'node_modules/@opencode-ai/core'));
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution rejects a declared workspace directory that escapes the fork', (t) => {
  const f = fixture(t);
  const externalCore = path.join(f.root, 'external-declared-core');
  fs.renameSync(f.packages['@opencode-ai/core'], externalCore);
  fs.symlinkSync(externalCore, f.packages['@opencode-ai/core'], 'dir');
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution rejects a workspace source file symlink outside its canonical root', (t) => {
  const f = fixture(t);
  const foreign = path.join(f.root, 'foreign-lock.ts');
  write(foreign, fs.readFileSync(f.coreSource));
  fs.unlinkSync(f.coreSource);
  fs.symlinkSync(foreign, f.coreSource);
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution rejects a critical core file symlink even to another local source file', (t) => {
  const f = fixture(t);
  const alternate = path.join(f.packages['@opencode-ai/core'], 'src/util/alternate.ts');
  write(alternate, fs.readFileSync(f.coreSource));
  fs.unlinkSync(f.coreSource);
  fs.symlinkSync(alternate, f.coreSource);
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

for (const relative of ['script/build.ts', 'bunfig.toml']) {
  test(`fork resolution rejects escaped root build input ${relative}`, (t) => {
    const f = fixture(t);
    const foreign = path.join(f.root, 'foreign-root-input');
    write(foreign, 'inert foreign fixture\n');
    const input = path.join(f.fork, relative);
    fs.mkdirSync(path.dirname(input), { recursive: true });
    fs.symlinkSync(foreign, input);
    assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
  });
}

test('fork resolution rejects an app Vite command relinked away from the declared installed Vite', (t) => {
  const f = fixture(t);
  const foreign = path.join(f.root, 'foreign-vite.js');
  write(foreign, fs.readFileSync(path.join(f.vite, 'bin/vite.js')));
  fs.unlinkSync(f.viteBin);
  fs.symlinkSync(foreign, f.viteBin);
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution refuses external package metadata supplied by a symlink', (t) => {
  const f = fixture(t);
  const manifest = path.join(f.external, 'package.json');
  const alternate = path.join(f.root, 'different.json');
  write(alternate, fs.readFileSync(manifest));
  fs.unlinkSync(manifest);
  fs.symlinkSync(alternate, manifest);
  assert.throws(() => assertForkWorkspaceResolution({ repoRoot: f.repoRoot }), refusal);
});

test('fork resolution receipt changes when the critical core lock source bytes change', (t) => {
  const f = fixture(t);
  const first = JSON.stringify(assertForkWorkspaceResolution({ repoRoot: f.repoRoot }));
  fs.appendFileSync(f.coreSource, 'export const changedDuringBuild = true;\n');
  assert.notEqual(JSON.stringify(assertForkWorkspaceResolution({ repoRoot: f.repoRoot })), first);
});

const forbidden = () => { throw new Error('Unexpected real process or unrelated packaging helper'); };
const packagingImports = {
  '../../../tools/build/ensure-guard.mjs': { ensureBuildGuard: forbidden },
  './build-approval-helper.mjs': { buildAndStageApprovalHelper: forbidden },
  './harden-electron-fuses.mjs': { hardenElectronFuses: forbidden },
  './package-build-config.mjs': { renderPackagedBuildConfig: forbidden, resolveRequiredGoogleDesktopClientId: forbidden },
  '../src/hermes-desktop-config.mjs': { PINNED_HERMES_DESKTOP_SOURCE_COMMIT: revision },
  '../src/hermes-desktop-artifact.mjs': { refreshHermesDesktopArtifactIntegrity: forbidden, resolveHermesDesktopArtifact: forbidden },
  '../src/hermes-backend-artifact.mjs': { resolveHermesBackendArtifact: forbidden },
  '../src/colony-desktop-config.mjs': { EXPECTED_COLONY_ELECTRON_MAJOR: 40, PINNED_COLONY_SOURCE_COMMIT: revision },
  '../src/colony-desktop-artifact.mjs': { refreshColonyArtifactIntegrity: forbidden, resolveColonyArtifact: forbidden },
  './stage-native-dayflow.mjs': { stageNativeDayflow: forbidden },
  './stage-node-npm-runtime.mjs': { stageNodeNpmRuntime: forbidden },
  '../src/dayflow-desktop-artifact.mjs': { stageDayflowDesktopArtifact: forbidden },
};

async function loadActual(source, f, { identity = false, execute = forbidden, logs = [] } = {}) {
  const context = createContext({
    Buffer, console: { log(...args) { logs.push(args); }, warn() {}, error() {} },
    process: { env: {}, platform: 'darwin', arch: 'arm64', versions: { node: '22.0.0' }, pid: 4242,
      argv: identity ? ['node', path.join(f.repoRoot, 'tools/testing/write_org_evaluation_live_identity.mjs')] : [] },
  });
  const imports = {
    ...packagingImports,
    'node:child_process': { execFile: forbidden, execFileSync: execute },
    'node:crypto': crypto, 'node:fs': fs, 'node:fs/promises': fsp,
    'node:path': path, 'node:url': url, 'node:util': util,
    '../../../tools/build/assert-fork-workspace-resolution.mjs': { assertForkWorkspaceResolution, createForkBuildInputAttestation },
    '../build/assert-fork-workspace-resolution.mjs': { assertForkWorkspaceResolution, createForkBuildInputAttestation },
  };
  const filename = path.join(f.repoRoot, identity ? 'tools/testing/write_org_evaluation_live_identity.mjs' : 'apps/electron/scripts/package-mac.mjs');
  const module = new SourceTextModule(source, { context, identifier: filename,
    initializeImportMeta(meta) { meta.url = url.pathToFileURL(filename).href; meta.dirname = path.dirname(filename); } });
  await module.link((specifier) => {
    assert.ok(Object.hasOwn(imports, specifier), `Unreviewed module import: ${specifier}`);
    const exports = imports[specifier];
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

function boundary(f, { identity = false, onBuild, onVersion } = {}) {
  const calls = [];
  const logs = [];
  const version = `0.0.0-rhythm-${revision}${identity ? `-${tree}` : ''}`;
  const execute = (command, args, options) => {
    calls.push({ command, args: [...args] });
    const response = (stdout) => identity ? stdout : { stdout };
    if (command === 'git') {
      if (args[0] === 'status') return response('');
      if (args[0] === 'rev-parse') return response(args[1] === 'HEAD' ? revision : tree);
    }
    if (command === 'bun') {
      assert.equal(options.cwd, f.packages.opencode);
      assert.equal(options.env.OPENCODE_VERSION, version);
      write(f.engine, 'inert fixture engine bytes; never executed\n');
      fs.chmodSync(f.engine, 0o755);
      write(path.join(f.packages.opencode, 'src/provider/models-snapshot.js'), 'export const models = {};\n');
      write(path.join(f.packages.opencode, 'src/provider/models-snapshot.d.ts'), 'export declare const models: {};\n');
      onBuild?.();
      return response('');
    }
    if (command === 'lipo') return response('arm64');
    if (command === f.engine && args.length === 1 && args[0] === '--version') {
      onVersion?.();
      return response(version);
    }
    throw new Error(`Unexpected process boundary: ${command}`);
  };
  return { calls, execute, logs };
}

function assertAttestation(f, control, workspaceResolution) {
  const records = control.logs.flatMap((args) => {
    if (args.length !== 1 || typeof args[0] !== 'string') return [];
    try {
      const record = JSON.parse(args[0]);
      return record.kind === 'fork-declared-source-input-attestation' ? [record] : [];
    } catch { return []; }
  });
  assert.equal(records.length, 1, 'each actual build boundary must emit one compact attestation');
  const record = records[0];
  const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  assert.equal(record.schemaVersion, 1);
  assert.equal(record.phase, 'validated-build-before-publication');
  assert.equal(record.sourceRevision, revision);
  assert.equal(record.workspaceResolutionSha256, sha256(workspaceResolution));
  assert.equal(record.criticalCoreSha256, sha256(fs.readFileSync(f.coreSource)));
  assert.deepEqual(record.buildArgs, control.calls.find(({ command }) => command === 'bun').args);
  assert.equal(record.enginePath, path.relative(f.repoRoot, f.engine));
  assert.equal(record.engineSha256, sha256(fs.readFileSync(f.engine)));
  assert.deepEqual(record.generatedInputs, ['models-snapshot.js', 'models-snapshot.d.ts'].map((name) => {
    const file = path.join(f.packages.opencode, 'src/provider', name);
    return { path: path.relative(f.repoRoot, file), sha256: sha256(fs.readFileSync(file)) };
  }));
}

async function attestationReader() {
  const reads = [];
  const context = createContext({ Buffer });
  const imports = {
    'node:crypto': crypto, 'node:path': path,
    'node:fs': { ...fs, readFileSync(file, ...args) { reads.push(String(file)); return fs.readFileSync(file, ...args); } },
  };
  const module = new SourceTextModule(guardSource, { context });
  await module.link((specifier) => {
    assert.ok(Object.hasOwn(imports, specifier), `Unreviewed attestation import: ${specifier}`);
    const exports = imports[specifier];
    return new SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();
  return { attest: module.namespace.createForkBuildInputAttestation, reads };
}

for (const invalid of ['missing declaration snapshot', 'engine symlink', 'JavaScript snapshot symlink', 'declaration snapshot symlink']) {
  test(`build attestation refuses ${invalid} before reading any generated or engine bytes`, async (t) => {
    const f = fixture(t);
    const workspaceResolution = JSON.stringify(assertForkWorkspaceResolution({ repoRoot: f.repoRoot }));
    const files = [f.engine, ...['models-snapshot.js', 'models-snapshot.d.ts'].map(name => path.join(f.packages.opencode, 'src/provider', name))];
    for (const file of files) write(file, 'inert attestation input\n');
    const index = invalid === 'engine symlink' ? 0 : invalid === 'JavaScript snapshot symlink' ? 1 : 2;
    fs.unlinkSync(files[index]);
    if (invalid !== 'missing declaration snapshot') {
      const alternate = path.join(f.root, 'different-artifact.js');
      write(alternate, 'synthetic sentinel contents must remain unread\n');
      fs.symlinkSync(alternate, files[index]);
    }
    const reader = await attestationReader();
    assert.throws(() => reader.attest({ repoRoot: f.repoRoot, sourceRevision: revision,
      workspaceResolution, buildArgs: ['--no-env-file', 'run', 'build'], enginePath: f.engine }), /canonical|regular|ENOENT/);
    assert.deepEqual(reader.reads, [], 'all paths must be validated before any artifact content is read');
  });
}

for (const identity of [false, true]) {
  const label = identity ? 'live identity writer' : 'packaged fork assembly';
  async function runActual(f, control) {
    const namespace = await loadActual(identity ? identitySource : packageSource, f, { identity, execute: control.execute, logs: control.logs });
    if (!identity) await namespace.buildAndStageFork({ electronRoot: f.electronRoot, resources: f.resources, run: control.execute });
  }

  test(`${label} accepts local source and publishes the inert controlled artifact`, async (t) => {
    const f = fixture(t);
    const control = boundary(f, { identity });
    const workspaceResolution = JSON.stringify(assertForkWorkspaceResolution({ repoRoot: f.repoRoot }));
    await runActual(f, control);
    assert.equal(control.calls.filter(({ command }) => command === 'bun').length, 1);
    assertAttestation(f, control, workspaceResolution);
    if (identity) {
      const result = JSON.parse(fs.readFileSync(f.identity, 'utf8'));
      assert.equal(result.sourceRevision, revision);
      assert.equal(result.forkSourceTree, tree);
      assert.equal(result.entries.length, 2);
      assert.equal(result.forkBinarySha256, crypto.createHash('sha256').update(fs.readFileSync(f.engine)).digest('hex'));
    } else assert.deepEqual(fs.readFileSync(f.destination), fs.readFileSync(f.engine));
  });

  for (const divergent of [false, true]) {
    test(`${label} refuses ${divergent ? 'divergent' : 'same-byte'} foreign core before build or output deletion`, async (t) => {
      const f = fixture(t);
      write(f.engine, 'pre-existing inert output must not be deleted\n');
      const oldEngine = fs.readFileSync(f.engine);
      const oldIdentity = fs.readFileSync(f.identity);
      replaceCore(f, { divergent });
      const control = boundary(f, { identity });
      await assert.rejects(runActual(f, control), refusal);
      assert.equal(control.calls.some(({ command }) => command !== 'git'), false);
      assert.deepEqual(fs.readFileSync(f.engine), oldEngine);
      assert.deepEqual(fs.readFileSync(f.identity), oldIdentity);
      assert.equal(fs.existsSync(f.destination), false);
    });
  }

  for (const mutation of ['foreign link', 'critical core lock source bytes']) {
    test(`${label} refuses ${mutation} changed during build before executable verification or publication`, async (t) => {
      const f = fixture(t);
      const oldIdentity = fs.readFileSync(f.identity);
      const control = boundary(f, { identity, onBuild() {
        if (mutation === 'foreign link') replaceCore(f);
        else fs.appendFileSync(f.coreSource, 'export const racingBuild = true;\n');
      } });
      await assert.rejects(runActual(f, control), refusal);
      assert.equal(control.calls.filter(({ command }) => command === 'bun').length, 1);
      assert.equal(control.calls.some(({ command }) => command === f.engine), false);
      assert.deepEqual(fs.readFileSync(f.identity), oldIdentity);
      assert.equal(fs.existsSync(f.destination), false);
    });
  }

  test(`${label} refuses late source mutation before final publication`, async (t) => {
    const f = fixture(t);
    const oldIdentity = fs.readFileSync(f.identity);
    const control = boundary(f, { identity, onVersion() { fs.appendFileSync(f.coreSource, 'export const racingPublication = true;\n'); } });
    await assert.rejects(runActual(f, control), refusal);
    assert.equal(control.calls.filter(({ command }) => command === f.engine).length, 1);
    assert.deepEqual(fs.readFileSync(f.identity), oldIdentity);
    assert.equal(fs.existsSync(f.destination), false);
  });
}
