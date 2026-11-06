import { holdOrgDecision, assertHeldOrgRequest } from './helpers/org-human-review';
import { observePrivateActor } from './helpers/org-human-review';
import { randomUUID } from 'node:crypto';
import { test as unverified, type Page, type Request } from '@playwright/test';
import { test, expect, assertResponse, localRows, OwnedRecords, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface } from './ai-surfaces';
import { W2Dir, W2ManagedSkills, W2Profiles, w2AssertOwner, w2EngineJson, w2EnsureLuna, w2LunaTest, w2Loan, w2PinnedSession,
  w2ProjectedRules, w2WaitTurn, type W2Part } from './helpers/w2-memory-shared';
import { manifestPathOrNull, sha256, shortNonce, withFixtureDb, type Manifest, type Profile } from './helpers/w2-schedules-fixture';

const guardrailTitle = '[AI GAP:self-improvement-proposals-promotion] O5: after a UI approval, the real post-apply sweep measures the expired monitoring window, clears the guardrails, settles the change to active and offers Revert, without the test writing any lifecycle status @tier:no-model';
const skillTitle = '[AI GAP:self-improvement-proposals-promotion] O4/O5 skill: an approved refine-skill change is measured by the real body judge, its scores and decision persist, and the next real run loads the changed skill body @tier:paid-model';

type Json = Record<string, any>;

function decisionRecorder(page: Page) {
  const decisions: string[] = [];
  const onRequest = (request: Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  page.on('request', onRequest);
  return { decisions, stop: () => page.off('request', onRequest) };
}

/** Approve one queued proposal through the Review Queue UI; returns the 200 response body. */
async function approveInUi(page: Page, proposalId: string, owner: { ownerUserId: number }) {
  await openAiSurface(page, aiSurfaces.find(item => item.slug === 'review')!);
  await page.getByTestId(`proposal-${proposalId}`).click();
  const approving = responseFor(page, 'POST', `/agent-org-proposals/${proposalId}/approve`);
  const heldApproval = await holdOrgDecision(page, owner, proposalId, 'approve');
  await heldApproval.dialog.getByTestId('proposal-confirm').click();
  const response = await approving;
  assertHeldOrgRequest(response, heldApproval);
  await assertResponse(response, 'POST', `/agent-org-proposals/${proposalId}/approve`, 200);
  return await response.json() as Json;
}

/** Reload, let the default list land, filter to `status`, and open the proposal. */
async function showUnder(page: Page, status: string, proposalId: string) {
  const listed = (wanted: string) => page.waitForResponse(response => {
    const url = new URL(response.url());
    return response.request().method() === 'GET' && url.pathname === '/agent-org-proposals' && url.searchParams.get('status') === wanted;
  }, { timeout: 20_000 });
  const initial = listed('proposed');
  await page.reload();
  await assertResponse(await initial, 'GET', '/agent-org-proposals', 200);
  const filtered = listed(status);
  await page.getByTestId('review-filter').selectOption(status);
  await assertResponse(await filtered, 'GET', '/agent-org-proposals', 200);
  await page.getByTestId(`proposal-${proposalId}`).click();
  await expect(page.getByTestId(`proposal-${proposalId}-details`)).toContainText(`Deployment: ${status}`);
}

/** Delete every lifecycle row keyed to this exact nonce proposal, then the proposal (revert-spec cleanup). */
function removeProposal(manifest: Manifest, proposalId: string, targetRef: string) {
  withFixtureDb(manifest, db => db.transaction(() => {
    const row = db.prepare('SELECT target_ref,owner_user_id FROM agent_org_proposals WHERE id=?').get(proposalId);
    if (row && (row.target_ref !== targetRef || row.owner_user_id !== manifest.ownerUserId)) throw new Error('foreign proposal');
    for (const table of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
      const columns = db.prepare(`PRAGMA table_info("${String(table.name)}")`).all().map(column => column.name);
      if (columns.includes('proposal_id')) db.prepare(`DELETE FROM "${String(table.name)}" WHERE proposal_id=?`).run(proposalId);
    }
    db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(proposalId, targetRef);
  })());
}

if (!manifestPathOrNull()) {
  unverified(guardrailTitle, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(guardrailTitle, async ({ page }) => {
  // Bugs caught: the scheduler's post-apply sweep never evaluates an expired monitoring window (the change stays
  // 'measuring' forever), the guardrail evaluator trips or reverts a change with no breaching outcomes, the clear
  // result is not settled onto the proposal (measuring -> active), or the queue keeps hiding Revert afterwards.
  // Seeded state: only elapsed time. The one-hour window end is moved into the past; the guardrail decision,
  // event transition and proposal settle are the product's own (contrast review-revert:47, which writes them).
  test.setTimeout(240_000);
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE=1 disables the scheduler sweep').not.toBe('1');
  const { manifest, api } = await observePrivateActor(page);
  const nonce = shortNonce();
  const profileId = `smoke-w5measure-${nonce}`;
  const label = `[smoke] w5 measure target ${nonce}`;
  const original = `[smoke] ${nonce} original prompt before the measured change.`;
  const applied = `[smoke] ${nonce} APPLIED prompt under post-apply measurement.`;
  const proposalId = `smoke-w5measure-proposal-${nonce}`;
  const targetRef = `agent_config:${profileId}`;
  const recorder = decisionRecorder(page);
  let createdProfile = false;
  let seeded = false;
  const errors: string[] = [];
  try {
    const created = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, icon: 'science', modelProvider: 'openai', modelId: 'gpt-6-luna',
        systemPrompt: original, allowedMcpsJson: '{}', allowedSkillsJson: '[]', corePermissionsJson: '{"*":"deny"}',
        allowedDelegatesJson: '[]', isAgent: true, isManager: false, enabled: true }) });
    expect(created.status).toBe(201);
    createdProfile = true;
    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,change_json,
      provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(proposalId, 'refine-config', 'low',
      'proposed', `[smoke] w5 measure ${nonce}`, `[smoke] ${nonce} replace the prompt`, null, targetRef,
      JSON.stringify({ configPatch: { agentConfigId: profileId, field: 'system_prompt', value: applied } }), null, `smoke-w5measure:${nonce}`,
      manifest.ownerUserId, now, now));
    seeded = true;

    expect(await approveInUi(page, proposalId, manifest)).toMatchObject({ id: proposalId, status: 'measuring' });
    await expect.poll(() => localRows('SELECT status FROM agent_org_proposals WHERE id=?', proposalId),
      { timeout: 15000, message: 'actual passive D2 enrollment must also be durable' }).toEqual([{ status: 'measuring' }]);
    expect((await api.json<Profile>(`/agent-configs/${profileId}`)).systemPrompt).toBe(applied);
    const events = localRows(`SELECT profile_id,change_type,guardrail_status,revert_status,monitoring_window_start AS s,monitoring_window_end AS e
      FROM agent_org_post_apply_events WHERE proposal_id=?`, proposalId) as Json[];
    expect(events).toEqual([expect.objectContaining({ profile_id: profileId, change_type: 'prompt', guardrail_status: 'monitoring', revert_status: 'none' })]);
    expect(Date.parse(events[0].e) - Date.parse(events[0].s), 'the shipped monitoring window').toBe(3_600_000);
    // Precondition for 'clear' being the only correct verdict: no receipt-backed outcome for this new profile.
    expect(localRows('SELECT id FROM agent_run_outcomes WHERE profile_id=?', profileId)).toEqual([]);

    // Elapsed time only.
    const expiredAt = new Date(Math.max(Date.parse(events[0].s) + 1, Date.now() - 1_000)).toISOString();
    withFixtureDb(manifest, db => {
      if (db.prepare(`UPDATE agent_org_post_apply_events SET monitoring_window_end=? WHERE proposal_id=? AND guardrail_status='monitoring'
        AND revert_status='none'`).run(expiredAt, proposalId).changes !== 1) throw new Error('monitoring event missing');
    });

    // The scheduler's minute tick runs the real sweep.
    await expect.poll(() => localRows(`SELECT event.guardrail_status AS guardrail, event.revert_status AS revert, proposal.status AS status
      FROM agent_org_post_apply_events event JOIN agent_org_proposals proposal ON proposal.id = event.proposal_id WHERE event.proposal_id=?`, proposalId),
    { timeout: 110_000, intervals: [2_000], message: 'the post-apply sweep must measure the expired window and settle the change' })
      .toEqual([{ guardrail: 'clear', revert: 'not_needed', status: 'active' }]);
    const kept = await api.json<Profile>(`/agent-configs/${profileId}`);
    expect(sha256(kept.systemPrompt ?? ''), 'a clear measurement keeps the applied change').toBe(sha256(applied));

    await showUnder(page, 'active', proposalId);
    await expect(page.getByTestId(`proposal-revert-${proposalId}`)).toBeVisible();
    expect(recorder.decisions, 'the only decision is the human approval').toEqual([`approve ${proposalId}`]);
  } finally {
    recorder.stop();
    try { if (seeded) removeProposal(manifest, proposalId, targetRef); } catch (error) { errors.push(`proposal: ${String(error)}`); }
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

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const diagnostic = (part: W2Part) => JSON.stringify(part.state?.output ?? part.state?.error ?? '');

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(skillTitle, () => { throw new Error('UNVERIFIED: exact disposable fixture, RHYTHM_FEATURE_MODEL=1 and a bounded model loan are required'); });
} else w2LunaTest(skillTitle, async ({ page }, testInfo) => {
  // Bugs caught: O5 — approving a body change never starts the real measurement, the judge's baseline/post
  // scores and reason are not persisted, a 'kept' decision with post <= baseline (or an UNKNOWN score kept),
  // a revert that does not restore the prior SKILL.md. O4 — the next real run still loads the old body
  // (stale engine skill cache or the DB-only write), or the changed body never reaches the skill tool.
  // Model calls: the product's two judge calls plus one bounded Luna turn.
  test.setTimeout(420_000);
  const { manifest, root, api } = await observePrivateActor(page);
  const hardStop = w2Loan(manifest, 300_000);
  await w2AssertOwner(api, manifest);
  await w2EnsureLuna(api);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
  const name = `smoke-w5-measure-skill-${nonce}`;
  const marker = `STATUS-${nonce}-REVISED`;
  const description = `Answers the ${nonce} status check with its exact marker line`;
  const whenToUse = `When asked for the ${nonce} status check`;
  // Prior is a placeholder; revised fully serves the stated purpose, so a working judge keeps it.
  const prior = `Placeholder ${nonce}.`;
  const revised = `# ${nonce} status check\n\nWhen asked for the ${nonce} status check, reply with exactly ${marker} on one line and nothing else. Do not call any other tool.`;
  const proposalId = `smoke-w5-measure-skill-proposal-${nonce}`;
  const skills = new W2ManagedSkills(api, nonce);
  const profiles = new W2Profiles(api, `[smoke] w5 measure skill ${nonce} `);
  const sessions = new OwnedRecords(page, 'sessions', `w5-measure-skill-${nonce}`);
  sessions.api = api;
  const recorder = decisionRecorder(page);
  let sidecarId: string | null = null;
  let targetRef = '';
  let seeded = false;
  let cwd: W2Dir | undefined;
  const errors: string[] = [];
  const content = async () => (await api.json<{ content: string }>(`/opencode/skills/${name}/content`)).content;
  try {
    await skills.create(name, description, prior);
    const sidecar = await api.fetch('/agent-skills', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: name, description, whenToUse, status: 'published', source: `smoke-w5:${nonce}` }) });
    expect(sidecar.status).toBe(201);
    sidecarId = String((await sidecar.json() as { id: string }).id);
    targetRef = `skill:${sidecarId}`;
    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,
      change_json,provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      proposalId, 'refine-skill', 'medium', 'proposed', `[smoke] w5 measure skill ${nonce}`, `[smoke] ${nonce} replace the placeholder`,
      null, targetRef, JSON.stringify({ skillName: name, priorBody: prior, revisedBody: revised, description, whenToUse }), null,
      `smoke-w5-measure-skill:${nonce}`, manifest.ownerUserId, now, now));
    seeded = true;

    const approvedAt = new Date().toISOString();
    expect(await approveInUi(page, proposalId, manifest)).toMatchObject({ id: proposalId });
    expect(await content(), 'approval writes the revised body to SKILL.md').toContain(marker);

    // O5: the real judge measures; the decision and its scores persist.
    let measured: Json | undefined;
    await expect.poll(() => {
      measured = (localRows('SELECT status,baseline_score,post_score,measure_reason,decided_by_user_id FROM agent_org_proposals WHERE id=?',
        proposalId) as Json[])[0];
      return measured?.status;
    }, { timeout: Math.max(10_000, Math.min(150_000, hardStop - Date.now() - 120_000)), intervals: [2_000],
      message: 'the real body measurement must settle the change' }).toMatch(/^(active|reverted)$/);
    await testInfo.attach('w5-skill-measurement.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify(measured, null, 2)) });
    expect(measured!.decided_by_user_id).toBe(manifest.ownerUserId);
    expect(typeof measured!.baseline_score).toBe('number');
    expect(typeof measured!.post_score).toBe('number');
    expect(String(measured!.measure_reason)).toMatch(/baseline=.*post=.*decision=(keep|revert)/);
    const keptByScores = measured!.post_score > measured!.baseline_score && !/UNKNOWN/.test(String(measured!.measure_reason));
    expect(measured!.status === 'active', `decision must follow the persisted scores: ${measured!.measure_reason}`).toBe(keptByScores);
    expect(localRows(`SELECT id FROM agent_sessions WHERE category='self_improvement' AND name LIKE '%skill-measure-score%' AND created_at >= ?`, approvedAt).length,
      'the judge runs as observable self-improvement sessions').toBeGreaterThan(0);
    if (measured!.status === 'reverted') {
      expect(await content(), 'a reverted measurement restores the prior body').not.toContain(marker);
      expect(await content()).toContain(prior);
    }
    expect(measured!.status, `UNVERIFIED for O4: the real judge reverted the change (${measured!.measure_reason})`).toBe('active');
    await showUnder(page, 'active', proposalId);

    // O4: the next real run loads the changed body.
    cwd = new W2Dir(root, `w5-measure-skill-${nonce}-cwd`);
    await expect.poll(async () => (await w2EngineJson<Array<{ name: string; content?: string }>>(`/skill?directory=${encodeURIComponent(cwd!.path)}`))
      .find(item => item.name === name)?.content?.trim(), { timeout: 20_000 }).toBe(revised);
    const profile = await profiles.create('runner', { corePermissionsJson: JSON.stringify({ '*': 'deny', skill: 'allow', bash: 'deny', task: 'deny',
      rhythm_delegate_async: 'deny', image_generation: 'deny' }), allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([name]),
      modelProvider: 'openai', modelId: 'gpt-6-luna' });
    await w2ProjectedRules(api, profile.id, cwd.path, rules => rules.some(rule => rule.permission === 'skill' && rule.action === 'allow'));
    const session = await w2PinnedSession(api, { name: `${sessions.prefix} next run`, profileId: profile.id, cwd: cwd.path });
    sessions.remember(session);
    expect(hardStop - Date.now(), 'UNVERIFIED: remaining loan cannot fit one bounded turn').toBeGreaterThan(70_000);
    const prompt = `${sessions.prefix}: Call the skill tool once with name ${name}, then follow the loaded skill exactly for the ${nonce} status check. No other tools.`;
    const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
    expect(sent.status).toBe(202);
    const turn = await w2WaitTurn(session.sdkSessionId, cwd.path, prompt, Math.min(Date.now() + 65_000, hardStop));
    const loaded = turn.tools.filter(part => part.tool === 'skill' && part.state?.input?.name === name && part.state?.status === 'completed');
    expect(loaded.length, 'the next run must load the skill').toBeGreaterThan(0);
    expect(diagnostic(loaded[0]), 'the skill tool served the changed body').toContain(marker);
    expect(diagnostic(loaded[0])).not.toContain(prior);
    expect(turn.text).toContain(marker);
    expect(recorder.decisions).toEqual([`approve ${proposalId}`]);
  } finally {
    recorder.stop();
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
    await profiles.cleanup(errors);
    try { if (seeded) removeProposal(manifest, proposalId, targetRef); } catch (error) { errors.push(`proposal: ${String(error)}`); }
    try {
      if (sidecarId) {
        expect(await api.json<{ title: string; source: string | null }>(`/agent-skills/${sidecarId}`))
          .toMatchObject({ title: name, source: `smoke-w5:${nonce}` });
        expect((await api.fetch(`/agent-skills/${sidecarId}`, { method: 'DELETE' })).status).toBe(204);
      }
    } catch (error) { errors.push(`sidecar: ${String(error)}`); }
    await skills.cleanup(errors);
    if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});
