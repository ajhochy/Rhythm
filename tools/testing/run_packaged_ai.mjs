#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createQualificationFixture, readQualificationFixture } from './qualification_fixture.mjs';
import { qualificationRuntimePorts } from '../../apps/shared/qualification-runtime-ports.mjs';
import { runOwnedCommand } from './qualification_owned_command.mjs';
import { captureCreatedFixture, cleanupCreatedFixture } from './qualification_fixture_cleanup.mjs';
import { resolveOptionalHermesBackendArtifact } from '../../apps/electron/src/hermes-backend-artifact.mjs';

const args = process.argv.slice(2);
const diagnosticMode = process.env.RHYTHM_PACKAGED_NON_QUALIFYING === '1';
const sandboxMode = process.env.RHYTHM_QUALIFICATION_SANDBOX === '1';
if (sandboxMode && !args.includes('--synthetic') && !process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST)
  throw new Error('PACKAGED_SANDBOX_FIXTURE_REQUIRED: use --synthetic or an explicit sandbox fixture');

function selectedProjects(args) {
  const selected = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument.startsWith('--project=')) {
      selected.push(argument.slice('--project='.length));
      continue;
    }
    if (argument !== '--project') continue;
    while (args[index + 1] && !args[index + 1].startsWith('-')) selected.push(args[++index]);
  }
  return selected;
}

function assertQualificationArguments(args) {
  const unexpected = [];
  let listCount = 0;
  let syntheticCount = 0;
  for (const argument of args) {
    if (argument.startsWith('--project=')) continue;
    if (argument === '--list') {
      listCount += 1;
      continue;
    }
    if (argument === '--synthetic') {
      syntheticCount += 1;
      continue;
    }
    unexpected.push(argument);
  }
  if (listCount > 1) unexpected.push('--list');
  if (syntheticCount > 1) unexpected.push('--synthetic');
  if (unexpected.length) {
    throw new Error(
      `PACKAGED_QUALIFICATION_ARGUMENT_REFUSED: qualification commands accept only --project=<tier> and --synthetic; refused ${[...new Set(unexpected)].join(', ')}`,
    );
  }
  if (listCount > 0) {
    throw new Error('PACKAGED_QUALIFICATION_LIST_REFUSED: --list is discovery-only and cannot qualify');
  }
}

function assertQualifyingReceipt(receiptPath) {
  let metadata;
  try {
    metadata = JSON.parse(readFileSync(receiptPath, 'utf8')).config?.metadata;
  } catch (error) {
    throw new Error(`PACKAGED_QUALIFICATION_RECEIPT_INVALID: ${receiptPath}: ${error.message}`);
  }
  if (metadata?.rhythmRunClassification === 'diagnostic' || metadata?.rhythmNonQualifying === 'true') {
    throw new Error(`PACKAGED_DIAGNOSTIC_ARTIFACT_REFUSED: qualifying evidence cannot use ${receiptPath}`);
  }
  if (metadata?.rhythmRunClassification !== 'qualification' || metadata?.rhythmNonQualifying !== 'false') {
    throw new Error(`PACKAGED_QUALIFICATION_RECEIPT_UNMARKED: ${receiptPath}`);
  }
}

if (!diagnosticMode) assertQualificationArguments(args);
const selectedProjectsForRun = selectedProjects(args);
if (selectedProjectsForRun.length !== 1 || !['no-model', 'paid-model'].includes(selectedProjectsForRun[0])) {
  throw new Error('PACKAGED_TIER_REQUIRED: select exactly one --project=no-model or --project=paid-model');
}
if (selectedProjectsForRun[0] === 'no-model' && process.env.RHYTHM_FEATURE_MODEL === '1') {
  throw new Error('PACKAGED_NO_MODEL_REFUSED: no-model cannot inherit RHYTHM_FEATURE_MODEL=1');
}
if (selectedProjectsForRun[0] === 'paid-model' && process.env.RHYTHM_FEATURE_MODEL !== '1') {
  throw new Error('PACKAGED_PAID_MODEL_REQUIRED: paid-model requires caller-provided RHYTHM_FEATURE_MODEL=1');
}
if (diagnosticMode) console.error('NOT A QUALIFICATION RUN');

const root = realpathSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
const app = realpathSync(process.env.RHYTHM_PACKAGED_APP ?? path.join(root, 'apps/electron/dist/Rhythm.app'));
const localApp = realpathSync(path.join(root, 'apps/electron/dist/Rhythm.app'));
if (app !== localApp) throw new Error('AI qualification requires this worktree’s locally built apps/electron/dist/Rhythm.app');
const identity = JSON.parse(readFileSync(path.join(app, 'Contents/Resources/api_server/build-identity.json'), 'utf8'));
const revision = identity.sourceRevision;
if (identity.schemaVersion !== 1 || !/^[a-f0-9]{40}$/.test(revision)) throw new Error('Missing exact packaged source identity');
// The sandbox handoff pins its starting commit; the shared mega branch can advance independently.
const ancestryBase = sandboxMode ? 'e3ce7acd8dac2e0c0cef36e741c20336f0f4ff07' : 'mega/2026-09-29-consolidation';
execFileSync('git', ['merge-base', '--is-ancestor', ancestryBase, revision], { cwd: root });
// Tests/docs can advance without rebuilding unchanged product bits. Refuse source drift.
const productPaths = [
  'apps/api_server/src', 'apps/web/src', 'apps/electron/src', 'apps/shared',
  'apps/opencode_fork/packages/opencode/src', 'apps/mcp_server/src',
  'apps/api_server/package.json', 'apps/web/package.json', 'apps/electron/package.json',
  'apps/api_server/scripts', 'apps/api_server/opencode_plugins', 'apps/api_server/config_seeds',
  'apps/api_server/vendor', 'apps/api_server/resources', 'apps/api_server/tsconfig.json',
  'apps/api_server/package-lock.json', 'apps/web/public', 'apps/web/index.html',
  'apps/web/vite.config.ts', 'apps/web/package-lock.json', 'apps/electron/package-lock.json',
  'apps/electron/scripts', 'apps/electron/native', 'apps/electron/assets',
  'apps/mcp_server/scripts', 'apps/mcp_server/resources', 'apps/mcp_server/package-lock.json',
  'apps/opencode_fork/packages', 'apps/opencode_fork/package.json', 'apps/opencode_fork/bun.lock',
  'package.json', 'package-lock.json',
];
execFileSync('git', ['diff', '--exit-code', revision, '--', ...productPaths], { cwd: root, stdio: 'pipe' });
const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '--', ...productPaths], { cwd: root, encoding: 'utf8' });
if (untracked.trim()) throw new Error('Untracked product sources require a fresh local build identity before qualification');
const syntheticIndex = args.indexOf('--synthetic');
// An operator's ANTHROPIC_CLI_VERSION override would bypass the vendored engine claim under test; fixture
// launches inherit everything else.
function fixtureEnvironment() {
  if (!manifestPath) return process.env;
  const { ANTHROPIC_CLI_VERSION: _operatorOverride, ...inherited } = process.env;
  return inherited;
}
let manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
let createdFixture;
if (syntheticIndex >= 0) {
  args.splice(syntheticIndex, 1);
  if (manifestPath) throw new Error('Use either a new --synthetic actor or an explicit fixture manifest');
  const bundledBackend = resolveOptionalHermesBackendArtifact(path.join(app, 'Contents/Resources'));
  if (bundledBackend && process.env.RHYTHM_QUALIFICATION_HERMES_RUNTIME_ROOT)
    throw new Error('A signed bundled Hermes backend cannot be combined with an external qualification runtime');
  manifestPath = bundledBackend
    ? createQualificationFixture(revision, { hermesRuntimeRoot: null, hermesBackendArtifactRoot: bundledBackend.root })
    : createQualificationFixture(revision);
  createdFixture = captureCreatedFixture(manifestPath, revision);
  console.log(`Private qualification fixture and evidence: ${path.dirname(manifestPath)}`);
}
if (sandboxMode && (!manifestPath || !qualificationRuntimePorts(readQualificationFixture(manifestPath, revision).manifest)))
  throw new Error('PACKAGED_SANDBOX_PORTS_REQUIRED: fixture must declare the synthetic sandbox runtime');
console.log(`AI behavior ${diagnosticMode ? 'diagnostic' : 'qualification'}: local bundle source ${revision}; model gate=${process.env.RHYTHM_FEATURE_MODEL ?? 'off'}`);
const result = await runOwnedCommand(process.execPath, [
  path.join(root, 'apps/web/node_modules/@playwright/test/cli.js'),
  'test', '-c', 'tests/packaged/packaged-ai-playwright.config.ts', ...args,
], {
  cwd: path.join(root, 'apps/web'), stdio: 'inherit',
  env: { ...fixtureEnvironment(), RHYTHM_PACKAGED_APP: app, RHYTHM_FEATURE_EXPECTED_REVISION: revision,
    ...(manifestPath ? { RHYTHM_QUALIFICATION_FIXTURE_MANIFEST: manifestPath,
      RHYTHM_WORKSTREAMS_ENABLED: 'true', RHYTHM_MANAGED_CONTEXT_EXPORTS: '1',
      RHYTHM_RECIPE_WORKFLOWS_ENABLED: 'true' } : {}) },
});
if (result.error) throw result.error;
let receiptError;
if (!diagnosticMode && result.status === 0 && !result.signal) {
  try {
    assertQualifyingReceipt(path.join(root, 'apps/web/test-results/ai-behavior.json'));
  } catch (error) {
    receiptError = error;
  }
}
if (createdFixture && result.status === 0 && !result.signal && !receiptError) {
  try {
    await cleanupCreatedFixture(createdFixture, { synthetic: true, status: result.status, signal: result.signal });
    console.log(`Removed successful synthetic qualification fixture: ${createdFixture.root}`);
  } catch (error) {
    console.error(`Synthetic qualification fixture retained; cleanup refused: ${error.message}`);
    process.exit(1);
  }
}
if (createdFixture && (result.status !== 0 || result.signal || receiptError))
  console.error(`Synthetic qualification fixture retained after unsuccessful Playwright run: ${createdFixture.root}`);
if (receiptError) throw receiptError;
process.exit(result.status ?? 1);
