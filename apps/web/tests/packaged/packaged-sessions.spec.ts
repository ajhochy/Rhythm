import { ENGINE } from './packaged-app';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test, expect, responseFor, assertResponse, localRows, API, OwnedRecords, expectedRevision, type Row } from './feature-test';
import { test as gap } from '@playwright/test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type HistoryPage = { sessions: Row[]; ancestors: Row[]; pageInfo: { limit: number; hasMore: boolean; nextCursor: string | null } };
type WritableDb = {
  prepare(sql: string): { run(...args: unknown[]): { changes: number } };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));
const childPagingTitle = '[P0] sessions: child pagination keeps owned ancestry and project scope @tier:no-model';

test('[P0] sessions: named session persists correct cwd/profile and deletes from API, DB and engine @tier:no-model', async ({ page, sessions }) => {
  // Catches fixture-backed creation, lost profile/cwd association, stale reload selection and soft-delete masquerading as permanent deletion.
  await sessions.open();
  const row = await sessions.create(' café "quoted" 😀');
  expect(row.sdkSessionId, 'real create must allocate an engine identity').toEqual(expect.any(String));
  const id = String(row.id);
  await expect(page.getByTestId(`session-${id}`)).toContainText(String(row.name));
  expect(await sessions.read(id)).toMatchObject({ name: row.name, cwd: sessions.directory, profileId: row.profileId });
  expect(localRows('SELECT id,name,cwd,profile_id FROM agent_sessions WHERE id=?', id)).toMatchObject([{ id, name: row.name, cwd: sessions.directory, profile_id: row.profileId }]);
  await page.reload();
  await expect(page.getByTestId(`session-${id}`)).toContainText(String(row.name));
  await page.getByTestId(`session-${id}`).click();
  await expect(page.getByTestId('composer-input')).toBeEnabled();
  const removed = responseFor(page, 'DELETE', `/agent-sessions/${id}/hard`);
  await page.getByTestId(`session-menu-${id}`).click();
  await page.getByTestId(`delete-${id}`).click();
  await page.getByTestId('confirm-session-delete').click();
  await assertResponse(await removed, 'DELETE', `/agent-sessions/${id}/hard`, 204);
  await expect(page.getByTestId(`session-${id}`)).toHaveCount(0);
  expect((await sessions.api!.fetch(`/agent-sessions/${id}`)).status).toBe(404);
  expect(localRows('SELECT id FROM agent_sessions WHERE id=?', id)).toEqual([]);
  if (typeof row.sdkSessionId === 'string') {
    const engine = await fetch(`${ENGINE}/session/${row.sdkSessionId}?directory=${encodeURIComponent(sessions.directory!)}`);
    expect(engine.status, 'engine session leaked after permanent deletion').toBe(404);
  }
});

if (!manifestPath) {
  gap(childPagingTitle, () => {
    throw new Error('UNVERIFIED: child cursor pages are seeded only into an explicit disposable qualification fixture database (RHYTHM_QUALIFICATION_FIXTURE_MANIFEST)');
  });
} else test(childPagingTitle, async ({ page }) => {
  // Regression caught: a later child cursor page drops its parent ancestor, skips/duplicates a child at the
  // page boundary, or renders a page-two child outside its parent under another (or no) project group.
  test.setTimeout(180_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor, 'seeded child pages require the disposable synthetic actor').toBeDefined();
  // The renderer pages history with limit=100 (apps/web/src/gateway/sessions.ts listPage); 105 crosses one child cursor.
  const PAGE = 100;
  const CHILDREN = 105;
  const records = new OwnedRecords(page, 'sessions', 'child-pages');
  let projectId: string | undefined;
  let directory: string | undefined;
  try {
    await records.open();
    const api = records.api!;
    expect((await api.json<{ user: { id: number } }>('/auth/me')).user.id).toBe(manifest.ownerUserId);
    directory = await mkdtemp(path.join('/private/tmp', 'rhythm-child-pages-'));
    const createdProject = await api.fetch('/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: records.prefix, cwd: directory }),
    });
    expect(createdProject.status, 'the disposable project must be created').toBe(201);
    const project = await createdProject.json() as { id: string; name: string; cwd: string };
    expect(project).toMatchObject({ name: records.prefix, cwd: directory });
    projectId = project.id;

    // The parent is a real API/engine session in the project; only its delegated children are seeded.
    const parentName = `${records.prefix} parent`;
    const createdParent = await api.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: 'coding-agent', cwd: directory, name: parentName, projectId, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }),
    });
    const parentRow = await createdParent.json() as Row;
    expect(createdParent.status, `the owned parent session must start: ${JSON.stringify(parentRow)}`).toBe(201);
    expect(parentRow).toMatchObject({ name: parentName, cwd: directory, projectId, parentSessionId: null });
    const parent = { id: String(parentRow.id), name: parentName };
    const children = Array.from({ length: CHILDREN }, (_, index) => ({ id: randomUUID(), name: `${records.prefix} child ${String(index).padStart(3, '0')}` }));
    // Cleanup deletes in insertion order: children before their parent, and a partial seed is still reclaimed.
    for (const row of [...children, parent]) records.remember(row);
    const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb;
    const db = new Database(manifest.dbPath, { fileMustExist: true });
    try {
      const insert = db.prepare(`INSERT INTO agent_sessions
        (id, agent_kind, profile_id, status, cwd, name, project_id, parent_session_id, owner_user_id,
         category, is_system, delegation_depth, last_activity_at, created_at, updated_at)
        VALUES (?, 'coding-agent', 'coding-agent', 'idle', ?, ?, ?, ?, ?, 'chat', 0, ?, ?, ?, ?)`);
      const now = Date.now();
      db.transaction(() => {
        // Strictly decreasing activity fixes the API order: child 000 newest, child 104 oldest.
        for (const [index, child] of children.entries()) {
          const childAt = new Date(now - (index + 1) * 1_000).toISOString();
          expect(insert.run(child.id, directory, child.name, projectId, parent.id, manifest.ownerUserId, 1, childAt, childAt, childAt).changes).toBe(1);
        }
      })();
    } finally {
      db.close();
    }
    const childIds: string[] = children.map(child => child.id);
    const assertChildPage = (body: HistoryPage, expected: string[], hasMore: boolean) => {
      expect(body.sessions.map(row => row.id), 'child page order and boundary').toEqual(expected);
      for (const row of body.sessions) {
        expect(row, 'every child keeps its owned ancestry and project').toMatchObject({ parentSessionId: parent.id, projectId, ownerUserId: manifest.ownerUserId, category: 'chat' });
      }
      expect(body.ancestors.map(row => row.id), 'each child page carries exactly its parent ancestor').toEqual([parent.id]);
      expect(body.ancestors[0]).toMatchObject({ id: parent.id, projectId, parentSessionId: null, childCount: CHILDREN, hasChildren: true });
      expect(body.pageInfo).toMatchObject({ limit: PAGE, hasMore });
      if (hasMore) expect(body.pageInfo.nextCursor).toEqual(expect.any(String));
      else expect(body.pageInfo.nextCursor).toBeNull();
    };

    const historyResponse = (match: (query: URLSearchParams) => boolean) => page.waitForResponse(response => {
      if (response.request().method() !== 'GET') return false;
      const url = new URL(response.url());
      return url.origin === API && url.pathname === '/agent-sessions' && url.searchParams.get('limit') === String(PAGE)
        && url.searchParams.get('scope') === 'chats' && !url.searchParams.has('archivedOnly') && !url.searchParams.has('search') && match(url.searchParams);
    }, { timeout: 20_000 });
    const rootPending = historyResponse(query => !query.has('parentId') && !query.has('cursor'));
    await page.reload();
    const rootResponse = await rootPending;
    await assertResponse(rootResponse, 'GET', '/agent-sessions', 200);
    const root = await rootResponse.json() as HistoryPage;
    expect(root.sessions.find(row => row.id === parent.id), 'the root page lists the parent with its exact child count')
      .toMatchObject({ projectId, parentSessionId: null, childCount: CHILDREN, hasChildren: true });
    expect(root.sessions.filter(row => childIds.includes(row.id)), 'children never appear as roots').toEqual([]);

    const toggle = page.getByTestId(`group-project-${projectId}`);
    await expect(toggle).toBeVisible();
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    const group = page.locator('section.session-group').filter({ has: toggle });
    await expect(group.getByTestId(`session-${parent.id}`)).toBeVisible();
    const disclosure = page.getByTestId(`subagents-${parent.id}`);
    await expect(disclosure).toHaveAttribute('aria-label', `${parent.name}: ${CHILDREN} subagents`);
    if (await disclosure.getAttribute('aria-expanded') !== 'true') await disclosure.click();
    const childList = page.locator(`[id="subagent-children-${parent.id}"]`);
    const loadChildren = childList.locator(`button.rail-load-children[data-load-parent="${parent.id}"]`);
    const renderedChildren = childList.locator('button.child-session');

    const firstPending = historyResponse(query => query.get('parentId') === parent.id && !query.has('cursor'));
    await expect(loadChildren).toContainText('Load subagents');
    await loadChildren.click();
    const firstResponse = await firstPending;
    await assertResponse(firstResponse, 'GET', '/agent-sessions', 200);
    const first = await firstResponse.json() as HistoryPage;
    assertChildPage(first, childIds.slice(0, PAGE), true);
    await expect(renderedChildren).toHaveCount(PAGE);
    await expect(loadChildren).toContainText('Load more subagents');

    const secondPending = historyResponse(query => query.get('parentId') === parent.id && query.get('cursor') === first.pageInfo.nextCursor);
    await loadChildren.click();
    const secondResponse = await secondPending;
    await assertResponse(secondResponse, 'GET', '/agent-sessions', 200);
    assertChildPage(await secondResponse.json() as HistoryPage, childIds.slice(PAGE), false);
    await expect(renderedChildren).toHaveCount(CHILDREN);
    await expect(loadChildren).toHaveCount(0);

    const rendered = await page.evaluate(({ parentId, groupTestId }) => {
      const rowIds = (scope: ParentNode | null | undefined) => scope
        ? [...scope.querySelectorAll('button.session-row, button.child-session')].map(element => element.getAttribute('data-testid')?.replace(/^session-/, '') ?? '')
        : [];
      const container = document.getElementById(`subagent-children-${parentId}`);
      const section = document.querySelector(`[data-testid="${groupTestId}"]`)?.closest('section.session-group');
      return { children: rowIds(container), group: rowIds(section), everywhere: rowIds(document), nested: Boolean(section && container && section.contains(container)) };
    }, { parentId: parent.id, groupTestId: `group-project-${projectId}` });
    expect(rendered.nested, 'the child list renders inside the parent project group').toBe(true);
    expect([...rendered.children].sort(), 'both pages render every child under the parent exactly once').toEqual([...childIds].sort());
    expect(rendered.everywhere.filter(id => id === parent.id || childIds.includes(id)).sort(), 'no seeded row is rendered twice or outside the tree')
      .toEqual([parent.id, ...childIds].sort());
    expect([...rendered.group].sort(), 'the project group holds exactly this owned tree').toEqual([parent.id, ...childIds].sort());
    await expect(toggle.locator('small')).toHaveText(String(CHILDREN + 1));
  } finally {
    const cleanupErrors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { cleanupErrors.push(error); }
    try { await records.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (records.api && projectId && directory) {
      try {
        const owned = (await records.api.json<Array<{ id: string; name: string; cwd: string }>>('/projects?includeArchived=true'))
          .filter(row => row.id === projectId && row.name === records.prefix && row.cwd === directory);
        expect(owned, 'refusing to delete a project without this test nonce').toHaveLength(1);
        const removed = await records.api.fetch(`/projects/${encodeURIComponent(projectId)}`, { method: 'DELETE' });
        expect(removed.status, 'owned project cleanup must succeed after owned session cleanup').toBe(204);
      } catch (error) { cleanupErrors.push(error); }
    }
    if (directory && cleanupErrors.length === 0) {
      try { await rm(directory, { recursive: true }); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'owned child-pagination cleanup failed');
  }
});

test('[P0] sessions: blank names, cancel and reload cannot allocate an unnamed session @tier:no-model', async ({ page, sessions }) => {
  // Catches validation/cancel paths allocating a durable session before the user chooses Start.
  await sessions.open();
  const writes: string[] = [];
  page.on('request', request => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/agent-sessions') writes.push(request.postData() ?? ''); });
  await sessions.prepare();
  await page.getByTestId('advanced-name').fill('');
  await expect(page.getByTestId('advanced-create')).toBeDisabled();
  await page.getByTestId('advanced-name').fill('   ');
  await expect(page.getByTestId('advanced-create')).toBeDisabled();
  await page.getByTestId('advanced-name').fill(`${sessions.prefix} cancelled`);
  await page.getByTestId('advanced-session-dialog-close').click();
  await sessions.prepare(' reload');
  await page.reload();
  await expect(page.getByTestId('advanced-session-dialog')).toHaveCount(0);
  expect((await sessions.list()).filter(row => sessions.owns(row.name))).toEqual([]);
  expect(writes).toEqual([]);
});

test('[P0] sessions: failed creation keeps the name and permits recovery @tier:no-model', async ({ page, sessions }) => {
  // Catches a rejected create closing the form, losing the draft, or adding an optimistic orphan to the rail.
  await sessions.open();
  await sessions.prepare();
  const fail = async (route: import('@playwright/test').Route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await route.fulfill({ status: 503, json: { error: { code: 'SMOKE_UNAVAILABLE', message: '[smoke] temporary session outage' } } });
  };
  await page.route('**/agent-sessions', fail);
  const failed = responseFor(page, 'POST', '/agent-sessions');
  await page.getByTestId('advanced-create').click();
  await assertResponse(await failed, 'POST', '/agent-sessions', 503);
  await expect(page.getByTestId('advanced-error')).toContainText('Something went wrong');
  await expect(page.getByTestId('advanced-name')).toHaveValue(sessions.prefix);
  expect((await sessions.list()).filter(row => sessions.owns(row.name))).toEqual([]);
  await page.unroute('**/agent-sessions', fail);
  await page.getByTestId('advanced-session-dialog-close').click();
  const row = await sessions.create(' retry');
  await expect(page.getByTestId(`session-${row.id}`)).toContainText(String(row.name));
  expect(await sessions.read(row.id)).toMatchObject({ name: row.name });
});

test('[P0] sessions: long Unicode name persists without truncating stored identity @tier:no-model', async ({ page, sessions }) => {
  // Catches UI or API truncation changing the identity/name after a reload.
  await sessions.open();
  const suffix = ` ${'long café 😀 '.repeat(60)}`.trimEnd();
  const row = await sessions.create(suffix);
  expect(await sessions.read(row.id)).toMatchObject({ name: sessions.prefix + suffix });
  expect(localRows('SELECT name FROM agent_sessions WHERE id=?', row.id)).toMatchObject([{ name: sessions.prefix + suffix }]);
  await page.reload();
  await expect(page.getByTestId(`session-${row.id}`)).toContainText(sessions.prefix);
  expect(await sessions.read(row.id)).toMatchObject({ name: sessions.prefix + suffix });
});

test('[P0] sessions: cancel permanent deletion leaves the owned session intact @tier:no-model', async ({ page, sessions }) => {
  // Catches deleting on menu activation rather than on deliberate confirmation.
  await sessions.open();
  const row = await sessions.create();
  await page.getByTestId(`session-menu-${row.id}`).click();
  await page.getByTestId(`delete-${row.id}`).click();
  await page.getByTestId('delete-session-dialog-close').click();
  await page.reload();
  await expect(page.getByTestId(`session-${row.id}`)).toContainText(sessions.prefix);
  expect(await sessions.read(row.id)).toMatchObject({ name: sessions.prefix });
  expect(localRows('SELECT id FROM agent_sessions WHERE id=?', row.id)).toHaveLength(1);
});
