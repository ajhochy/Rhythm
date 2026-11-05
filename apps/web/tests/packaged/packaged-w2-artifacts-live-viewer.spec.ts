import { createHash, randomUUID } from 'node:crypto';
import { test as unverified, type Page, type Request } from '@playwright/test';
import { test, expect, expectOwnedApiErrorLine, API, OwnedRecords, assertResponse, localRows, responseFor } from './feature-test';
import { hardDeleteOwnedLiveArtifact, privateActor, restoreArtifactTabs } from './helpers/w2-research-owned';
import { W2Dir, W2Profiles, w2AssertOwner, w2EnsureLuna, w2LunaTest, w2EnsureRhythmMcp, w2Fixture, w2Loan, w2PinnedSession, w2ProjectedRules,
  w2WaitTurn } from './helpers/w2-memory-shared';

// The real artifact store, the packaged sandboxed frame and its closed host bridge; nothing is routed.
// A second viewer identity is not exercised: the fixture provisions exactly one signed-in synthetic
// actor and no second bearer, so cross-identity tab preferences and collaborator access stay unproven.
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const titles = {
  viewer: '[AI GAP:live-artifact-viewer-and-sharing] real store artifact renders sandboxed, saves bridge state, refuses undeclared capability, shares and tombstones @tier:no-model',
  capability: '[AI GAP:live-artifact-viewer-and-sharing] declared PCO capability is requested through the owner-bound route and reports a disconnected account @tier:no-model',
  mcp: '[AI GAP:live-artifact-viewer-and-sharing] the bundled MCP tool reads the owned artifact inside a real engine turn @tier:paid-model',
};

// Runs inside the artifact frame; its only reach is window.rhythm.request. Progress is shown after
// every step so a dropped request is visible as the exact step that never answered.
const bridgeScript = (marker: string) => `(async function(){var out=document.getElementById('out');var log=[];var show=function(){out.textContent=log.join('|')};
try{await rhythm.request('pco.services.read',{operation:'list_service_types'});log.push('pco:allowed')}catch(e){log.push('pco:'+e)}show();
try{var s=await rhythm.request('state.get');log.push('get:'+s.stateRevision+':'+JSON.stringify(s.state));show();
if(s.stateRevision===1){var u=await rhythm.request('state.update',{expectedStateRevision:1,state:{marker:${JSON.stringify(marker)}}});log.push('update:'+u.stateRevision);show();
var a=await rhythm.request('state.get');log.push('after:'+a.stateRevision+':'+JSON.stringify(a.state));show();}}
catch(e){log.push('state-error:'+e);show()}})();`;

async function createOwned(title: string, marker: string, declaredCapabilities: string[] = []) {
  const { api, manifest } = privateActor();
  const me = await api.json<{ user: { id: number; artifactTabIds: string[] }; workspace: { id: number } }>('/auth/me');
  expect(me.user).toMatchObject({ id: manifest.ownerUserId, artifactTabIds: [] });
  const bundle = { html: `<!doctype html><html><head><title>${title}</title></head><body><main id="out">pending</main></body></html>`, css: '', js: bridgeScript(marker) };
  const state = { seed: marker };
  const response = await api.fetch('/live-artifacts', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'html', title, workspaceId: me.workspace.id, visibility: 'private', bundle, state, declaredCapabilities }) });
  expect(response.status).toBe(201);
  const created = await response.json() as { id: string; ownerUserId: number; currentBundleHash: string; declaredCapabilities: string[] };
  expect(created).toMatchObject({ ownerUserId: manifest.ownerUserId, currentBundleHash: sha(JSON.stringify(bundle)), declaredCapabilities });
  return { id: created.id, bundle, state };
}

function watchCapabilityRequests(page: Page, id: string) {
  const seen: Request[] = [];
  const listener = (request: Request) => { if (new URL(request.url()).pathname.startsWith(`/live-artifacts/${id}/capabilities/`)) seen.push(request); };
  page.on('request', listener);
  return { seen, stop: () => page.off('request', listener) };
}

async function openTab(page: Page, id: string) {
  const prefs = responseFor(page, 'PATCH', '/users/me/preferences');
  await page.goto(`rhythm://app/index.html#/dashboard?artifactId=${id}`);
  await assertResponse(await prefs, 'PATCH', '/users/me/preferences', 200);
  const surface = page.locator(`[data-testid="live-artifact-surface"][data-artifact-id="${id}"]`);
  await expect(surface.getByTestId('live-artifact-frame')).toHaveAttribute('sandbox', 'allow-scripts');
  return { surface, frame: page.frameLocator(`[data-testid="live-artifact-surface"][data-artifact-id="${id}"] [data-testid="live-artifact-frame"]`) };
}

async function cleanup(page: Page, ids: Set<string>, titles: string[]) {
  const { api, manifest } = privateActor();
  const failures: unknown[] = [];
  await page.goto('rhythm://app/index.html#/tasks').catch(error => failures.push(error));
  try { await restoreArtifactTabs(api, ids); } catch (error) { failures.push(error); }
  // The mounted shell keeps its own tab list and writes it back on the next tab change; reload so it re-reads the
  // cleared server preference instead of re-saving this test's deleted tab into the next test.
  await page.reload().catch(error => failures.push(error));
  for (const row of localRows(`SELECT id,owner_user_id FROM live_artifacts WHERE title IN (${titles.map(() => '?').join(',')})`, ...titles))
    if (row.owner_user_id === manifest.ownerUserId) ids.add(String(row.id));
  for (const id of ids) {
    try { await hardDeleteOwnedLiveArtifact(api, manifest, id, titles); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures, 'Nonce-owned live artifact cleanup failed');
}

if (!manifestPath) {
  for (const title of Object.values(titles)) unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(titles.viewer, async ({ page }) => {
    // Bug: the frame bridge writing state for the wrong actor/revision, an undeclared capability that still
    // reaches the network, a lost tab preference, or a deleted artifact that keeps rendering stale content.
    test.setTimeout(150_000);
    const { api, manifest, token } = privateActor();
    const nonce = randomUUID();
    const title = `[smoke] w2 live artifact ${nonce}`;
    const marker = `marker-${nonce}`;
    const ids = new Set<string>();
    let watch: ReturnType<typeof watchCapabilityRequests> | undefined;
    try {
      const { id, state } = await createOwned(title, marker);
      ids.add(id);
      watch = watchCapabilityRequests(page, id);
      const saved = page.waitForResponse(response => response.request().method() === 'PUT' && new URL(response.url()).pathname === `/live-artifacts/${id}/state`, { timeout: 30_000 });
      const { surface, frame } = await openTab(page, id);
      const put = await saved;
      expect(put.status()).toBe(200);
      expect(new URL(put.url()).origin).toBe(API);
      expect(put.request().headers().authorization).toBe(`Bearer ${token}`);
      expect(put.request().postDataJSON()).toEqual({ expectedStateRevision: 1, state: { marker } });
      const refused = /^pco:(Error: )?capability_not_declared\|/;
      await expect(frame.locator('#out')).toContainText(`|get:1:${JSON.stringify(state)}|update:2`);
      await expect(frame.locator('#out')).toHaveText(refused);
      // Regression caught: the host re-keyed its bridge effect on the revision bump from state.update and
      // closed the document's port, so the same document's next request was silently dropped.
      await expect(frame.locator('#out'), 'a document must keep its bridge after its own state.update')
        .toContainText(`|after:2:${JSON.stringify({ marker })}`, { timeout: 10_000 });
      expect(watch.seen, 'an undeclared capability must never reach the network').toEqual([]);
      expect(localRows('SELECT current_state_revision,visibility,deleted_at FROM live_artifacts WHERE id=?', id))
        .toEqual([{ current_state_revision: 2, visibility: 'private', deleted_at: null }]);
      expect(localRows('SELECT revision,hash,actor_user_id FROM live_artifact_state_revisions WHERE artifact_id=? ORDER BY revision', id)).toEqual([
        { revision: 1, hash: sha(JSON.stringify(state)), actor_user_id: manifest.ownerUserId },
        { revision: 2, hash: sha(JSON.stringify({ marker })), actor_user_id: manifest.ownerUserId },
      ]);
      expect((await api.json<{ state: unknown }>(`/live-artifacts/${id}`)).state).toEqual({ marker });
      expect((await api.json<{ user: { artifactTabIds: string[] } }>('/auth/me')).user.artifactTabIds).toEqual([id]);

      // The tab preference is per identity and durable: a fresh document restores it and re-renders the saved state.
      await page.goto('rhythm://app/index.html#/dashboard');
      await page.reload();
      // Regression caught: Electron's currentSession handed the renderer the user frozen at sign-in, so
      // artifactTabIds saved during the session were lost on reload; main.tsx now re-reads /auth/me.
      await expect(page.locator(`[role="tab"][data-artifact-id="${id}"]`), 'a reload must restore this identity\'s persisted artifact tab')
        .toHaveAttribute('aria-label', title);
      await page.locator(`[role="tab"][data-artifact-id="${id}"]`).click();
      await expect(frame.locator('#out')).toHaveText(refused);
      await expect(frame.locator('#out')).toContainText(`|get:2:${JSON.stringify({ marker })}`);
      expect(localRows('SELECT current_state_revision FROM live_artifacts WHERE id=?', id)).toEqual([{ current_state_revision: 2 }]);

      await surface.getByRole('button', { name: 'Sharing', exact: true }).click();
      const dialog = page.getByTestId('live-artifact-sharing');
      const patched = responseFor(page, 'PATCH', `/live-artifacts/${id}`);
      await dialog.getByLabel('Visibility').selectOption('organization');
      const patch = await patched;
      await assertResponse(patch, 'PATCH', `/live-artifacts/${id}`, 200);
      expect(patch.request().postDataJSON()).toEqual({ visibility: 'organization' });
      await page.keyboard.press('Escape');
      await expect(surface).toContainText('· organization');
      expect(localRows('SELECT visibility FROM live_artifacts WHERE id=?', id)).toEqual([{ visibility: 'organization' }]);
      expect(localRows('SELECT user_id FROM live_artifact_collaborators WHERE artifact_id=?', id)).toEqual([]);

      expect((await api.fetch(`/live-artifacts/${id}`, { method: 'DELETE' })).status).toBe(204);
      const tombstone = responseFor(page, 'GET', `/live-artifacts/${id}`);
      await surface.getByRole('button', { name: 'Reload', exact: true }).click();
      await assertResponse(await tombstone, 'GET', `/live-artifacts/${id}`, 410);
      await expect(surface.getByText('This live artifact was deleted.', { exact: true })).toBeVisible();
      await expect(surface.getByTestId('live-artifact-frame')).toHaveCount(0);
      expect((await api.fetch(`/live-artifacts/${id}/render`)).status).toBe(410);
      expect(localRows('SELECT deleted_at FROM live_artifacts WHERE id=?', id)[0]?.deleted_at).toEqual(expect.any(String));
      expect(watch.seen).toEqual([]);
    } finally {
      watch?.stop();
      await cleanup(page, ids, [title]);
    }
  });

  test(titles.capability, async ({ page }) => {
    // Bug: a declared capability request that bypasses the owner-bound route (or leaks into the frame as success).
    test.setTimeout(120_000);
    const { manifest, token } = privateActor();
    const nonce = randomUUID();
    const title = `[smoke] w2 capability artifact ${nonce}`;
    const ids = new Set<string>();
    try {
      const { id } = await createOwned(title, `marker-${nonce}`, ['pco.services.read']);
      ids.add(id);
      const route = `/live-artifacts/${id}/capabilities/pco.services.read`;
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled pco_not_connected POST ${route} — Planning Center is not connected { authUserId: ${manifest.ownerUserId} }`);
      const requested = responseFor(page, 'POST', route);
      const { frame } = await openTab(page, id);
      const response = await requested;
      expect(response.status()).toBe(400);
      expect(new URL(response.url()).origin).toBe(API);
      expect(response.request().headers().authorization).toBe(`Bearer ${token}`);
      expect(response.request().postDataJSON()).toEqual({ operation: 'list_service_types' });
      expect(await response.json()).toEqual({ error: { code: 'pco_not_connected', message: 'Planning Center is not connected' } });
      // The host relays the API's stable error code to the frame, never a success.
      await expect(frame.locator('#out')).toHaveText(/^pco:(Error: )?pco_not_connected\|/);
    } finally { await cleanup(page, ids, [title]); }
  });

  w2LunaTest(titles.mcp, async ({ page }) => {
    // Bug: the agent-facing live-artifact tool reading a different actor's store, or a stale revision.
    // The tool reaches the model only through the lazy MCP dispatcher of a profile whose scope grants it;
    // the fixture's ordinary profiles grant no rhythm tools, so this case owns an exact one-tool profile.
    test.setTimeout(240_000);
    const fixture = w2Fixture(manifestPath!);
    const hardStop = w2Loan(fixture.manifest, 150_000);
    await w2AssertOwner(fixture.api, fixture.manifest);
    await w2EnsureRhythmMcp(page, fixture.token);
    await w2EnsureLuna(fixture.api);
    const nonce = randomUUID();
    const short = nonce.replaceAll('-', '').slice(0, 10);
    const title = `[smoke] w2 mcp artifact ${nonce}`;
    const marker = `marker-${nonce}`;
    const ids = new Set<string>();
    const sessions = new OwnedRecords(page, 'sessions', `w2-live-artifact-${short}`);
    sessions.api = fixture.api;
    const profiles = new W2Profiles(fixture.api, `[smoke] w2 live artifact ${short} `);
    const cwd = new W2Dir(fixture.root, `w2-live-artifact-${short}-cwd`);
    const tool = 'rhythm_rhythm_get_live_artifact';
    try {
      const { id } = await createOwned(title, marker);
      ids.add(id);
      const profile = await profiles.create('reader', {
        corePermissionsJson: JSON.stringify({ bash: 'deny', edit: 'deny', write: 'deny', webfetch: 'deny', websearch: 'deny', task: 'deny',
          rhythm_delegate_async: 'deny', image_generation: 'deny', [tool]: 'allow' }),
        allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_get_live_artifact'] }), allowedSkillsJson: '[]',
        modelProvider: 'openai', modelId: 'gpt-6-luna' });
      await w2ProjectedRules(fixture.api, String(profile.id), cwd.path, rules =>
        ['bash', 'edit', 'webfetch', 'task'].every(name => rules.some(rule => rule.permission === name && rule.action === 'deny'))
        && rules.some(rule => rule.permission === tool && rule.action === 'allow'));
      const session = await w2PinnedSession(fixture.api, { name: `${sessions.prefix} reader`, profileId: String(profile.id), cwd: cwd.path });
      sessions.remember(session);
      const input = { action: 'execute', family: 'mcp', name: tool, arguments: { id } };
      const prompt = `${sessions.prefix} ${nonce}: Make exactly one mcp_dispatch call with this exact input: ${JSON.stringify(input)}. `
        + 'Do not search or describe first. Then reply with only the state.seed value it returned. No other tools.';
      const sent = await fixture.api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
      expect(sent.status, 'authenticated prompt into the owned session').toBe(202);
      const turn = await w2WaitTurn(session.sdkSessionId, cwd.path, prompt, Math.min(Date.now() + 150_000, hardStop));
      expect(turn.tools.every(part => part.tool === 'mcp_dispatch'), 'only the MCP dispatcher may run').toBe(true);
      const calls = turn.tools.filter(part => part.state?.input?.action === 'execute' && part.state.input.name === tool);
      expect(calls, 'the real engine turn must execute the bundled live-artifact tool exactly once').toHaveLength(1);
      expect(calls[0].state?.status, JSON.stringify([calls[0].state?.output ?? null, calls[0].state?.error ?? null])).toBe('completed');
      expect(calls[0].state?.input?.arguments).toEqual({ id });
      const output = typeof calls[0].state?.output === 'string' ? calls[0].state.output : JSON.stringify(calls[0].state?.output);
      expect(output).toContain(id);
      expect(output).toContain(title);
      expect(output).toContain(marker);
      expect(turn.text).toContain(marker);
    } finally {
      const errors: string[] = [];
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      await profiles.cleanup(errors);
      try { await cleanup(page, ids, [title]); } catch (error) { errors.push(`artifacts: ${String(error)}`); }
      if (!errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
      expect(errors, 'exact nonce-owned live-artifact MCP cleanup must complete').toEqual([]);
    }
  });
}
