import { ENGINE_PORT } from './packaged-app';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ENGINE, OwnedRecords, waitForApiEngineReadiness, expectOwnedEngineRestart, type Row } from './feature-test';
import { descendsFrom, listeningPid } from './packaged-app';
import { ScriptedProviderTransport } from './helpers/w2-providers-transport';
import { W2Dir, w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const loadTitle = '[AI GAP:engine-background-performance-and-status-truth] while a held turn runs in a 20k-untracked-file repo under HOME and cwd churn, the packaged engine and API health stay responsive and /file/status reports the whole tree within budget @tier:no-model';
const statusTitle = '[AI GAP:engine-background-performance-and-status-truth] Agent Settings runtime status follows a real owned-engine stop (Failed, no PID) and the Restart engine recovery (Healthy, new PID and boot ID) @tier:no-model';
const mobileTitle = '[AI GAP:engine-background-performance-and-status-truth] mobile runtime status indicators @tier:no-model';

const UNTRACKED = 20_000;
// Budgets, per sample, measured from this worker over loopback while the engine is mid-turn on the large tree.
// Health endpoints are trivial handlers: anything near 2 s means the event loop is blocked by background I/O
// (snapshot `git add`, watcher churn, git gc), which is the regression this row exists for. /file/status runs
// `git diff` + `git ls-files --others` and reads every small text file (capped at 64 MiB), so it gets 20 s.
const HEALTH_BUDGET_MS = 2_000;
const FILE_STATUS_BUDGET_MS = 20_000;

unverified(mobileTitle, () => {
  throw new Error('UNVERIFIED: the mobile runtime status indicators render only on a physical/simulated phone; '
    + 'the packaged desktop window cannot observe them');
});

async function timed(url: string, budget: number) {
  const started = performance.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(budget + 10_000) });
  const body = await response.json() as unknown;
  return { url, status: response.status, ms: Math.round(performance.now() - started), body };
}

async function engineState(sdkSessionId: string, cwd: string) {
  const response = await fetch(`${ENGINE}/session/status?directory=${encodeURIComponent(cwd)}`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(200);
  return (await response.json() as Record<string, { type?: string } | undefined>)[sdkSessionId]?.type ?? 'idle';
}

function propertyValue(page: Page, term: string) {
  return page.locator('.agent-settings-property-list > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

if (!manifestPath) {
  for (const title of [loadTitle, statusTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: engine load and stop/recovery may only run against an explicit disposable qualification fixture'); });
} else {
  test(loadTitle, async ({ page }) => {
    // Bug caught: background engine I/O on a large untracked tree (turn snapshot, file watcher churn in the
    // cwd and HOME config, git gc) blocking the engine or API event loop so health stalls during a turn, or
    // /file/status timing out / truncating the tree on the current packaged fork.
    test.setTimeout(600_000);
    expect(process.env.RHYTHM_FEATURE_MODEL, 'the scripted load case must not opt into a real model').not.toBe('1');
    const { manifest, api, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 8);
    const sessions = new OwnedRecords(page, 'sessions', 'w3-engine-load');
    const repo = new W2Dir(root, `w3-engine-load-${nonce}`);
    // HOME of the packaged runtime is <fixture>/home (packagedLaunchEnvironment); churn a config dir inside it.
    const homeConfig = path.join(root, 'home', '.config');
    mkdirSync(homeConfig, { recursive: true, mode: 0o700 });
    const churnHome = new W2Dir(homeConfig, `w3-churn-${nonce}`);
    let transport: ScriptedProviderTransport | undefined;
    let churning: NodeJS.Timeout | undefined;
    const errors: unknown[] = [];
    try {
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', repo.path, '-c', 'user.name=Rhythm Smoke',
        '-c', 'user.email=smoke@qualification.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(path.join(repo.path, 'README.md'), `w3 engine load ${nonce}\n`);
      git('add', 'README.md');
      git('commit', '-q', '-m', 'w3 engine load baseline');
      for (let dir = 0; dir < UNTRACKED / 100; dir += 1) {
        const directory = path.join(repo.path, 'bulk', `d${String(dir).padStart(3, '0')}`);
        mkdirSync(directory, { recursive: true });
        for (let file = 0; file < 100; file += 1) writeFileSync(path.join(directory, `f${String(file).padStart(2, '0')}.txt`), `${nonce} ${dir} ${file}\n`);
      }
      mkdirSync(path.join(repo.path, 'churn'));
      expect(git('ls-files', '--others', '--exclude-standard').trim().split('\n')).toHaveLength(UNTRACKED);

      await sessions.open();
      transport = new ScriptedProviderTransport(sessions.api!);
      await transport.start(sessions.prefix);
      const row = await transport.session(`${sessions.prefix} load`, repo.path) as Row;
      sessions.remember(row);
      const sdkSessionId = String(row.sdkSessionId);
      expect(sdkSessionId).toMatch(/^ses_/);
      await page.reload();
      await page.getByTestId(`session-${row.id}`).click();

      // Churn starts before the turn so the snapshot and watcher see a moving tree, and runs through measurement.
      let tick = 0;
      churning = setInterval(() => {
        tick += 1;
        try {
          writeFileSync(path.join(repo.path, 'churn', `c${tick % 10}.txt`), `${nonce} ${tick}\n`);
          writeFileSync(path.join(churnHome.path, `settings-${tick % 10}.json`), JSON.stringify({ nonce, tick }));
        } catch { /* cleanup races the last tick */ }
      }, 50);

      const prompt = `${sessions.prefix} LOAD`;
      const reply = `LOAD ${transport.nonce} done`;
      const turn = transport.turn(prompt, { first: `LOAD ${transport.nonce} `, rest: 'done' });
      await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
      await page.getByTestId('composer-input').fill(prompt);
      await page.getByTestId('composer-send').click();
      await Promise.race([turn.started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
        `the held turn never reached the loopback (${transport!.diagnostics()})`)), 120_000))]);
      expect(await engineState(sdkSessionId, repo.path), 'measurements must run while the engine is mid-turn').toBe('busy');

      const samples: Array<{ url: string; status: number; ms: number }> = [];
      const fileStatus = `${ENGINE}/file/status?directory=${encodeURIComponent(repo.path)}`;
      for (let round = 0; round < 3; round += 1) {
        const [status, ...health] = await Promise.all([
          timed(fileStatus, FILE_STATUS_BUDGET_MS),
          timed(`${ENGINE}/global/health`, HEALTH_BUDGET_MS),
          timed(`${API}/health`, HEALTH_BUDGET_MS),
          timed(`${API}/opencode/health`, HEALTH_BUDGET_MS),
        ]);
        samples.push(...[status, ...health].map(({ url, status: code, ms }) => ({ url, status: code, ms })));
        expect(status.status, 'engine /file/status').toBe(200);
        const entries = status.body as Array<{ path: string; status: string; added: number }>;
        expect(entries.filter(entry => entry.path.startsWith('bulk/') && entry.status === 'added'), 'every untracked file is reported').toHaveLength(UNTRACKED);
        expect(entries).toEqual(expect.arrayContaining([{ path: 'bulk/d000/f00.txt', status: 'added', added: 2, removed: 0 }]));
        expect(status.ms, `/file/status took ${status.ms}ms on ${UNTRACKED} untracked files`).toBeLessThan(FILE_STATUS_BUDGET_MS);
        for (const sample of health) {
          expect(sample.status, sample.url).toBe(200);
          expect(sample.ms, `${sample.url} took ${sample.ms}ms mid-turn`).toBeLessThan(HEALTH_BUDGET_MS);
        }
        expect(health[0].body).toMatchObject({ healthy: true });
        expect(health[2].body, 'API engine status stays honest (ready) while the engine is merely busy').toMatchObject({ status: 'ready', bridgeLive: true });
        expect(await engineState(sdkSessionId, repo.path), 'still mid-turn').toBe('busy');
      }
      await test.info().attach('engine-load-latency', { body: JSON.stringify(samples, null, 2), contentType: 'application/json' });

      turn.release();
      await expect(page.getByTestId('transcript').getByText(reply, { exact: true })).toBeVisible({ timeout: 90_000 });
      await expect.poll(() => engineState(sdkSessionId, repo.path), { timeout: 60_000 }).toBe('idle');
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } catch (error) { errors.push(error); } finally {
      if (churning) clearInterval(churning);
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) try { await transport.cleanup(); } catch (error) { errors.push(error); }
      try { churnHome.remove(); } catch (error) { errors.push(error); }
      try { repo.remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'engine load qualification failed');
  });

  test(statusTitle, async ({ page, packaged }) => {
    // Bug caught: Agent Settings (or the API runtime/health it reads) keeps reporting a dead engine as healthy,
    // with its old PID, or claims a restart succeeded without a new engine process/boot ID behind it.
    test.setTimeout(360_000);
    const { manifest, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await waitForApiEngineReadiness(API, { timeoutMs: 60_000, requireBridge: true });
    const before = await api.json<{ engine: { pid: number; bootId: string; status: string } }>('/opencode/runtime');
    expect(before.engine).toMatchObject({ status: 'ready', pid: expect.any(Number), bootId: expect.any(String) });
    const enginePid = listeningPid(ENGINE_PORT);
    expect(enginePid, 'exactly one owned engine listener').toMatch(/^\d+$/);
    expect(String(before.engine.pid), 'the API reports the real listening engine').toBe(enginePid);

    const runtime = 'rhythm://app/index.html#/tools/agent-settings?settingsSection=runtime';
    const engineStatus = page.getByTestId('runtime-status-engine');
    await page.goto(runtime);
    await page.reload();
    await expect(engineStatus).toContainText('Healthy', { timeout: 30_000 });
    await expect(page.getByTestId('runtime-status-api')).toContainText('Healthy');
    await expect(propertyValue(page, 'Engine PID')).toHaveText(enginePid);
    await expect(propertyValue(page, 'Boot ID')).toHaveText(before.engine.bootId);

    // A real stop of the owned engine process only (never a foreign listener).
    expect(packaged.child.pid, 'the packaged app process').toEqual(expect.any(Number));
    expect(descendsFrom(enginePid, packaged.child.pid!), 'refuse to stop an engine this packaged app does not own').toBe(true);
    expectOwnedEngineRestart();
    process.kill(Number(enginePid), 'SIGTERM');
    await expect.poll(() => listeningPid(ENGINE_PORT), { timeout: 15_000, message: 'the stopped engine must release its fixture port' }).toBe('');

    // Honest status: the API's runtime view and the Settings inspector both report the engine gone.
    await expect.poll(async () => (await api.json<{ engine: { status: string; pid: number | null } }>('/opencode/runtime')).engine,
      { timeout: 20_000 }).toMatchObject({ status: 'unavailable', pid: null });
    const health = await api.json<{ status: string; message: string }>('/opencode/health');
    await test.info().attach('api-health-after-stop', { body: JSON.stringify(health), contentType: 'application/json' });
    expect(health.status, 'API health must not report a stopped engine as ready').not.toBe('ready');
    await page.reload();
    await expect(engineStatus).toContainText('Failed', { timeout: 30_000 });
    await expect(propertyValue(page, 'Engine PID')).toHaveText('Unavailable');
    await page.getByTestId('agent-settings-check-engine').click();
    await expect(engineStatus).toContainText('Failed');
    await expect(engineStatus.getByRole('alert')).toHaveText('OpenCode engine is unavailable. Re-check the service or review the desktop runtime.');
    await expect(page.getByTestId('runtime-status-api'), 'the API itself stays up').toContainText('Healthy');

    // Recovery through the user's own control. The route may answer 503 when the cold start outlasts its 30 s
    // budget; then the UI must say so (never "restarted") and the engine must still come back.
    await page.getByTestId('runtime-control-actions').getByRole('button', { name: 'Restart engine', exact: true }).click();
    const dialog = page.getByTestId('agent-settings-engine-restart-dialog');
    await expect(dialog).toBeVisible();
    // The route itself answers within its 30 s restart budget; allow headroom over responseFor's 20 s.
    const restarting = page.waitForResponse(response => response.request().method() === 'POST'
      && new URL(response.url()).pathname === '/system/restart-engine', { timeout: 60_000 });
    await dialog.getByRole('button', { name: 'Restart engine', exact: true }).click();
    const restarted = await restarting;
    const restartBody = await restarted.json().catch(() => null) as { status?: string; bootId?: string } | null;
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    const after = await api.json<{ engine: { pid: number; bootId: string; status: string } }>('/opencode/runtime');
    const newPid = listeningPid(ENGINE_PORT);
    expect(newPid).toMatch(/^\d+$/);
    expect(newPid, 'a new engine process must be serving').not.toBe(enginePid);
    expect(descendsFrom(newPid, packaged.child.pid!), 'the recovered engine is owned by this packaged app').toBe(true);
    expect(after.engine).toMatchObject({ status: 'ready', pid: Number(newPid) });
    expect(after.engine.bootId).not.toBe(before.engine.bootId);
    if (restarted.status() === 200) {
      expect(restartBody).toMatchObject({ status: 'ready', bootId: after.engine.bootId });
      await expect(page.getByText(`OpenCode engine restarted with boot ID ${after.engine.bootId}.`, { exact: true })).toBeVisible();
    } else {
      await test.info().attach('restart-engine-response', { body: JSON.stringify({ status: restarted.status(), body: restartBody }), contentType: 'application/json' });
      await expect(page.getByText(/OpenCode engine restarted with boot ID/), 'a failed restart response must not be announced as success').toHaveCount(0);
    }

    await page.reload();
    await expect(engineStatus).toContainText('Healthy', { timeout: 30_000 });
    await expect(propertyValue(page, 'Engine PID')).toHaveText(newPid);
    await expect(propertyValue(page, 'Boot ID')).toHaveText(after.engine.bootId);
    await expect(propertyValue(page, 'Event bridge')).toHaveText('Live');
    const engineHealth = await fetch(`${ENGINE}/global/health`, { signal: AbortSignal.timeout(20_000) });
    expect(engineHealth.status).toBe(200);
  });
}
