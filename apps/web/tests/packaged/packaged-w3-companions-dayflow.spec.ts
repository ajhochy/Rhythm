import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';

const dayflowView = (page: Page, call: string, arg?: unknown) =>
  page.evaluate(({ call, arg }) => (window as any).rhythmShell.dayflowView[call](arg), { call, arg });

/** Phase must hold at `attached` for a settle window: one rejected native bounds report flips it to `unavailable`. */
async function expectStillAttached(page: Page, message: string) {
  const host = page.getByTestId('dayflow-native-host');
  for (let i = 0; i < 8; i += 1) {
    await expect(host, message).toHaveAttribute('data-phase', 'attached');
    await page.waitForTimeout(250);
  }
}

async function hostInsideViewport(page: Page) {
  const rect = await page.getByTestId('dayflow-native-host').evaluate(node => {
    const box = node.getBoundingClientRect();
    return { top: box.top, left: box.left, bottom: box.bottom, right: box.right, height: box.height, viewportHeight: window.innerHeight, viewportWidth: window.innerWidth };
  });
  expect(rect.height, 'the Dayflow host must keep a visible viewport').toBeGreaterThan(0);
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.bottom, 'the Dayflow host must stay inside the window viewport').toBeLessThanOrEqual(rect.viewportHeight + 0.5);
  expect(rect.right).toBeLessThanOrEqual(rect.viewportWidth + 0.5);
  return rect;
}

test('[AI GAP:DAYFLOW-02] the native Dayflow view keeps accepted, clamped bounds across short, narrow and restored viewports, refuses degenerate rectangles, and re-attaches after a route return @tier:no-model', async ({ page }) => {
  // Bug: a short or narrow viewport makes main reject the host rectangle (native view torn down as unavailable), a
  // zero/non-finite rectangle is applied as native bounds, an off-screen rectangle is not clamped, a revoked document's
  // lease still moves the view, or returning to the route cannot attach a fresh view.
  companionFixture('Dayflow native viewport');
  await page.goto('rhythm://app/index.html#/tools/dayflow');
  const host = page.getByTestId('dayflow-native-host');
  await expect(host).toBeVisible();
  if ((await dayflowView(page, 'getStatus') as { state?: string }).state !== 'ready') {
    throw new Error(process.env.RHYTHM_QUALIFICATION_SANDBOX === '1'
      ? 'UNVERIFIED: coexisting qualification deliberately disables the production native Dayflow host before wrapper loading because fixture namespaces do not isolate its native Keychain, TCC or WebKit effects; viewport and route-return behavior remain untested under this boundary.'
      : 'UNVERIFIED: the native Dayflow module is unavailable in this candidate — requires a build whose signed Dayflow module loads (see packaged-ai-companions.spec.ts "advertised native workspace actually attaches").');
  }
  await expect(host).toHaveAttribute('data-phase', 'attached', { timeout: 60_000 });
  const tall = await hostInsideViewport(page);

  const cdp = await page.context().newCDPSession(page);
  try {
    // Short (445 CSS px, the #1605 acceptance height) and narrow viewports re-measure the host through its
    // ResizeObserver; every rectangle it reports must be accepted by main and the native wrapper.
    for (const [width, height] of [[1100, 445], [640, 445], [640, 900]]) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false });
      await expect.poll(() => page.evaluate(() => [window.innerWidth, window.innerHeight]), { message: 'the emulated viewport did not apply' }).toEqual([width, height]);
      await expectStillAttached(page, `the native view must keep accepted bounds at ${width}x${height}`);
      await hostInsideViewport(page);
    }
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined);
    await cdp.detach().catch(() => undefined);
  }
  await expectStillAttached(page, 'the restored viewport must keep the native view attached');
  expect((await hostInsideViewport(page)).height, 'the restored viewport must restore the tall host').toBeCloseTo(tall.height, 0);

  // Through the page's own lease: main refuses degenerate rectangles (hidden, never zero native bounds) and clamps
  // an off-window rectangle into the content area instead of rejecting or applying it raw.
  expect(await dayflowView(page, 'setBounds', { x: 0, y: 0, width: 0, height: 0 }), 'a zero rectangle must hide, not apply').toBe(false);
  expect(await dayflowView(page, 'setBounds', { x: Number.NaN, y: 0, width: 400, height: 300 }), 'a non-finite rectangle must be refused').toBe(false);
  expect(await dayflowView(page, 'setBounds', { x: 0, y: 0, width: 400, height: 300, extra: 1 }), 'an extra field must be refused').toBe(false);
  expect(await dayflowView(page, 'setBounds', { x: -50, y: -50, width: 100_000, height: 100_000 }), 'an oversized rectangle must be clamped into the window').toBe(true);
  // Re-measure so the page's real rectangle is the last one applied.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expectStillAttached(page, 'the page must re-apply its real rectangle after the probes');

  // Route away: the document's lease is revoked, so neither bounds nor a fresh attach work off-route.
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(host).toHaveCount(0);
  expect(await dayflowView(page, 'setBounds', { x: 0, y: 0, width: 400, height: 300 }), 'a revoked lease must not move the native view').toBe(false);
  expect(await dayflowView(page, 'attach'), 'attach is denied off the Dayflow route').toEqual({ ok: false, reason: 'denied' });

  // Late attach: returning to the route attaches a fresh view at the current host rectangle.
  await page.goto('rhythm://app/index.html#/tools/dayflow');
  await expect(host).toHaveAttribute('data-phase', 'attached', { timeout: 60_000 });
  await expectStillAttached(page, 'the returned route must hold a fresh accepted attachment');
  expect((await hostInsideViewport(page)).height).toBeGreaterThan(160);
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
});
