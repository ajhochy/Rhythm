// DAYFLOW-02: real scroll-wheel input over the native Dayflow view scrolls its document inside the short viewport while
// the native view stays exactly on the host rectangle. Needs w6-patches/B-dayflow-readback-visible-top.patch (the
// product readback's visibleTop, the only observer of the native document offset) in the candidate.
import type { Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { companionFixture } from './helpers/w2-companions-fixture';
import { type AppliedView, type AxProbe, axCommand, axProbe, expectedNativeFrame, framesAgree, readAppliedFrame } from './helpers/w4-companions-dayflow-ax';
import { scrollAt, windowFrame } from './helpers/w6-dayflow-scroll';

const DAYFLOW = 'rhythm://app/index.html#/tools/dayflow';
const AWAY = 'rhythm://app/index.html#/tools/agent-tools';
const POLL = { timeout: 20_000, intervals: [250, 500, 1_000] };
type ScrolledView = AppliedView & { visibleTop?: number };

async function openAttached(page: Page) {
  await page.goto(DAYFLOW);
  const host = page.getByTestId('dayflow-native-host');
  await expect(host).toBeVisible();
  if ((await page.evaluate(() => (window as any).rhythmShell.dayflowView.getStatus()) as { state?: string }).state !== 'ready') {
    throw new Error('UNVERIFIED: the native Dayflow module is unavailable in this candidate — requires a build whose signed Dayflow module loads (see packaged-ai-companions.spec.ts "advertised native workspace actually attaches").');
  }
  await expect(host).toHaveAttribute('data-phase', 'attached', { timeout: 60_000 });
}

/** The native view is shown and sits on the live host rectangle; returns AppKit's readback. */
async function onHost(page: Page, message: string): Promise<ScrolledView> {
  await expect.poll(async () => {
    const { view } = await readAppliedFrame(page);
    if (!view) return 'no native view';
    const expected = await expectedNativeFrame(page, view.parentSize);
    const shown = view.inParent && view.inWindow && !view.hidden && !view.hiddenOrHasHiddenAncestor;
    return shown && framesAgree(view.frame, expected) ? true : JSON.stringify({ view, expected });
  }, { ...POLL, message }).toBe(true);
  return (await readAppliedFrame(page)).view as ScrolledView;
}

/** Points between the native document's visible top and `target` (Infinity while no view is attached). */
async function offsetFrom(page: Page, target: number) {
  const view = (await readAppliedFrame(page)).view as ScrolledView | null;
  return typeof view?.visibleTop === 'number' ? Math.abs(view.visibleTop - target) : Infinity;
}

const hostRect = (page: Page) => page.getByTestId('dayflow-native-host').evaluate(node => {
  const { x, y, width, height } = node.getBoundingClientRect();
  return { x, y, width, height };
});

async function restoreWindow(pid: number, original: AxProbe['window']) {
  await axCommand(pid, 'position', String(original.x), String(original.y));
  await axCommand(pid, 'size', String(original.width), String(original.height));
  await expect.poll(async () => (await axProbe(pid)).window, { timeout: 15_000 }).toEqual(original);
}

test('[AI GAP:DAYFLOW-02] real scroll-wheel input over the native Dayflow view in a short window scrolls its document both ways while the native view stays exactly on the host rectangle at the short viewport height @tier:no-model', async ({ page, packaged }) => {
  // Bug: scrolling the native document grows or moves the native view off its host rectangle (the clip follows the
  // document instead of clipping it, #1605), the wheel scrolls Rhythm's page so the host moves without the native
  // view following, or the short viewport cannot scroll (nothing beyond its bounds is reachable).
  test.setTimeout(240_000);
  companionFixture('Dayflow native scroll');
  const pid = packaged.child.pid!;
  const original = (await axProbe(pid)).window;
  let failed = true;
  try {
    await openAttached(page);
    await axCommand(pid, 'size', '1000', '560');
    await expect.poll(async () => (await axProbe(pid)).window.height, { timeout: 15_000 }).toBe(560);
    const before = await onHost(page, 'baseline: the native view sits on the short host');
    if (typeof before.visibleTop !== 'number') {
      throw new Error('UNVERIFIED: the native readback reports no visibleTop — requires a candidate built with w6-patches/B-dayflow-readback-visible-top.patch');
    }
    expect(before.frame.height, 'the native viewport keeps the short host height').toBeLessThan(558);
    const range = before.documentHeight - before.viewportHeight;
    expect(range, 'the native document must be taller than the short viewport, or there is nothing to scroll').toBeGreaterThan(1);
    const rectBefore = await hostRect(page);

    // A point in the middle of the native view, in global screen points (content view = window bottom minus its height).
    const win = await windowFrame(pid);
    const point = {
      x: win.x + before.frame.x + before.frame.width / 2,
      y: win.y + win.height - before.parentSize.height + before.frame.y + before.frame.height / 2,
    };
    // Scroll away from wherever the document starts (wheel delta < 0 reveals content further down).
    const towardBottom = before.visibleTop < range / 2;
    await scrollAt(pid, point, towardBottom ? -40 : 40, 20);
    await expect.poll(() => offsetFrom(page, towardBottom ? range : 0), { ...POLL, message: 'real wheel input must scroll the native document to its far end' })
      .toBeLessThanOrEqual(1);
    const scrolled = await onHost(page, 'after scrolling, the native view must still sit exactly on the host');
    expect({ frame: scrolled.frame, viewport: scrolled.viewportHeight, document: scrolled.documentHeight }, 'scrolling must move only the document offset')
      .toEqual({ frame: before.frame, viewport: before.viewportHeight, document: before.documentHeight });
    expect(await hostRect(page), 'the wheel must not scroll Rhythm\'s page under the native view').toEqual(rectBefore);

    // And back the other way.
    await scrollAt(pid, point, towardBottom ? 40 : -40, 20);
    await expect.poll(() => offsetFrom(page, towardBottom ? 0 : range), { ...POLL, message: 'the native document must scroll back to where it started' })
      .toBeLessThanOrEqual(1);
    const back = await onHost(page, 'after scrolling back, the native view must still sit exactly on the host');
    expect(back.frame, 'scrolling back must not move the native view').toEqual(before.frame);
    expect(await hostRect(page)).toEqual(rectBefore);
    failed = false;
  } finally {
    await restoreWindow(pid, original).catch(error => {
      if (!failed) throw error;
      console.warn(`[dayflow-scroll] window restore after a failure also failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    await page.goto(AWAY);
  }
});
