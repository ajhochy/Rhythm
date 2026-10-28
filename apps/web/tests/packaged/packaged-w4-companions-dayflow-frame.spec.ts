import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';
import { type AxProbe, type AxRect, axCommand, axProbe, expectedNativeFrame, framesAgree, readAppliedFrame } from './helpers/w4-companions-dayflow-ax';

const DAYFLOW = 'rhythm://app/index.html#/tools/dayflow';
const AWAY = 'rhythm://app/index.html#/tools/agent-tools';
const UNAVAILABLE_TEXT = 'Dayflow is unavailable here right now.';

async function openAttached(page: Page) {
  await page.goto(DAYFLOW);
  const host = page.getByTestId('dayflow-native-host');
  await expect(host).toBeVisible();
  if ((await page.evaluate(() => (window as any).rhythmShell.dayflowView.getStatus()) as { state?: string }).state !== 'ready') {
    throw new Error('UNVERIFIED: the native Dayflow module is unavailable in this candidate — requires a build whose signed Dayflow module loads (see packaged-ai-companions.spec.ts "advertised native workspace actually attaches").');
  }
  await expect(host).toHaveAttribute('data-phase', 'attached', { timeout: 60_000 });
  return host;
}

const POLL = { timeout: 20_000, intervals: [250, 500, 1_000] };

/**
 * Poll the product's AppKit readback until the native view is parented in the window, visible, and sits on the expected
 * rectangle (default: the live host). A mismatch polls to the readback and expectation, so the failure shows exactly
 * what AppKit applied.
 */
async function expectNativeOnHost(page: Page, message: string, rect?: AxRect) {
  await expect.poll(async () => {
    const { view } = await readAppliedFrame(page);
    if (!view) return 'no native view';
    const expected = await expectedNativeFrame(page, view.parentSize, rect);
    const shown = view.inParent && view.inWindow && !view.hidden && !view.hiddenOrHasHiddenAncestor;
    return shown && framesAgree(view.frame, expected) ? true : JSON.stringify({ view, expected });
  }, { ...POLL, message }).toBe(true);
  return (await readAppliedFrame(page)).view!;
}

/**
 * The native view is not visible: removed (no view) or hidden in AppKit. `attached` additionally requires the view to
 * still exist, for states where main keeps the attachment and only hides it (minimize, a refused measurement), so a
 * check cannot pass merely because nothing was attached.
 */
async function expectNativeHidden(page: Page, message: string, { attached = false } = {}) {
  await expect.poll(async () => {
    const { view } = await readAppliedFrame(page);
    if (!view) return attached ? 'no native view' : true;
    return view.hidden || view.hiddenOrHasHiddenAncestor || !view.inWindow ? true : JSON.stringify(view);
  }, { ...POLL, message }).toBe(true);
}

/** Put the real window back exactly: leave fullscreen, un-minimize, then the original position and size. */
async function restoreWindow(pid: number, original: AxProbe['window']) {
  const errors: unknown[] = [];
  const step = async (run: () => Promise<unknown>) => { try { await run(); } catch (error) { errors.push(error); } };
  await step(async () => {
    if ((await axProbe(pid)).fullscreen) {
      await axCommand(pid, 'fullscreen', '0');
      await expect.poll(async () => (await axProbe(pid)).fullscreen, { timeout: 15_000 }).toBe(false);
    }
  });
  await step(async () => {
    if ((await axProbe(pid)).minimized) {
      await axCommand(pid, 'minimized', '0');
      await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(false);
    }
  });
  await step(() => axCommand(pid, 'position', String(original.x), String(original.y)));
  await step(() => axCommand(pid, 'size', String(original.width), String(original.height)));
  await step(async () => expect.poll(async () => (await axProbe(pid)).window, { timeout: 15_000 }).toEqual(original));
  if (errors.length) throw new AggregateError(errors, 'Rhythm window restore failed');
}

test('[AI GAP:DAYFLOW-02] the applied native Dayflow frame sits exactly on the host rectangle, an oversized rectangle is clamped to the content area, and leaving the route hides it @tier:no-model', async ({ page }) => {
  // Bug: main or the native wrapper applies a frame offset from the host (title bar/zoom/origin flip), applies an
  // oversized rectangle raw instead of clamping it into the window's content area, or leaves the native view
  // visible over another route after the Dayflow document's lease is revoked.
  companionFixture('Dayflow applied native frame');
  await openAttached(page);
  await expectNativeOnHost(page, 'the applied native frame must match the measured host rectangle');

  const clamped = await page.evaluate(() => (window as any).rhythmShell.dayflowView.setBounds({ x: -50, y: -50, width: 100_000, height: 100_000 }));
  expect(clamped, 'an oversized rectangle must be accepted after clamping, not refused').toBe(true);
  const content = await page.evaluate(() => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }));
  await expectNativeOnHost(page, 'an oversized rectangle must be clamped to exactly the window content area', content);
  // The page re-measures on resize, so its own host rectangle is applied again.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expectNativeOnHost(page, 'the host rectangle must be re-applied after the clamp probe');

  await page.goto(AWAY);
  await expect(page.getByTestId('dayflow-native-host')).toHaveCount(0);
  await expectNativeHidden(page, 'the native Dayflow view must not stay visible off the Dayflow route');

  await openAttached(page);
  await expectNativeOnHost(page, 'a route return must attach a fresh view on the host rectangle');
  await page.goto(AWAY);
  await expectNativeHidden(page, 'leaving the route again must hide the fresh view');
});

test('[AI GAP:DAYFLOW-02] across a real window resize, minimize/restore and fullscreen the native frame follows the host, keeps a short viewport over a scrollable taller document, and hides while minimized @tier:no-model', async ({ page, packaged }) => {
  // Bug: a real window resize leaves the native frame at the old host size, the native view grows to its 558-point
  // intrinsic height instead of keeping the short host viewport (#1605), its document is clipped to the viewport
  // (nothing to scroll to), the view stays painted while the window is minimized or is not re-shown after restore,
  // or fullscreen enter/exit leaves the frame at the pre-transition rectangle. Scrolling that document to both ends
  // is covered by the AppKit contract (apps/electron/test/native-dayflow-viewport-contract issue-1605-c1): the
  // readback is read-only, and Accessibility cannot reach the native scroller.
  test.setTimeout(240_000);
  companionFixture('Dayflow real window lifecycle');
  const pid = packaged.child.pid!;
  const original = (await axProbe(pid)).window;
  let failed = true;
  try {
    await openAttached(page);
    await expectNativeOnHost(page, 'baseline native frame');

    // Short window: the host viewport must stay shorter than the native minimum document height.
    await axCommand(pid, 'size', '1000', '560');
    await expect.poll(async () => (await axProbe(pid)).window.height, { timeout: 15_000 }).toBe(560);
    const short = await expectNativeOnHost(page, 'a real short window resize must move the native frame with the host');
    expect(short.frame.height, 'the native viewport must keep the short host height, not its 558-point minimum document').toBeLessThan(558);
    expect(short.documentHeight, 'the native document must stay taller than the short viewport, so it scrolls inside it').toBeGreaterThan(short.viewportHeight + 1);

    // Narrow window.
    await axCommand(pid, 'size', '720', '800');
    await expect.poll(async () => (await axProbe(pid)).window.width, { timeout: 15_000 }).toBe(720);
    await expectNativeOnHost(page, 'a real narrow window resize must move the native frame with the host');

    // Minimize hides the native view; restore re-shows it on the host.
    await axCommand(pid, 'minimized', '1');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(true);
    await expectNativeHidden(page, 'a minimized window must not keep the native view shown', { attached: true });
    await axCommand(pid, 'minimized', '0');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, 'restore must re-show the native view on the host');

    // Fullscreen enter and exit.
    await axCommand(pid, 'fullscreen', '1');
    await expect.poll(async () => (await axProbe(pid)).fullscreen, { timeout: 15_000 }).toBe(true);
    await expectNativeOnHost(page, 'fullscreen must move the native frame with the host');
    await axCommand(pid, 'fullscreen', '0');
    await expect.poll(async () => (await axProbe(pid)).fullscreen, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, 'leaving fullscreen must move the native frame back with the host');
    failed = false;
  } finally {
    // A restore that fails after the test already failed must not hide that first failure.
    await restoreWindow(pid, original).catch(error => {
      if (!failed) throw error;
      console.warn(`[dayflow-frame] window restore after a failure also failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await page.goto(AWAY);
  }
  await expectNativeHidden(page, 'leaving the route must hide the native view');
});

test('[AI GAP:DAYFLOW-02] an attach made while the window is minimized is revealed on the host only after restore, and a host-refused measurement shows an explicit unavailable state with the native view hidden @tier:no-model', async ({ page, packaged }) => {
  // Bug: a late attach (route opened while the window is hidden) is shown immediately over a minimized window or is
  // never revealed after restore; or when main refuses the measured rectangle (zoom below the supported 0.5) the
  // native view stays painted or the page keeps claiming an attached Dayflow instead of an explicit unavailable state.
  test.setTimeout(240_000);
  companionFixture('Dayflow late and failed attach');
  const pid = packaged.child.pid!;
  const original = (await axProbe(pid)).window;
  const ratio = await page.evaluate(() => window.devicePixelRatio);
  let zoomed = false;
  try {
    // Positive control: the readback must show an attached, visible native view before its "hidden" checks mean anything.
    await openAttached(page);
    await expectNativeOnHost(page, 'positive control: an attached, visible native view must be observable on the host');
    await page.goto(AWAY);
    await axCommand(pid, 'minimized', '1');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(true);
    const host = await openAttached(page);
    await expectNativeHidden(page, 'an attach made while minimized must stay hidden', { attached: true });
    await axCommand(pid, 'minimized', '0');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, 'the late attach must be revealed on the host after restore');

    // Real View > Zoom Out until the window zoom is below the 0.5 the host accepts (Electron steps 0.5 zoom levels).
    zoomed = true;
    for (let i = 0; i < 8; i += 1) await axCommand(pid, 'menu', 'View', 'Zoom Out');
    await expect.poll(() => page.evaluate(start => window.devicePixelRatio / start, ratio), { timeout: 10_000, message: 'the real View > Zoom Out must bring the window zoom below 0.5' }).toBeLessThan(0.5);
    await expect(host).toHaveAttribute('data-phase', 'unavailable', { timeout: 20_000 });
    await expect(host.getByRole('status')).toHaveText(UNAVAILABLE_TEXT);
    await expectNativeHidden(page, 'a refused measurement must leave the native view hidden', { attached: true });

    await axCommand(pid, 'menu', 'View', 'Actual Size');
    zoomed = false;
    await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(ratio);
    // The failure is sticky for that document: it never reveals itself again without a fresh attach.
    await expect(host).toHaveAttribute('data-phase', 'unavailable');
    await expectNativeHidden(page, 'a failed attachment must not reveal itself when the zoom recovers', { attached: true });
    await page.goto(AWAY);
    await openAttached(page);
    await expectNativeOnHost(page, 'a fresh route attach at the restored zoom must sit on the host');
  } finally {
    if (zoomed) await axCommand(pid, 'menu', 'View', 'Actual Size').catch(() => undefined);
    await restoreWindow(pid, original);
    await page.goto(AWAY);
  }
});
