import { test as unverified, type Page, type Request } from '@playwright/test';
import { test, expect, assertResponse, expectOwnedApiErrorLine, localRows, responseFor, type ObservedApi } from './feature-test';
import { aiSurfaces, openAiSurface } from './ai-surfaces';
import { manifestPathOrNull, privateActor, sha256, shortNonce, withFixtureDb, type Profile } from './helpers/w2-schedules-fixture';

type Projected = { name: string; prompt?: string };

const title = '[AI GAP:self-improvement-proposals-promotion] Review Queue: a pending approval survives a reload unsent, a double-clicked Confirm applies once, Revert is offered only once active, Cancel writes nothing, and Revert restores the exact preimage in the profile and the engine projection @tier:no-model';

/** Poll the live engine projection of one profile until its prompt satisfies `match`. */
async function projectedPrompt(api: ObservedApi, cwd: string, profileId: string, match: (prompt: string) => boolean, message: string) {
  let prompt = '';
  await expect.poll(async () => {
    const agents = await api.json<{ agents: Projected[] }>(`/agent-sessions/agents?full=1&cwd=${encodeURIComponent(cwd)}`);
    prompt = agents.agents.find(agent => agent.name === profileId)?.prompt ?? '';
    return match(prompt);
  }, { timeout: 30_000, message }).toBe(true);
  return prompt;
}

function listFor(page: Page, status: string) {
  const pending = page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/agent-org-proposals' && url.searchParams.get('status') === status;
  }, { timeout: 20_000 });
  void pending.catch(() => {});
  return pending;
}

/** Reload the queue, let its default (proposed) list land, then filter to `status`. */
async function reloadToStatus(page: Page, status: string, proposalId: string) {
  // The reload's own default list request can still be in flight when the filter changes; waiting for it
  // first (and matching the filtered request by its status param) keeps the two responses from being confused.
  const initial = listFor(page, 'proposed');
  await page.reload();
  await assertResponse(await initial, 'GET', '/agent-org-proposals', 200);
  const listed = listFor(page, status);
  await page.getByTestId('review-filter').selectOption(status);
  // Bug: a filter change that never requests the selected status (times out here).
  await assertResponse(await listed, 'GET', '/agent-org-proposals', 200);
  await page.getByTestId(`proposal-${proposalId}`).click();
  await expect(page.getByTestId(`proposal-${proposalId}-details`)).toContainText(`Deployment: ${status}`);
}

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught (journey O3 repeat-click, O8 revert, O9 interrupted decision): a reload that silently sends
  // or loses an open approval; a double-click applying twice or racing two decisions; Revert offered before
  // the change is active or sent on Cancel; a revert that leaves the applied prompt in the profile, restores
  // a different value, or leaves the engine projecting the applied prompt.
  // Seeded state: the guardrail window that settles a measuring change to "active" lasts days; the test
  // performs exactly the lifecycle's own settle transition (measuring -> active, event clear/not_needed).
  test.setTimeout(180_000);
  const { manifest, api } = await privateActor();
  const nonce = shortNonce();
  const profileId = `smoke-revert-${nonce}`;
  const label = `[smoke] revert target ${nonce}`;
  const original = `[smoke] ${nonce} original prompt; Revert must restore these exact bytes.`;
  const applied = `[smoke] ${nonce} APPLIED prompt from the approved proposal.`;
  const proposalId = `smoke-revert-proposal-${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const decisions: string[] = [];
  const onRequest = (request: Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  let createdProfile = false;
  let seeded = false;
  page.on('request', onRequest);
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'openai', modelId: 'gpt-6-luna',
        systemPrompt: original, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson: '{"*":"deny"}',
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;
    const before = await api.json<Profile>(`/agent-configs/${profileId}`);
    await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt.includes(original), 'the engine must project the original prompt');
    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,change_json,
      provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId, 'refine-config', 'low',
      'proposed', `[smoke] revert ${nonce}`, `[smoke] ${nonce} replace the prompt`, null, targetRef,
      JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: applied } }), null, `smoke-revert:${nonce}`,
      manifest.ownerUserId, now, now));
    seeded = true;

    // O9: an approval left open across a reload is never sent and remains available.
    await openAiSurface(page, aiSurfaces.find(item => item.slug === 'review')!);
    await page.getByTestId(`proposal-${proposalId}`).click();
    await page.getByTestId(`proposal-approve-${proposalId}`).click();
    await expect(page.getByTestId('proposal-confirm-dialog')).toBeVisible();
    await page.reload();
    await page.getByTestId(`proposal-${proposalId}`).click();
    await expect(page.getByTestId('proposal-confirm-dialog')).toHaveCount(0);
    await expect(page.getByTestId(`proposal-approve-${proposalId}`)).toBeEnabled();
    expect(decisions, 'a reload must not send the open decision').toEqual([]);
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?', proposalId))
      .toEqual([{ status: 'proposed', decided_by_user_id: null }]);

    // O3: a double-clicked Confirm applies exactly once, attributed to the signed-in human.
    const approving = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/approve`);
    await page.getByTestId(`proposal-approve-${proposalId}`).click();
    await page.getByTestId('proposal-confirm').dblclick();
    await assertResponse(await approving, 'POST', `/agent-org-proposals/${proposalId}/approve`, 200);
    await page.waitForTimeout(1_000);
    expect(decisions, 'one approval, never two').toEqual([`approve ${proposalId}`]);
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?', proposalId))
      .toEqual([{ status: 'measuring', decided_by_user_id: manifest.ownerUserId }]);
    const deployed = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(deployed.systemPrompt).toBe(applied);
    expect(deployed.revision).toBeGreaterThan(before.revision);
    await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt.includes(applied) && !prompt.includes(original),
      'the engine must project the applied prompt');

    // While measuring, the change is deployed but not revertible from the queue.
    await reloadToStatus(page, 'measuring', proposalId);
    await expect(page.getByTestId(`proposal-revert-${proposalId}`)).toHaveCount(0);

    // The lifecycle's settle transition (see header): measuring -> active.
    withFixtureDb(manifest, db => db.transaction(() => {
      if (db.prepare("UPDATE agent_org_post_apply_events SET guardrail_status='clear', revert_status='not_needed', updated_at=? WHERE proposal_id=? AND guardrail_status='monitoring'")
        .run(new Date().toISOString(), proposalId).changes !== 1) throw new Error('post-apply monitoring event missing');
      if (db.prepare("UPDATE agent_org_proposals SET status='active', revision=revision+1, updated_at=? WHERE id=? AND status='measuring' AND owner_user_id=?")
        .run(new Date().toISOString(), proposalId, manifest.ownerUserId).changes !== 1) throw new Error('proposal was not measuring');
    })());

    // O8: Revert is offered once active; Cancel writes nothing; Confirm restores the exact preimage.
    await reloadToStatus(page, 'active', proposalId);
    await page.getByTestId(`proposal-revert-${proposalId}`).click();
    const dialog = page.getByTestId('proposal-revert-dialog');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(decisions).toEqual([`approve ${proposalId}`]);
    expect((await api.json<Profile>(`/agent-configs/${profileId}`)).systemPrompt).toBe(applied);
    const reverting = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/revert`);
    await page.getByTestId(`proposal-revert-${proposalId}`).click();
    await page.getByTestId('proposal-revert-confirm').click();
    const reverted = await reverting;
    await assertResponse(reverted, 'POST', `/agent-org-proposals/${proposalId}/revert`, 200);
    expect(await reverted.json()).toMatchObject({ id: proposalId, status: 'reverted' });
    expect(decisions).toEqual([`approve ${proposalId}`, `revert ${proposalId}`]);
    const restored = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(sha256(restored.systemPrompt ?? '')).toBe(sha256(original));
    expect(restored).toMatchObject({ label, modelProvider: before.modelProvider, modelId: before.modelId,
      corePermissionsJson: before.corePermissionsJson, allowedMcpsJson: before.allowedMcpsJson, allowedSkillsJson: before.allowedSkillsJson });
    await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt.includes(original) && !prompt.includes(applied),
      'the engine must project the restored prompt');

    // Durable after a fresh document: reverted, with no further decision offered.
    await reloadToStatus(page, 'reverted', proposalId);
    for (const action of ['approve', 'reject', 'revert']) await expect(page.getByTestId(`proposal-${action}-${proposalId}`)).toHaveCount(0);
    expect(localRows('SELECT status FROM agent_org_proposals WHERE id=?', proposalId)).toEqual([{ status: 'reverted' }]);
  } finally {
    page.off('request', onRequest);
    const errors: string[] = [];
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        const row = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(proposalId);
        if (row && (row.target_ref !== targetRef || row.owner_user_id !== manifest.ownerUserId)) throw new Error('foreign proposal');
        // Every lifecycle row keyed to this exact nonce proposal (events, measurements, receipts), then the proposal.
        for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
          const columns = db.prepare(`PRAGMA table_info("${String(table.name)}")`).all().map(column => column.name);
          if (columns.includes('proposal_id')) db.prepare(`DELETE FROM "${String(table.name)}" WHERE proposal_id=?`).run(proposalId);
        }
        db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(proposalId, targetRef);
      })());
    } catch (error) { errors.push(`proposal: ${String(error)}`); }
    try {
      if (createdProfile) {
        const current = await api.json<Profile>(`/agent-configs/${profileId}`);
        if (current.label !== label) throw new Error('target label changed');
        const removed = await api.fetch(`/agent-configs/${profileId}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`profile delete returned ${removed.status}`);
      }
    } catch (error) { errors.push(`profile: ${String(error)}`); }
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});


const conflictTitle = '[AI GAP:self-improvement-proposals-promotion] O8: Revert after a later human prompt edit returns a visible conflict, leaves the exact human profile and projection unchanged, and never terminalizes the active proposal @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(conflictTitle, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(conflictTitle, async function runReviewRevertConflict({ page }) {
  // Regression caught: a successful apply does not authorize undo to overwrite a later human edit.
  // The original case above retains the independent successful-Revert control unchanged.
  // As above, only the owned monitoring event is settled to active; no model or clock hook is used.
  test.setTimeout(180_000);
  const { manifest, api } = await privateActor();
  const nonce = shortNonce();
  const profileId = `smoke-revert-conflict-${nonce}`;
  const label = `[smoke] revert conflict target ${nonce}`;
  const original = `[smoke] ${nonce} original prompt.`;
  const applied = `[smoke] ${nonce} approved prompt.`;
  const human = `[smoke] ${nonce} later human prompt; Revert must not replace it.`;
  const proposalId = `smoke-revert-conflict-proposal-${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const decisions: string[] = [];
  const onRequest = (request: Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  let createdProfile = false;
  let seeded = false;
  page.on('request', onRequest);
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'openai', modelId: 'gpt-6-luna',
        systemPrompt: original, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson: '{"*":"deny"}',
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;
    await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt.includes(original),
      'the engine must project the original conflict-control profile');
    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,change_json,
      provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId, 'refine-config', 'low',
      'proposed', `[smoke] revert conflict ${nonce}`, `[smoke] ${nonce} replace the owned prompt`, null, targetRef,
      JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: applied } }), null,
      `smoke-revert-conflict:${nonce}`, manifest.ownerUserId, now, now));
    seeded = true;
    await openAiSurface(page, aiSurfaces.find(item => item.slug === 'review')!);
    await page.getByTestId(`proposal-${proposalId}`).click();
    const approving = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/approve`);
    await page.getByTestId(`proposal-approve-${proposalId}`).click();
    await page.getByTestId('proposal-confirm').click();
    await assertResponse(await approving, 'POST', `/agent-org-proposals/${proposalId}/approve`, 200);
    expect(decisions).toEqual([`approve ${proposalId}`]);
    const deployed = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(deployed.systemPrompt).toBe(applied);
    const appliedRows = localRows('SELECT status,decided_by_user_id,before_snapshot_json FROM agent_org_proposals WHERE id=?', proposalId);
    expect(appliedRows).toHaveLength(1);
    expect(appliedRows[0]).toMatchObject({ status: 'measuring', decided_by_user_id: manifest.ownerUserId });
    expect(JSON.parse(String(appliedRows[0].before_snapshot_json))).toMatchObject({
      agentConfigId: profileId, field: 'system_prompt', priorValue: original, expectedAppliedValue: applied });
    await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt.includes(applied) && !prompt.includes(original),
      'the applied prompt must reach the real engine before the human edit');
    withFixtureDb(manifest, db => db.transaction(() => {
      if (db.prepare("UPDATE agent_org_post_apply_events SET guardrail_status='clear', revert_status='not_needed', updated_at=? WHERE proposal_id=? AND guardrail_status='monitoring'")
        .run(new Date().toISOString(), proposalId).changes !== 1) throw new Error('owned post-apply monitoring event missing');
      if (db.prepare("UPDATE agent_org_proposals SET status='active', revision=revision+1, updated_at=? WHERE id=? AND status='measuring' AND owner_user_id=?")
        .run(new Date().toISOString(), proposalId, manifest.ownerUserId).changes !== 1) throw new Error('owned proposal was not measuring');
    })());
    const edited = await api.fetch(`/agent-configs/${profileId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectedRevision: deployed.revision, systemPrompt: human }) });
    expect(edited.status).toBe(200);
    const afterEdit = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(afterEdit.systemPrompt).toBe(human);
    expect(afterEdit.revision).toBeGreaterThan(deployed.revision);
    const humanProjection = await projectedPrompt(api, manifest.fixtureRoot, profileId,
      prompt => prompt.includes(human) && !prompt.includes(applied) && !prompt.includes(original),
      'the ordinary human edit must reach the real engine before Revert');
    const profileRows = localRows('SELECT * FROM agent_configs WHERE id=?', profileId);
    const proposalRows = localRows('SELECT * FROM agent_org_proposals WHERE id=?', proposalId);
    const eventRows = localRows('SELECT * FROM agent_org_post_apply_events WHERE proposal_id=? ORDER BY id', proposalId);
    expect(profileRows).toHaveLength(1); expect(proposalRows).toHaveLength(1); expect(eventRows).toHaveLength(1);
    await reloadToStatus(page, 'active', proposalId);
    const refusal = `Proposal ${proposalId} no longer matches its exact post-apply scope; no changes were made and operator reconciliation is required`;
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${proposalId}/revert — ${refusal} { authUserId: ${manifest.ownerUserId} }`);
    const reverting = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/revert`);
    await page.getByTestId(`proposal-revert-${proposalId}`).click();
    await page.getByTestId('proposal-revert-confirm').click();
    const refused = await reverting;
    await assertResponse(refused, 'POST', `/agent-org-proposals/${proposalId}/revert`, 409);
    expect(await refused.json()).toEqual({ error: { code: 'CONFLICT', message: refusal } });
    await expect(page.getByTestId('review-action-error')).toHaveText('Proposal cannot be changed in its current state');
    expect(decisions).toEqual([`approve ${proposalId}`, `revert ${proposalId}`]);
    expect(await api.json<Profile>(`/agent-configs/${profileId}`)).toEqual(afterEdit);
    expect(localRows('SELECT * FROM agent_configs WHERE id=?', profileId)).toEqual(profileRows);
    expect(localRows('SELECT * FROM agent_org_proposals WHERE id=?', proposalId)).toEqual(proposalRows);
    expect(localRows('SELECT * FROM agent_org_post_apply_events WHERE proposal_id=? ORDER BY id', proposalId)).toEqual(eventRows);
    expect(await projectedPrompt(api, manifest.fixtureRoot, profileId, prompt => prompt === humanProjection,
      'the refused Revert must preserve the exact served human projection')).toBe(humanProjection);
    await reloadToStatus(page, 'active', proposalId);
    await expect(page.getByTestId(`proposal-revert-${proposalId}`)).toBeVisible();
    expect(decisions, 'reload must not retry the refused undo').toEqual([`approve ${proposalId}`, `revert ${proposalId}`]);
    expect(localRows('SELECT * FROM agent_configs WHERE id=?', profileId)).toEqual(profileRows);
    expect(localRows('SELECT * FROM agent_org_proposals WHERE id=?', proposalId)).toEqual(proposalRows);
  } finally {
    page.off('request', onRequest);
    const errors: string[] = [];
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        const row = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(proposalId);
        if (row && (row.target_ref !== targetRef || row.owner_user_id !== manifest.ownerUserId)) throw new Error('foreign conflict proposal');
        for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
          const columns = db.prepare(`PRAGMA table_info("${String(table.name)}")`).all().map(column => column.name);
          if (columns.includes('proposal_id')) db.prepare(`DELETE FROM "${String(table.name)}" WHERE proposal_id=?`).run(proposalId);
        }
        db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(proposalId, targetRef);
      })());
    } catch (error) { errors.push(`proposal: ${String(error)}`); }
    try {
      if (createdProfile) {
        const current = await api.json<Profile>(`/agent-configs/${profileId}`);
        if (current.label !== label) throw new Error('conflict target label changed');
        const removed = await api.fetch(`/agent-configs/${profileId}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`profile delete returned ${removed.status}`);
      }
    } catch (error) { errors.push(`profile: ${String(error)}`); }
    expect(errors, 'strict nonce-owned conflict cleanup').toEqual([]);
  }
});
