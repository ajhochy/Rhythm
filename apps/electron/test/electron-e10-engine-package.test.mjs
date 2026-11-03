import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../../..');
const script = await readFile(resolve(root, 'apps/electron/scripts/package-mac.mjs'), 'utf8');
const version = `0.0.0-rhythm-${'a'.repeat(40)}`;

// Regression: ambient/stale/stock/wrong-CPU engines reach the published app.
test('e10-c2: fresh fork assembly rejects stale output and pins vendored build identity', async (t) => {
  const prior = process.env.VITE_RHYTHM_LIVE_TOKEN;
  process.env.VITE_RHYTHM_LIVE_TOKEN = 'non-credential-fork-build-sentinel';
  t.after(() => {
    if (prior === undefined) delete process.env.VITE_RHYTHM_LIVE_TOKEN;
    else process.env.VITE_RHYTHM_LIVE_TOKEN = prior;
  });
  assert.match(script, /export async function buildAndStageFork/, 'packaging has no tested fork assembly boundary');
  const { buildAndStageFork } = await import('../scripts/package-mac.mjs');
  const fixture = await mkdtemp(resolve(tmpdir(), 'rhythm-e10-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const electronRoot = resolve(fixture, 'apps/electron');
  const forkRoot = resolve(fixture, 'apps/opencode_fork/packages/opencode');
  const source = resolve(forkRoot, `dist/opencode-darwin-${process.arch}/bin/opencode`);
  const resources = resolve(fixture, 'Rhythm.app/Contents/Resources');
  const destination = resolve(resources, 'opencode_bin/opencode');
  const cFile = resolve(fixture, 'engine.c');
  const binary = resolve(fixture, 'engine');
  const stock = resolve(fixture, 'stock');
  await mkdir(electronRoot, { recursive: true });
  const forkWorkspaceRoot = resolve(forkRoot, '../..');
  await mkdir(forkWorkspaceRoot, { recursive: true });
  await writeFile(resolve(forkWorkspaceRoot, 'package.json'), JSON.stringify({
    name: 'opencode', workspaces: ['packages/*'], devDependencies: { '@opencode-ai/script': 'workspace:*' },
  }));
  for (const [directory, name] of [['core', '@opencode-ai/core'], ['script', '@opencode-ai/script'], ['app', '@opencode-ai/app'], ['opencode', 'opencode']]) {
    const workspace = resolve(forkWorkspaceRoot, 'packages', directory);
    await mkdir(resolve(workspace, 'node_modules'), { recursive: true });
    await writeFile(resolve(workspace, 'package.json'), JSON.stringify({ name,
      ...(directory === 'opencode' ? { devDependencies: { '@opencode-ai/core': 'workspace:*' } } : {}),
      ...(directory === 'app' ? { scripts: { build: 'vite build' }, devDependencies: { vite: '1.0.0' } } : {}),
    }));
  }
  await mkdir(resolve(forkWorkspaceRoot, 'packages/core/src/util'), { recursive: true });
  await writeFile(resolve(forkWorkspaceRoot, 'packages/core/src/util/effect-flock.ts'), 'export const fixture = true;\n');
  await mkdir(resolve(forkWorkspaceRoot, 'node_modules/@opencode-ai'), { recursive: true });
  await symlink(resolve(forkWorkspaceRoot, 'packages/script'), resolve(forkWorkspaceRoot, 'node_modules/@opencode-ai/script'), 'dir');
  await mkdir(resolve(forkRoot, 'node_modules/@opencode-ai'), { recursive: true });
  await symlink(resolve(forkWorkspaceRoot, 'packages/core'), resolve(forkRoot, 'node_modules/@opencode-ai/core'), 'dir');
  const fixtureVite = resolve(fixture, 'installed-vite');
  await mkdir(resolve(fixtureVite, 'bin'), { recursive: true });
  await writeFile(resolve(fixtureVite, 'package.json'), JSON.stringify({ name: 'vite', version: '1.0.0', bin: { vite: 'bin/vite.js' } }));
  await writeFile(resolve(fixtureVite, 'bin/vite.js'), '// Controlled Vite metadata; this file is never executed.\n');
  await chmod(resolve(fixtureVite, 'bin/vite.js'), 0o755);
  const appModules = resolve(forkWorkspaceRoot, 'packages/app/node_modules');
  await symlink(fixtureVite, resolve(appModules, 'vite'), 'dir');
  await mkdir(resolve(appModules, '.bin'), { recursive: true });
  await symlink(resolve(fixtureVite, 'bin/vite.js'), resolve(appModules, '.bin/vite'));
  await writeFile(cFile, `#include <stdio.h>\nint main(void) { puts("${version}"); return 0; }\n`);
  await run('clang', [cFile, '-o', binary]);
  await writeFile(cFile, '#include <stdio.h>\nint main(void) { puts("1.14.49"); return 0; }\n');
  await run('clang', [cFile, '-o', stock]);
  for (const state of ['missing', 'non-executable', 'wrong-arch', 'stock', 'stale', 'valid']) {
    await t.test(state === 'valid' ? 'e10-c1: executable at the discovery path has exact fork bytes/version' : `e10-c3: reject ${state} before resource publication`, async () => {
      await rm(resources, { recursive: true, force: true });
      await mkdir(dirname(source), { recursive: true });
      await writeFile(source, 'stale artifact');
      let built = false;
      const boundary = async (command, args, options) => {
        if (command === 'git') return { stdout: args[0] === 'rev-parse' ? 'a'.repeat(40) : '' };
        if (command === 'bun') {
          assert.equal(options.cwd, forkRoot);
          assert.deepEqual(args, ['--no-env-file', 'run', 'build', '--single', '--skip-install']);
          assert.equal(options.env.OPENCODE_CHANNEL, 'rhythm');
          assert.equal(options.env.OPENCODE_VERSION, version);
          assert.equal(options.env.OPENCODE_RELEASE, '');
          assert.equal(options.env.VITE_RHYTHM_LIVE_TOKEN, undefined, 'caller gateway values must not enter the fork embedded UI build');
          await assert.rejects(access(source), 'old output must be removed before the build');
          built = true;
          await mkdir(resolve(forkRoot, 'src/provider'), { recursive: true });
          await writeFile(resolve(forkRoot, 'src/provider/models-snapshot.js'), 'export const models = {};\n');
          await writeFile(resolve(forkRoot, 'src/provider/models-snapshot.d.ts'), 'export declare const models: {};\n');
          if (state === 'missing' || state === 'stale') return { stdout: '' };
          await mkdir(dirname(source), { recursive: true });
          await cp(state === 'stock' ? stock : binary, source);
          if (state === 'non-executable') await chmod(source, 0o644);
          if (state === 'wrong-arch') {
            const bytes = await readFile(source);
            // Change the actual Mach-O CPU header, not the architecture validator/tool.
            bytes.writeUInt32LE(process.arch === 'arm64' ? 0x01000007 : 0x0100000c, 4);
            bytes.writeUInt32LE(process.arch === 'arm64' ? 3 : 0, 8);
            await writeFile(source, bytes);
          }
          return { stdout: '' };
        }
        return run(command, args, options);
      };
      const assemble = () => buildAndStageFork({ electronRoot, resources, run: boundary });
      if (state === 'valid') {
        await assemble();
        await access(destination, constants.X_OK);
        assert.deepEqual(await readFile(destination), await readFile(binary));
        assert.equal((await run(destination, ['--version'])).stdout.trim(), version);
      } else {
        await assert.rejects(assemble, state === 'wrong-arch' ? /architecture/ : state === 'stock' ? /identity/ : /ENOENT|executable/);
        await assert.rejects(access(destination));
      }
      assert.equal(built, true);
    });
  }
});

test('e10-c4: signing discovers extensionless engine and verifies its signature', async () => {
  const signing = await readFile(resolve(root, 'apps/electron/scripts/sign-and-notarize-mac.mjs'), 'utf8');
  // Discovery moved into findNestedCodeSignTargets() (dayflow-desktop-artifact.mjs), which walks the
  // bundle and keeps extensionless Mach-O files; the signer must use it and re-check the engine by magic.
  const discovery = await readFile(resolve(root, 'apps/electron/src/dayflow-desktop-artifact.mjs'), 'utf8');
  assert.match(signing, /opencode_bin\/opencode/);
  assert.match(signing, /await findNestedCodeSignTargets\(contentsDir/);
  assert.match(signing, /await isMachO\(engine\)/);
  assert.match(discovery, /await isMachO\(full\)/);
  assert.match(signing, /await codesign\(target\)/);
  assert.match(signing, /'--verify', '--strict', engine/);
});

test('e10-c5: native release jobs cannot relabel one architecture as both', async () => {
  const workflow = await readFile(resolve(root, '.github/workflows/electron_release.yml'), 'utf8');
  assert.match(workflow, /arch: arm64\s+runner: macos-14/);
  assert.match(workflow, /arch: x64\s+runner: macos-15-intel/);
  assert.match(workflow, /runs-on: \$\{\{ matrix.runner \}\}/);
  assert.match(workflow, /RHYTHM_PACKAGE_ARCH: \$\{\{ matrix.arch \}\}/);
  assert.match(workflow, /oven-sh\/setup-bun@v2/);
  assert.match(workflow, /bun install --frozen-lockfile/);
  assert.match(workflow, /Rhythm-\$\{\{ matrix.arch \}\}\.zip/);
});

test('e10-c6: existing API, Node and addon assembly remains wired before publication', () => {
  assert.match(script, /buildAndStageFork\(\{ electronRoot, resources \}\)/);
  assert.ok(script.indexOf('await buildAndStageFork') < script.indexOf("await run('npm'"));
  for (const token of ['opencode_plugins', 'config_seeds', 'vendor', 'resources', 'package-lock.json', 'better-sqlite3', 'node-pty', 'rename(stagingArtifact, artifact)']) {
    assert.ok(script.includes(token), token);
  }
  // Byte-copy and same-distribution npm behavior are exercised through the real
  // stageNodeNpmRuntime in stage-node-npm-runtime.test.mjs; this case binds its caller.
  assert.match(script, /import \{ stageNodeNpmRuntime \} from '\.\/stage-node-npm-runtime\.mjs'/);
  assert.match(script, /const packagedNode = resolve\(resources, 'node\/bin\/node'\)/);
  const stage = script.indexOf('await stageNodeNpmRuntime({ sourceNode: process.execPath, resources, nodeVersion: process.version });');
  const publication = script.indexOf('await rename(stagingArtifact, artifact)');
  const probes = [...script.matchAll(/await run\(packagedNode, \['-e',/g)];
  assert.ok(stage >= 0, 'the exact packager Node distribution must be staged');
  assert.equal(probes.length, 3, 'better-sqlite3, node-pty and node:sqlite use the packaged Node');
  for (const probe of probes) assert.ok(stage < probe.index && probe.index < publication, 'native probes must follow staging and precede publication');
  assert.ok(script.includes("require('node:sqlite')"));
  assert.doesNotMatch(script, /which.*opencode|\/usr\/local\/bin\/opencode/);
});
