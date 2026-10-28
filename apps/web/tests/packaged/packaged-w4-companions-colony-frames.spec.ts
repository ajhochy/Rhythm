import { randomUUID } from 'node:crypto';
import type { Frame, Page } from '@playwright/test';
import { expect, test } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { colonyScene, companionFixture, observeGuestErrors, withColonyMode } from './helpers/w2-companions-fixture';
import { appLogOffset, appLogSince } from './helpers/w4-companions-colony-state';

const ENTRY = 'rhythm-colony://app/index.html';

/** The committed scene document's channel answers: proof the port reached exactly this main frame. */
async function channelAnswers(scene: Page) {
  await expect.poll(() => scene.evaluate(async () => {
    try { const state = await (window as any).colonyEmbedded.request('state.read', {}); return Number.isSafeInteger(state?.updatedAt); }
    catch { return false; }
  }), { timeout: 30_000, message: 'the committed scene document never received its Colony port' }).toBe(true);
}

/** What a frame can reach: its own Colony bridge, or nothing (a blocked/error frame is unreachable). */
async function frameBridge(frame: Frame) {
  try { return await frame.evaluate(() => typeof (window as any).colonyEmbedded); }
  catch { return 'unreachable'; }
}

test('[AI GAP:COLONY-01] a sibling subframe inside the pinned scene — blank or pointed at the exact scene entry — gets no Colony bridge or port, and cannot revoke or duplicate the committed document\'s channel @tier:no-model', async ({ page }) => {
  // Bug: the scene view runs its preload in subframes (nodeIntegrationInSubFrames) or lets a subframe load the
  // entry document, so a sibling frame obtains colonyEmbedded/the MessagePort; or a subframe's ready notice is
  // taken as a second readiness and revokes (or re-ports) the committed main-frame channel.
  companionFixture('Bot Crossing sibling subframe');
  const nonce = randomUUID().slice(0, 8);
  const guests = observeGuestErrors(page, /^rhythm-colony:/);
  try {
    await withColonyMode(page, 'scene', async () => {
      const scene = await colonyScene(page);
      await channelAnswers(scene);
      const offset = appLogOffset();
      const baseline = new Set(scene.frames());
      await scene.evaluate(({ nonce, entry }) => {
        for (const [id, src] of [[`w4-blank-${nonce}`, ''], [`w4-entry-${nonce}`, entry]] as const) {
          const frame = document.createElement('iframe');
          frame.id = id;
          if (src) frame.src = src;
          document.body.appendChild(frame);
        }
      }, { nonce, entry: ENTRY });
      try {
        await expect.poll(() => scene.frames().length, { message: 'the injected sibling subframes did not attach' }).toBe(baseline.size + 2);
        // Let a regressed subframe preload send its ready notice and main act on it before reading the outcome.
        await page.waitForTimeout(3_000);
        const siblings = scene.frames().filter(frame => !baseline.has(frame));
        expect(siblings).toHaveLength(2);
        for (const frame of siblings) {
          expect(await frameBridge(frame), `a sibling subframe (${frame.url() || 'about:blank'}) must not hold a Colony bridge`).not.toBe('object');
        }
        expect(siblings.filter(frame => frame.url() === ENTRY).length, 'a sibling subframe must never commit the exact scene entry document').toBe(0);
        // The committed main frame still owns the only channel: no second readiness, no revocation.
        await channelAnswers(scene);
        const log = appLogSince(offset);
        expect(log, 'a sibling subframe must not revoke the committed scene channel').not.toContain('[colony:channel:revoked]');
        expect(log, 'a sibling subframe must not register a second scene readiness').not.toContain('[colony:scene-ready:refused]');
      } finally {
        await scene.evaluate(nonce => document.querySelectorAll(`[id$="-${nonce}"]`).forEach(node => node.remove()), nonce).catch(() => undefined);
      }
    });
  } finally { guests.stop(); }
});

test('[AI GAP:COLONY-01] a replacement scene document that was not the committed one never receives the Colony port: navigation revokes the old channel and the new document\'s requests are refused @tier:no-model', async ({ page }) => {
  // Bug: after the scene's main frame navigates (a not-yet-committed replacement document), main re-ports the
  // channel to the new document, keeps answering on the old port, or never revokes the owned worker.
  companionFixture('Bot Crossing uncommitted scene document');
  const nonce = randomUUID().slice(0, 8);
  try {
    await withColonyMode(page, 'scene', async () => {
      const scene = await colonyScene(page);
      await channelAnswers(scene);
      await scene.evaluate(value => { (window as any).__w4Document = value; }, nonce);
      const offset = appLogOffset();
      // A browser-initiated main-frame navigation of the scene replaces its committed document.
      await scene.reload();
      expect(await scene.evaluate(() => (window as any).__w4Document ?? null), 'the scene must be a fresh document').toBeNull();
      expect(scene.url()).toBe(ENTRY);
      const outcome = await scene.evaluate(async () => {
        try { await (window as any).colonyEmbedded.request('state.read', {}); return 'answered'; }
        catch (error) { return error instanceof Error ? error.message : String(error); }
      });
      expect(outcome, 'the replacement document must never receive a Colony port').toMatch(/^\[colony:revoked\] /);
      await expect.poll(() => appLogSince(offset), { timeout: 15_000, message: 'main must revoke the committed channel on scene navigation' })
        .toMatch(/\[colony:channel:revoked\] \{"reason":"scene-navigation",/);
      expect(appLogSince(offset), 'no port may be transferred to the replacement document').not.toMatch(/"reason":"(port-transfer-failed|frame-mismatch)"/);
    });
  } finally {
    // The host record still holds the revoked scene; a host document reload disposes it for the next test.
    await page.reload();
    await waitForSignedIn(page);
  }
});
