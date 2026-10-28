import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, responseFor, assertResponse, localRows } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { w2Fixture, w2AssertOwner, w2MemoryNote } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const longTitle = '[AI GAP:memory-inspector] a long owned memory shows its full body from list and search, and an unknown deep link stays honestly empty @tier:no-model';
const linuxTitle = '[AI GAP:memory-inspector] Linux date fallback @tier:no-model';

// The packaged qualification target is the signed macOS app; a Linux renderer/date path cannot run here.
unverified(linuxTitle, () => {
  throw new Error('UNVERIFIED: the Linux date fallback needs a Linux build of the packaged app; this qualification only runs the signed macOS bundle');
});

if (!manifestPath) {
  unverified(longTitle, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else test(longTitle, async ({ page }) => {
  // Bug caught: the Details inspector or the search path truncates a long note (or shows a
  // title-length excerpt), and an unknown ?memoryId silently selects some other memory.
  const { manifest, api } = w2Fixture(manifestPath);
  await w2AssertOwner(api, manifest);
  const surface = aiSurfaces.find(item => item.slug === 'brain')!;
  const tail = `TAIL-${randomUUID()}`;
  // FTS5 reads '-' as an operator; search with a plain alphanumeric key that only this note carries.
  const key = `wtwolong${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const note = w2MemoryNote(api, nonce => [
    `[smoke] w2 long memory ${nonce} head line`,
    `Search key ${key}.`,
    // 55 paragraphs ≈ 6.9 KB: long enough to outgrow any row/title excerpt, under the 8 KB note bound.
    ...Array.from({ length: 55 }, (_, index) => `Paragraph ${index + 1} of the disposable long qualification note ${nonce} repeats harmless filler text.`),
    `Final line ${tail}.`,
  ].join('\n\n'));
  expect(note.content.length, 'the note must be long enough to exceed any row/title excerpt').toBeGreaterThan(6_000);
  expect(note.content.length).toBeLessThan(8_000);
  try {
    const indexId = await note.create();
    expect(localRows('SELECT length(content) AS n FROM agent_memory WHERE id=?', indexId)).toEqual([{ n: note.content.length }]);

    const listed = await openAiSurface(page, surface);
    const rows = await readAiCollection(listed, surface);
    const row = rows.find(item => item.id === indexId);
    expect(row?.content, 'the list API must carry the full body, not an excerpt').toBe(note.content);
    await page.getByTestId(`memory-${indexId}`).click();
    await expect(page).toHaveURL(new RegExp(`memoryId=${indexId}`));
    const inspector = page.getByTestId('brain-inspector-detail');
    const heading = inspector.getByRole('heading', { level: 2 });
    await expect(heading).toBeVisible();
    expect((await heading.innerText()).length, 'the title stays bounded for a long body').toBeLessThanOrEqual(81);
    const body = page.getByTestId('brain-memory-content');
    await expect(body).toContainText(`[smoke] w2 long memory ${note.nonce} head line`);
    await expect(body).toContainText('Paragraph 55 of the disposable long qualification note');
    await expect(body).toContainText(tail);

    // The search lane is a different server read; its hit must still be the full note.
    const searched = responseFor(page, 'GET', '/agent-memory/search');
    await page.getByTestId('brain-search').fill(key);
    const hit = await searched;
    await assertResponse(hit, 'GET', '/agent-memory/search', 200);
    expect(new URL(hit.url()).searchParams.get('q')).toBe(key);
    const hits = await hit.json() as Array<{ id: string; content: string }>;
    expect(hits.find(item => item.id === indexId)?.content, 'search must return the full body').toBe(note.content);
    await page.getByTestId(`memory-${indexId}`).click();
    await expect(page.getByTestId('brain-memory-content')).toContainText(tail);

    // A never-existing id: the real list still loads and nothing is falsely selected.
    const unknown = randomUUID();
    expect(localRows('SELECT id FROM agent_memory WHERE id=?', unknown)).toEqual([]);
    await page.goto('rhythm://app/index.html#/tools/agent-tools');
    await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();
    const deepLink = responseFor(page, 'GET', '/agent-memory');
    await page.goto(`rhythm://app/index.html#/tools/brain?memoryId=${unknown}`);
    const fresh = await deepLink;
    await assertResponse(fresh, 'GET', '/agent-memory', 200);
    const freshRows = await readAiCollection(fresh, surface);
    expect(freshRows.some(item => item.id === indexId)).toBe(true);
    expect(freshRows.some(item => item.id === unknown)).toBe(false);
    await expect(page.getByTestId(`memory-${indexId}`)).toBeVisible();
    await expect(page.getByTestId('brain-column-memories').getByRole('option', { selected: true })).toHaveCount(0);
    await expect(inspector).toContainText('Select a memory to inspect its details.');
    await expect(page.getByTestId('brain-memory-content')).toHaveCount(0);
  } finally {
    await note.cleanup();
  }
});
