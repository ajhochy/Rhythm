import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const packageNamePattern = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9._-]+$/;
const sourceExclusions = new Set(['node_modules', '.git', 'dist', '.turbo', '.cache', 'target', '.output']);

function isWithinForkPath(root, candidate) {
  const path = relative(root, candidate);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function readForkPackageManifest(directory) {
  const file = join(directory, 'package.json');
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) {
    throw new Error(`Fork workspace manifest must be a canonical regular file: ${file}`);
  }
  const bytes = readFileSync(file);
  const manifest = JSON.parse(bytes);
  if (!manifest || typeof manifest !== 'object' || typeof manifest.name !== 'string') {
    throw new Error(`Fork dependency has no package name: ${file}`);
  }
  return { manifest, manifestSha256: createHash('sha256').update(bytes).digest('hex') };
}

function expandForkWorkspacePattern(root, pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.split('/').some(part =>
    part !== '*' && (!/^[a-zA-Z0-9_.-]+$/.test(part) || part === '.' || part === '..'))) {
    throw new Error(`Unsupported fork workspace pattern: ${pattern}`);
  }
  let directories = [root];
  for (const part of pattern.split('/')) {
    const next = [];
    for (const directory of directories) {
      for (const entry of part === '*' ? readdirSync(directory).sort() : [part]) {
        const candidate = join(directory, entry);
        let stat;
        try { stat = lstatSync(candidate); } catch (error) {
          if (error.code === 'ENOENT') continue;
          throw error;
        }
        const canonical = realpathSync(candidate);
        if (canonical !== candidate || !isWithinForkPath(root, canonical)) {
          throw new Error(`Fork workspace directory escapes its declared path: ${candidate}`);
        }
        if (stat.isDirectory()) next.push(candidate);
      }
    }
    directories = next;
  }
  return directories.filter(directory => {
    try { lstatSync(join(directory, 'package.json')); return true; } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  });
}

// Follow canonical importer ancestry, including an installed package's .bun
// store parents. A broken nearer link is a refusal, never a hoisted fallback.
function resolveForkInstalledPackage(importer, name, bin = false) {
  if (!packageNamePattern.test(name) || name === '.' || name === '..') {
    throw new Error(`Invalid fork dependency name: ${name}`);
  }
  for (let directory = importer; ; directory = dirname(directory)) {
    if (basename(directory) !== 'node_modules') {
      let candidate = join(directory, 'node_modules');
      let absent = false;
      for (const segment of [undefined, ...(bin ? ['.bin', name] : name.split('/'))]) {
        if (segment !== undefined) candidate = join(candidate, segment);
        try {
          const stat = lstatSync(candidate);
          if (stat.isSymbolicLink()) realpathSync(candidate);
        } catch (error) {
          if (error.code === 'ENOENT') {
            // lstat succeeds for a dangling symlink; do not lose that fact.
            try {
              if (lstatSync(candidate).isSymbolicLink()) {
                throw new Error(`Dangling fork dependency link: ${candidate}`);
              }
            } catch (nested) {
              if (nested.code !== 'ENOENT') throw nested;
            }
            absent = true;
            break;
          }
          throw error;
        }
      }
      if (!absent) return { installedPath: candidate, directory: realpathSync(candidate) };
    }
    if (dirname(directory) === directory) return undefined;
  }
}

function inspectForkWorkspaceSymlinks(root, workspaceRoots) {
  const links = [];
  const visited = new Set();
  // Root build scripts/configs are inputs too. Other root directories are not
  // traversed here; the declared package directories have their own entries.
  const pending = [root, ...workspaceRoots];
  let entries = 0;
  while (pending.length) {
    const directory = pending.pop();
    if (visited.has(directory)) continue;
    visited.add(directory);
    for (const name of readdirSync(directory).sort()) {
      if (sourceExclusions.has(name)) continue;
      if (++entries > 200_000) throw new Error('Fork source metadata traversal exceeded its bound');
      const path = join(directory, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        const link = readlinkSync(path);
        let target;
        try { target = realpathSync(path); } catch (error) {
          if (error.code === 'ENOENT' && ['AGENTS.md', 'CLAUDE.md'].includes(name)) {
            links.push({ path: relative(root, path), link, target: null });
            continue;
          }
          throw error;
        }
        const targetRelative = relative(root, target);
        if (!isWithinForkPath(root, target) ||
          targetRelative.split(sep).some(part => sourceExclusions.has(part))) {
          throw new Error(`Fork workspace source symlink escapes reviewed source: ${path}`);
        }
        links.push({ path: relative(root, path), link, target: targetRelative });
        if (lstatSync(target).isDirectory()) pending.push(target);
      } else if (stat.isDirectory() && (directory !== root || ['script', 'scripts'].includes(name))) pending.push(path);
    }
  }
  return links.sort((left, right) => left.path.localeCompare(right.path));
}

/**
 * Attests declared installed dependency resolution, not every compiler input.
 * Reads package metadata and local source-link metadata; never imports a package.
 * Registry dependencies may remain external, but every workspace edge must land
 * in this fork, including edges reached through external auth/plugin packages.
 */
export function assertForkWorkspaceResolution({ repoRoot }) {
  const repo = realpathSync(resolve(repoRoot));
  const forkRoot = join(repo, 'apps/opencode_fork');
  if (realpathSync(forkRoot) !== forkRoot) throw new Error('Fork source root must be canonical');
  const rootPackage = readForkPackageManifest(forkRoot);
  const patterns = Array.isArray(rootPackage.manifest.workspaces)
    ? rootPackage.manifest.workspaces : rootPackage.manifest.workspaces?.packages;
  if (!Array.isArray(patterns) || !patterns.length) throw new Error('Fork workspace declarations are missing');
  const directories = [...new Set(patterns.flatMap(pattern => expandForkWorkspacePattern(forkRoot, pattern)))].sort();
  const workspaces = new Map();
  const manifests = new Map([[forkRoot, rootPackage]]);
  for (const directory of directories) {
    const record = readForkPackageManifest(directory);
    if (workspaces.has(record.manifest.name)) throw new Error(`Duplicate fork workspace name: ${record.manifest.name}`);
    workspaces.set(record.manifest.name, directory);
    manifests.set(directory, record);
  }
  const workspaceSymlinks = inspectForkWorkspaceSymlinks(forkRoot, directories);
  const coreRoot = workspaces.get('@opencode-ai/core');
  if (!coreRoot) throw new Error('Reviewed core workspace is missing');
  const criticalPath = join(coreRoot, 'src/util/effect-flock.ts');
  const criticalRealpath = realpathSync(criticalPath);
  if (criticalRealpath !== criticalPath || !lstatSync(criticalRealpath).isFile()) {
    throw new Error('Critical fork core source escapes its workspace');
  }
  const criticalSource = { path: relative(forkRoot, criticalPath), realpath: relative(forkRoot, criticalRealpath),
    sha256: createHash('sha256').update(readFileSync(criticalRealpath)).digest('hex') };
  const pending = [forkRoot, join(forkRoot, 'packages/opencode'), join(forkRoot, 'packages/app')];
  for (const directory of pending) {
    if (!manifests.has(directory)) throw new Error(`Required fork build workspace is missing: ${directory}`);
  }
  const visited = new Set();
  const edges = [];

  function visitForkDependency(importer, name, version) {
    const alias = typeof version === 'string' && version.startsWith('npm:')
      ? version.slice(4).match(/^(@[^/]+\/[^@]+|[^@]+)(?:@|$)/)?.[1] : undefined;
    const workspaceName = workspaces.has(name) ? name : alias && workspaces.has(alias) ? alias : undefined;
    if (typeof version === 'string' && version.startsWith('workspace:') && !workspaceName) {
      throw new Error(`Unknown declared fork workspace: ${name}`);
    }
    const installed = resolveForkInstalledPackage(importer, name);
    if (!installed) {
      if (workspaceName) throw new Error(`Missing fork workspace dependency ${name} from ${importer}`);
      // Uninstalled external optional/peer/platform packages have no installed
      // metadata to traverse. This guard does not certify dependency availability.
      edges.push({ importer, name, directory: null });
      if (edges.length > 100_000) throw new Error('Fork dependency edge traversal exceeded its bound');
      return;
    }
    if (workspaceName && installed.directory !== workspaces.get(workspaceName)) {
      throw new Error(`Fork workspace dependency ${name} resolves outside its reviewed source: ${installed.directory}`);
    }
    // Known workspace edges were checked before reading any resolved manifest.
    // Also detect npm/file aliases by the installed package's own metadata name.
    let record = manifests.get(installed.directory);
    if (!record) {
      record = readForkPackageManifest(installed.directory);
      manifests.set(installed.directory, record);
    }
    if (workspaces.has(record.manifest.name) && installed.directory !== workspaces.get(record.manifest.name)) {
      throw new Error(`Aliased fork workspace resolves outside its reviewed source: ${name}`);
    }
    edges.push({ importer, name, installedPath: installed.installedPath, directory: installed.directory });
    if (edges.length > 100_000) throw new Error('Fork dependency edge traversal exceeded its bound');
    pending.push(installed.directory);
  }

  while (pending.length) {
    const directory = pending.pop();
    if (visited.has(directory)) continue;
    visited.add(directory);
    if (visited.size > 10_000) throw new Error('Fork dependency package traversal exceeded its bound');
    const { manifest } = manifests.get(directory);
    const local = directory === forkRoot || directories.includes(directory);
    const fields = local ? ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
      : ['dependencies', 'optionalDependencies', 'peerDependencies'];
    const dependencies = Object.assign({}, ...fields.map(field => manifest[field] || {}));
    for (const name of Object.keys(dependencies).sort()) visitForkDependency(directory, name, dependencies[name]);
  }
  const appRoot = join(forkRoot, 'packages/app');
  const appBuildScript = manifests.get(appRoot).manifest.scripts?.build;
  if (appBuildScript !== 'vite build') throw new Error('Fork embedded app build entry must be the reviewed vite build');
  const vite = resolveForkInstalledPackage(appRoot, 'vite');
  const viteCommand = resolveForkInstalledPackage(appRoot, 'vite', true);
  if (!vite || !viteCommand) throw new Error('Fork embedded app Vite build entry is missing');
  const viteManifest = manifests.get(vite.directory)?.manifest;
  const viteBin = typeof viteManifest?.bin === 'string' ? viteManifest.bin : viteManifest?.bin?.vite;
  if (typeof viteBin !== 'string' || isAbsolute(viteBin)) throw new Error('Fork Vite package bin declaration is missing');
  const expectedViteBin = realpathSync(resolve(vite.directory, viteBin));
  if (!isWithinForkPath(vite.directory, expectedViteBin) || viteCommand.directory !== expectedViteBin ||
    !lstatSync(expectedViteBin).isFile()) {
    throw new Error('Fork embedded app Vite bin resolves outside its reviewed package');
  }
  return {
    schemaVersion: 1, kind: 'declared-workspace-resolution', forkRoot,
    packages: [...manifests].map(([directory, record]) => ({ directory, name: record.manifest.name,
      manifestSha256: record.manifestSha256 })).sort((left, right) => left.directory.localeCompare(right.directory)),
    edges: edges.sort((left, right) => `${left.importer}\0${left.name}`.localeCompare(`${right.importer}\0${right.name}`)),
    workspaceSymlinks, criticalSource,
    buildEntrypoints: { appBuildScript, vite: viteCommand },
  };
}

// A retained build-log receipt for the declared graph and these known inputs.
// It deliberately does not claim to enumerate every compiler/plugin file read.
export function createForkBuildInputAttestation({ repoRoot, sourceRevision, workspaceResolution, buildArgs, enginePath }) {
  const repo = realpathSync(resolve(repoRoot));
  const engineRoot = join(repo, 'apps/opencode_fork/packages/opencode');
  const binary = resolve(enginePath);
  const resolution = JSON.parse(workspaceResolution);
  if (!/^[a-f0-9]{40}$/.test(sourceRevision) || resolution.kind !== 'declared-workspace-resolution' ||
    !/^[a-f0-9]{64}$/.test(resolution.criticalSource?.sha256) ||
    !Array.isArray(buildArgs) || buildArgs.some(argument => typeof argument !== 'string')) {
    throw new Error('Fork build input attestation is missing its reviewed inputs');
  }
  if (!isWithinForkPath(join(engineRoot, 'dist'), binary) || basename(binary) !== 'opencode' || basename(dirname(binary)) !== 'bin') {
    throw new Error('Fork attestation requires the exact canonical built engine');
  }
  const files = [binary, join(engineRoot, 'src/provider/models-snapshot.js'), join(engineRoot, 'src/provider/models-snapshot.d.ts')];
  // Validate both generated files before reading either; a replaced path must
  // never turn input attestation into an arbitrary file or environment read.
  for (const file of files) {
    if (!lstatSync(file).isFile() || realpathSync(file) !== file) {
      throw new Error(`Fork attestation input must be a canonical regular file: ${file}`);
    }
  }
  const hashes = files.map(file => createHash('sha256').update(readFileSync(file)).digest('hex'));
  return {
    schemaVersion: 1,
    kind: 'fork-declared-source-input-attestation',
    phase: 'validated-build-before-publication',
    sourceRevision,
    workspaceResolutionSha256: createHash('sha256').update(workspaceResolution).digest('hex'),
    criticalCoreSha256: resolution.criticalSource.sha256,
    buildArgs: [...buildArgs],
    enginePath: relative(repo, binary), engineSha256: hashes[0],
    generatedInputs: files.slice(1).map((file, index) => ({ path: relative(repo, file), sha256: hashes[index + 1] })),
  };
}
