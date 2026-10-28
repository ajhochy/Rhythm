import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, OwnedRecords, test, type Row } from './feature-test';
import { companionFixture, storeHashes } from './helpers/w2-companions-fixture';
import { w2EngineJson, w2EnsureRhythmMcp, w2Fixture } from './helpers/w2-memory-shared';
import {
  addDayflowCards, DAYFLOW_SEARCH_ENGINE_TOOL, DayflowToolTransport, fixtureDayflowJournal, removeDayflowCards, type DayflowToolStep,
} from './helpers/w3-companions-dayflow-transport';

// The receiving path: a UI-committed Dayflow import is released to an agent only through the signed
// rhythm_search_dayflow_activity tool inside a chat of the consented owner/project (generic memory injection
// withholds Dayflow by design: utils/generic_memory_admission.ts). The model is the scripted loopback.

function statusValue(page: Page, term: string) {
  return page.getByTestId('dayflow-status').locator('div').filter({ has: page.locator('dt', { hasText: new RegExp(`^${term}$`) }) }).locator('dd');
}

async function openDayflowSettings(page: Page) {
  await page.goto('rhythm://app/index.html#/settings?settingsSection=dayflow');
  await expect(page.getByTestId('dayflow-settings')).toBeVisible({ timeout: 30_000 });
}

async function ownedIds(page: Page) {
  return page.locator('[data-testid^="dayflow-forget-"]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-testid')!.slice('dayflow-forget-'.length)));
}

/** One card on yesterday (UTC), inside the automatic window (today plus two prior days) the evidence reader admits,
 * in the fixture's shared journal: an earlier import in this fixture (packaged-w2-companions-dayflow.spec.ts) leaves a
 * ledger tombstone, after which the product refuses any other journal identity (see fixtureDayflowJournal). */
async function addCard(fixtureRoot: string, token: string) {
  const journal = await fixtureDayflowJournal(fixtureRoot);
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const start = Math.floor(Date.parse(`${day}T12:00:00Z`) / 1000);
  const cards = addDayflowCards(journal, [{ start, title: `[smoke] ${token}`, summary: `[smoke] ${token} rehearsal planning` }]);
  return { journal, day, cards };
}

async function sendInSession(page: Page, sessionId: string, prompt: string) {
  await page.goto(`rhythm://app/index.html#/agents?sessionId=${encodeURIComponent(sessionId)}`);
  await page.reload();
  await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
}

function within<T>(promise: Promise<T>, transport: DayflowToolTransport, label: string, ms = 90_000): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} did not happen within ${ms}ms (${transport.diagnostics()})`)), ms))]);
}

test('[AI GAP:DAYFLOW-03] a UI-committed Dayflow import reaches the provider input of a real agent turn through the signed Dayflow tool in the consented project, and not in an unconsented chat @tier:no-model', async ({ page }) => {
  // Bug: a committed observation never reaches the receiving chat (consent/anchor/receiving authority broken end to
  // end), or the same tool in a chat outside the consented owner/project returns the observation (scope leak).
  test.setTimeout(600_000);
  const fixture = companionFixture('Dayflow receiving context');
  const { token: actorToken } = w2Fixture(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!);
  const nonce = randomUUID().slice(0, 8);
  const token = `Dayflow receiving card ${nonce}`;
  const { journal, day, cards } = await addCard(fixture.fixtureRoot, token);
  const before = await storeHashes([journal]);
  const records = new OwnedRecords(page, 'sessions', 'dayflow-receiving');
  const projectName = records.prefix;
  const projectDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-receiving-project-'));
  const controlDir = await mkdtemp(path.join(fixture.fixtureRoot, 'dayflow-receiving-control-'));
  await chmod(projectDir, 0o700);
  await chmod(controlDir, 0o700);
  const section = page.getByTestId('dayflow-settings');
  const notice = section.getByRole('alert');
  let transport: DayflowToolTransport | undefined;
  let projectId: string | undefined;
  let consentScope: { sessionId: string; projectId: string } | undefined;
  let enabled = false;
  let consented = false;
  let imported: string | undefined;
  let failure: unknown;
  const consent = (action: 'grant' | 'revoke') => records.api!.fetch('/dayflow-agent/source-consent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ schemaVersion: 1, action, ...consentScope! }),
  });
  const createChat = async (suffix: string, cwd: string, project?: string) => {
    const created = await records.api!.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: transport!.profileId, cwd, ...(project ? { projectId: project } : {}), name: `${records.prefix} ${suffix}`, modelMode: 'fixed', permissionMode: 'default' }),
    });
    expect(created.status, `${suffix} chat must start`).toBe(201);
    const row = await created.json() as Row & { projectId?: string | null };
    records.remember(row);
    const pinned = await records.api!.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: transport!.providerId, modelId: transport!.modelId }),
    });
    expect(pinned.status, `${suffix}: the scripted model must pin onto the chat`).toBe(200);
    return row;
  };
  try {
    await records.open();
    const createdProject = await records.api!.fetch('/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: projectName, cwd: projectDir }),
    });
    const project = await createdProject.json() as { id?: string; name?: string; cwd?: string };
    if (project.id && project.name === projectName && project.cwd === projectDir) projectId = project.id;
    expect(createdProject.status, 'owned consent project').toBe(201);

    transport = new DayflowToolTransport(records.api!);
    await transport.start(records.prefix);
    await transport.allowDayflowSearch();
    // The provider registration bounced the engine; reconnect the rhythm MCP before any turn needs its tools.
    await w2EnsureRhythmMcp(page, actorToken);
    await expect.poll(async () => (await w2EngineJson<string[]>('/mcp/tools').catch(() => [] as string[])).includes(DAYFLOW_SEARCH_ENGINE_TOOL),
      { timeout: 60_000, message: `the restarted engine must serve ${DAYFLOW_SEARCH_ENGINE_TOOL}` }).toBe(true);
    const receiver = await createChat('receiver', projectDir, projectId);
    expect(receiver.projectId, 'the receiving chat must belong to the owned project').toBe(projectId);
    const control = await createChat('unconsented control', controlDir);
    expect(control.projectId ?? null, 'the control chat must be outside the consented project').toBeNull();
    consentScope = { sessionId: String(receiver.id), projectId: projectId! };

    // The real UI import, as in packaged-w2-companions-dayflow.spec.ts: automatic import on (a grant needs the
    // qualification binding it creates), consent granted after the last configuration save.
    await openDayflowSettings(page);
    await expect(statusValue(page, 'State'), 'UNVERIFIED: Dayflow is already enabled in this fixture').toHaveText('Off', { timeout: 30_000 });
    const ownedBefore = await ownedIds(page);
    await page.getByTestId('dayflow-bundle-path').fill(journal);
    await page.getByTestId('dayflow-check-source').click();
    await expect(notice).toHaveText('Journal verified. Save configuration before enabling.');
    await page.getByTestId('dayflow-timezone').fill('UTC');
    await page.getByTestId('dayflow-save').click();
    await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
    await page.getByTestId('dayflow-enable').click();
    enabled = true;
    await expect(notice).toHaveText('Manual Dayflow integration enabled.');
    await page.getByTestId('dayflow-automatic-import').check();
    await page.getByTestId('dayflow-save').click();
    await expect(notice).toHaveText('Dayflow configuration saved and source status refreshed.');
    await expect(statusValue(page, 'Automatic import')).toHaveText('On');
    expect((await consent('grant')).status, 'authenticated Dayflow source consent').toBe(202);
    consented = true;

    await page.getByTestId('dayflow-date').fill(day);
    await page.getByTestId('dayflow-preview').click();
    const results = page.getByTestId('dayflow-preview-results');
    await expect(results).toContainText(token);
    const card = results.locator('label').filter({ hasText: token }).getByRole('checkbox');
    const candidateId = (await card.getAttribute('data-testid'))!.slice('dayflow-candidate-'.length);
    await card.check();
    await page.getByTestId('dayflow-import').click();
    await expect(notice, 'the selected card must commit').toHaveText(`${candidateId}: imported`);
    const added = (await ownedIds(page)).filter(id => !ownedBefore.includes(id));
    expect(added, 'exactly one new owned observation').toHaveLength(1);
    imported = added[0];

    // Receiving chat: the scripted model calls the signed Dayflow search; the provider input that continues the
    // turn must carry the committed observation.
    const positive: DayflowToolStep = transport.searchStep(`${records.prefix} RECEIVE`, token, `RECEIVED ${nonce}`);
    await sendInSession(page, String(receiver.id), positive.prompt);
    const received = await within(positive.continued, transport, 'the receiving chat continuation');
    // MCP tools are lazy: the engine offers only its mcp_dispatch control tool, whose catalog lists the granted tool.
    expect(positive.offeredTools, 'the engine must offer its MCP dispatcher to the receiving chat').toContain('mcp_dispatch');
    expect(positive.dispatcherCatalog, `the dispatcher must list ${DAYFLOW_SEARCH_ENGINE_TOOL}`).toContain(`<name>${DAYFLOW_SEARCH_ENGINE_TOOL}</name>`);
    expect(received, `the committed observation must reach the receiving turn's provider input (${transport.diagnostics()})`).toContain(token);
    await expect(page.getByTestId('transcript').getByText(`RECEIVED ${nonce}`, { exact: true })).toHaveCount(1, { timeout: 30_000 });

    // Control chat outside the consented owner/project: the same tool must release nothing.
    const negative = transport.searchStep(`${records.prefix} CONTROL`, token, `CONTROL ${nonce}`);
    await sendInSession(page, String(control.id), negative.prompt);
    const withheld = await within(negative.continued, transport, 'the control chat continuation');
    expect(negative.offeredTools).toContain('mcp_dispatch');
    expect(negative.dispatcherCatalog).toContain(`<name>${DAYFLOW_SEARCH_ENGINE_TOOL}</name>`);
    expect(withheld, 'an unconsented chat must never receive the observation').not.toContain(token);
    expect(transport.unexpected, 'no unscripted turn may reach the receiver').toEqual([]);
    expect(await storeHashes([journal]), 'import and receiving must not write the journal').toEqual(before);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => { try { await step(); } catch (error) { errors.push(error); } };
    if (imported || consented || enabled) await attempt(() => openDayflowSettings(page));
    if (imported) await attempt(async () => {
      const button = page.getByTestId(`dayflow-forget-${imported}`);
      page.once('dialog', dialog => void dialog.accept());
      await button.click();
      await expect(button, 'the owned observation must be forgotten').toHaveCount(0, { timeout: 30_000 });
    });
    if (consented) await attempt(async () => expect((await consent('revoke')).status, 'consent revocation').toBe(202));
    if (enabled) await attempt(async () => {
      await page.getByTestId('dayflow-disable').click();
      await expect(notice).toHaveText('Dayflow disabled. Existing observations remain available to forget.');
    });
    // Only this test's own card; the journal file (its bound identity) stays for the next spec in the fixture.
    await attempt(async () => removeDayflowCards(journal, cards));
    await attempt(() => records.cleanup({ keepDirectory: true }));
    if (transport) await attempt(() => transport!.cleanup());
    if (records.api) await attempt(async () => {
      type Project = { id: string; name: string; cwd: string };
      const owned = (await records.api!.json<Project[]>('/projects?includeArchived=true')).filter(row => row.name === projectName && row.cwd === projectDir);
      if (projectId) expect(owned.map(row => row.id)).toContain(projectId);
      for (const row of owned) expect((await records.api!.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' })).status, 'owned project deletion').toBe(204);
    });
    for (const directory of [projectDir, controlDir]) await rm(directory, { recursive: true, force: true });
    if (errors.length && failure === undefined) throw new AggregateError(errors, 'Dayflow receiving cleanup failed');
  }
});
