// Session retention under an operator env override (RHYTHM_SESSION_RETENTION), on the real packaged app relaunched
// with that variable in its process environment (packaged-app.ts spreads the worker env into the app, and
// agent-server.mjs buildEnvironment passes it to the API child). The value is 'off', whose sweep reads and writes
// nothing, so the override itself can never trim a row. The worker env is restored and the app relaunched clean.
import { test as unverified } from '@playwright/test';
import type { Page } from '@playwright/test';
import { API, assertResponse, expect, expectOwnedEngineRestart, localRows, responseFor, test, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { manifestPathOrNull, privateActor, withFixtureDb } from './helpers/w2-schedules-fixture';

type Retention = { mode: string; source: string; setting: string | null };
const title = '[AI GAP:session-retention-cleanup-settings] an RHYTHM_SESSION_RETENTION env override locks the Settings control: '
  + 'the API reports source env, every mode is disabled, clicks send no PUT, a stored setting cannot outrank the env, '
  + 'and unsetting it on relaunch unlocks the control @tier:no-model';
const SETTING_SQL = "SELECT content,updated_at FROM org_settings WHERE id='session_retention_mode'";

async function openRetention(page: Page) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
  const loaded = responseFor(page, 'GET', '/system/session-retention');
  await page.goto('rhythm://app/index.html#/settings?settingsSection=session-retention');
  const response = await loaded;
  await assertResponse(response, 'GET', '/system/session-retention', 200);
  return await response.json() as Retention;
}

async function relaunch(packaged: { restart(): Promise<Page> }) {
  const live = await packaged.restart();
  await waitForSignedIn(live);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  return live;
}

if (!manifestPathOrNull() || !process.env.RHYTHM_PACKAGED_APP) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable fixture and RHYTHM_PACKAGED_APP are required'); });
} else {
  test(title, async ({ packaged }) => {
    // Regression caught: the Settings page ignoring source=env and letting the user pick a mode (or opening the
    // destructive On confirmation) that the API then silently overrides; a click on a locked option still sending a
    // PUT; the env-locked page persisting a change across reload; a stored Settings value outranking the operator's
    // env override (resolveRetentionMode precedence); and the lock surviving after the variable is unset.
    test.setTimeout(480_000);
    expect(process.env.RHYTHM_SESSION_RETENTION, 'the window must not already carry a retention override').toBeUndefined();
    const { manifest, api } = await privateActor();
    const before = localRows(SETTING_SQL);
    const expectedSetting = before.length ? String(before[0].content) : null;
    let settingWritten = false;
    let overridden = false;
    const errors: string[] = [];
    expectOwnedEngineRestart(); // both relaunches are deliberate packaged.restart() calls
    try {
      process.env.RHYTHM_SESSION_RETENTION = 'off';
      overridden = true;
      let live = await relaunch(packaged);

      // The API resolves the env value over any stored setting and says so.
      expect(await api.json<Retention>('/system/session-retention')).toMatchObject({ mode: 'off', source: 'env', setting: expectedSetting });

      const puts: string[] = [];
      live.on('request', request => {
        if (request.method() === 'PUT' && new URL(request.url()).pathname === '/system/session-retention') puts.push(request.postData() ?? '');
      });
      for (const pass of ['first load', 'reload']) {
        if (pass === 'reload') {
          const reloaded = responseFor(live, 'GET', '/system/session-retention');
          await live.reload();
          await assertResponse(await reloaded, 'GET', '/system/session-retention', 200);
        } else {
          expect(await openRetention(live)).toMatchObject({ mode: 'off', source: 'env' });
        }
        const panel = live.getByTestId('session-retention-panel');
        await expect(live.getByTestId('session-retention-env'), pass).toContainText('RHYTHM_SESSION_RETENTION');
        await expect(live.getByTestId('session-retention-env'), pass).toContainText('(Off)');
        await expect(panel.locator('fieldset.session-retention-options'), pass).toHaveAttribute('disabled', '');
        for (const mode of ['off', 'dry-run', 'on']) await expect(panel.locator(`input[name="session-retention"][value="${mode}"]`), `${pass} ${mode}`).toBeDisabled();
        await expect(panel.locator('input[name="session-retention"]:checked'), pass).toHaveValue('off');
        // A user forcing a click on the locked options: no change, no confirmation, no request.
        for (const mode of ['on', 'dry-run']) await panel.locator(`input[name="session-retention"][value="${mode}"]`).click({ force: true });
        await live.waitForTimeout(1_000);
        await expect(panel.getByRole('alertdialog'), `${pass}: no destructive confirmation may open`).toHaveCount(0);
        await expect(panel.locator('input[name="session-retention"]:checked'), pass).toHaveValue('off');
        expect(puts, `${pass}: a locked control must send no PUT`).toEqual([]);
        expect(localRows(SETTING_SQL), `${pass}: the stored setting is untouched`).toEqual(before);
      }

      // Precedence at the API: a stored value (never 'on') cannot outrank the operator override.
      const stored = await api.fetch('/system/session-retention', { method: 'PUT', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'dry-run' }) });
      settingWritten = true;
      expect(stored.status).toBe(200);
      expect(await stored.json()).toMatchObject({ mode: 'off', source: 'env', setting: 'dry-run' });
      expect(await api.json<Retention>('/system/session-retention')).toMatchObject({ mode: 'off', source: 'env', setting: 'dry-run' });

      // Unset: restore the exact prior setting, relaunch without the variable, and the control is the user's again.
      withFixtureDb(manifest, db => {
        if (before.length) db.prepare("UPDATE org_settings SET content=?, updated_at=? WHERE id='session_retention_mode'")
          .run(before[0].content, before[0].updated_at);
        else db.prepare("DELETE FROM org_settings WHERE id='session_retention_mode'").run();
      });
      settingWritten = false;
      expect(localRows(SETTING_SQL)).toEqual(before);
      delete process.env.RHYTHM_SESSION_RETENTION;
      overridden = false;
      live = await relaunch(packaged);
      const state = await api.json<Retention>('/system/session-retention');
      expect(state.source, 'an unset variable must not keep the lock').not.toBe('env');
      expect(state).toMatchObject({ setting: expectedSetting });
      expect(await openRetention(live)).toMatchObject({ source: state.source });
      await expect(live.getByTestId('session-retention-env')).toHaveCount(0);
      const unlocked = live.getByTestId('session-retention-panel');
      await expect(unlocked.locator('fieldset.session-retention-options')).not.toHaveAttribute('disabled', /.*/);
      for (const mode of ['off', 'dry-run', 'on']) await expect(unlocked.locator(`input[name="session-retention"][value="${mode}"]`)).toBeEnabled();
    } finally {
      if (settingWritten) try {
        withFixtureDb(manifest, db => {
          if (before.length) db.prepare("UPDATE org_settings SET content=?, updated_at=? WHERE id='session_retention_mode'")
            .run(before[0].content, before[0].updated_at);
          else db.prepare("DELETE FROM org_settings WHERE id='session_retention_mode'").run();
        });
        expect(localRows(SETTING_SQL)).toEqual(before);
      } catch (error) { errors.push(`restore setting: ${String(error)}`); }
      if (overridden) {
        // Later specs in this worker must run against an app launched without the override.
        delete process.env.RHYTHM_SESSION_RETENTION;
        try { await relaunch(packaged); } catch (error) { errors.push(`relaunch: ${String(error)}`); }
      }
      expect(errors).toEqual([]);
    }
  });
}
