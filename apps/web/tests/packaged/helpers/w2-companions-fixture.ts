import { API } from '../packaged-app';
// Shared, owned-only helpers for the packaged-w2-companions-* specs.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, expectedRevision } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';
import { profileKeyFor } from '../../../../electron/src/colony-preferences.mjs';
import { descendantPids } from './hermes-failure-diagnostics';

export type CompanionManifest = { fixtureRoot: string; dbPath: string; ownerUserId: number; userDataPath: string };

/** The exact disposable synthetic actor, or an UNVERIFIED failure naming what is missing. */
export function companionFixture(feature: string): CompanionManifest {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  if (!manifestPath) throw new Error(`UNVERIFIED: ${feature} requires a fresh disposable qualification fixture (RHYTHM_QUALIFICATION_FIXTURE_MANIFEST).`);
  const { manifest, userDataPath } = readQualificationFixture(manifestPath, expectedRevision);
  if (!manifest.syntheticActor || !/^\/private\/tmp\/rhythm-ai-fixture-[A-Za-z0-9]+$/.test(manifest.fixtureRoot)) {
    throw new Error(`UNVERIFIED: ${feature} is not bound to a private /private/tmp/rhythm-ai-fixture-* synthetic actor.`);
  }
  return { fixtureRoot: manifest.fixtureRoot, dbPath: manifest.dbPath, ownerUserId: manifest.ownerUserId, userDataPath };
}

export async function assertAbsent(target: string) {
  try { await lstat(target); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  throw new Error(`UNVERIFIED: companion fixture path is already occupied — requires an unused disposable path at ${target}.`);
}

/** Content hash of a file tree (null when absent) — symlinks are hashed as links, never followed. */
export async function treeHash(target: string): Promise<string | null> {
  const hash = createHash('sha256');
  const visit = async (entry: string, relative: string): Promise<void> => {
    const info = await lstat(entry);
    if (info.isSymbolicLink()) { hash.update(`l:${relative}\n`); return; }
    if (info.isDirectory()) {
      hash.update(`d:${relative}\n`);
      for (const child of (await readdir(entry)).sort()) await visit(path.join(entry, child), path.join(relative, child));
      return;
    }
    hash.update(`f:${relative}\n`);
    hash.update(await readFile(entry));
  };
  try { await visit(target, '.'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return hash.digest('hex');
}

/** Hash every store plus any SQLite sidecar a read could create, so a created -wal/-shm also fails. */
export async function storeHashes(stores: string[]) {
  const targets = stores.flatMap(store => [store, `${store}-wal`, `${store}-shm`]);
  return Object.fromEntries(await Promise.all(targets.map(async target => [target, await treeHash(target)] as const)));
}

export function colonyProfileDir(fixture: CompanionManifest) {
  const key = profileKeyFor(API, String(fixture.ownerUserId));
  if (!key) throw new Error('UNVERIFIED: the Colony fixture owner cannot derive a profile key.');
  return path.join(fixture.userDataPath, 'colony', 'profiles', key);
}

/**
 * Enable the named discovered sources through the real Colony settings IPC, then restore the
 * fixture's exact preference bytes (and reload them through the host) whatever the outcome.
 */
export async function withColonySources<T>(page: Page, fixture: CompanionManifest, sourceIds: string[], run: () => Promise<T>): Promise<T> {
  const preferencesPath = path.join(colonyProfileDir(fixture), 'preferences.json');
  const original = await readFile(preferencesPath);
  let prior: boolean | undefined;
  let failure: unknown;
  try {
    await page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing');
    const status = await page.evaluate(async ids => {
      const bridge = (window as any).rhythmShell?.colonyView;
      if (!bridge) throw new Error('UNVERIFIED: Colony bridge is absent — requires a packaged Rhythm build with colonyView.');
      const before = await bridge.getStatus();
      for (const id of ids) await bridge.setSource(id, true);
      return { prior: before.enabled as boolean, after: await bridge.setEnabled(true) };
    }, sourceIds);
    prior = status.prior;
    expect(status.after).toMatchObject({ enabled: true, sources: expect.arrayContaining(sourceIds.map(id => ({ id, enabled: true }))) });
    return await run();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    // The host accepts settings IPC only from the #/colony or #/settings document (colony-host.mjs ownsRoute);
    // run() usually ends elsewhere (withColonyMode leaves on #/tools/agent-tools), so return to Settings first.
    if (prior !== undefined) await attempt(() => page.goto('rhythm://app/index.html#/settings?settingsSection=bot-crossing'));
    if (prior !== undefined && errors.length === 0) await attempt(() => page.evaluate(() => (window as any).rhythmShell.colonyView.setEnabled(false)));
    await attempt(() => writeFile(preferencesPath, original, { mode: 0o600 }));
    if (prior !== undefined && errors.length === 0) await attempt(() => page.evaluate(enabled => (window as any).rhythmShell.colonyView.setEnabled(enabled), prior));
    if (errors.length) throw new AggregateError(failure === undefined ? errors : [failure, ...errors], 'Colony source preference restore failed');
  }
}

const COLONY_STORAGE = ['colony.sceneUnavailable', 'colony.selection'] as const;

/** Run with the real native service forced into list-only (or scene) mode; restores both storage keys. */
export async function withColonyMode<T>(page: Page, mode: 'list' | 'scene', run: () => Promise<T>): Promise<T> {
  const saved = await page.evaluate(keys => keys.map(key => window.localStorage.getItem(key)), [...COLONY_STORAGE]);
  try {
    await page.evaluate(listOnly => {
      if (listOnly) window.localStorage.setItem('colony.sceneUnavailable', '1');
      else window.localStorage.removeItem('colony.sceneUnavailable');
    }, mode === 'list');
    await page.goto('rhythm://app/index.html#/colony');
    return await run();
  } finally {
    await page.goto('rhythm://app/index.html#/tools/agent-tools').catch(() => undefined);
    await page.evaluate(({ keys, values }) => keys.forEach((key, index) => {
      if (values[index] === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, values[index]!);
    }), { keys: [...COLONY_STORAGE], values: saved }).catch(() => undefined);
  }
}

export async function railRecord(page: Page, title: string) {
  const row = page.locator('[role="option"]').filter({ hasText: title });
  await expect(row, `the disposable record "${title}" must appear in the actual Colony rail`).toHaveCount(1, { timeout: 60_000 });
  const id = await row.getAttribute('data-item-id');
  if (!id) throw new Error('UNVERIFIED: Colony rendered a fixture row without an opaque inventory identity — requires a current renderer inventory contract');
  return { row, id };
}

/** One inspector definition value (Harness/Activity/Folder/Branch) of the selected record. */
export function inspectorValue(page: Page, title: string, term: 'Harness' | 'Activity' | 'Folder' | 'Branch') {
  return page.getByRole('complementary', { name: `Inspect ${title}`, exact: true })
    .locator('dl > div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

/** Host-side inventory page (threads or warnings) through the real preload, cancelling the generation it opened. */
export async function hostInventory(page: Page): Promise<{ threads: Array<Record<string, unknown>>; warnings: string[] }> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await page.evaluate(async () => {
        const bridge = (window as any).rhythmShell.colonyView;
        const threads = await bridge.inventoryPage({ collection: 'threads', limit: 250 });
        try {
          const warnings = await bridge.inventoryPage({ collection: 'warnings', generation: threads.generation, limit: 250 });
          return { threads: threads.records, warnings: warnings.records };
        } finally { await bridge.inventoryCancel(threads.generation).catch(() => undefined); }
      });
    } catch (error) {
      if (!/\[colony:(?:busy|oversize)\]/.test(error instanceof Error ? error.message : '') || Date.now() >= deadline) throw error;
      await page.waitForTimeout(250);
    }
  }
}

export function hermesGuests(page: Page): Page[] {
  return page.context().browser()!.contexts().flatMap(context => context.pages())
    .filter(candidate => !candidate.isClosed() && /\/hermes-desktop\/renderer\/index\.html$/.test(new URL(candidate.url()).pathname));
}

export async function colonyScene(page: Page): Promise<Page> {
  const find = () => page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    const url = new URL(candidate.url());
    return url.protocol === 'rhythm-colony:' && url.pathname === '/index.html';
  });
  await expect.poll(() => find().length, { timeout: 60_000, message: 'actual Colony scene child did not attach' }).toBe(1);
  return find()[0];
}

/** The one live pinned Hermes child; `exclude` skips children that a revocation is still closing. */
export async function hermesDesktop(page: Page, exclude: Page[] = []): Promise<Page> {
  await page.goto('rhythm://app/index.html#/hermes');
  const find = () => page.context().browser()!.contexts().flatMap(context => context.pages()).filter(candidate => {
    if (candidate.isClosed() || exclude.includes(candidate)) return false;
    const url = new URL(candidate.url());
    return url.protocol === 'file:' && url.pathname.endsWith('/hermes-desktop/renderer/index.html') && url.searchParams.get('embedded') === '1';
  });
  await expect.poll(() => find().length, { timeout: 60_000, message: 'Hermes: actual pinned child renderer did not attach' }).toBe(1);
  return find()[0];
}

export async function waitForHermesUsable(desktop: Page) {
  await expect(desktop.getByRole('textbox', { name: 'Search sessions', exact: true })).toBeVisible({ timeout: 60_000 });
  const onboarding = desktop.getByRole('heading', { name: "Let's get you setup with Hermes Agent" });
  if (await onboarding.isVisible()) {
    await desktop.getByRole('button', { name: "I'll choose a provider later" }).click();
    await expect(onboarding).toBeHidden();
  }
}

/** Sorted ids of the actual child's authenticated history (never titles or transcripts). */
export async function hermesHistoryIds(desktop: Page): Promise<string[]> {
  const ids = await desktop.evaluate(async () => {
    const api = (window as any).hermesDesktop?.api;
    if (typeof api !== 'function') return null;
    const body = await api({ path: '/api/sessions?limit=100&archived=exclude' });
    return Array.isArray(body?.sessions) ? body.sessions.map((row: any) => row?.id).filter((id: unknown): id is string => typeof id === 'string').sort() : null;
  }) as string[] | null;
  if (!ids) throw new Error('UNVERIFIED: actual Hermes child did not expose authenticated history readback.');
  return ids;
}

export async function sendHermesIntent(page: Page, intent: unknown): Promise<{ ok?: boolean; reason?: string }> {
  return page.evaluate(async value => {
    const send = (window as any).rhythmShell?.hermesView?.sendIntent;
    if (typeof send !== 'function') return { ok: false, reason: 'bridge-unavailable' };
    try { return await send(value) ?? { ok: false, reason: 'empty-result' }; }
    catch { return { ok: false, reason: 'bridge-rejected' }; }
  }, intent);
}

/** Live descendants of the app whose command line is a Hermes backend (Chromium helpers excluded). */
export function hermesBackendPids(rootPid: number): number[] {
  const pids = descendantPids(execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }), rootPid);
  if (!pids.length) return [];
  let table = '';
  try { table = execFileSync('/bin/ps', ['-o', 'pid=,command=', '-p', pids.join(',')], { encoding: 'utf8' }); }
  catch (error) { table = String((error as { stdout?: unknown }).stdout ?? ''); }
  return table.split('\n').flatMap(line => {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    return match && /hermes/i.test(match[2]) && !/--type=/.test(match[2]) ? [Number(match[1])] : [];
  }).sort((left, right) => left - right);
}

export function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Audit the actual guest renderers as well as the host renderer audited by feature-test. */
export function observeGuestErrors(page: Page, pattern: RegExp) {
  const errors: string[] = [];
  const listeners = new Map<Page, (error: Error) => void>();
  const observe = (child: Page) => {
    if (listeners.has(child)) return;
    const listener = (error: Error) => { if (pattern.test(child.url())) errors.push(error.message); };
    listeners.set(child, listener);
    child.on('pageerror', listener);
  };
  const contexts = page.context().browser()!.contexts();
  contexts.forEach(context => { context.pages().forEach(observe); context.on('page', observe); });
  return {
    errors,
    stop() {
      contexts.forEach(context => context.off('page', observe));
      listeners.forEach((listener, child) => child.off('pageerror', listener));
    },
  };
}
