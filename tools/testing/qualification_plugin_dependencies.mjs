import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';

const PACKAGE = '@opencode-ai/plugin';
const VERSION = '1.14.49';
const INTEGRITY = 'sha512-34kAPnK9lzrX8ia6DDwnc8RKsxdD2qA1sIr5HlVcyAlfrmOFZfAxVHk1kixVQ6zIl3XT0VBf97PAUcY9giYAmg==';
const ROOT_ENTRIES = ['node_modules', 'package-lock.json', 'package.json'];
const DESTINATIONS = ['opencode-config', 'xdg-config/opencode'];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = message => { throw new Error(`Qualification plugin dependencies: ${message}`); };
const identity = st => `${st.dev}:${st.ino}:${st.uid}:${st.mode}:${st.nlink}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
const stableDirectory = st => `${st.dev}:${st.ino}:${st.uid}:${st.mode}`;

function ownedDirectory(path) {
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid()
    || (st.mode & 0o777) !== 0o700 || realpathSync(path) !== path) fail('directory custody invalid');
  return stableDirectory(st);
}

function regularBytes(path, expected) {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.uid !== process.getuid() || before.nlink !== 1
    || realpathSync(path) !== path || ![0o600, 0o700].includes(before.mode & 0o777)
    || (expected && ((before.mode & 0o777) !== expected.mode || before.size !== expected.size)))
    fail('regular file custody invalid');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (identity(fstatSync(fd)) !== identity(before)) fail('file changed before read');
    const bytes = readFileSync(fd);
    if (identity(fstatSync(fd)) !== identity(before) || identity(lstatSync(path)) !== identity(before))
      fail('file changed during read');
    if (expected && digest(bytes) !== expected.sha256) fail('file digest differs');
    return bytes;
  } finally { closeSync(fd); }
}

function inventoryModel(manifest) {
  if (manifest.schemaVersion !== 1 || manifest.kind !== 'rhythm-qualification-plugin-dependencies'
    || manifest.packageName !== PACKAGE || manifest.version !== VERSION || manifest.registryIntegrity !== INTEGRITY
    || manifest.root !== 'artifact' || !Array.isArray(manifest.files) || !Array.isArray(manifest.directories)
    || !Array.isArray(manifest.links) || manifest.files.length > 10_000 || manifest.directories.length > 2_000
    || manifest.links.length > 100 || !Number.isSafeInteger(manifest.totalBytes)
    || manifest.totalBytes <= 0 || manifest.totalBytes > 128 * 1024 * 1024) fail('manifest schema invalid');
  const entries = new Map();
  for (const [kind, values] of [['file', manifest.files], ['directory', manifest.directories], ['link', manifest.links]]) {
    for (const entry of values) {
      const path = entry?.path;
      if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\') || path.includes('\0')
        || posix.normalize(path) !== path || path.split('/').some(part => part === '.' || part === '..' || !part)
        || !(ROOT_ENTRIES.includes(path) || path.startsWith('node_modules/')) || entries.has(path)
        || path.split('/').some(part => part === '.npmrc' || part === '.env' || part.startsWith('.env.')))
        fail('inventory path invalid');
      if (kind === 'file' && (!/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.size)
        || entry.size < 0 || ![0o600, 0o700].includes(entry.mode))) fail('file inventory invalid');
      if (kind === 'directory' && entry.mode !== 0o700) fail('directory inventory invalid');
      entries.set(path, { ...entry, kind });
    }
  }
  if (entries.get('node_modules')?.kind !== 'directory' || entries.get('package.json')?.kind !== 'file'
    || entries.get('package-lock.json')?.kind !== 'file'
    || entries.get('node_modules/@opencode-ai/plugin/package.json')?.kind !== 'file'
    || manifest.files.reduce((sum, file) => sum + file.size, 0) !== manifest.totalBytes) fail('required payload missing');
  for (const [path, entry] of entries) {
    const parent = posix.dirname(path);
    if (parent !== '.' && entries.get(parent)?.kind !== 'directory') fail('inventory parent missing');
    if (entry.kind === 'link') {
      if (typeof entry.target !== 'string' || !entry.target || isAbsolute(entry.target)
        || entry.target.includes('\\') || entry.target.includes('\0')) fail('link target invalid');
      const target = posix.normalize(posix.join(parent, entry.target));
      if (!target.startsWith('node_modules/') || entries.get(target)?.kind !== 'file') fail('link target is not a listed direct file');
    }
  }
  return entries;
}

function validateTree(root, entries, { target = false } = {}) {
  const before = ownedDirectory(root), seen = new Set();
  const visit = (relative = '') => {
    const path = relative ? join(root, relative) : root;
    for (const name of readdirSync(path).sort()) {
      if (!relative && target && name === 'opencode.json') continue;
      const key = relative ? `${relative}/${name}` : name;
      const entry = entries.get(key);
      // Admit the exact listed name before opening any contents, including unexpected config files.
      if (!entry) fail('unlisted payload entry');
      const file = join(root, key), st = lstatSync(file);
      if (st.uid !== process.getuid()) fail('payload owner changed');
      if (entry.kind === 'directory') {
        ownedDirectory(file); visit(key);
      } else if (entry.kind === 'file') regularBytes(file, entry);
      else {
        const resolvedTarget = join(root, posix.normalize(posix.join(posix.dirname(key), entry.target)));
        if (!st.isSymbolicLink() || readlinkSync(file) !== entry.target || realpathSync(file) !== resolvedTarget)
          fail('payload link changed');
      }
      seen.add(key);
    }
  };
  visit();
  if (seen.size !== entries.size || ownedDirectory(root) !== before) fail('payload incomplete or replaced');
}

function validatePackage(root, entries) {
  const json = path => JSON.parse(regularBytes(join(root, path), entries.get(path)).toString('utf8'));
  const pkg = json('package.json'), lock = json('package-lock.json');
  const installed = json('node_modules/@opencode-ai/plugin/package.json');
  const locked = lock.packages?.['node_modules/@opencode-ai/plugin'];
  if (pkg.private !== true || pkg.dependencies?.[PACKAGE] !== VERSION || Object.keys(pkg.dependencies).length !== 1
    || pkg.scripts || pkg.devDependencies || pkg.optionalDependencies || pkg.peerDependencies
    || lock.lockfileVersion !== 3 || lock.packages?.['']?.dependencies?.[PACKAGE] !== VERSION
    || locked?.version !== VERSION || locked?.integrity !== INTEGRITY
    || locked?.resolved !== 'https://registry.npmjs.org/@opencode-ai/plugin/-/plugin-1.14.49.tgz'
    || installed.name !== PACKAGE || installed.version !== VERSION) fail('public package and lock do not join');
}

/** Opt-in copy of one hash-pinned public package payload into two fresh synthetic fixture roots. No install or imports. */
export function provisionQualificationPluginDependencies(fixtureRoot, {
  manifestPath = process.env.RHYTHM_QUALIFICATION_PLUGIN_DEPS_MANIFEST,
  manifestSha256 = process.env.RHYTHM_QUALIFICATION_PLUGIN_DEPS_SHA256,
} = {}) {
  if (manifestPath === undefined && manifestSha256 === undefined) return null;
  if (typeof manifestPath !== 'string' || !isAbsolute(manifestPath) || resolve(manifestPath) !== manifestPath
    || typeof manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifestSha256)) fail('explicit manifest and digest required together');
  ownedDirectory(dirname(manifestPath));
  const manifestBytes = regularBytes(manifestPath);
  if (digest(manifestBytes) !== manifestSha256) fail('manifest digest differs');
  const manifest = JSON.parse(manifestBytes.toString('utf8')), entries = inventoryModel(manifest);
  const sourceRoot = join(dirname(manifestPath), 'artifact');
  const sourceIdentity = ownedDirectory(sourceRoot);
  validateTree(sourceRoot, entries); validatePackage(sourceRoot, entries);
  if (typeof fixtureRoot !== 'string' || !isAbsolute(fixtureRoot) || resolve(fixtureRoot) !== fixtureRoot
    || fixtureRoot === sourceRoot || fixtureRoot.startsWith(`${sourceRoot}/`) || sourceRoot.startsWith(`${fixtureRoot}/`))
    fail('fixture root invalid');
  const rootIdentity = ownedDirectory(fixtureRoot);
  const xdgIdentity = ownedDirectory(join(fixtureRoot, 'xdg-config'));
  const destinations = DESTINATIONS.map(relative => {
    const path = join(fixtureRoot, relative), custody = ownedDirectory(path);
    const names = readdirSync(path);
    if (names.some(name => name !== 'opencode.json')) fail('destination is not fresh');
    const config = names.includes('opencode.json') ? regularBytes(join(path, 'opencode.json')) : null;
    return { path, relative, custody, config };
  });
  const receiptPath = join(fixtureRoot, 'plugin-dependencies.json');
  if (readdirSync(fixtureRoot).includes('plugin-dependencies.json')) fail('receipt already exists');
  const assertCustody = () => {
    if (ownedDirectory(fixtureRoot) !== rootIdentity || ownedDirectory(join(fixtureRoot, 'xdg-config')) !== xdgIdentity
      || ownedDirectory(sourceRoot) !== sourceIdentity) fail('copy root replaced');
    for (const destination of destinations) if (ownedDirectory(destination.path) !== destination.custody)
      fail('destination replaced');
  };
  const assertParents = (base, relative) => {
    let parent = posix.dirname(relative);
    while (parent !== '.') { ownedDirectory(join(base, parent)); parent = posix.dirname(parent); }
  };
  const directories = manifest.directories.slice().sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
  for (const destination of destinations) {
    for (const directory of directories) {
      assertCustody(); assertParents(destination.path, directory.path);
      mkdirSync(join(destination.path, directory.path), { mode: directory.mode });
    }
    for (const file of manifest.files) {
      assertCustody(); assertParents(destination.path, file.path);
      const bytes = regularBytes(join(sourceRoot, file.path), file);
      const fd = openSync(join(destination.path, file.path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, file.mode);
      try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
    }
    for (const link of manifest.links) {
      assertCustody(); assertParents(destination.path, link.path);
      symlinkSync(link.target, join(destination.path, link.path));
    }
  }
  assertCustody(); validateTree(sourceRoot, entries);
  if (digest(regularBytes(manifestPath)) !== manifestSha256) fail('manifest changed during copy');
  for (const destination of destinations) {
    validateTree(destination.path, entries, { target: true });
    const names = readdirSync(destination.path);
    if (destination.config === null ? names.includes('opencode.json')
      : !regularBytes(join(destination.path, 'opencode.json')).equals(destination.config)) fail('fixture config changed');
  }
  assertCustody();
  const receipt = { schemaVersion: 1, kind: 'rhythm-qualification-plugin-dependencies-copy',
    packageName: PACKAGE, version: VERSION, registryIntegrity: INTEGRITY, sourceManifestSha256: manifestSha256,
    totalBytesPerCopy: manifest.totalBytes, filesPerCopy: manifest.files.length,
    directoriesPerCopy: manifest.directories.length, linksPerCopy: manifest.links.length,
    destinations: DESTINATIONS, sourceTreeVerified: true, destinationTreesVerified: true };
  const bytes = Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
  const fd = openSync(receiptPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, bytes); } finally { closeSync(fd); }
  assertCustody();
  return { receiptPath, receiptSha256: digest(bytes), sourceManifestSha256: manifestSha256, packageName: PACKAGE, version: VERSION };
}
