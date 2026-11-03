import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';
import vm from 'node:vm';
import test from 'node:test';

// Actual complete creator and copier, with a closed in-memory filesystem. No package,
// application, credentials, child, listener, timer, runtime fixture or network executes.
const fixtureSource = readFileSync(new URL('./qualification_fixture.mjs', import.meta.url), 'utf8');
const helperSource = readFileSync(new URL('./qualification_plugin_dependencies.mjs', import.meta.url), 'utf8');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const ROOT = '/owned/public';
const ARTIFACT = `${ROOT}/artifact`;
const FIXTURE = '/private/tmp/rhythm-ai-fixture-1';
const PACKAGE = '@opencode-ai/plugin';
const INTEGRITY = 'sha512-34kAPnK9lzrX8ia6DDwnc8RKsxdD2qA1sIr5HlVcyAlfrmOFZfAxVHk1kixVQ6zIl3XT0VBf97PAUcY9giYAmg==';

function filesystem() {
  const entries = new Map(), descriptors = new Map(), reads = [], writes = [];
  let nextInode = 1, nextFd = 10, clock = 1, nextFixture = 1;
  const error = code => Object.assign(new Error(`Synthetic ${code}`), { code });
  const constants = { O_RDONLY: 0, O_WRONLY: 1, O_CREAT: 64, O_EXCL: 128, O_NOFOLLOW: 256 };
  const lookup = file => { const entry = entries.get(file); if (!entry) throw error('ENOENT'); return entry; };
  const stat = entry => ({ dev: 1, ino: entry.ino, uid: entry.uid, mode: entry.mode, nlink: entry.nlink,
    size: entry.bytes?.length ?? 0, mtimeMs: entry.clock, ctimeMs: entry.clock,
    isFile: () => entry.kind === 'file', isDirectory: () => entry.kind === 'directory', isSymbolicLink: () => entry.kind === 'link' });
  const add = (file, kind, mode, bytes) => {
    if (entries.has(file)) throw error('EEXIST');
    if (file !== '/' && lookup(path.dirname(file)).kind !== 'directory') throw error('ENOTDIR');
    entries.set(file, { kind, mode, bytes, uid: 501, nlink: 1, ino: nextInode++, clock: clock++ });
  };
  const api = {
    constants,
    lstatSync: file => stat(lookup(file)),
    fstatSync: fd => stat(descriptors.get(fd).entry),
    existsSync: file => entries.has(file),
    realpathSync(file) {
      const entry = lookup(file);
      if (entry.kind === 'link') return api.realpathSync(path.resolve(path.dirname(file), entry.target));
      if (file !== '/') return path.join(api.realpathSync(path.dirname(file)), path.basename(file));
      return '/';
    },
    mkdirSync(file, options = {}) {
      api.before?.('mkdir', file);
      if (options.recursive && entries.has(file)) return;
      if (options.recursive && !entries.has(path.dirname(file))) api.mkdirSync(path.dirname(file), options);
      add(file, 'directory', options.mode ?? 0o700);
    },
    mkdtempSync(prefix) { const file = `${prefix}${nextFixture++}`; api.mkdirSync(file, { mode: 0o700 }); return file; },
    readdirSync(file) {
      if (lookup(file).kind !== 'directory') throw error('ENOTDIR');
      return [...entries.keys()].filter(key => key !== file && path.dirname(key) === file).map(key => path.basename(key));
    },
    readlinkSync: file => lookup(file).target,
    symlinkSync(target, file) { api.before?.('symlink', file); add(file, 'link', 0o777); lookup(file).target = target; },
    openSync(file, flags, mode) {
      api.before?.('open', file);
      if ((flags & constants.O_EXCL) && entries.has(file)) throw error('EEXIST');
      if (!entries.has(file) && (flags & constants.O_CREAT)) add(file, 'file', mode, Buffer.alloc(0));
      const entry = lookup(file);
      if (entry.kind === 'link' && (flags & constants.O_NOFOLLOW)) throw error('ELOOP');
      const fd = nextFd++; descriptors.set(fd, { file, entry }); return fd;
    },
    closeSync: fd => { assert.ok(descriptors.delete(fd)); },
    readFileSync(file, encoding) {
      const descriptor = typeof file === 'number' ? descriptors.get(file) : { file, entry: lookup(file) };
      reads.push(descriptor.file); api.before?.('read', descriptor.file);
      if (descriptor.entry.kind !== 'file') throw error('EISDIR');
      const bytes = Buffer.from(descriptor.entry.bytes);
      return encoding ? bytes.toString(encoding) : bytes;
    },
    writeFileSync(file, bytes, options = {}) {
      const destination = typeof file === 'number' ? descriptors.get(file).file : file;
      api.before?.('write', destination); writes.push(destination);
      if (typeof file !== 'number') {
        if (options.flag === 'wx' && entries.has(file)) throw error('EEXIST');
        if (!entries.has(file)) add(file, 'file', options.mode ?? 0o600, Buffer.alloc(0));
      }
      const entry = typeof file === 'number' ? descriptors.get(file).entry : lookup(file);
      entry.bytes = Buffer.from(bytes); entry.clock = clock++;
    },
  };
  entries.set('/', { kind: 'directory', mode: 0o700, uid: 501, nlink: 1, ino: nextInode++, clock: clock++ });
  for (const directory of ['/owned', ROOT, ARTIFACT, '/private', '/private/tmp']) api.mkdirSync(directory, { mode: 0o700 });
  return { api, entries, reads, writes, descriptors };
}

function artifact(fs) {
  const write = (relative, value, mode = 0o600) => {
    const file = path.join(ARTIFACT, relative);
    fs.api.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.api.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode, flag: 'wx' });
  };
  write('package.json', { name: 'synthetic-public-package-copier-control', private: true, dependencies: { [PACKAGE]: '1.14.49' } });
  write('package-lock.json', { lockfileVersion: 3, packages: {
    '': { dependencies: { [PACKAGE]: '1.14.49' } },
    'node_modules/@opencode-ai/plugin': { version: '1.14.49', integrity: INTEGRITY,
      resolved: 'https://registry.npmjs.org/@opencode-ai/plugin/-/plugin-1.14.49.tgz' },
  } });
  write('node_modules/@opencode-ai/plugin/package.json', { name: PACKAGE, version: '1.14.49' });
  write('node_modules/@opencode-ai/plugin/index.js', 'export const syntheticCopyControl = true;\n');
  write('node_modules/tool/bin.js', '#!/usr/bin/env node\n// never executed\n', 0o700);
  fs.api.mkdirSync(`${ARTIFACT}/node_modules/.bin`, { mode: 0o700 });
  fs.api.symlinkSync('../tool/bin.js', `${ARTIFACT}/node_modules/.bin/tool`);
  const manifest = { schemaVersion: 1, kind: 'rhythm-qualification-plugin-dependencies', packageName: PACKAGE,
    version: '1.14.49', registryIntegrity: INTEGRITY, root: 'artifact', files: [], directories: [], links: [], totalBytes: 0 };
  for (const [file, entry] of fs.entries) {
    if (!file.startsWith(`${ARTIFACT}/`)) continue;
    const relative = file.slice(ARTIFACT.length + 1);
    if (entry.kind === 'file') {
      manifest.files.push({ path: relative, mode: entry.mode, size: entry.bytes.length, sha256: hash(entry.bytes) });
      manifest.totalBytes += entry.bytes.length;
    } else if (entry.kind === 'directory') manifest.directories.push({ path: relative, mode: entry.mode });
    else manifest.links.push({ path: relative, target: entry.target });
  }
  const publish = () => {
    const bytes = JSON.stringify(manifest);
    fs.api.writeFileSync(`${ROOT}/dependencies-manifest.json`, bytes, { mode: 0o600 });
    return { manifestPath: `${ROOT}/dependencies-manifest.json`, manifestSha256: hash(bytes) };
  };
  return { manifest, publish, options: publish() };
}

async function load({ mutate, provision = true } = {}) {
  const fs = filesystem(), source = artifact(fs); mutate?.(fs, source);
  const env = provision ? { RHYTHM_QUALIFICATION_PLUGIN_DEPS_MANIFEST: source.options.manifestPath,
    RHYTHM_QUALIFICATION_PLUGIN_DEPS_SHA256: source.options.manifestSha256 } : {};
  const context = vm.createContext({ Buffer, process: { env, argv: [], getuid: () => 501 } });
  const deny = () => { throw new Error('Forbidden external fixture boundary'); };
  const modules = new Map();
  const module = (specifier, exports) => {
    const result = new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context, identifier: specifier }); modules.set(specifier, result); return result;
  };
  module('node:fs', Object.fromEntries(Object.entries(fs.api).filter(([, value]) => typeof value === 'function' || typeof value === 'object')));
  module('node:crypto', crypto); module('node:path', path); module('node:url', url);
  module('../../apps/electron/src/qualification-hermes-runtime.mjs', { snapshotQualificationHermesRuntime: deny });
  module('../../apps/electron/src/hermes-backend-artifact.mjs', { resolveHermesBackendArtifact: deny });
  module('./qualification_hermes_history.mjs', { seedQualificationHermesHistory: deny });
  module('../../apps/electron/src/colony-preferences.mjs', { profileKeyFor: () => 'synthetic-owner-profile' });
  const ports = Object.freeze({ api: 4098, engine: 4097, gateway: 4099, relay: 4100 });
  module('../../apps/shared/qualification-runtime-ports.mjs', { QUALIFICATION_SANDBOX_PORTS: ports, qualificationRuntimePorts: () => ports });
  module('../../apps/electron/src/qualification-model-loan.mjs', {
    assertQualificationModelLoan() {}, provisionQualificationModelLoan: deny, provisionQualificationAnthropicModelLoan: deny,
  });
  const helper = new vm.SourceTextModule(helperSource, { context, identifier: 'qualification_plugin_dependencies.mjs' });
  modules.set('./qualification_plugin_dependencies.mjs', helper);
  const linker = specifier => { const found = modules.get(specifier); if (!found) throw new Error(`Closed import refused: ${specifier}`); return found; };
  await helper.link(linker); await helper.evaluate();
  const fixture = new vm.SourceTextModule(fixtureSource, { context, identifier: 'qualification_fixture.mjs',
    initializeImportMeta: meta => { meta.url = 'file:///sealed/qualification_fixture.mjs'; } });
  await fixture.link(linker); await fixture.evaluate();
  return { fs, source, env, helper: helper.namespace, create: () => fixture.namespace.createQualificationFixture('a'.repeat(40)) };
}

function fresh(fs) {
  fs.api.mkdirSync(FIXTURE, { mode: 0o700 });
  for (const relative of ['opencode-config', 'xdg-config/opencode']) fs.api.mkdirSync(`${FIXTURE}/${relative}`, { mode: 0o700, recursive: true });
}

test('creator provisions both real dependency trees before publishing authority, preserving global config', async () => {
  // Regression caught: creator ignored an explicit package input and published an empty dependency environment.
  const h = await load(); const manifestPath = h.create();
  const manifest = JSON.parse(h.fs.api.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.pluginDependencies?.sourceManifestSha256, h.source.options.manifestSha256);
  for (const relative of ['opencode-config', 'xdg-config/opencode']) {
    for (const file of h.source.manifest.files) {
      const copy = `${FIXTURE}/${relative}/${file.path}`;
      assert.equal(hash(h.fs.api.readFileSync(copy)), file.sha256);
      assert.notEqual(h.fs.entries.get(copy).ino, h.fs.entries.get(`${ARTIFACT}/${file.path}`).ino);
    }
    assert.equal(h.fs.api.readlinkSync(`${FIXTURE}/${relative}/node_modules/.bin/tool`), '../tool/bin.js');
  }
  assert.deepEqual(JSON.parse(h.fs.api.readFileSync(`${FIXTURE}/xdg-config/opencode/opencode.json`, 'utf8')),
    { $schema: 'https://opencode.ai/config.json', disabled_providers: ['opencode'] });
  const receipt = h.fs.api.readFileSync(manifest.pluginDependencies.receiptPath);
  assert.equal(hash(receipt), manifest.pluginDependencies.receiptSha256);
  assert.equal(h.fs.descriptors.size, 0);
});

test('ordinary creator without the explicit pair keeps prior empty dependency behavior', async () => {
  const h = await load({ provision: false }); const manifest = JSON.parse(h.fs.api.readFileSync(h.create(), 'utf8'));
  assert.equal(manifest.pluginDependencies, undefined);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/opencode-config/node_modules`), false);
  assert.equal(h.fs.reads.some(file => file.startsWith(ROOT)), false);
});

test('creator rejects half authority before publishing a launch manifest', async () => {
  const h = await load(); delete h.env.RHYTHM_QUALIFICATION_PLUGIN_DEPS_SHA256;
  assert.throws(h.create, /required together/);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/manifest.json`), false);
});

test('creator refuses existing destination data without overwriting it or publishing authority', async () => {
  const h = await load(); const foreign = Buffer.from('synthetic pre-existing file');
  h.fs.api.before = (operation, file) => {
    if (operation === 'write' && file === `${FIXTURE}/xdg-config/opencode/opencode.json`) {
      h.fs.api.before = undefined;
      h.fs.api.writeFileSync(`${FIXTURE}/opencode-config/package.json`, foreign, { mode: 0o600, flag: 'wx' });
    }
  };
  assert.throws(h.create, /destination is not fresh/);
  assert.deepEqual(h.fs.api.readFileSync(`${FIXTURE}/opencode-config/package.json`), foreign);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/manifest.json`), false);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/xdg-config/opencode/node_modules`), false);
});

test('partial second-copy failure retains both roots and never publishes fixture authority', async () => {
  const h = await load();
  h.fs.api.before = (operation, file) => {
    if (operation === 'write' && file === `${FIXTURE}/xdg-config/opencode/package-lock.json`)
      throw Object.assign(new Error('Synthetic copy failure'), { code: 'EIO' });
  };
  assert.throws(h.create, /Synthetic copy failure/);
  assert.ok(h.fs.api.existsSync(`${FIXTURE}/opencode-config/node_modules/@opencode-ai/plugin/package.json`));
  assert.ok(h.fs.api.existsSync(`${FIXTURE}/xdg-config/opencode/node_modules`));
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/manifest.json`), false);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/plugin-dependencies.json`), false);
  assert.equal(h.fs.descriptors.size, 0);
});

for (const [name, mutate, pattern] of [
  ['manifest digest drift', (_fs, s) => { s.options.manifestSha256 = 'b'.repeat(64); }, /manifest digest differs/],
  ['source bytes drift', (fs) => { fs.api.writeFileSync(`${ARTIFACT}/node_modules/tool/bin.js`, 'changed'); }, /file custody invalid|file digest differs/],
  ['foreign owner', fs => { fs.entries.get(`${ARTIFACT}/node_modules/tool/bin.js`).uid = 99; }, /owner changed/],
  ['hardlink', fs => { fs.entries.get(`${ARTIFACT}/node_modules/tool/bin.js`).nlink = 2; }, /file custody invalid/],
  ['absolute link', (fs, s) => { s.manifest.links[0].target = '/outside'; fs.entries.get(`${ARTIFACT}/node_modules/.bin/tool`).target = '/outside'; s.options = s.publish(); }, /link target invalid/],
  ['escaping link', (fs, s) => { s.manifest.links[0].target = '../../../outside'; fs.entries.get(`${ARTIFACT}/node_modules/.bin/tool`).target = '../../../outside'; s.options = s.publish(); }, /listed direct file/],
  ['link chain', (fs, s) => { s.manifest.links.push({ path: 'node_modules/.bin/chain', target: './tool' }); fs.api.symlinkSync('./tool', `${ARTIFACT}/node_modules/.bin/chain`); s.options = s.publish(); }, /listed direct file/],
  ['duplicate entry', (_fs, s) => { s.manifest.files.push(s.manifest.files[0]); s.options = s.publish(); }, /inventory path invalid/],
  ['missing inventory parent', (_fs, s) => { s.manifest.directories = s.manifest.directories.filter(d => d.path !== 'node_modules/tool'); s.options = s.publish(); }, /inventory parent missing/],
  ['missing payload', fs => { fs.entries.delete(`${ARTIFACT}/node_modules/tool/bin.js`); }, /ENOENT|incomplete/],
]) test(`copier refuses ${name} before any destination write`, async () => {
  const h = await load({ mutate }); fresh(h.fs); const writes = h.fs.writes.length;
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), pattern);
  assert.equal(h.fs.writes.length, writes);
  assert.equal(h.fs.descriptors.size, 0);
});

test('unlisted private-looking input is rejected by name before its contents are opened', async () => {
  const h = await load(); fresh(h.fs);
  h.fs.api.writeFileSync(`${ARTIFACT}/.npmrc`, 'synthetic do-not-read control', { mode: 0o600, flag: 'wx' });
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), /unlisted payload entry/);
  assert.equal(h.fs.reads.includes(`${ARTIFACT}/.npmrc`), false);
});

test('genuine version and lock integrity join is required even under a matching inventory digest', async () => {
  const h = await load(); fresh(h.fs);
  const file = h.fs.entries.get(`${ARTIFACT}/node_modules/@opencode-ai/plugin/package.json`);
  file.bytes = Buffer.from(JSON.stringify({ name: PACKAGE, version: '0.0.0-fabricated' }));
  const entry = h.source.manifest.files.find(value => value.path === 'node_modules/@opencode-ai/plugin/package.json');
  h.source.manifest.totalBytes += file.bytes.length - entry.size;
  entry.size = file.bytes.length; entry.sha256 = hash(file.bytes); h.source.options = h.source.publish();
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), /public package and lock/);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/opencode-config/node_modules`), false);
});

test('post-copy source drift refuses a receipt while retaining copied files', async () => {
  const h = await load(); fresh(h.fs); let changed = false;
  h.fs.api.before = (operation, file) => {
    if (operation === 'symlink' && file === `${FIXTURE}/xdg-config/opencode/node_modules/.bin/tool` && !changed) {
      changed = true; h.fs.api.writeFileSync(`${ARTIFACT}/node_modules/tool/bin.js`, 'changed after copy');
    }
  };
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), /file custody invalid|file digest differs/);
  assert.ok(changed);
  assert.ok(h.fs.api.existsSync(`${FIXTURE}/opencode-config/package.json`));
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/plugin-dependencies.json`), false);
});

test('both destinations are admitted before even the first copy begins', async () => {
  const h = await load(); fresh(h.fs);
  h.fs.api.writeFileSync(`${FIXTURE}/xdg-config/opencode/package-lock.json`, 'synthetic existing lock', { mode: 0o600, flag: 'wx' });
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), /destination is not fresh/);
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/opencode-config/node_modules`), false);
  assert.equal(h.fs.api.readFileSync(`${FIXTURE}/xdg-config/opencode/package-lock.json`, 'utf8'), 'synthetic existing lock');
});

test('concurrent fixture configuration change is retained and refuses the provisioning receipt', async () => {
  const h = await load(); fresh(h.fs);
  const configPath = `${FIXTURE}/xdg-config/opencode/opencode.json`;
  h.fs.api.writeFileSync(configPath, 'original synthetic config', { mode: 0o600, flag: 'wx' });
  h.fs.api.before = (operation, file) => {
    if (operation === 'symlink' && file === `${FIXTURE}/xdg-config/opencode/node_modules/.bin/tool`)
      h.fs.api.writeFileSync(configPath, 'synthetic concurrent edit');
  };
  assert.throws(() => h.helper.provisionQualificationPluginDependencies(FIXTURE, h.source.options), /fixture config changed/);
  assert.equal(h.fs.api.readFileSync(configPath, 'utf8'), 'synthetic concurrent edit');
  assert.equal(h.fs.api.existsSync(`${FIXTURE}/plugin-dependencies.json`), false);
});
