import { holdOrgDecision, confirmHeldOrgDecision } from './helpers/org-human-review';
import { observePrivateActor } from './helpers/org-human-review';
import { test as unverified, type Request } from '@playwright/test';
import { test, expect, assertResponse, expectOwnedApiErrorLine, localRows, responseFor } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { W2ManagedSkills, w2EngineJson } from './helpers/w2-memory-shared';
import { manifestPathOrNull, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';

type Proposal = { id: string; status: string; kind: string; targetRef: string; source: string | null; preReviewEvaluation: unknown };
type Content = { name: string; content: string };
const STALE = 'A complete exact current and resulting body review is required before approval';

const title = '[AI GAP:self-improvement-proposals-promotion] O7 skill: approving a refine-skill proposal after a human edited the managed SKILL.md is refused as stale, applies nothing, and keeps the human edit in the file, the sidecar and the engine catalog @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bug: the refine-skill preimage check compares against the DB row (or nothing) instead of the managed SKILL.md,
  // so an older proposal overwrites a human's later skill edit on approval (journey O7 for skills). Also catches
  // the refusal being reported as success in the UI, a retry, the proposal leaving 'proposed', a post-apply
  // measurement starting, or the engine catalog serving the proposal's body.
  // Never reaches apply, so no measurement (and no model) can start.
  test.setTimeout(150_000);
  const { manifest, api } = await observePrivateActor(page);
  const owner = manifest.ownerUserId;
  const nonce = shortNonce();
  const name = `smoke-w5-skill-${nonce}`;
  const description = `[smoke] w5 stale skill ${nonce}`;
  const original = `# Status check ${nonce}\n\nReply with ORIGINAL-${nonce} when asked for the ${nonce} status.`;
  const revised = `# Status check ${nonce}\n\nReply with PROPOSED-${nonce} when asked for the ${nonce} status.`;
  const edited = `${original}\n\nHuman edit ${nonce} made after the proposal was created.`;
  const proposalId = `smoke-w5-skill-proposal-${nonce}`;
  const skills = new W2ManagedSkills(api, nonce);
  const engineBody = async () => (await w2EngineJson<Array<{ name: string; content?: string }>>('/skill'))
    .find(item => item.name === name)?.content?.trim();
  const decisions: string[] = [];
  const onRequest = (request: Request) => {
    const match = new URL(request.url()).pathname.match(/^\/agent-org-proposals\/([^/]+)\/(approve|reject|revert|revise)$/);
    if (request.method() === 'POST' && match) decisions.push(`${match[2]} ${match[1]}`);
  };
  let sidecarId: string | null = null;
  let targetRef = '';
  let seeded = false;
  page.on('request', onRequest);
  const errors: string[] = [];
  try {
    await skills.create(name, description, original);
    // The lifecycle sidecar row the refine-skill applier resolves by `skill:<id>`; content stays in SKILL.md.
    const sidecar = await api.fetch('/agent-skills', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: name, description, status: 'published', source: `smoke-w5:${nonce}` }) });
    expect(sidecar.status).toBe(201);
    sidecarId = String((await sidecar.json() as { id: string }).id);
    targetRef = `skill:${sidecarId}`;
    await expect.poll(engineBody, { timeout: 15_000, message: 'the engine must serve the original body' }).toBe(original);

    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.prepare(`INSERT INTO agent_org_proposals (id,kind,risk,status,title,rationale,signal_ref,target_ref,
      change_json,provenance_json,dedup_key,owner_user_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      proposalId, 'refine-skill', 'medium', 'proposed', `[smoke] w5 stale skill ${nonce}`, `[smoke] ${nonce} sharpen the status reply`,
      null, targetRef, JSON.stringify({ skillName: name, priorBody: original.trim(), revisedBody: revised, description }), null,
      `smoke-w5-skill:${nonce}`, owner, now, now));
    seeded = true;

    const surface = aiSurfaces.find(item => item.slug === 'review')!;
    const queue = await readAiCollection(await openAiSurface(page, surface), surface) as Proposal[];
    expect(queue.find(row => row.id === proposalId)).toMatchObject({ kind: 'refine-skill', targetRef, preReviewEvaluation: null });

    await page.getByTestId(`proposal-${proposalId}`).click();
    await expect(page.getByTestId(`proposal-approve-${proposalId}`)).toBeEnabled();
    const heldApproval = await holdOrgDecision(page, manifest, proposalId, 'approve');

    // A human edits the skill through the shipped Skills write path after the proposal exists.
    const saved = await api.fetch(`/opencode/skills/${name}`, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description, content: edited }) });
    expect(saved.status).toBe(200);
    expect((await api.json<Content>(`/opencode/skills/${name}/content`)).content).toContain(edited);
    await expect.poll(engineBody, { timeout: 15_000, message: 'the engine must serve the human edit' }).toBe(edited);

    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${proposalId}/approve — ${STALE} { authUserId: ${owner} }`);
    const response = await confirmHeldOrgDecision(page, heldApproval, 409);
    await assertResponse(response, 'POST', `/agent-org-proposals/${proposalId}/approve`, 409);
    expect(await response.json()).toEqual({ error: { code: 'CONFLICT', message: STALE } });
    await expect(page.getByTestId('review-action-error')).toHaveText('Proposal cannot be changed in its current state');
    expect(decisions, 'one approval attempt, no retry').toEqual([`approve ${proposalId}`]);

    // Nothing applied: file, sidecar body, engine catalog, proposal row, measurement.
    const content = (await api.json<Content>(`/opencode/skills/${name}/content`)).content;
    expect(content).toContain(edited);
    expect(content).not.toContain(`PROPOSED-${nonce}`);
    expect(await engineBody()).toBe(edited);
    expect(localRows('SELECT body FROM agent_skills WHERE id=?', sidecarId)).toEqual([{ body: null }]);
    expect(localRows('SELECT status,decided_by_user_id,before_snapshot_json FROM agent_org_proposals WHERE id=?', proposalId))
      .toEqual([{ status: 'proposed', decided_by_user_id: null, before_snapshot_json: null }]);
    expect(localRows('SELECT proposal_id FROM agent_org_post_apply_events WHERE proposal_id=?', proposalId)).toEqual([]);
    await page.reload();
    await page.getByTestId(`proposal-${proposalId}`).click();
    await expect(page.getByTestId(`proposal-${proposalId}-details`)).toContainText('Deployment: proposed');
  } finally {
    page.off('request', onRequest);
    try {
      if (seeded) withFixtureDb(manifest, db => db.transaction(() => {
        const row = db.prepare('SELECT target_ref,owner_user_id,status FROM agent_org_proposals WHERE id=?').get(proposalId);
        if (row && (row.target_ref !== targetRef || row.owner_user_id !== owner)) throw new Error('foreign proposal');
        if (row && row.status !== 'proposed') throw new Error(`stale proposal reached ${String(row.status)}; retaining fixture`);
        db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND target_ref=?').run(proposalId, targetRef);
      })());
    } catch (error) { errors.push(`proposal: ${String(error)}`); }
    try {
      if (sidecarId) {
        expect(await api.json<{ title: string; source: string | null }>(`/agent-skills/${sidecarId}`))
          .toMatchObject({ title: name, source: `smoke-w5:${nonce}` });
        expect((await api.fetch(`/agent-skills/${sidecarId}`, { method: 'DELETE' })).status).toBe(204);
      }
    } catch (error) { errors.push(`sidecar: ${String(error)}`); }
    await skills.cleanup(errors);
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});
