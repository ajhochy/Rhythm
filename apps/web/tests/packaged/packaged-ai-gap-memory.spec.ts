import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ObservedApi, assertResponse, expectedRevision, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { OwnedMemoryFixture } from './private-memory-fixture';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const staleTitle = '[AI memory] owned source/date details do not survive a deleted deep link @tier:no-model';

function authFor(response: import('@playwright/test').Response, token: string) {
  expect(new URL(response.url()).origin).toBe(API);
  expect(response.request().headers().authorization).toBe(`Bearer ${token}`);
  return ObservedApi.from(response);
}

if (!manifestPath) {
  unverified(staleTitle, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(staleTitle, async ({ page }) => {
    // Catches a deleted memory's source/date/content remaining visible when a bookmarked inspector URL is reopened.
    const manifest = readQualificationFixture(manifestPath, expectedRevision).manifest;
    expect(manifest.syntheticActor).toBeDefined();
    const surface = aiSurfaces.find(item => item.slug === 'brain')!;
    const initial = await openAiSurface(page, surface);
    await readAiCollection(initial, surface);
    const api = authFor(initial, readFileSync(manifest.syntheticActor!.tokenPath, 'utf8'));
    const owned = new OwnedMemoryFixture(api);
    try {
      const indexId = await owned.create();
      const sourceId = owned.sourceId!;
      const file = join(owned.root, sourceId);
      const listed = await openAiSurface(page, surface);
      const rows = await readAiCollection(listed, surface);
      expect(rows.some(row => row.id === indexId && row.content === owned.content), 'the exact owned memory must reach the real list').toBe(true);
      await page.getByTestId(`memory-${indexId}`).click();
      const detail = await api.json<{ id: string; content: string; sourceId: string; createdAt: string; updatedAt: string }>(`/agent-memory/${indexId}`);
      expect(detail).toMatchObject({ id: indexId, content: owned.content, sourceId });
      const inspector = page.getByTestId('brain-inspector-detail');
      const property = (label: string) => inspector.getByText(label, { exact: true }).locator('xpath=..').locator('dd');
      await expect(page.getByTestId('brain-memory-content')).toContainText(owned.content);
      await expect(property('Source')).toHaveText(sourceId);
      await expect(property('Created').locator('time')).toHaveAttribute('datetime', detail.createdAt);
      await expect(property('Updated').locator('time')).toHaveAttribute('datetime', detail.updatedAt);
      expect(lstatSync(file).isFile()).toBe(true);

      const deleted = await api.fetch(`/agent-memory/${indexId}`, { method: 'DELETE' });
      expect(deleted.status).toBe(204);
      expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
      // Reopen the bookmark as a fresh route mount: from #/tools/brain a hash-only goto is a
      // same-document navigation that neither remounts Brain nor re-reads the collection.
      await page.goto('rhythm://app/index.html#/tools/agent-tools');
      await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
      const staleRead = responseFor(page, 'GET', '/agent-memory');
      await page.goto(`rhythm://app/index.html#/tools/brain?memoryId=${encodeURIComponent(indexId)}`);
      const response = await staleRead;
      await assertResponse(response, 'GET', '/agent-memory', 200);
      expect((await readAiCollection(response, surface)).some(row => row.id === indexId)).toBe(false);
      await expect(page.getByTestId(`memory-${indexId}`)).toHaveCount(0);
      await expect(inspector).toContainText('Select a memory to inspect its details.');
      await expect(inspector.getByText('Source', { exact: true })).toHaveCount(0);
      await expect(inspector.getByText('Created', { exact: true })).toHaveCount(0);
      await expect(inspector.getByText('Updated', { exact: true })).toHaveCount(0);
      await expect(page.getByTestId('brain-memory-content')).toHaveCount(0);
    } finally {
      await owned.cleanup();
    }
  });

}
