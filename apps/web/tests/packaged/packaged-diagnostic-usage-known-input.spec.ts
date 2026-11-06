// Approved fixed input, real packaged API and renderer; never a real provider/loan.
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, GATEWAY, localRows } from './feature-test';
import { openSessionInspector } from './helpers/w2-sessions-fixture';
import { w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const marker = 'openai-used-75-v1';
const title = '[AI GAP:openai-multi-account] usage-known-input: fixed raw75 used reaches the packaged API and renders25 remaining without a model loan @tier:no-model';
if (!manifestPath || process.env.RHYTHM_QUALIFICATION_USAGE_INPUT !== marker) {
  unverified(title, () => { throw new Error('UNVERIFIED: dedicated fresh no-loan synthetic sandbox with the approved fixed startup usage input is required'); });
} else test(title, async ({ page, sessions }) => {
  // Regression caught: provider used_percent treated as remaining, a fixture marker
  // lost between wrapper/main/API, or a routed renderer masking a broken real API.
  test.setTimeout(120_000);
  expect(process.env.RHYTHM_FEATURE_MODEL).toBeUndefined();
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  expect([new URL(API).port, new URL(ENGINE).port, new URL(GATEWAY).port]).toEqual(['4098','4097','4099']);
  const { manifest, api } = w2Fixture(manifestPath!);
  expect(manifest.sandboxPorts).toEqual({ api:4098, engine:4097, gateway:4099, relay:4100 });
  expect(manifest.syntheticActor.modelLoan).toBeUndefined();
  await w2AssertOwner(api, manifest);
  try {
    await sessions.open();
    const row = await sessions.create(' fixed usage input');
    await openSessionInspector(page, row.id, 'context');
    const panel = page.getByTestId('usage-budget-panel'); await expect(panel).toBeVisible();
    const refreshed = page.waitForResponse(response => {
      const url = new URL(response.url()); return response.request().method() === 'GET'
        && url.origin === API && url.pathname === '/agents/usage-budget' && url.searchParams.get('force') === 'true';
    });
    const clickedAt = Date.now();
    await panel.getByRole('button', { name:'Refresh usage budget' }).click();
    const response = await refreshed; expect(response.status()).toBe(200);
    const body = await response.json();
    expect(body.providers).toEqual([{ provider:'openai',label:'OpenAI — [smoke] known usage input',kind:'window',
      items:[{label:'5h limit',remainingFraction:0.25,resetAt:'2033-05-18T03:33:20.000Z'}] }]);
    expect(Date.parse(body.fetchedAt)).toBeGreaterThanOrEqual(clickedAt-5000);
    const provider = panel.locator('section.usage-provider').filter({ has:page.getByRole('heading',{name:'OpenAI — [smoke] known usage input',exact:true}) });
    await expect(provider).toHaveCount(1);await expect(provider).not.toHaveClass(/usage-provider-unavailable/);
    const item = provider.locator('.usage-budget-item'); await expect(item).toHaveCount(1);
    await expect(item.locator('strong')).toHaveText('5h limit');await expect(item.locator('div > span')).toHaveText('25%');
    await expect(provider).not.toContainText('75%');
    const gauge=item.locator('progress');await expect(gauge).toHaveAttribute('aria-label','5h limit remaining');await expect(gauge).toHaveJSProperty('value',25);
    await expect(item.locator('small')).toHaveText(/^resets \d+[mhd]$/);
    // No prompt/assistant row is synthesized to make a usage display succeed.
    expect(localRows('SELECT id FROM agent_session_messages WHERE session_id=?',row.id)).toEqual([]);
    // The startup marker names the source-pinned fixed75 provider input; the public
    // API exposes only its parsed0.25. This is not a captured real-provider window.
    await test.info().attach('known-usage-api-renderer-join.json',{contentType:'application/json',body:Buffer.from(JSON.stringify({
      inputContract:marker,rawUsedPercent:75,inputSource:'code-owned fixed local response; not external provider traffic',
      sourceRevision:manifest.sourceRevision,remainingFraction:body.providers[0].items[0].remainingFraction,renderedPercent:25,noModelLoan:true,
    }))});
  } finally { await page.goto('rhythm://app/index.html#/tasks'); }
});
