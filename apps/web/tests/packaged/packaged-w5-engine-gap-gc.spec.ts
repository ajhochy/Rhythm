// Wave-5 engine status truth: a turn that goes quiet mid-stream for a long gap while real `git gc` runs against
// both the session repository and the engine's own snapshot git dir. The rendered working indicator must keep
// following observed liveness (Working while the provider stream is open but silent, not Idle/Offline/Stuck), the
// API and engine must stay responsive while gc repacks, and the turn must finish cleanly through the turn-end
// snapshot with both repositories intact.
// ponytail: one held turn covers both clauses; the gap and the gc overlap on purpose (that is the field shape).
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, OwnedRecords, type Row } from './feature-test';
import { ScriptedProviderTransport } from './helpers/w2-providers-transport';
import { W2Dir, w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';

const run = promisify(execFile);
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:engine-background-performance-and-status-truth] a held turn whose provider stream stays silent for 60 s while git gc repacks the session repo and the engine snapshot keeps the rendered Working indicator, responsive health, and a clean turn-end snapshot @tier:no-model';

const FILES = 5_000;
const GAP_MS = 60_000;
const SAMPLE_MS = 5_000;
const HEALTH_BUDGET_MS = 2_000;

async function timed(url: string) {
  const started = performance.now();
  const response = await fetch(url, { signal: AbortSignal.timeout(HEALTH_BUDGET_MS + 10_000) });
  await response.arrayBuffer();
  return { url, status: response.status, ms: Math.round(performance.now() - started) };
}

async function engineState(sdkSessionId: string, cwd: string) {
  const response = await fetch(`${ENGINE}/session/status?directory=${encodeURIComponent(cwd)}`, { signal: AbortSignal.timeout(10_000) });
  expect(response.status).toBe(200);
  return (await response.json() as Record<string, { type?: string } | undefined>)[sdkSessionId]?.type ?? 'idle';
}

/** `git gc --prune=now` (a forced repack, not --auto) for one repository; exit code and duration recorded. */
async function gc(gitArgs: string[]) {
  const started = performance.now();
  await run('/usr/bin/git', [...gitArgs, '-c', 'gc.autoDetach=false', 'gc', '--prune=now', '--quiet'], { timeout: 120_000 });
  return Math.round(performance.now() - started);
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: engine gap/gc contention may only run against an explicit disposable qualification fixture'); });
} else {
  test(title, async ({ page }) => {
    // Bug caught: (1) the session header/rail flipping a live-but-quiet turn to Idle, Offline or Stuck during a long
    // provider stream gap (indicator driven by event cadence instead of observed liveness), or staying Working after
    // the turn ends; (2) a concurrent `git gc` on the session repo or the engine snapshot git dir blocking the engine
    // or API event loop (health > 2 s), failing the turn-end snapshot (turn never completes / engine stays busy), or
    // corrupting either object store (git fsck fails).
    test.setTimeout(600_000);
    expect(process.env.RHYTHM_FEATURE_MODEL, 'the scripted gap case must not opt into a real model').not.toBe('1');
    const { manifest, api, root } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 8);
    const sessions = new OwnedRecords(page, 'sessions', 'w5-engine-gap');
    const repo = new W2Dir(root, `w5-engine-gap-${nonce}`);
    let transport: ScriptedProviderTransport | undefined;
    const errors: unknown[] = [];
    try {
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', repo.path, '-c', 'user.name=Rhythm Smoke',
        '-c', 'user.email=smoke@qualification.invalid', '-c', 'commit.gpgsign=false', '-c', 'gc.auto=0', ...args], { encoding: 'utf8' });
      git('init', '-q');
      for (let dir = 0; dir < FILES / 100; dir += 1) {
        const directory = path.join(repo.path, 'tree', `d${String(dir).padStart(3, '0')}`);
        mkdirSync(directory, { recursive: true });
        for (let file = 0; file < 100; file += 1) writeFileSync(path.join(directory, `f${String(file).padStart(2, '0')}.txt`), `${nonce} ${dir} ${file}\n`);
      }
      git('add', '-A');
      git('commit', '-q', '-m', 'w5 engine gap baseline');
      const rootCommit = git('rev-list', '--max-parents=0', 'HEAD').trim();
      expect(Number(/^count: (\d+)$/m.exec(git('count-objects', '-v'))?.[1]), 'gc must have loose objects to repack').toBeGreaterThan(FILES);

      await sessions.open();
      transport = new ScriptedProviderTransport(sessions.api!);
      await transport.start(sessions.prefix);
      const row = await transport.session(`${sessions.prefix} gap`, repo.path) as Row;
      sessions.remember(row);
      const sdkSessionId = String(row.sdkSessionId);
      expect(sdkSessionId).toMatch(/^ses_/);
      await page.reload();
      const rail = page.getByTestId(`session-${row.id}`);
      await rail.click();
      const header = page.locator('.identity-line .status-label');
      const connection = page.getByTestId('connection-status');

      const prompt = `${sessions.prefix} GAP`;
      const reply = `GAP ${transport.nonce} done`;
      const turn = transport.turn(prompt, { first: `GAP ${transport.nonce} `, rest: 'done' });
      await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
      await page.getByTestId('composer-input').fill(prompt);
      await page.getByTestId('composer-send').click();
      await Promise.race([turn.started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
        `the held turn never reached the loopback (${transport!.diagnostics()})`)), 120_000))]);
      // From here the provider stream is open and silent: no deltas reach the engine until release().
      expect(await engineState(sdkSessionId, repo.path), 'the gap must be measured mid-turn').toBe('busy');
      await expect(header, 'the header shows the running turn').toHaveText('Working', { timeout: 15_000 });
      await expect(rail, 'the rail row shows the running turn').toContainText('Working', { timeout: 15_000 });

      // The engine snapshot git dir for this worktree: <XDG_DATA_HOME>/opencode/snapshot/<root commit>/<worktree hash>.
      const snapshotProject = path.join(root, 'xdg-data', 'opencode', 'snapshot', rootCommit);
      await expect.poll(() => existsSync(snapshotProject) ? readdirSync(snapshotProject).length : 0,
        { timeout: 30_000, message: `the turn-start snapshot must exist under ${snapshotProject}` }).toBeGreaterThan(0);
      const snapshotDirs = readdirSync(snapshotProject).map(name => path.join(snapshotProject, name))
        .filter(dir => existsSync(path.join(dir, 'objects')));
      expect(snapshotDirs, 'exactly one snapshot git dir for this worktree').toHaveLength(1);
      const snapshotGit = ['--git-dir', snapshotDirs[0]];

      // Contention: back-to-back forced gc on both repositories for the whole silent gap.
      const gcRuns: Array<{ repo: string; ms: number }> = [];
      let gapOver = false;
      const loop = async (label: string, args: string[]) => {
        while (!gapOver) {
          gcRuns.push({ repo: label, ms: await gc(args) });
          await new Promise(resolve => setTimeout(resolve, 200));
        }
      };
      const contention = Promise.all([loop('session', ['-C', repo.path]), loop('snapshot', snapshotGit)]);
      const samples: Array<{ at: number; header: string; rail: string; connection: string; health: Array<{ url: string; status: number; ms: number }> }> = [];
      const gapStarted = Date.now();
      try {
        while (Date.now() - gapStarted < GAP_MS) {
          const health = await Promise.all([timed(`${ENGINE}/global/health`), timed(`${API}/health`), timed(`${API}/opencode/health`)]);
          const sample = { at: Date.now() - gapStarted, header: (await header.textContent())?.trim() ?? '',
            rail: (await rail.textContent()) ?? '', connection: (await connection.textContent())?.trim() ?? '', health };
          samples.push(sample);
          expect(sample.header, `header at +${sample.at}ms of the silent gap`).toBe('Working');
          expect(sample.rail, `rail row at +${sample.at}ms`).toContain('Working');
          expect(sample.connection, `connection at +${sample.at}ms`).not.toMatch(/offline|unavailable|reconnect/i);
          for (const probe of health) {
            expect(probe.status, probe.url).toBe(200);
            expect(probe.ms, `${probe.url} took ${probe.ms}ms during gc`).toBeLessThan(HEALTH_BUDGET_MS);
          }
          expect(await engineState(sdkSessionId, repo.path), 'still mid-turn').toBe('busy');
          await page.waitForTimeout(SAMPLE_MS);
        }
      } finally {
        gapOver = true;
        await contention;
      }
      expect(gcRuns.filter(entry => entry.repo === 'session').length, 'gc ran on the session repo during the gap').toBeGreaterThan(0);
      expect(gcRuns.filter(entry => entry.repo === 'snapshot').length, 'gc ran on the engine snapshot during the gap').toBeGreaterThan(0);
      expect(Number(/^count: (\d+)$/m.exec(git('count-objects', '-v'))?.[1]), 'gc really repacked the session repo').toBeLessThan(FILES);

      // Release while one more forced gc runs on the snapshot: the turn-end snapshot contends with it directly.
      const finalGc = gc(snapshotGit);
      turn.release();
      await expect(page.getByTestId('transcript').getByText(reply, { exact: true })).toBeVisible({ timeout: 90_000 });
      gcRuns.push({ repo: 'snapshot-at-release', ms: await finalGc });
      await expect.poll(() => engineState(sdkSessionId, repo.path), { timeout: 60_000 }).toBe('idle');
      await expect(header, 'the indicator follows the finished turn').not.toHaveText('Working', { timeout: 30_000 });
      await expect(rail).not.toContainText('Working');
      await test.info().attach('engine-gap-gc', { body: JSON.stringify({ gcRuns, samples }, null, 2), contentType: 'application/json' });

      // Both object stores survive gc racing the engine's snapshot writes, and the engine still diffs the tree.
      await run('/usr/bin/git', ['-C', repo.path, 'fsck', '--no-progress', '--connectivity-only'], { timeout: 120_000 });
      await run('/usr/bin/git', [...snapshotGit, 'fsck', '--no-progress', '--connectivity-only'], { timeout: 120_000 });
      writeFileSync(path.join(repo.path, 'tree', 'd000', 'f00.txt'), `${nonce} changed after gc\n`);
      const status = await fetch(`${ENGINE}/file/status?directory=${encodeURIComponent(repo.path)}`, { signal: AbortSignal.timeout(30_000) });
      expect(status.status, 'engine /file/status after gc').toBe(200);
      expect(await status.json()).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'tree/d000/f00.txt', status: 'modified' })]));
      expect(transport.turnLog.filter(text => text.includes(prompt)), 'the turn ran once').toHaveLength(1);
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) try { await transport.cleanup(); } catch (error) { errors.push(error); }
      try { repo.remove(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'engine gap/gc qualification failed');
  });
}
