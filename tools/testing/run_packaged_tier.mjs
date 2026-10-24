#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const diagnosticMode = process.env.RHYTHM_PACKAGED_NON_QUALIFYING === '1';

function selectedTier(args) {
  const tiers = args
    .filter((argument) => argument.startsWith('--tier='))
    .map((argument) => argument.slice('--tier='.length));
  if (tiers.length !== 1 || !['no-model', 'paid-model'].includes(tiers[0])) {
    throw new Error('PACKAGED_TIER_REQUIRED: select exactly one --tier=no-model or --tier=paid-model');
  }
  return tiers[0];
}

function assertQualificationArguments(args) {
  const listCount = args.filter((argument) => argument === '--list').length;
  const unexpected = args.filter((argument) => argument !== '--list' && !argument.startsWith('--tier='));
  if (listCount > 1) unexpected.push('--list');
  if (unexpected.length) {
    throw new Error(
      `PACKAGED_QUALIFICATION_ARGUMENT_REFUSED: qualification commands accept only --tier=<tier>; refused ${[...new Set(unexpected)].join(', ')}`,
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
const tier = selectedTier(args);
if (tier === 'no-model' && process.env.RHYTHM_FEATURE_MODEL === '1') {
  throw new Error('PACKAGED_NO_MODEL_REFUSED: no-model cannot inherit RHYTHM_FEATURE_MODEL=1');
}
if (tier === 'paid-model' && process.env.RHYTHM_FEATURE_MODEL !== '1') {
  throw new Error('PACKAGED_PAID_MODEL_REQUIRED: paid-model requires caller-provided RHYTHM_FEATURE_MODEL=1');
}
if (diagnosticMode) console.error('NOT A QUALIFICATION RUN');

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const webRoot = path.join(root, 'apps/web');
const result = spawnSync(process.execPath, [
  path.join(webRoot, 'node_modules/@playwright/test/cli.js'),
  'test', '-c', 'tests/packaged/packaged-playwright.config.ts', `--project=${tier}`,
  ...args.filter((argument) => !argument.startsWith('--tier=')),
], {
  cwd: webRoot,
  stdio: 'inherit',
  env: { ...process.env },
});
if (result.error) throw result.error;
if (!diagnosticMode && result.status === 0 && !result.signal) {
  assertQualifyingReceipt(path.join(webRoot, 'test-results/packaged/packaged-behavior.json'));
}
process.exit(result.status ?? 1);
