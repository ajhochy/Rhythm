import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('../../', import.meta.url));
const playwright = fileURLToPath(new URL('../../node_modules/@playwright/test/cli.js', import.meta.url));
const runner = fileURLToPath(new URL('../../tools/testing/run_packaged_ai.mjs', new URL('../../', import.meta.url)));
const tierRunner = fileURLToPath(new URL('../../tools/testing/run_packaged_tier.mjs', new URL('../../', import.meta.url)));
const packageJson = fileURLToPath(new URL('../../package.json', import.meta.url));

function run(command, args, env = {}) {
  return spawnSync(command, args, {
    cwd: webRoot,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function readEmbeddedHtmlReport(reportPath) {
  const html = readFileSync(reportPath, 'utf8');
  const encoded = html.match(/<template id="playwrightReportBase64">data:application\/zip;base64,([\s\S]*?)<\/template>/);
  assert.ok(encoded, `HTML report must retain its embedded report payload: ${reportPath}`);
  const archive = Buffer.from(encoded[1], 'base64');
  let offset = 0;
  while (offset + 30 <= archive.length && archive.readUInt32LE(offset) === 0x04034b50) {
    const method = archive.readUInt16LE(offset + 8);
    const compressedSize = archive.readUInt32LE(offset + 18);
    const nameLength = archive.readUInt16LE(offset + 26);
    const extraLength = archive.readUInt16LE(offset + 28);
    const payloadStart = offset + 30 + nameLength + extraLength;
    const name = archive.subarray(offset + 30, offset + 30 + nameLength).toString('utf8');
    if (name === 'report.json') {
      assert.equal(method, 8, 'Playwright report.json must use deflate compression');
      return JSON.parse(inflateRawSync(archive.subarray(payloadStart, payloadStart + compressedSize)).toString('utf8'));
    }
    offset = payloadStart + compressedSize;
  }
  assert.fail(`HTML report must retain report.json: ${reportPath}`);
}

function deferred() {
  let resolve;
  const promise = new Promise((nextResolve) => { resolve = nextResolve; });
  return { promise, resolve };
}

async function observeFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return predicate();
}

async function fulfill(route, body, status = 200) {
  await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
}

test('E6: paid qualification commands refuse selection-changing arguments', () => {
  // Regression caught: a paid command could report zero selected tests as green after a grep excluded the tier.
  const result = run('npm', [
    'run', 'test:packaged:paid', '--', '--list', '--grep', 'a^', '--pass-with-no-tests',
  ], { RHYTHM_FEATURE_MODEL: '1' });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.notEqual(result.status, 0, output);
  assert.match(output, /PACKAGED_QUALIFICATION_ARGUMENT_REFUSED/);
});

test('E6: a paid command cannot inherit diagnostic mode', () => {
  // Regression caught: RHYTHM_PACKAGED_NON_QUALIFYING could turn a paid-named command into a filtered diagnostic run.
  const result = run('npm', [
    'run', 'test:packaged:paid', '--', '--list', '--grep', 'a^', '--pass-with-no-tests',
  ], { RHYTHM_FEATURE_MODEL: '1', RHYTHM_PACKAGED_NON_QUALIFYING: '1' });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.notEqual(result.status, 0, output);
  assert.match(output, /PACKAGED_QUALIFICATION_ARGUMENT_REFUSED/);
});

test('E6: package qualification commands cannot replace their guarded config', () => {
  // Regression caught: a second config option could bypass the tier guard before the selected suite was listed.
  const result = run('npm', [
    'run', 'test:packaged:paid', '--', '--list', '--config', 'tests/gateway/live-playwright.config.ts',
  ], { RHYTHM_FEATURE_MODEL: '1' });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.notEqual(result.status, 0, output);
  assert.match(output, /PACKAGED_QUALIFICATION_ARGUMENT_REFUSED/);
});

test('E6: diagnostic selectors are visibly non-qualifying', () => {
  // Regression caught: the diagnostic command advertised a focused run but inherited the qualification selector guard.
  const result = run('npm', [
    'run', 'test:packaged:diagnostic', '--', '--tier=no-model', '--list', '--grep', 'a^', '--pass-with-no-tests',
  ]);
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 0, output);
  assert.match(output, /NOT A QUALIFICATION RUN/);
  assert.match(output, /Total: 0 tests in 0 files/);
});

test('E6: Review Queue submits one revision while the visible request is pending', { timeout: 30_000 }, async () => {
  // Regression caught: a rapid second revision submit sent a 409 that left an error after the first request retired the proposal.
  const apiBase = 'http://127.0.0.1:65432';
  const engineBase = 'http://127.0.0.1:65431';
  const productionApiBase = 'https://revision-submit-fixture.invalid';
  const proposalId = 'double-submit-proposal';
  const originalHash = 'a'.repeat(64);
  const finalHash = 'b'.repeat(64);
  const proposal = {
    id: proposalId, title: 'Repair review instructions', kind: 'refine-skill', risk: 'low',
    status: 'proposed', outcomeStatus: 'unmeasured', rationale: 'Candidate passed held-out checks.',
    createdAt: null, updatedAt: null, changeJson: '{}', experimentSummary: null, source: 'org-reviewer-evaluated',
    preReviewEvaluation: { evaluationId: 'double-submit-evaluation', originalHash, finalCandidateHash: finalHash, status: 'qualified' },
  };
  const revisionRequested = { ...proposal, status: 'revision-requested' };
  const settings = { tokenLimit: 100_000, candidateCount: 2, lookbackDays: 7 };
  const firstRevision = deferred();
  const revisionRequests = [];
  let proposals = [proposal];
  const viteEnv = {
    VITE_RHYTHM_GATEWAY_MODE: 'live',
    VITE_RHYTHM_API_BASE: apiBase,
    VITE_RHYTHM_EXPECTED_API_BASE: apiBase,
    VITE_RHYTHM_ENGINE_BASE: engineBase,
    VITE_RHYTHM_EXPECTED_ENGINE_BASE: engineBase,
    VITE_RHYTHM_PRODUCTION_API_BASE: productionApiBase,
    VITE_RHYTHM_LIVE_TOKEN: 'revision-double-submit-fixture',
  };
  const previousEnv = Object.fromEntries(Object.keys(viteEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, viteEnv);
  let vite;
  let browser;
  let context;

  try {
    vite = await createServer({
      root: webRoot,
      logLevel: 'error',
      server: { host: '127.0.0.1', port: 0, strictPort: true },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    assert.ok(address && typeof address === 'object', 'Vite must listen on an OS-selected loopback port');
    const origin = `http://127.0.0.1:${address.port}`;
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();

    await page.route(`${engineBase}/**`, route => fulfill(route, { healthy: true }));
    await page.route(`${productionApiBase}/**`, route => fulfill(route, []));
    await page.route(`${apiBase}/**`, async route => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (url.pathname === '/health' || url.pathname === '/global/health') return fulfill(route, { healthy: true });
      if (url.pathname === '/auth/me') return fulfill(route, { user: { id: 1, name: 'Revision fixture', email: 'revision@example.invalid', role: 'admin' } });
      if (url.pathname === '/agent-org-proposals/evaluations/settings') return fulfill(route, settings);
      if (url.pathname === '/agent-org-proposals/evaluations') return fulfill(route, { jobs: [] });
      if (url.pathname === `/agent-org-proposals/${proposalId}/revise` && method === 'POST') {
        revisionRequests.push(route.request().postDataJSON());
        if (revisionRequests.length === 1) {
          await firstRevision.promise;
          proposals = [revisionRequested];
          return fulfill(route, { proposal: revisionRequested });
        }
        return fulfill(route, { error: 'Proposal cannot be changed in its current state' }, 409);
      }
      if (url.pathname === '/agent-org-proposals' && method === 'GET') return fulfill(route, proposals);
      if (url.pathname === '/notifications' || url.pathname === '/agent-approvals') return fulfill(route, []);
      return fulfill(route, []);
    });

    await page.goto(`${origin}/#/tools/review`);
    const revise = page.getByTestId(`proposal-revise-${proposalId}`);
    await revise.waitFor({ state: 'visible' });
    await revise.click();
    const dialog = page.getByTestId('proposal-revise-dialog');
    await dialog.getByLabel('Revision note').fill('Re-test the missing evidence boundary.');
    const submit = page.getByTestId('proposal-revise-confirm');
    await submit.click();
    assert.equal(await observeFor(() => revisionRequests.length === 1), true, 'first revision request must reach the HTTP boundary');
    await page.waitForTimeout(50);
    const disabledWhilePending = await submit.isDisabled();

    await dialog.locator('form').evaluate(form => form.requestSubmit());
    await observeFor(() => revisionRequests.length > 1);
    const requestsBeforeFirstReply = revisionRequests.length;
    firstRevision.resolve();
    await page.waitForFunction(() => document.querySelector('[data-testid="review-filter"]')?.value === 'revision-requested');
    await page.getByTestId(`proposal-${proposalId}-details`).waitFor({ state: 'visible' });
    const actionErrorCount = await page.getByTestId('review-action-error').count();

    assert.equal(disabledWhilePending, true, 'revision submit must disable while its HTTP request is pending');
    assert.equal(requestsBeforeFirstReply, 1, 'a duplicate native form submission must not emit another revision POST');
    assert.equal(actionErrorCount, 0, 'the successful revision state must not retain a duplicate-request error');
  } finally {
    firstRevision.resolve();
    await context?.close();
    await browser?.close();
    await vite?.close();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('E6: direct qualification rejects every alternate selector form', () => {
  // Regression caught: a selector alias, shard, test list, or positional path could silently narrow tier evidence.
  for (const selector of [
    ['--grep', 'a^'], ['--grep=a^'], ['-g', 'a^'],
    ['--grep-invert', '.*'], ['--grep-invert=.*'], ['-G', '.*'],
    ['--shard', '1/2'], ['--shard=1/2'],
    ['--last-failed'], ['--last-failed-file', '/private/tmp/last-run.json'],
    ['--only-changed'], ['--only-changed=HEAD'],
    ['--test-list', '/private/tmp/qualification-list.txt'],
    ['--test-list-invert', '/private/tmp/qualification-list.txt'],
    ['--pass-with-no-tests'], ['packaged-ai-tools.spec.ts'], ['--', 'packaged-ai-tools.spec.ts'],
  ]) {
    const result = run(process.execPath, [
      playwright, 'test', '-c', 'tests/packaged/packaged-playwright.config.ts',
      '--project=paid-model', '--list', ...selector,
    ], { RHYTHM_FEATURE_MODEL: '1' });
    const output = `${result.stdout}\n${result.stderr}`;

    assert.notEqual(result.status, 0, `${selector.join(' ')}:\n${output}`);
    assert.match(output, /PACKAGED_QUALIFICATION_ARGUMENT_REFUSED/, selector.join(' '));
  }
});

test('E6: the AI qualification runner rejects selectors before provenance work', () => {
  // Regression caught: the AI runner forwarded a filter into Playwright after creating qualification prerequisites.
  const result = run(process.execPath, [
    runner, '--project=paid-model', '--list', '--grep', 'a^', '--pass-with-no-tests',
  ], { RHYTHM_FEATURE_MODEL: '1' });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.notEqual(result.status, 0, output);
  assert.match(output, /PACKAGED_QUALIFICATION_ARGUMENT_REFUSED/);
});

test('E6: qualifying runners refuse discovery-only lists before qualification work', () => {
  // Regression caught: --list could exit green and emit qualification evidence without launching a packaged test.
  for (const { name, args, env } of [
    {
      name: 'AI runner',
      args: [runner, '--project=paid-model', '--list'],
      env: { RHYTHM_FEATURE_MODEL: '1', RHYTHM_PACKAGED_NON_QUALIFYING: '0' },
    },
    {
      name: 'tier runner',
      args: [tierRunner, '--tier=paid-model', '--list'],
      env: { RHYTHM_FEATURE_MODEL: '1', RHYTHM_PACKAGED_NON_QUALIFYING: '0' },
    },
  ]) {
    const result = run(process.execPath, args, env);
    const output = `${result.stdout}\n${result.stderr}`;

    assert.notEqual(result.status, 0, `${name}:\n${output}`);
    assert.match(output, /PACKAGED_QUALIFICATION_LIST_REFUSED/);
    assert.match(output, /--list is discovery-only and cannot qualify/);
    assert.doesNotMatch(output, /AI behavior qualification:/, `${name}:\n${output}`);
  }
});

test('E6: direct diagnostic config always announces that its selectors are non-qualifying', () => {
  // Regression caught: a caller-provided announcement flag hid diagnostic zero-test runs from qualification evidence.
  const result = run(process.execPath, [
    playwright, 'test', '-c', 'tests/packaged/packaged-playwright.config.ts',
    '--project=paid-model', '--grep', 'a^', '--pass-with-no-tests',
  ], {
    RHYTHM_FEATURE_MODEL: '1',
    RHYTHM_PACKAGED_NON_QUALIFYING: '1',
    RHYTHM_PACKAGED_DIAGNOSTIC_ANNOUNCED: '1',
  });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 0, output);
  assert.match(output, /NOT A QUALIFICATION RUN/);
  const report = readEmbeddedHtmlReport(fileURLToPath(
    new URL('../../playwright-report/diagnostic/packaged/index.html', import.meta.url),
  ));
  assert.equal(report.metadata.rhythmRunClassification, 'diagnostic');
  assert.equal(report.metadata.rhythmNonQualifying, 'true');
  assert.equal(report.options.title, 'NOT A QUALIFICATION RUN');
});

test('E6: diagnostic reports are isolated and persist their non-qualification marker', () => {
  // Regression caught: a filtered diagnostic run overwrote a canonical report with no durable non-qualification marker.
  const result = run(process.execPath, [
    playwright, 'test', '-c', 'tests/packaged/packaged-ai-playwright.config.ts',
    '--project=no-model', '--list',
  ], { RHYTHM_PACKAGED_NON_QUALIFYING: '1' });
  const output = `${result.stdout}\n${result.stderr}`;

  assert.equal(result.status, 0, output);
  const receipt = JSON.parse(readFileSync(fileURLToPath(
    new URL('../../test-results/diagnostic/ai-behavior.json', import.meta.url),
  ), 'utf8'));
  assert.match(receipt.config.projects.find(candidate => candidate.name === 'no-model').outputDir.replaceAll('\\', '/'), /\/test-results\/diagnostic\/packaged$/);
  assert.equal(receipt.config.metadata.rhythmRunClassification, 'diagnostic');
  assert.equal(receipt.config.metadata.rhythmNonQualifying, 'true');
  assert.match(receipt.config.metadata.rhythmReportRoot, /diagnostic/);
  const report = readEmbeddedHtmlReport(fileURLToPath(
    new URL('../../playwright-report/diagnostic/ai-behavior/index.html', import.meta.url),
  ));
  assert.equal(report.metadata.rhythmRunClassification, 'diagnostic');
  assert.equal(report.metadata.rhythmNonQualifying, 'true');
  assert.equal(report.options.title, 'NOT A QUALIFICATION RUN');
});

test('E6: web unit CI command includes the qualification-command regression suite', () => {
  // Regression caught: command-guard regressions lived under tests/packaged and never ran in web_unit_ci.
  const scripts = JSON.parse(readFileSync(packageJson, 'utf8')).scripts;

  assert.match(scripts['test:unit'], /test:qualification-command/);
  assert.match(scripts['test:qualification-command'], /tests\/packaged\/packaged-qualification-command\.test\.mjs/);
  assert.match(scripts['test:qualification-command'], /--test-name-pattern/);
});
