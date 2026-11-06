#!/usr/bin/env node
// Writes apps/api_server/dist/org-evaluation-live-build-identity.json after a fresh
// `npm run build` (api_server) and an atomic fork rebuild. The gated org-evaluation live
// tests refuse to run unless this identity matches the reviewed source revision, compiled
// closure, reviewed fork source tree, and exact provenance-versioned fork binary (see
// assertEvaluationLiveArtifactFreshness). The guard recomputes everything itself, so a
// mistake here fails closed rather than qualifying a stale build.
//
// Usage: node tools/testing/write_org_evaluation_live_identity.mjs
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertForkWorkspaceResolution, createForkBuildInputAttestation } from '../build/assert-fork-workspace-resolution.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const apiRoot = join(repo, 'apps/api_server');
const distRoot = join(apiRoot, 'dist');
const srcRoot = join(apiRoot, 'src');
const forkRoot = join(repo, 'apps/opencode_fork/packages/opencode');
if (process.argv.length !== 2) throw new Error('The live identity writer rebuilds its own reviewed fork binary; pass no arguments');
const workspaceResolution = JSON.stringify(assertForkWorkspaceResolution({ repoRoot: repo }));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sourceRevision = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
const forkSourceTreeFor = (revision) => execFileSync('git', ['rev-parse', `${revision}:apps/opencode_fork`], {
  cwd: repo, encoding: 'utf8',
}).trim();
const forkProvenanceVersion = (revision, tree) => `0.0.0-rhythm-${revision}-${tree}`;

function assertCleanInputs() {
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=all', '--',
    'apps/api_server/src', 'apps/opencode_fork',
    ':(exclude,glob)**/human_approval_test_credentials.ts', ':(exclude,glob)**/human_approval_test_credentials.*', ':(exclude,glob)**/.env',
    ':(exclude,glob)**/.env.*', ':(exclude,literal)apps/desktop_flutter'], { cwd: repo, encoding: 'utf8' });
  if (dirty.trim()) throw new Error('Admitted api_server or fork source has uncommitted changes; commit before writing a live identity');
}

const revision = sourceRevision();
const forkSourceTree = forkSourceTreeFor(revision);
if (!/^[a-f0-9]{40}$/.test(revision) || !/^[a-f0-9]{40}$/.test(forkSourceTree)) {
  throw new Error('Reviewed source revision or fork tree is unavailable');
}
assertCleanInputs();
const expectedForkVersion = forkProvenanceVersion(revision, forkSourceTree);
const forkBuildArgs = ['--no-env-file', 'run', './script/build.ts', '--single', '--skip-install', '--skip-embed-web-ui'];
execFileSync('bun', forkBuildArgs, {
  cwd: forkRoot,
  stdio: 'inherit',
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('VITE_RHYTHM_'))),
    OPENCODE_CHANNEL: 'rhythm', OPENCODE_VERSION: expectedForkVersion, OPENCODE_RELEASE: '',
  },
});
if (JSON.stringify(assertForkWorkspaceResolution({ repoRoot: repo })) !== workspaceResolution) {
  throw new Error('Fork workspace resolution changed while rebuilding the live engine');
}
const expectedEngine = resolve(forkRoot, 'dist', `opencode-${process.platform}-${process.arch}`, 'bin', 'opencode');
if (!existsSync(expectedEngine)) throw new Error('Atomic fork rebuild produced no canonical binary');
const engine = realpathSync(expectedEngine);
const engineStat = lstatSync(engine);
if (engine !== expectedEngine || !engineStat.isFile() || engineStat.isSymbolicLink() || !(engineStat.mode & 0o111)) {
  throw new Error('Atomic fork rebuild produced an invalid canonical binary');
}
const actualForkVersion = execFileSync(engine, ['--version'], { encoding: 'utf8', timeout: 30_000 }).trim();
if (actualForkVersion !== expectedForkVersion) throw new Error('Atomic fork rebuild did not embed reviewed provenance');
assertCleanInputs();
if (sourceRevision() !== revision || forkSourceTreeFor(revision) !== forkSourceTree) {
  throw new Error('Reviewed source changed while rebuilding the fork');
}

// This is an identity input boundary, not permission to inspect test credentials.
// Validate lexical membership before exists/stat/realpath/read, then reject symlink
// ancestors. A bad compiled require must never turn into a forbidden source read.
function assertAllowedClosureMember(root, candidate, allowMissing = false) {
  const path = resolve(candidate);
  const member = relative(root, path);
  if (!member || isAbsolute(member) || member === '..' || member.startsWith(`..${sep}`)
      || member.split(sep).some((part) => part === '.env' || part.startsWith('.env.')
        || /^human_approval_test_credentials(?:\.|$)/.test(part))
      || !(root === srcRoot ? /\.(?:ts|json)$/ : /\.(?:js|json)$/).test(member)) {
    throw new Error('Forbidden or out-of-bound live identity dependency');
  }
  let cursor = root;
  if (realpathSync(root) !== root || !lstatSync(root).isDirectory()) {
    throw new Error('Live identity closure root is not canonical');
  }
  for (const part of member.split(sep).slice(0, -1)) {
    cursor = join(cursor, part);
    let info;
    try { info = lstatSync(cursor); } catch (error) {
      if (allowMissing && error?.code === 'ENOENT') return path;
      throw error;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('Live identity closure ancestor changed');
  }
  return path;
}

function readClosureMember(root, candidate, encoding) {
  const path = assertAllowedClosureMember(root, candidate);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.nlink !== 1) throw new Error('Live identity closure member is not regular');
    const bytes = readFileSync(fd);
    const after = fstatSync(fd), linked = lstatSync(path);
    if (['dev', 'ino', 'mode', 'uid', 'nlink', 'size', 'mtimeMs', 'ctimeMs'].some((key) =>
      before[key] !== after[key] || before[key] !== linked[key]) || bytes.length !== before.size) {
      throw new Error('Live identity closure member changed during read');
    }
    assertAllowedClosureMember(root, path);
    return encoding ? bytes.toString(encoding) : bytes;
  } finally { closeSync(fd); }
}

function resolveDependency(from, specifier) {
  assertAllowedClosureMember(distRoot, from);
  const base = resolve(dirname(from), specifier);
  // Reject the raw target too: extension expansion must not disguise .env/helper names.
  if (basename(base) === '.env' || basename(base).startsWith('.env.')
      || /^human_approval_test_credentials(?:\.|$)/.test(basename(base))) {
    throw new Error('Forbidden live identity dependency');
  }
  const candidates = specifier.endsWith('.js') || specifier.endsWith('.json')
    ? [base] : [`${base}.js`, join(base, 'index.js'), `${base}.json`];
  // Admit all lexical candidates before any filesystem probe of them.
  for (const candidate of candidates) {
    const member = relative(distRoot, candidate);
    if (!member || isAbsolute(member) || member === '..' || member.startsWith(`..${sep}`)
        || member.split(sep).some((part) => part === '.env' || part.startsWith('.env.')
          || /^human_approval_test_credentials(?:\.|$)/.test(part))) {
      throw new Error('Forbidden or out-of-bound live identity dependency');
    }
  }
  const found = candidates.find((candidate) => {
    assertAllowedClosureMember(distRoot, candidate, true);
    return existsSync(candidate);
  });
  if (!found) throw new Error(`Missing compiled dependency ${specifier} from ${from}`);
  const info = lstatSync(found);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error('Live identity dependency is not a regular file');
  return found;
}

const closure = new Set();
const pending = ['services/org_evaluation_runtime.js', 'services/org_evaluation_worker_entry.js']
  .map((entry) => assertAllowedClosureMember(distRoot, join(distRoot, entry)));
const localRequire = /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g;
while (pending.length) {
  const next = pending.pop();
  if (closure.has(next)) continue;
  closure.add(next);
  const content = readClosureMember(distRoot, next, 'utf8');
  for (const match of content.matchAll(localRequire)) pending.push(resolveDependency(next, match[1]));
}

const entries = [...closure].map((artifactPath) => {
  assertAllowedClosureMember(distRoot, artifactPath);
  const artifact = relative(distRoot, artifactPath);
  // tsc copies (and may reformat) imported JSON, so JSON members map to the same source path.
  if (!artifact.endsWith('.js') && !artifact.endsWith('.json')) throw new Error(`Unsupported closure member ${artifact}`);
  const source = artifact.endsWith('.js') ? artifact.replace(/\.js$/, '.ts') : artifact;
  const sourcePath = assertAllowedClosureMember(srcRoot, join(srcRoot, source));
  if (!existsSync(sourcePath)) throw new Error(`No source for compiled ${artifact}`);
  return { source, artifact, sourceSha256: sha256(readClosureMember(srcRoot, sourcePath)), artifactSha256: sha256(readClosureMember(distRoot, artifactPath)) };
}).sort((left, right) => left.artifact.localeCompare(right.artifact));

const forkBinarySha256 = sha256(readFileSync(engine));
const contentDigest = sha256(JSON.stringify({ sourceRevision: revision, entries, forkSourceTree, forkBinarySha256 }));
const out = join(distRoot, 'org-evaluation-live-build-identity.json');
const temporaryOut = `${out}.${process.pid}.tmp`;
assertCleanInputs();
if (sourceRevision() !== revision || forkSourceTreeFor(revision) !== forkSourceTree ||
    JSON.stringify(assertForkWorkspaceResolution({ repoRoot: repo })) !== workspaceResolution) {
  throw new Error('Reviewed source or fork workspace resolution changed before live identity publication');
}
console.log(JSON.stringify(createForkBuildInputAttestation({
  repoRoot: repo, sourceRevision: revision, workspaceResolution, buildArgs: forkBuildArgs, enginePath: engine,
})));
writeFileSync(temporaryOut, `${JSON.stringify({ schemaVersion: 1, sourceRevision: revision, entries, forkSourceTree, forkBinarySha256, contentDigest }, null, 2)}\n`, {
  encoding: 'utf8', mode: 0o600, flag: 'wx',
});
renameSync(temporaryOut, out);
console.log(`${out}: ${entries.length} closure entries, revision ${revision}, fork ${forkSourceTree}`);
