'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// Public, source-bound build output only. The parent must produce/review this
// manifest after a clean export; accepting its declared revision is not a build
// provenance proof. No fixture descriptor, token, transcript or runtime file is
// an export member. All public bytes are sealed before the listener starts.
function readMobileStaticExport(input, revision) {
  const prefix = '/Users/ajhochhalter/Documents/Codex/rhythm-qualification/handoff-2026-11-02/mobile-qualified-web-';
  assert.equal(typeof input?.root === 'string' && input.root.startsWith(prefix), true);
  assert.match(input.root.slice(prefix.length), /^[A-Za-z0-9_-]+\/export$/);
  assert.match(input.manifestSha256, /^[a-f0-9]{64}$/);
  const uid = process.getuid();
  const rootStat = fs.lstatSync(input.root);
  assert.equal(rootStat.isDirectory() && !rootStat.isSymbolicLink(), true);
  assert.equal(fs.realpathSync(input.root), input.root);
  assert.equal(rootStat.uid, uid);
  assert.equal(rootStat.mode & 0o777, 0o700);
  const identity = item => [item.dev, item.ino, item.uid, item.mode, item.nlink, item.size, item.mtimeMs, item.ctimeMs].join(':');
  const read = (relative, limit) => {
    const file = path.join(input.root, relative);
    const before = fs.lstatSync(file);
    assert.equal(before.isFile() && !before.isSymbolicLink() && before.nlink === 1 && before.uid === uid, true);
    assert.equal(fs.realpathSync(file), file);
    assert.equal(before.size >= 0 && before.size <= limit, true);
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      assert.equal(identity(fs.fstatSync(fd)), identity(before));
      const bytes = fs.readFileSync(fd);
      assert.equal(identity(fs.fstatSync(fd)), identity(before));
      assert.equal(identity(fs.lstatSync(file)), identity(before));
      return bytes;
    } finally { fs.closeSync(fd); }
  };
  const manifestBytes = read('qualification-export.json', 2 * 1024 * 1024);
  assert.equal(createHash('sha256').update(manifestBytes).digest('hex'), input.manifestSha256);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), ['files', 'kind', 'origin', 'schemaVersion', 'sourceRevision']);
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.kind, 'mobile-qualification-static-export');
  assert.equal(manifest.sourceRevision, revision);
  assert.equal(manifest.origin, 'http://127.0.0.1:4100');
  assert.equal(!!manifest.files && typeof manifest.files === 'object' && !Array.isArray(manifest.files), true);
  const names = Object.keys(manifest.files).sort();
  assert.equal(names.length > 0 && names.length <= 4096 && names.includes('index.html'), true);
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.map': 'application/json',
    '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
    '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
  const files = new Map();
  const beforeTree = new Map();
  const walk = (relative, depth) => {
    assert.equal(depth <= 32, true);
    const directory = path.join(input.root, relative);
    const st = fs.lstatSync(directory);
    assert.equal(st.isDirectory() && !st.isSymbolicLink() && st.uid === uid, true);
    assert.equal(fs.realpathSync(directory), directory);
    beforeTree.set(relative, identity(st));
    for (const name of fs.readdirSync(directory).sort()) {
      const child = relative ? `${relative}/${name}` : name;
      assert.equal(name !== '.' && name !== '..' && !name.startsWith('.') && !/[\\\0]/.test(name), true);
      const entry = fs.lstatSync(path.join(input.root, child));
      if (entry.isDirectory()) walk(child, depth + 1);
      else {
        assert.equal(entry.isFile() && !entry.isSymbolicLink(), true);
        assert.equal(child === 'qualification-export.json' || names.includes(child), true);
        beforeTree.set(child, identity(entry));
      }
    }
  };
  walk('', 0);
  let total = 0;
  for (const relative of names) {
    assert.equal(relative.length > 0 && relative.length <= 512 && !relative.startsWith('/')
      && relative.split('/').every(part => part && part !== '.' && part !== '..' && !part.startsWith('.'))
      && !/[\\%\0]/.test(relative), true);
    const type = mime[path.extname(relative).toLowerCase()];
    assert.equal(typeof type, 'string');
    const declared = manifest.files[relative];
    assert.deepEqual(Object.keys(declared).sort(), ['bytes', 'sha256']);
    assert.match(declared.sha256, /^[a-f0-9]{64}$/);
    assert.equal(Number.isSafeInteger(declared.bytes) && declared.bytes >= 0 && declared.bytes <= 32 * 1024 * 1024, true);
    total += declared.bytes;
    assert.equal(total <= 128 * 1024 * 1024, true);
    const bytes = read(relative, declared.bytes);
    assert.equal(bytes.length, declared.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), declared.sha256);
    files.set(`/${relative}`, { bytes, type });
  }
  for (const [relative, expected] of beforeTree) assert.equal(identity(fs.lstatSync(path.join(input.root, relative))), expected);
  assert.equal(identity(fs.lstatSync(input.root)), identity(rootStat));
  return { files, manifestSha256: input.manifestSha256, fileCount: names.length, bytes: total };
}

function mobileStaticDocumentRoutes(sdkSessionId) {
  assert.match(sdkSessionId, /^ses_[A-Za-z0-9]+$/);
  return new Map([
    ['/', '/index.html'],
    ['/agents', '/agents.html'],
    ['/settings', '/settings.html'],
    [`/agents/chats/${sdkSessionId}`, '/agents/chats/[sessionId].html'],
  ]);
}

module.exports = { readMobileStaticExport, mobileStaticDocumentRoutes };
