import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { test as unverified } from '@playwright/test';
import { test, expect, expectColonyIpcDenial, expectedRevision } from './feature-test';

type ColonyRecord = { id?: unknown; title?: unknown; harness?: unknown };
type ColonyInventoryPage = { generation: string; collection: string; records: ColonyRecord[]; nextCursor: string | null };
type ColonyAction = { ok: boolean; kind?: string; reason?: string };
type QualificationManifest = { fixtureRoot: string; dbPath: string };

const fixtureManifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI Bot Crossing] a selected current Rhythm record opens its exact owned session and leaves the source store unchanged @tier:no-model';

async function sourceStoreHashes(database: string) {
  // A read must not create a previously absent SQLite sidecar in the selected fixture store.
  const files = [database, `${database}-wal`, `${database}-shm`];
  const hashes = await Promise.all(files.map(async (file) => {
    try { return [path.basename(file), createHash('sha256').update(await readFile(file)).digest('hex')] as const; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }));
  return Object.fromEntries(hashes.filter((entry): entry is readonly [string, string] => entry !== null));
}

async function readFixture(pathname: string): Promise<{ manifest: QualificationManifest }> {
  // The packaged harness imports this ESM helper without a declaration file; preserve its exact runtime validator here.
  const moduleUrl = new URL('../../../../tools/testing/qualification_fixture.mjs', import.meta.url).href;
  const fixture = await import(moduleUrl) as { readQualificationFixture(path: string, revision: string): { manifest: QualificationManifest } };
  return fixture.readQualificationFixture(pathname, expectedRevision);
}

async function currentThreadPage(page: Page): Promise<ColonyInventoryPage> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      return await page.evaluate(async () => {
        const colony = (window as any).rhythmShell?.colonyView;
        if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
        return colony.inventoryPage({ collection: 'threads', limit: 250 });
      }) as ColonyInventoryPage;
    } catch (error) {
      if (!/\[colony:(?:busy|oversize)\]/.test(error instanceof Error ? error.message : '') || Date.now() >= deadline) throw error;
      await page.waitForTimeout(250);
    }
  }
}

async function runCurrentAction(page: Page, kind: 'open', id: string): Promise<ColonyAction> {
  return page.evaluate(async ({ kind, id }) => {
    const colony = (window as any).rhythmShell?.colonyView;
    if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
    return colony.runAction(kind, id);
  }, { kind, id }) as Promise<ColonyAction>;
}

if (!fixtureManifestPath) {
  // Catches a packaged Colony check silently falling back to a real operator profile or harness store.
  unverified(title, () => {
    throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required — requires RHYTHM_QUALIFICATION_FIXTURE_MANIFEST for this packaged run');
  });
} else {
  test(title, async ({ page, sessions }) => {
    const { manifest } = await readFixture(fixtureManifestPath);
    // The session cwd is per-test and lives inside the already isolated qualification root; OwnedRecords removes it after exact session cleanup.
    sessions.directory = await mkdtemp(path.join(manifest.fixtureRoot, 'colony-open-'));
    await chmod(sessions.directory, 0o700);
    await sessions.open();
    const decoy = await sessions.create(' colony decoy');
    const target = await sessions.create(' colony exact target');
    const targetId = String(target.id);
    const targetName = String(target.name);
    expect(targetId).not.toBe(String(decoy.id));

    const sceneUnavailable = await page.evaluate(() => window.localStorage.getItem('colony.sceneUnavailable'));
    try {
      // Force the real native service into its list-only UI without replacing its IPC or scanner.
      await page.evaluate(() => window.localStorage.setItem('colony.sceneUnavailable', '1'));
      await page.goto('rhythm://app/index.html#/colony');
      const targetRow = page.locator('[role="option"]').filter({ hasText: targetName });
      await expect(targetRow, 'the disposable Rhythm session must appear in the actual Colony rail').toHaveCount(1, { timeout: 60_000 });
      const recordId = await targetRow.getAttribute('data-item-id');
      if (!recordId) throw new Error('UNVERIFIED: Colony rendered the target row without an opaque inventory identity — requires a current renderer inventory contract');
      expect(recordId).toMatch(/^rhythm:/);

      const inventory = await currentThreadPage(page);
      expect(inventory.records).toEqual(expect.arrayContaining([expect.objectContaining({ id: recordId, title: targetName })]));
      await page.evaluate(async generation => {
        const colony = (window as any).rhythmShell?.colonyView;
        if (!colony) throw new Error('Bot Crossing preload bridge is unavailable');
        await colony.inventoryCancel(generation);
      }, inventory.generation);
      const before = await sourceStoreHashes(manifest.dbPath);
      expect(Object.keys(before), 'the disposable Rhythm source store must be hashable').not.toEqual([]);

      // Catches a missing/stale row being treated as a request to open the first visible session.
      const missing = await runCurrentAction(page, 'open', `rhythm:missing-${randomUUID()}`);
      expect(missing).toMatchObject({ ok: false });
      expect(missing.reason).toMatch(/stale|current|inventory/i);
      expect(await sourceStoreHashes(manifest.dbPath), 'a refused missing open must not rewrite the source store').toEqual(before);

      await targetRow.click();
      await expect(page.getByRole('button', { name: 'Open in Rhythm', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Open in Rhythm', exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`#/agents\\?sessionId=${encodeURIComponent(targetId)}$`));
      await expect(page.getByTestId(`session-${targetId}`), 'the real owning Rhythm session must be selected, not the decoy').toHaveAttribute('aria-current', 'true');
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      expect(await sessions.read(targetId)).toMatchObject({ id: targetId, name: targetName, cwd: sessions.directory });

      // Catches a revoked Colony document retaining authority after its route has changed.
      // Electron logs the handler's deliberate throw; permit exactly that line for this probe.
      expectColonyIpcDenial('colony:action:run');
      const stale = await page.evaluate(async id => {
        try {
          const colony = (window as any).rhythmShell?.colonyView;
          await colony.runAction('open', id);
          return '';
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }, recordId);
      expect(stale).toMatch(/denied|unavailable|stale/i);
      expect(await sourceStoreHashes(manifest.dbPath), 'opening and then rejecting a stale document must leave the source bytes unchanged').toEqual(before);
    } finally {
      await page.evaluate((value) => {
        if (value === null) window.localStorage.removeItem('colony.sceneUnavailable');
        else window.localStorage.setItem('colony.sceneUnavailable', value);
      }, sceneUnavailable).catch(() => undefined);
    }
  });
}

// Catches a forged-but-format-valid source ref being accepted without proving it belongs to the selected local Rhythm row.
unverified('[AI Bot Crossing] stale or ref-mismatched current Rhythm records are denied before route selection @tier:no-model', () => {
  throw new Error('UNVERIFIED: Colony accepts a format-valid current Rhythm ref without resolving it to the selected local session owner — requires main-process local-session ownership readback and a hostile disposable harness fixture');
});

// Catches pretending an unavailable Hermes record opened when the main action policy currently refuses that harness.
unverified('[AI Bot Crossing] Hermes records open only through their real owning harness @tier:no-model', () => {
  throw new Error('UNVERIFIED: Hermes records are refused by Colony exact-open policy — requires a verified Hermes session receiver and a disposable Hermes owner fixture');
});

// Catches substituting an SDK id or a parent/first record when OpenCode cannot currently be opened exactly.
unverified('[AI Bot Crossing] OpenCode records open only through their real owning harness @tier:no-model', () => {
  throw new Error('UNVERIFIED: OpenCode records are explicitly SDK-only and unavailable in Colony — requires a verified parent/local-session resolution contract and a disposable OpenCode owner fixture');
});
