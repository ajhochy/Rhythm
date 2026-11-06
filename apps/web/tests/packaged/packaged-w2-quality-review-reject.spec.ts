import { observePrivateActor } from './helpers/org-human-review';
import { test as unverified } from '@playwright/test';
import { test, expect, assertResponse, localRows, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { manifestPathOrNull, sha256, shortNonce, withFixtureDb, type Profile } from './helpers/w2-schedules-fixture';

type Proposal = { id: string; status: string; kind: string; targetRef: string; source: string | null;
  preReviewEvaluation: unknown; outcomeStatus?: string };

const title = '[AI GAP:self-improvement-proposals-promotion] Review Queue: Cancel writes nothing, Reject is one durable owner decision that leaves the target untouched, and an evaluated proposal without a qualified proof cannot be approved @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught (journey O6 reject half, O9 decision attribution, fail-closed proof): Cancel still
  // POSTing a decision; a rejection that changes or re-projects the target profile; a rejection not
  // persisted across reload or not attributed to the signed-in human; a rejected proposal still
  // offering Approve; and an "org-reviewer-evaluated" proposal with a missing evaluation being
  // approvable (or revisable) from the UI.
  const { manifest, api } = await observePrivateActor(page);
  const nonce = shortNonce();
  const profileId = `smoke-reject-${nonce}`;
  const label = `[smoke] reject target ${nonce}`;
  const prompt = `[smoke] ${nonce} original prompt that a rejected proposal must never change.`;
  const ids = { legacy: `smoke-reject-legacy-${nonce}`, unproven: `smoke-reject-unproven-${nonce}` };
  const targetRef = `agent_config:${profileId}`;
  const decisions: string[] = [];
  const onRequest = (request: import('@playwright/test').Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  let createdProfile = false;
  let seeded = false;
  page.on('request', onRequest);
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'openai', modelId: 'gpt-6-luna',
        systemPrompt: prompt, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson: '{"*":"deny"}',
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;
    const targetBefore = await api.json<Profile>(`/agent-configs/${profileId}`);
    const now = new Date().toISOString();
    const change = JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: `[smoke] ${nonce} REPLACED` } });
    withFixtureDb(manifest, db => db.transaction(() => {
      const insert = db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,change_json,
        provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      insert.run(ids.legacy, 'refine-config', 'low', 'proposed', `[smoke] reject ${nonce} legacy`, `[smoke] ${nonce} legacy rationale`,
        null, targetRef, change, null, `smoke-reject:${nonce}:legacy`, manifest.ownerUserId, now, now);
      insert.run(ids.unproven, 'refine-config', 'low', 'proposed', `[smoke] reject ${nonce} unproven`, `[smoke] ${nonce} unproven rationale`,
        null, targetRef, change, JSON.stringify({ source: 'org-reviewer-evaluated', humanReviewRequired: true,
          evaluation: { evaluationId: `smoke-missing-evaluation-${nonce}`, originalHash: '0'.repeat(64), finalCandidateHash: '1'.repeat(64) } }),
        `smoke-reject:${nonce}:unproven`, manifest.ownerUserId, now, now);
    })());
    seeded = true;

    const surface = aiSurfaces.find(item => item.slug === 'review')!;
    const response = await openAiSurface(page, surface);
    expect(new URL(response.url()).searchParams.get('status')).toBe('proposed');
    const queue = await readAiCollection(response, surface) as Proposal[];
    expect(queue.find(row => row.id === ids.unproven), 'a missing evaluation is never projected as qualified')
      .toMatchObject({ source: 'org-reviewer-evaluated', preReviewEvaluation: null, targetRef });
    expect(queue.find(row => row.id === ids.legacy)).toMatchObject({ status: 'proposed', preReviewEvaluation: null, targetRef });

    // Fail closed: no Approve or Revise path for an evaluated proposal without its qualified proof.
    await page.getByTestId(`proposal-${ids.unproven}`).click();
    await expect(page.getByTestId(`proposal-${ids.unproven}-details`)).toContainText('Deployment: proposed');
    await expect(page.getByTestId(`proposal-approve-${ids.unproven}`)).toBeDisabled();
    await expect(page.getByTestId(`proposal-revise-${ids.unproven}`)).toHaveCount(0);

    // Cancel writes nothing.
    await page.getByTestId(`proposal-${ids.legacy}`).click();
    await page.getByTestId(`proposal-reject-${ids.legacy}`).click();
    const dialog = page.getByTestId('proposal-confirm-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(decisions, 'Cancel must not send a decision').toEqual([]);
    expect(localRows('SELECT status FROM agent_org_proposals WHERE id=?', ids.legacy)).toEqual([{ status: 'proposed' }]);

    // Confirm: exactly one reject for exactly this proposal.
    const rejected = responseFor(page, 'POST', `/agent-org-proposals/${ids.legacy}/reject`);
    await page.getByTestId(`proposal-reject-${ids.legacy}`).click();
    await page.getByTestId('proposal-confirm').click();
    const rejectResponse = await rejected;
    await assertResponse(rejectResponse, 'POST', `/agent-org-proposals/${ids.legacy}/reject`, 200);
    expect(await rejectResponse.json()).toMatchObject({ id: ids.legacy, status: 'rejected' });
    expect(decisions).toEqual([`reject ${ids.legacy}`]);
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id IN (?,?) ORDER BY id', ids.legacy, ids.unproven))
      .toEqual([{ status: 'rejected', decided_by_user_id: manifest.ownerUserId }, { status: 'proposed', decided_by_user_id: null }]);

    // The target is untouched: same revision, same prompt bytes.
    const targetAfter = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(targetAfter.revision).toBe(targetBefore.revision);
    expect(sha256(targetAfter.systemPrompt ?? '')).toBe(sha256(prompt));

    // Durable after a fresh document: gone from Proposed, shown as rejected with no decision controls.
    await page.reload();
    await expect(page.getByTestId(`proposal-${ids.unproven}`)).toBeVisible();
    await expect(page.getByTestId(`proposal-${ids.legacy}`)).toHaveCount(0);
    const rejectedList = responseFor(page, 'GET', '/agent-org-proposals');
    await page.getByTestId('review-filter').selectOption('rejected');
    const rejectedResponse = await rejectedList;
    expect(new URL(rejectedResponse.url()).searchParams.get('status')).toBe('rejected');
    expect((await rejectedResponse.json() as Proposal[]).find(row => row.id === ids.legacy)).toMatchObject({ status: 'rejected' });
    await page.getByTestId(`proposal-${ids.legacy}`).click();
    await expect(page.getByTestId(`proposal-${ids.legacy}-details`)).toContainText('Deployment: rejected');
    await expect(page.getByTestId(`proposal-approve-${ids.legacy}`)).toHaveCount(0);
    await expect(page.getByTestId(`proposal-reject-${ids.legacy}`)).toHaveCount(0);
    expect(decisions).toEqual([`reject ${ids.legacy}`]);
  } finally {
    page.off('request', onRequest);
    const errors: string[] = [];
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        for (const id of Object.values(ids)) {
          const row = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(id);
          if (!row || row.target_ref !== targetRef || row.owner_user_id !== manifest.ownerUserId) throw new Error(`foreign proposal ${id}`);
          if (db.prepare('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id=?').all(id).length)
            throw new Error(`proposal ${id} was applied; retaining fixture`);
          db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(id, targetRef);
        }
      })());
    } catch (error) { errors.push(`proposals: ${String(error)}`); }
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
