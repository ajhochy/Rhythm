import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { test as unverified, type Page, type Request, type Response } from '@playwright/test';
import { test, expect, API, ENGINE, ObservedApi, expectedRevision, localRows, responseFor,
  assertResponse, expectOwnedApiErrorLine, waitForApiEngineReadiness } from './feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from './ai-surfaces';
import { W2Profiles } from './helpers/w2-memory-shared';
import { withFixtureDb, type Manifest } from './helpers/w2-schedules-fixture';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

type Data = Record<string, unknown>;
type Skill = { name: string; description?: string; location: string; content?: string; managed?: boolean; source?: string };
type Review = Data & { id: string; revision: number; status: string; humanApprovalChallenge: {
  proposalRevision: number; decisionNonce: string; payloadDigest: string } | null };
type Fixture = { manifest: Manifest; name: string; sourceId: string; sourceName: string; creatorId: string;
  creatorTitle: string; body: string; fileText: string; file: string; profileFile: string;
  sourceRow?: Data; creatorIntent?: Data; childIntent?: Data };
const intentColumns = 'id,kind,risk,external,title,rationale,signal_ref,target_ref,change_json,provenance_json,dedup_key,owner_user_id,created_at,audit_run_id';
const loadYaml = (createRequire(new URL('../../../api_server/package.json', import.meta.url))('js-yaml') as {
  load(text: string): unknown;
}).load;
const description = 'Created by workflow-prompt-fix (missing-skill diagnosis)';
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI ordinary-created-skill-two-decisions] exact missing skill creation reaches the owned catalog without a profile grant; a separately displayed and signed scope decision grants only that skill @tier:no-model';

// These observations contain only this nonce's public fixture content. Hash raw
// proposal custody rather than printing its signed attestation on a failed diff.
function ordinaryCreationSnapshot(f: Fixture) {
  const file = (name: string) => {
    const stat = lstatSync(name, { throwIfNoEntry: false });
    if (!stat) return null;
    expect(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.uid === process.getuid?.()
      && realpathSync(name) === name, 'nonce file must stay regular and canonical').toBe(true);
    return readFileSync(name, 'utf8');
  };
  const profile = localRows('SELECT * FROM agent_configs WHERE id=?', f.name);
  const proposals = localRows(`SELECT * FROM agent_org_proposals WHERE id=? OR
    (owner_user_id=? AND target_ref=? AND json_valid(provenance_json) AND
     json_extract(provenance_json,'$.creationProposalId')=?) ORDER BY id`,
  f.creatorId, f.manifest.ownerUserId, `agent_config:${f.name}`, f.creatorId);
  return { profile, skills: localRows('SELECT * FROM agent_skills WHERE title=? ORDER BY id', f.name),
    file: file(f.file), profileFile: file(f.profileFile),
    proposalDigest: createHash('sha256').update(JSON.stringify(proposals)).digest('hex'),
    source: localRows('SELECT * FROM agent_sessions WHERE id=?', f.sourceId),
    messages: localRows('SELECT * FROM agent_session_messages WHERE session_id=? ORDER BY id', f.sourceId) };
}

async function approveOrdinaryDecision(page: Page, review: Review): Promise<{ response: Response; replay: unknown; api: ObservedApi }> {
  expect(review.humanApprovalChallenge, 'the displayed row must carry its exact current challenge').not.toBeNull();
  const pending = responseFor(page, 'POST', `/agent-org-proposals/${review.id}/approve`);
  await page.getByTestId(`proposal-approve-${review.id}`).click();
  const dialog = page.getByTestId('proposal-confirm-dialog');
  await expect(dialog).toBeVisible();
  if (review.bodyReview) {
    // Scope creation is not hidden behind the skill approval; both main panel
    // and held confirmation show the exact literal resulting skill text.
    const bodyReview = review.bodyReview as { targets: Array<{ after: { body: string } }> };
    expect(await dialog.getByTestId('body-skill-after').textContent()).toBe(bodyReview.targets[0].after.body);
    await expect(dialog).toContainText('No agent profile receives a skill grant from this decision.');
  } else {
    const change = JSON.parse(String(review.changeJson));
    await expect(dialog.getByTestId('proposal-change-raw')).toContainText(change.agentConfigId);
    await expect(dialog.getByTestId('proposal-change-raw')).toContainText(change.add[0]);
  }
  await dialog.getByTestId('proposal-confirm').click();
  const response = await pending;
  await assertResponse(response, 'POST', `/agent-org-proposals/${review.id}/approve`, 200);
  expect(new URL(response.url()).origin).toBe(API);
  const replay = response.request().postDataJSON() as Data;
  // Inspect only closed public fields and signature presence, never key/token
  // files, signature bytes, localStorage, or a substitute signer implementation.
  expect(replay.proposalRevision).toBe(review.humanApprovalChallenge!.proposalRevision);
  expect(replay.decisionNonce).toBe(review.humanApprovalChallenge!.decisionNonce);
  expect(replay.payloadDigest).toBe(review.humanApprovalChallenge!.payloadDigest);
  expect(typeof replay.signature === 'string' && replay.signature.length > 0, 'actual Electron signing IPC supplied the signature').toBe(true);
  expect(Boolean(response.request().headers()['x-rhythm-human-approval']), 'actual desktop capability header').toBe(true);
  return { response, replay, api: ObservedApi.from(response) };
}

async function cleanupOrdinaryCreation(f: Fixture, api: ObservedApi, profiles: W2Profiles) {
  // On uncertain or changed ownership, throw and retain the fixture for parent
  // custody. Never erase a replacement, foreign proposal, or unexpected effect.
  const state = ordinaryCreationSnapshot(f);
  expect(f.sourceRow, 'initial full source snapshot must be retained').toBeDefined();
  expect(state.source).toEqual([f.sourceRow]);
  expect(state.source).toHaveLength(1);
  expect(state.source[0]).toMatchObject({ id: f.sourceId, name: f.sourceName,
    owner_user_id: f.manifest.ownerUserId, sdk_session_id: null, status: 'closed' });
  expect(state.messages).toEqual([]);
  if (state.file !== null) expect(state.file).toBe(f.fileText);
  expect(state.skills.length).toBeLessThanOrEqual(1);
  for (const skill of state.skills) expect(skill).toMatchObject({ title: f.name, body: `${f.body}\n`, status: 'active', source: null });
  const ids = withFixtureDb(f.manifest, db => db.prepare(`SELECT ${intentColumns},status
    FROM agent_org_proposals WHERE id=? OR (json_valid(provenance_json) AND
      json_extract(provenance_json,'$.creationProposalId')=?)`).all(f.creatorId, f.creatorId));
  expect(ids.length).toBeGreaterThanOrEqual(1); expect(ids.length).toBeLessThanOrEqual(2);
  for (const row of ids) {
    expect(row.owner_user_id).toBe(f.manifest.ownerUserId);
    const { status: _status, ...intent } = row;
    if (row.id === f.creatorId) {
      expect(f.creatorIntent).toBeDefined(); expect(intent).toEqual(f.creatorIntent);
      expect(row).toMatchObject({ kind: 'workflow-prompt-fix', target_ref: `skill:${f.name}`, title: f.creatorTitle });
      expect(['proposed', 'applied'].includes(String(row.status)), 'retain failed/reconciliation custody').toBe(true);
      if (state.file !== null) { expect(row.status).toBe('applied'); expect(state.skills).toHaveLength(1); }
    } else {
      expect(f.childIntent, 'lost/changed preparation acknowledgement: retain child custody').toBeDefined();
      expect(intent).toEqual(f.childIntent);
      expect(row).toMatchObject({ kind: 'broaden-scope', target_ref: `agent_config:${f.name}` });
      expect(['proposed', 'applied', 'measuring'].includes(String(row.status)), 'retain unexpected scope outcome').toBe(true);
    }
  }
  // The known scope monitor is passive. Removing it is fixture cleanup, not a
  // product rollback; target assertions run before this block.
  withFixtureDb(f.manifest, db => db.transaction(() => {
    expect(db.prepare('SELECT * FROM agent_sessions WHERE id=?').get(f.sourceId)).toEqual(f.sourceRow);
    for (const row of ids) {
      expect(db.prepare(`SELECT ${intentColumns},status FROM agent_org_proposals WHERE id=?`).get(row.id)).toEqual(row);
      const events = db.prepare('SELECT profile_id,repair_proposal_ids_json FROM agent_org_post_apply_events WHERE proposal_id=?').all(row.id);
      for (const event of events) expect(event).toEqual({ profile_id: f.name, repair_proposal_ids_json: '[]' });
      db.prepare('DELETE FROM agent_org_post_apply_events WHERE proposal_id=? AND profile_id=?').run(row.id, f.name);
    }
    for (const row of ids.filter(row => row.id !== f.creatorId))
      db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND owner_user_id=? AND target_ref=?').run(row.id, f.manifest.ownerUserId, `agent_config:${f.name}`);
    db.prepare('DELETE FROM agent_org_proposals WHERE id=? AND owner_user_id=? AND target_ref=?').run(f.creatorId, f.manifest.ownerUserId, `skill:${f.name}`);
  })());
  if (state.file !== null) {
    const actual = await api.json<{ name: string; content: string }>(`/opencode/skills/${f.name}/content`);
    expect(actual).toEqual({ name: f.name, content: f.fileText });
    expect((await api.fetch(`/opencode/skills/${f.name}`, { method: 'DELETE' })).status).toBe(204);
    expect(lstatSync(f.file, { throwIfNoEntry: false })).toBeUndefined();
  }
  for (const skill of state.skills) {
    const actual = await api.json<Data>(`/agent-skills/${skill.id}`);
    expect(actual).toMatchObject({ id: skill.id, title: f.name, body: `${f.body}\n`, status: 'active' });
    expect((await api.fetch(`/agent-skills/${skill.id}`, { method: 'DELETE' })).status).toBe(204);
  }
  expect(localRows('SELECT * FROM agent_sessions WHERE id=?', f.sourceId)).toEqual([f.sourceRow]);
  expect((await api.fetch(`/agent-sessions/${f.sourceId}/hard`, { method: 'DELETE' })).status).toBe(204);
  const errors: string[] = [];
  await profiles.cleanup(errors);
  expect(errors, 'nonce-owned profile cleanup').toEqual([]);
  expect(lstatSync(f.profileFile, { throwIfNoEntry: false })).toBeUndefined();
  expect(localRows('SELECT id FROM agent_sessions WHERE id=?', f.sourceId)).toEqual([]);
  expect(localRows('SELECT id FROM agent_skills WHERE title=?', f.name)).toEqual([]);
  expect(localRows('SELECT id FROM agent_org_proposals WHERE id IN (' + ids.map(() => '?').join(',') + ')', ...ids.map(row => row.id))).toEqual([]);
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic qualification fixture and current signed build required'); });
} else test(title, async ({ page }) => {
  // Regression caught: the first human approval must not silently grant skill
  // access, a UI-only saved label must not stand in for the real owned catalog,
  // and the distinct scope review must not reuse the first signed decision.
  test.setTimeout(180_000);
  const manifest = readQualificationFixture(manifestPath, expectedRevision).manifest;
  expect(manifest.syntheticActor).toBeDefined();
  expect(manifest.syntheticActor?.modelLoan, 'this case has no provider loan').toBeUndefined();
  expect(process.env.RHYTHM_FEATURE_MODEL).not.toBe('1');
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12), name = `smoke-ordinary-${nonce}`;
  const body = `# Ordinary fixture ${nonce}\n\nRecord the public result in its existing order. This is inert test procedure text.`;
  const f: Fixture = { manifest, name, body, sourceId: `smoke-ordinary-source-${nonce}`,
    sourceName: `[smoke] ordinary source ${nonce}`, creatorId: `smoke-ordinary-create-${nonce}`,
    creatorTitle: `[smoke] ordinary create ${nonce}`, file: join(manifest.fixtureRoot, 'opencode-config', 'skills', name, 'SKILL.md'),
    profileFile: join(manifest.fixtureRoot, 'opencode-config', 'agents', `${name}.md`),
    fileText: `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}\n` };
  for (const root of [manifest.fixtureRoot, join(manifest.fixtureRoot, 'home'), join(manifest.fixtureRoot, 'opencode-config'),
    join(manifest.fixtureRoot, 'opencode-config', 'skills'), join(manifest.fixtureRoot, 'opencode-config', 'agents')]) {
    const st = lstatSync(root);
    expect(st.isDirectory() && !st.isSymbolicLink() && st.uid === process.getuid?.() && realpathSync(root) === root).toBe(true);
  }
  await waitForApiEngineReadiness(API, { requireBridge: true });
  const surface = aiSurfaces.find(item => item.slug === 'review')!;
  const initial = await openAiSurface(page, surface);
  await readAiCollection(initial, surface);
  expect(new URL(initial.url()).origin).toBe(API);
  const api = ObservedApi.from(initial), profiles = new W2Profiles(api, `[smoke] ordinary ${nonce} `);
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  const catalog = () => api.json<Skill[]>('/opencode/skills?withMetadata=true');
  const engine = async () => {
    const response = await fetch(`${ENGINE}/skill?directory=${encodeURIComponent(join(manifest.fixtureRoot, 'home'))}`, { signal: AbortSignal.timeout(20_000) });
    expect(response.status, 'actual owned fork catalog').toBe(200);
    return await response.json() as Skill[];
  };
  const decisions: string[] = [], preparations: string[] = [];
  const onRequest = (request: Request) => {
    const url = new URL(request.url());
    if (url.origin !== API || request.method() !== 'POST') return;
    const match = /^\/agent-org-proposals\/([^/]+)\/(approve|revert|reject|revise|prepare-created-skill-grant)$/.exec(url.pathname);
    if (match) (match[2] === 'prepare-created-skill-grant' ? preparations : decisions).push(`${match[2]} ${match[1]}`);
  };
  let seeded = false;
  page.on('request', onRequest);
  try {
    expect(localRows('SELECT id FROM agent_skills WHERE title=?', name)).toEqual([]);
    expect(lstatSync(f.file, { throwIfNoEntry: false })).toBeUndefined();
    expect((await catalog()).filter(row => row.name === name)).toEqual([]);
    expect((await engine()).filter(row => row.name === name)).toEqual([]);
    // No existing skill is synthesized; the scoped profile begins deny-all.
    await profiles.create('Profile', { id: name, systemPrompt: `Public fixture profile ${nonce}.`,
      allowedSkillsJson: '[]', allowedMcpsJson: '[]', allowedDelegatesJson: '[]',
      modelProvider: null, modelId: null, schedulable: false });
    const now = new Date().toISOString();
    withFixtureDb(manifest, db => db.transaction(() => {
      expect(db.prepare('SELECT id FROM agent_sessions WHERE id=?').get(f.sourceId)).toBeUndefined();
      expect(db.prepare('SELECT id FROM agent_org_proposals WHERE id=?').get(f.creatorId)).toBeUndefined();
      db.prepare(`INSERT INTO agent_sessions
        (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,provider_id,model_id,model_mode,last_activity_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.sourceId, name, name, 'closed', manifest.fixtureRoot, f.sourceName,
      manifest.ownerUserId, 0, 'chat', null, null, 'fixed', now, now, now);
      db.prepare(`INSERT INTO agent_org_proposals
        (id,kind,risk,status,title,rationale,target_ref,change_json,dedup_key,owner_user_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(f.creatorId, 'workflow-prompt-fix', 'high', 'proposed', f.creatorTitle,
      `[smoke] owned missing procedure ${nonce}`, `skill:${name}`, JSON.stringify({ source: 'org-optimizer-llm-diagnosis',
        rootCause: 'skill', sessionIds: [f.sourceId], concreteFix: body }), `smoke-ordinary:${nonce}`, manifest.ownerUserId, now, now);
    })());
    seeded = true;
    f.sourceRow = localRows('SELECT * FROM agent_sessions WHERE id=?', f.sourceId)[0];
    f.creatorIntent = localRows(`SELECT ${intentColumns} FROM agent_org_proposals WHERE id=?`, f.creatorId)[0];
    const before = ordinaryCreationSnapshot(f);
    expect(before.file).toBeNull(); expect(before.skills).toEqual([]); expect(before.profile).toHaveLength(1);
    expect(before.profile[0].allowed_skills_json).toBe('[]'); expect(before.profileFile).not.toBeNull();
    expect(before.messages).toEqual([]);
    const header = (text: string) => {
      const matched = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
      expect(matched, 'actual canonical profile frontmatter').not.toBeNull();
      return loadYaml(matched![1]) as Data & { options: Data };
    };
    const originalHeader = header(before.profileFile!);
    expect(originalHeader.options.skillAllowlist).toEqual({ skills: [] });
    const queue = await readAiCollection(await openAiSurface(page, surface), surface) as Review[];
    const creator = queue.find(row => row.id === f.creatorId)!;
    expect(creator).toMatchObject({ id: f.creatorId, status: 'proposed', ownerUserId: manifest.ownerUserId,
      bodyReview: { contentState: 'complete', action: 'create-skill', implicitProfileGrant: false, targets: [{ role: 'skill', title: name,
        before: { body: null, storedBody: null, managedFile: 'absent', status: 'not-created' },
        after: { body: `\n${body}\n`, storedBody: `${body}\n`, managedFile: 'present', status: 'active', description } }] } });
    await page.getByTestId(`proposal-${f.creatorId}`).click();
    await expect(page.getByTestId(`proposal-${f.creatorId}-details`)).toContainText('No managed file exists.');
    expect(await page.getByTestId(`proposal-${f.creatorId}-details`).getByTestId('body-skill-after').textContent()).toBe(`\n${body}\n`);
    const first = await approveOrdinaryDecision(page, creator);
    const created = await first.response.json() as Review;
    expect(created).toMatchObject({ id: f.creatorId, status: 'applied', humanApprovalChallenge: null,
      ordinarySkillCreationState: 'engine-catalog-confirmed', createdSkillAccessReview: { kind: 'created-skill-access-v1',
        proposalRevision: created.revision, skillName: name, profileId: name, access: 'review-available', catalog: 'confirmed' } });
    const afterCreate = ordinaryCreationSnapshot(f);
    expect(afterCreate.profile).toEqual(before.profile); expect(afterCreate.profileFile).toBe(before.profileFile);
    expect(afterCreate.source).toEqual(before.source); expect(afterCreate.messages).toEqual([]);
    expect(afterCreate.file).toBe(f.fileText); expect(afterCreate.skills).toHaveLength(1);
    expect(afterCreate.skills[0]).toMatchObject({ title: name, body: `${body}\n`, status: 'active', source: null, uses: 0 });
    expect(localRows('SELECT id FROM agent_org_proposals WHERE target_ref=?', `agent_config:${name}`)).toEqual([]);
    expect(localRows('SELECT id FROM agent_org_post_apply_events WHERE proposal_id=?', f.creatorId)).toEqual([]);
    expect((await catalog()).filter(row => row.name === name)).toEqual([expect.objectContaining({ name, description, location: f.file,
      managed: true, source: 'managed', metadata: expect.objectContaining({ status: 'active', uses: 0, baselineScore: null, postScore: null }) })]);
    expect((await engine()).filter(row => row.name === name)).toEqual([expect.objectContaining({ name, description, location: f.file, content: `\n${body}\n` })]);
    expect(await api.json(`/opencode/skills/${name}/content`)).toEqual({ name, content: f.fileText });
    await expect(page.getByTestId(`proposal-${f.creatorId}-details`)).toBeVisible();
    await expect(page.getByTestId('created-skill-access-state')).toHaveText('Skill saved and checked.');
    await expect(page.getByTestId(`proposal-revert-${f.creatorId}`)).toHaveCount(0);
    expect(decisions).toEqual([`approve ${f.creatorId}`]);

    const preparing = responseFor(page, 'POST', `/agent-org-proposals/${f.creatorId}/prepare-created-skill-grant`);
    await page.getByTestId('prepare-created-skill-access').click();
    const preparedResponse = await preparing;
    await assertResponse(preparedResponse, 'POST', `/agent-org-proposals/${f.creatorId}/prepare-created-skill-grant`, 200);
    expect(preparedResponse.request().postDataJSON()).toEqual({ proposalRevision: created.revision });
    const prepared = await preparedResponse.json() as { kind: string; proposal: Review };
    expect(prepared.kind).toBe('prepared');
    const grant = prepared.proposal;
    expect(grant.id).not.toBe(f.creatorId);
    expect(grant).toMatchObject({ status: 'proposed', kind: 'broaden-scope', ownerUserId: manifest.ownerUserId, targetRef: `agent_config:${name}` });
    expect(JSON.parse(String(grant.changeJson))).toEqual({ agentConfigId: name, field: 'allowedSkillsJson', add: [name] });
    expect(JSON.parse(String(grant.provenanceJson))).toMatchObject({ source: 'ordinary-created-skill-grant',
      humanReviewRequired: true, creationProposalId: f.creatorId, expectedCreationRevision: created.revision,
      expectedSourceOwnerUserIds: [manifest.ownerUserId], expectedTargetRevision: before.profile[0].revision,
      expectedPriorValue: '[]' });
    f.childIntent = localRows(`SELECT ${intentColumns} FROM agent_org_proposals WHERE id=?`, grant.id)[0];
    expect(f.childIntent).toMatchObject({ id: grant.id, kind: 'broaden-scope',
      target_ref: `agent_config:${name}`, owner_user_id: manifest.ownerUserId,
      change_json: grant.changeJson, provenance_json: grant.provenanceJson });
    expect(grant.humanApprovalChallenge?.proposalRevision).toBe(grant.revision);
    expect(grant.humanApprovalChallenge?.decisionNonce).not.toBe(creator.humanApprovalChallenge?.decisionNonce);
    expect(grant.humanApprovalChallenge?.payloadDigest).not.toBe(creator.humanApprovalChallenge?.payloadDigest);
    const afterPrepare = ordinaryCreationSnapshot(f);
    expect(afterPrepare.profile).toEqual(before.profile); expect(afterPrepare.profileFile).toBe(before.profileFile);
    expect(afterPrepare.file).toBe(afterCreate.file); expect(afterPrepare.skills).toEqual(afterCreate.skills);
    expect(localRows('SELECT status,decided_by_user_id,before_snapshot_json FROM agent_org_proposals WHERE id=?', grant.id))
      .toEqual([{ status: 'proposed', decided_by_user_id: null, before_snapshot_json: null }]);
    expect(decisions).toEqual([`approve ${f.creatorId}`]);
    await expect(page.getByTestId(`proposal-${grant.id}-details`)).toBeVisible();
    const second = await approveOrdinaryDecision(page, grant);
    await second.response.json();
    expect((second.replay as Data).signature !== (first.replay as Data).signature, 'a distinct second signed decision').toBe(true);
    const afterGrant = ordinaryCreationSnapshot(f), profile = afterGrant.profile[0], priorProfile = before.profile[0];
    expect(profile.allowed_skills_json).toBe(JSON.stringify([name]));
    expect(profile.revision).toBe(Number(priorProfile.revision) + 1);
    const { allowed_skills_json: _beforeSkills, revision: _beforeRevision, updated_at: _beforeTime, ...originalProfile } = priorProfile;
    const { allowed_skills_json: _afterSkills, revision: _afterRevision, updated_at: _afterTime, ...unchangedProfile } = profile;
    expect(unchangedProfile).toEqual(originalProfile);
    expect(header(afterGrant.profileFile!)).toEqual({ ...originalHeader,
      options: { ...originalHeader.options, skillAllowlist: { skills: [name] } } });
    expect(afterGrant.profileFile!.slice(afterGrant.profileFile!.indexOf('\n---\n') + 5))
      .toBe(before.profileFile!.slice(before.profileFile!.indexOf('\n---\n') + 5));
    expect(afterGrant.file).toBe(f.fileText); expect(afterGrant.skills).toEqual(afterCreate.skills);
    expect(afterGrant.source).toEqual(before.source); expect(afterGrant.messages).toEqual([]);
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?', f.creatorId))
      .toEqual([{ status: 'applied', decided_by_user_id: manifest.ownerUserId }]);
    expect(localRows('SELECT status,decided_by_user_id FROM agent_org_proposals WHERE id=?', grant.id))
      .toEqual([{ status: 'measuring', decided_by_user_id: manifest.ownerUserId }]);
    expect(localRows('SELECT profile_id,change_type,guardrail_status,revert_status FROM agent_org_post_apply_events WHERE proposal_id=?', grant.id))
      .toEqual([{ profile_id: name, change_type: 'scope', guardrail_status: 'monitoring', revert_status: 'none' }]);
    expect(decisions).toEqual([`approve ${f.creatorId}`, `approve ${grant.id}`]);
    expect(preparations).toEqual([`prepare-created-skill-grant ${f.creatorId}`]);

    // Replay the exact two already-used synthetic signed requests in memory.
    // No fresh signer call, authority-file read, localStorage read, or raw attach.
    for (const [id, signed, message] of [
      [f.creatorId, first, 'A complete exact current and resulting body review is required before approval'],
      [grant.id, second, `Proposal ${grant.id} is 'measuring', not 'proposed' (or 'failed', retryable) — cannot approve`],
    ] as const) {
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled CONFLICT POST /agent-org-proposals/${id}/approve — ${message} { authUserId: ${manifest.ownerUserId} }`);
      const replay = await signed.api.fetch(`/agent-org-proposals/${id}/approve`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(signed.replay) });
      expect(replay.status).toBe(409);
      expect(await replay.json()).toEqual({ error: { code: 'CONFLICT', message } });
      expect(ordinaryCreationSnapshot(f)).toEqual(afterGrant);
    }
    await page.reload();
    await page.getByTestId('review-filter').selectOption('applied');
    await page.getByTestId(`proposal-${f.creatorId}`).click();
    await expect(page.getByTestId(`proposal-${f.creatorId}-details`)).toContainText('Deployment: applied');
    await expect(page.getByTestId(`proposal-revert-${f.creatorId}`)).toHaveCount(0);
    expect(ordinaryCreationSnapshot(f)).toEqual(afterGrant);
    expect(decisions).toEqual([`approve ${f.creatorId}`, `approve ${grant.id}`]);
  } finally {
    page.off('request', onRequest);
    if (seeded) await cleanupOrdinaryCreation(f, api, profiles);
    else { const errors: string[] = []; await profiles.cleanup(errors); expect(errors).toEqual([]); }
  }
});
