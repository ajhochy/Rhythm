import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';
import { type AxProbe, type AxRect, axCommand, axProbe, expectedNativeFrame, framesAgree } from './helpers/w4-companions-dayflow-ax';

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

/** Poll until exactly one native frame is exposed and it sits on the expected rectangle (default: the live host). */
async function expectNativeOnHost(page: Page, pid: number, message: string, rect?: AxRect) {
  // A mismatch polls to the observed frames/expectation, so the failure shows exactly what was applied.
  await expect.poll(async () => {
    const probe = await axProbe(pid);
    const expected = await expectedNativeFrame(page, probe.window, rect);
    return probe.frames.length === 1 && framesAgree(probe.frames[0], expected) ? true : JSON.stringify({ frames: probe.frames, expected, window: probe.window });
  }, { timeout: 20_000, intervals: [250, 500, 1_000], message }).toBe(true);
  return (await axProbe(pid)).frames[0];
}

async function expectNativeHidden(pid: number, message: string) {
  await expect.poll(async () => (await axProbe(pid)).frames, { timeout: 20_000, intervals: [250, 500, 1_000], message }).toEqual([]);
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

test('[AI GAP:DAYFLOW-02] the applied native Dayflow frame sits exactly on the host rectangle, an oversized rectangle is clamped to the content area, and leaving the route hides it @tier:no-model', async ({ page, packaged }) => {
  // Bug: main or the native wrapper applies a frame offset from the host (title bar/zoom/origin flip), applies an
  // oversized rectangle raw instead of clamping it into the window's content area, or leaves the native view
  // visible over another route after the Dayflow document's lease is revoked.
  companionFixture('Dayflow applied native frame');
  const pid = packaged.child.pid!;
  await openAttached(page);
  await expectNativeOnHost(page, pid, 'the applied native frame must match the measured host rectangle');

  const clamped = await page.evaluate(() => (window as any).rhythmShell.dayflowView.setBounds({ x: -50, y: -50, width: 100_000, height: 100_000 }));
  expect(clamped, 'an oversized rectangle must be accepted after clamping, not refused').toBe(true);
  const content = await page.evaluate(() => ({ x: 0, y: 0, width: window.innerWidth, height: window.innerHeight }));
  await expectNativeOnHost(page, pid, 'an oversized rectangle must be clamped to exactly the window content area', content);
  // The page re-measures on resize, so its own host rectangle is applied again.
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expectNativeOnHost(page, pid, 'the host rectangle must be re-applied after the clamp probe');

  await page.goto(AWAY);
  await expect(page.getByTestId('dayflow-native-host')).toHaveCount(0);
  await expectNativeHidden(pid, 'the native Dayflow view must not stay visible off the Dayflow route');

  await openAttached(page);
  await expectNativeOnHost(page, pid, 'a route return must attach a fresh view on the host rectangle');
  await page.goto(AWAY);
  await expectNativeHidden(pid, 'leaving the route again must hide the fresh view');
});

test('[AI GAP:DAYFLOW-02] across a real window resize, scroll, minimize/restore and fullscreen the native frame follows the host, keeps a short viewport with a scrollable taller document, and hides while minimized @tier:no-model', async ({ page, packaged }) => {
  // Bug: a real window resize leaves the native frame at the old host size, the native view grows to its 558-point
  // intrinsic height instead of keeping the short host viewport (#1605), its document cannot scroll inside that
  // viewport, a scroll moves the frame off the host, the view stays painted while the window is minimized or is
  // not re-shown after restore, or fullscreen enter/exit leaves the frame at the pre-transition rectangle.
  test.setTimeout(240_000);
  companionFixture('Dayflow real window lifecycle');
  const pid = packaged.child.pid!;
  const original = (await axProbe(pid)).window;
  try {
    await openAttached(page);
    await expectNativeOnHost(page, pid, 'baseline native frame');

    // Short window: the host viewport must stay shorter than the native minimum document height.
    await axCommand(pid, 'size', '1000', '560');
    await expect.poll(async () => (await axProbe(pid)).window.height, { timeout: 15_000 }).toBe(560);
    const short = await expectNativeOnHost(page, pid, 'a real short window resize must move the native frame with the host');
    expect(short.height, 'the native viewport must keep the short host height, not its 558-point minimum document').toBeLessThan(558);
    expect(short.scroll, 'a document taller than the short viewport must be scrollable inside it').toBeDefined();
    await axCommand(pid, 'scroll', '1');
    await expect.poll(async () => (await axProbe(pid)).frames[0]?.scroll ?? -1, { timeout: 10_000, message: 'the native document must scroll to its end' }).toBeGreaterThan(0.99);
    await expectNativeOnHost(page, pid, 'scrolling the native document must not move its frame off the host');
    await axCommand(pid, 'scroll', '0');
    await expect.poll(async () => (await axProbe(pid)).frames[0]?.scroll ?? -1, { timeout: 10_000 }).toBeLessThan(0.01);

    // Narrow window.
    await axCommand(pid, 'size', '720', '800');
    await expect.poll(async () => (await axProbe(pid)).window.width, { timeout: 15_000 }).toBe(720);
    await expectNativeOnHost(page, pid, 'a real narrow window resize must move the native frame with the host');

    // Minimize hides the native view; restore re-shows it on the host.
    await axCommand(pid, 'minimized', '1');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(true);
    await expectNativeHidden(pid, 'a minimized window must not keep the native view shown');
    await axCommand(pid, 'minimized', '0');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, pid, 'restore must re-show the native view on the host');

    // Fullscreen enter and exit.
    await axCommand(pid, 'fullscreen', '1');
    await expect.poll(async () => (await axProbe(pid)).fullscreen, { timeout: 15_000 }).toBe(true);
    await expectNativeOnHost(page, pid, 'fullscreen must move the native frame with the host');
    await axCommand(pid, 'fullscreen', '0');
    await expect.poll(async () => (await axProbe(pid)).fullscreen, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, pid, 'leaving fullscreen must move the native frame back with the host');
  } finally {
    await restoreWindow(pid, original);
    await page.goto(AWAY);
  }
  await expectNativeHidden(pid, 'leaving the route must hide the native view');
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
    await page.goto(AWAY);
    await axCommand(pid, 'minimized', '1');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(true);
    const host = await openAttached(page);
    await expectNativeHidden(pid, 'an attach made while minimized must stay hidden');
    await axCommand(pid, 'minimized', '0');
    await expect.poll(async () => (await axProbe(pid)).minimized, { timeout: 15_000 }).toBe(false);
    await expectNativeOnHost(page, pid, 'the late attach must be revealed on the host after restore');

    // Real View > Zoom Out until the window zoom is below the 0.5 the host accepts (Electron steps 0.5 zoom levels).
    zoomed = true;
    for (let i = 0; i < 8; i += 1) await axCommand(pid, 'menu', 'View', 'Zoom Out');
    await expect.poll(() => page.evaluate(start => window.devicePixelRatio / start, ratio), { timeout: 10_000, message: 'the real View > Zoom Out must bring the window zoom below 0.5' }).toBeLessThan(0.5);
    await expect(host).toHaveAttribute('data-phase', 'unavailable', { timeout: 20_000 });
    await expect(host.getByRole('status')).toHaveText(UNAVAILABLE_TEXT);
    await expectNativeHidden(pid, 'a refused measurement must leave the native view hidden');

    await axCommand(pid, 'menu', 'View', 'Actual Size');
    zoomed = false;
    await expect.poll(() => page.evaluate(() => window.devicePixelRatio)).toBe(ratio);
    // The failure is sticky for that document: it never reveals itself again without a fresh attach.
    await expect(host).toHaveAttribute('data-phase', 'unavailable');
    await expectNativeHidden(pid, 'a failed attachment must not reveal itself when the zoom recovers');
    await page.goto(AWAY);
    await openAttached(page);
    await expectNativeOnHost(page, pid, 'a fresh route attach at the restored zoom must sit on the host');
  } finally {
    if (zoomed) await axCommand(pid, 'menu', 'View', 'Actual Size').catch(() => undefined);
    await restoreWindow(pid, original);
    await page.goto(AWAY);
  }
});
