import { defineConfig } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const noModelTag = /@tier:no-model\b/;
const paidModelTag = /@tier:paid-model\b/;
const auditMode = process.env.RHYTHM_PACKAGED_TIER_AUDIT === '1';
const diagnosticMode = process.env.RHYTHM_PACKAGED_NON_QUALIFYING === '1';
const allowedTierTags = new Set(['tier:no-model', 'tier:paid-model']);
const packagedReportRoot = diagnosticMode ? 'playwright-report/diagnostic/packaged' : 'playwright-report/packaged';
const packagedResultRoot = diagnosticMode ? 'test-results/diagnostic/packaged' : 'test-results/packaged';
const packagedReceiptPath = `${packagedResultRoot}/packaged-behavior.json`;
const htmlReportTitle = diagnosticMode ? 'NOT A QUALIFICATION RUN' : undefined;

type ListedSpec = { title: string; tags?: string[]; line?: number };
type ListedSuite = { file?: string; specs?: ListedSpec[]; suites?: ListedSuite[] };

function collectListedSpecs(suite: ListedSuite, inheritedFile = ''): Array<ListedSpec & { file: string }> {
  const file = suite.file ?? inheritedFile;
  return [
    ...(suite.specs ?? []).map(spec => ({ ...spec, file })),
    ...(suite.suites ?? []).flatMap(child => collectListedSpecs(child, file)),
  ];
}

function selectedProjects(args = process.argv.slice(2)) {
  const selected: string[] = [];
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

function qualificationArguments({ audit = false } = {}) {
  const args = process.argv.slice(2);
  const unexpected: string[] = [];
  const selected: string[] = [];
  let configCount = 0;
  let listCount = 0;
  let reporterCount = 0;

  if (args[0] !== 'test') unexpected.push(args[0] ?? '<missing test command>');
  for (let index = 1; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '-c') {
      configCount += 1;
      if (!args[++index] || args[index].startsWith('-')) unexpected.push('-c');
      continue;
    }
    if (argument.startsWith('--project=')) {
      selected.push(argument.slice('--project='.length));
      continue;
    }
    if (argument === '--list') {
      listCount += 1;
      continue;
    }
    if (audit && argument === '--reporter=json') {
      reporterCount += 1;
      continue;
    }
    unexpected.push(argument);
  }

  return { unexpected, selected, configCount, listCount, reporterCount };
}

function assertQualificationArguments() {
  const { unexpected, configCount, listCount } = qualificationArguments();
  if (configCount !== 1) unexpected.push('-c');
  if (listCount > 1) unexpected.push('--list');
  if (unexpected.length) {
    throw new Error(
      `PACKAGED_QUALIFICATION_ARGUMENT_REFUSED: qualification commands accept only --project=<tier>; refused ${[...new Set(unexpected)].join(', ')}`,
    );
  }
  if (listCount > 0) {
    throw new Error('PACKAGED_QUALIFICATION_LIST_REFUSED: --list is discovery-only and cannot qualify');
  }
}

function assertOneTierWasSelected() {
  const selected = selectedProjects();
  if (selected.length !== 1 || !['no-model', 'paid-model'].includes(selected[0])) {
    throw new Error('PACKAGED_TIER_REQUIRED: select exactly one --project=no-model or --project=paid-model');
  }
  if (selected[0] === 'no-model' && process.env.RHYTHM_FEATURE_MODEL === '1') {
    throw new Error('PACKAGED_NO_MODEL_REFUSED: no-model cannot inherit RHYTHM_FEATURE_MODEL=1');
  }
  if (selected[0] === 'paid-model' && process.env.RHYTHM_FEATURE_MODEL !== '1') {
    throw new Error('PACKAGED_PAID_MODEL_REQUIRED: paid-model requires caller-provided RHYTHM_FEATURE_MODEL=1');
  }
}

function assertReservedAuditInvocation() {
  const { unexpected, selected, configCount, listCount, reporterCount } = qualificationArguments({ audit: true });
  if (unexpected.length || configCount !== 1 || listCount !== 1 || reporterCount !== 1 ||
    selected.length !== 1 || selected[0] !== '__tier-audit') {
    throw new Error('PACKAGED_TIER_AUDIT_RESERVED: RHYTHM_PACKAGED_TIER_AUDIT=1 only permits --list --project=__tier-audit');
  }
}

function assertEveryRunnableTestIsTiered() {
  const configPath = fileURLToPath(import.meta.url);
  const webRoot = fileURLToPath(new URL('../../', import.meta.url));
  const cliPath = fileURLToPath(new URL('../../node_modules/@playwright/test/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, [
    cliPath, 'test', '-c', configPath, '--list', '--project=__tier-audit', '--reporter=json',
  ], {
    cwd: webRoot,
    encoding: 'utf8',
    env: { ...process.env, RHYTHM_PACKAGED_TIER_AUDIT: '1' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`PACKAGED_TIER_AUDIT_FAILED:\n${result.stderr || result.stdout}`);
  }
  let report: { suites?: ListedSuite[] };
  try {
    report = JSON.parse(result.stdout) as { suites?: ListedSuite[] };
  } catch {
    throw new Error(`PACKAGED_TIER_AUDIT_INVALID_JSON:\n${result.stdout}`);
  }
  const failures = collectListedSpecs({ suites: report.suites }).flatMap(spec => {
    const tiers = (spec.tags ?? []).filter(tag => tag.startsWith('tier:'));
    if (tiers.length === 1 && allowedTierTags.has(tiers[0])) return [];
    return [`${spec.file}:${spec.line ?? 0}: ${spec.title} has ${tiers.length ? tiers.join(', ') : 'no'} tier tag`];
  });
  if (failures.length) {
    throw new Error(`PACKAGED_TIER_UNCLASSIFIED:\n${failures.join('\n')}\n` +
      'Every discovered packaged test must carry exactly one supported tier tag.');
  }
}

// Playwright re-evaluates this config inside each worker, whose argv carries no --project or
// test command; the main process has already validated the invocation before workers start.
const playwrightWorker = process.env.TEST_WORKER_INDEX !== undefined;
if (playwrightWorker) {
  // Workers inherit the validated selection; nothing to re-check here.
} else if (auditMode) {
  assertReservedAuditInvocation();
} else {
  assertOneTierWasSelected();
  if (diagnosticMode) {
    console.error('NOT A QUALIFICATION RUN');
  } else {
    assertQualificationArguments();
  }
  assertEveryRunnableTestIsTiered();
}

// One packaged app per run; tests share it serially. No webServer: the app is the server.
export default defineConfig({
  testDir: '.',
  testMatch: 'packaged-*.spec.ts',
  workers: 1,
  retries: 0,
  forbidOnly: !diagnosticMode,
  timeout: 120_000,
  expect: { timeout: 10_000 },
  metadata: {
    rhythmRunClassification: diagnosticMode ? 'diagnostic' : 'qualification',
    rhythmNonQualifying: diagnosticMode ? 'true' : 'false',
    rhythmReportRoot: packagedReportRoot,
    rhythmReportReceipt: packagedReceiptPath,
  },
  reporter: [
    ['list'],
    ['json', { outputFile: fileURLToPath(new URL(`../../${packagedReceiptPath}`, import.meta.url)) }],
    ['html', { open: 'never', title: htmlReportTitle, outputFolder: fileURLToPath(new URL(`../../${packagedReportRoot}`, import.meta.url)) }],
  ],
  outputDir: fileURLToPath(new URL(`../../${packagedResultRoot}`, import.meta.url)),
  use: { actionTimeout: 15_000, navigationTimeout: 30_000, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: auditMode ? [{ name: '__tier-audit' }] : [
    { name: 'no-model', grep: noModelTag },
    { name: 'paid-model', grep: paidModelTag },
  ],
});
