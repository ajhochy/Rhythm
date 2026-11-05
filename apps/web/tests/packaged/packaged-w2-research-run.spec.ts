import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test as unverified, type Page, type Request } from '@playwright/test';
import { test, expect, API, ObservedApi, assertResponse, localRows, reloadJsonFor, responseFor } from './feature-test';
import { engineMessages, hardDeleteOwnedLiveArtifact, privateActor, restoreArtifactTabs, writableDb, type Manifest } from './helpers/w2-research-owned';
import { FixtureObsidianMcp } from './helpers/w4-providers-obsidian-mcp';

// ONE bounded paid Deep Research run (Quick budget, one researcher) on a disposable project covers three
// inventory rows. The only evidence is a fixture statement inside the question; its source URL is on the
// IANA-reserved example.com and is registered as a never-fetched ("failed" capture) curated source. Goals reach only
// the plan/evidence prompts, so the question (the one text every stage sees) carries the no-fetch/"failed" rule too:
// the synthesis may re-register the run's sources, and the run+url row keeps the last registration's status.
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:research-model-planning-budget] [AI GAP:research-magazine-artifact] [AI GAP:research-projects-and-magazine-artifacts] one bounded lead/researcher run records per-stage models, its budget ledger, synthesis, source and living magazine discussion @tier:paid-model';
const QUICK = { maxPasses: 1, maxTokens: 2_000_000, maxCostUsd: 2, maxWallClockMs: 10 * 60_000 };
const ACTIVE = ['pending', 'running', 'resumable', 'working'];
type Ref = { providerId: string; modelId: string };
type Stage = { id: string; role: string; ordinal: number; status: string; model: string | null; angle: string | null; tokens: number; report: string | null };
type Run = { id: string; projectId: string; ownerUserId: number; status: string; configSnapshot: Record<string, unknown>;
  progress: { stages?: Stage[] }; diagnostics: Record<string, unknown>; sources: Array<Record<string, unknown>>; usage: { tokens: number; costUsd: number } };
type Project = { id: string; name: string; question: string; ownerUserId: number; magazineArtifactId?: string | null };
type Artifact = { id: string; title: string; ownerUserId: number; visibility: string; currentBundleRevision: number; currentStateRevision: number;
  state: { kind?: string; projectId?: string; runId?: string; discussionSessionId?: string; versions?: Array<{ version: number; runId: string; headings: string[] }>; comments?: unknown[] } };

const label = (ref: Ref) => `${ref.providerId}/${ref.modelId}`;
const affordableResearchModel = (modelId: string) => !/(pro|opus|fast)/i.test(modelId);

const researchTest = test.extend<{}, { researchCatalogReady: void }>({
  researchCatalogReady: [async ({ engineColdStart }, use) => {
    void engineColdStart;
    if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1')
      throw new Error('UNVERIFIED: exact disposable synthetic actor and bounded research loan required');
    const { api, manifest } = privateActor();
    const loan = manifest.syntheticActor?.modelLoan;
    expect(loan && loan.stopAt - Date.now() >= 7 * 60_000, 'The research loan must retain its seven-minute minimum').toBe(true);
    const provider = loan!.provider === 'anthropic' ? 'anthropic' : 'openai';
    // Match the live picker source and filter. The case still chooses both
    // model IDs through the rendered controls and checks what served each stage.
    await expect.poll(async () => {
      const rows = await api.json<Array<{ provider: string; modelId: string; authorized: boolean; available?: boolean | 'unknown' }>>('/agents/models/catalog');
      return new Set(rows.filter(row => row.provider === provider && row.authorized === true &&
        row.available !== false && row.modelId && affordableResearchModel(row.modelId)).map(row => row.modelId)).size;
    }, { timeout: 15_000, intervals: [250, 500, 1_000], message: 'Two distinct affordable models must be visible in the signed research picker catalog' })
      .toBeGreaterThanOrEqual(2);
    await use();
  }, { scope: 'worker', auto: true, timeout: 30_000 }],
});
function chooseModels(values: string[], provider: string): { lead: Ref; researcher: Ref } {
  const refs = values.filter(value => value.startsWith(`${provider}/`)).map(value => ({ providerId: provider, modelId: value.slice(provider.length + 1) }));
  // Keep the budget minimal: prefer the documented inexpensive researcher, never pro/opus/fast tiers.
  const affordable = refs.filter(ref => affordableResearchModel(ref.modelId));
  const researcher = affordable.find(ref => /^(claude-haiku-4-5|gpt-5\.6-luna)$/.test(ref.modelId)) ?? affordable[0];
  expect(researcher, `UNVERIFIED: the loaned ${provider} catalog offers no affordable research model`).toBeDefined();
  const lead = affordable.find(ref => ref.modelId !== researcher!.modelId) ?? researcher!;
  return { lead, researcher: researcher! };
}

function usageFromSqlite(runId: string) {
  const rows = localRows(`SELECT m.session_id, m.tokens_json, m.cost FROM agent_session_messages m
    JOIN agent_research_jobs j ON j.agent_session_id=m.session_id WHERE j.project_run_id=?`, runId);
  const bySession = new Map<string, number>();
  let tokens = 0, costUsd = 0;
  for (const row of rows) {
    const value = JSON.parse(String(row.tokens_json ?? '{}')) as Record<string, unknown>;
    const cache = (value.cache && typeof value.cache === 'object' ? value.cache : {}) as Record<string, unknown>;
    const count = ['input', 'output', 'reasoning'].reduce((sum, key) => sum + (typeof value[key] === 'number' ? Number(value[key]) : 0), 0)
      + ['read', 'write'].reduce((sum, key) => sum + (typeof cache[key] === 'number' ? Number(cache[key]) : 0), 0);
    bySession.set(String(row.session_id), (bySession.get(String(row.session_id)) ?? 0) + count);
    tokens += count; costUsd += Number(row.cost ?? 0);
  }
  return { tokens, costUsd, bySession };
}

async function observedResearchApi(page: Page, token: string) {
  await page.goto('rhythm://app/index.html#/tools/deep-research');
  await page.getByTestId('tool-page-deep-research').waitFor({ state: 'visible' });
  const { response } = await reloadJsonFor<unknown>(page, '/agent-research/projects');
  await assertResponse(response, 'GET', '/agent-research/projects', 200);
  expect(new URL(response.url()).origin).toBe(API);
  expect(response.request().headers().authorization).toBe(`Bearer ${token}`);
  return ObservedApi.from(response);
}

async function waitIdle(api: ObservedApi, sessionId: string, deadline: number) {
  await expect.poll(async () => (await api.json<{ session: { status: string } }>(`/agent-sessions/${sessionId}`)).session.status,
    { timeout: Math.max(5_000, deadline - Date.now()), message: `owned research session ${sessionId} must stop before cleanup` }).not.toMatch(/^(starting|working)$/);
}

async function cleanupResearch(page: Page, api: ObservedApi, manifest: Manifest, owned: { projectId?: string; name: string; question: string; deadline: number }) {
  const failures: unknown[] = [];
  const attempt = async (step: () => unknown) => { try { await step(); } catch (error) { failures.push(error); } };
  // Leave the research page first: watching a synthesized run would republish the magazine we delete.
  await attempt(() => page.goto('rhythm://app/index.html#/tasks'));
  const projects = localRows('SELECT id,magazine_artifact_id FROM agent_research_projects WHERE owner_user_id=? AND name=? AND question=?', manifest.ownerUserId, owned.name, owned.question);
  expect(projects.length).toBeLessThanOrEqual(1);
  if (!projects.length) { if (failures.length) throw new AggregateError(failures, 'Research cleanup failed'); return; }
  const projectId = String(projects[0]!.id);
  if (owned.projectId) expect(projectId).toBe(owned.projectId);
  const artifactId = projects[0]!.magazine_artifact_id ? String(projects[0]!.magazine_artifact_id) : null;
  const runIds = localRows('SELECT id FROM agent_research_project_runs WHERE project_id=? AND owner_user_id=?', projectId, manifest.ownerUserId).map(row => String(row.id));
  for (const runId of runIds) {
    const run = await api.json<Run>(`/agent-research/projects/${projectId}/runs/${runId}`).catch(() => null);
    if (run && ACTIVE.includes(run.status)) await attempt(async () => {
      expect((await api.fetch(`/agent-research/projects/${projectId}/runs/${runId}/cancel`, { method: 'POST' })).status).toBe(200);
    });
  }
  const sessionIds = new Set<string>([
    ...localRows('SELECT agent_session_id FROM agent_research_jobs WHERE project_id=? AND agent_session_id IS NOT NULL', projectId).map(row => String(row.agent_session_id)),
    ...localRows('SELECT agent_session_id FROM agent_research_qa_links WHERE project_id=? AND agent_session_id IS NOT NULL', projectId).map(row => String(row.agent_session_id)),
  ]);
  for (const id of sessionIds) await attempt(() => waitIdle(api, id, owned.deadline));
  if (artifactId) await attempt(() => restoreArtifactTabs(api, new Set([artifactId])));
  await attempt(() => {
    const db = writableDb(manifest);
    try {
      db.transaction(() => {
        const owner = db.prepare('SELECT owner_user_id,name,question FROM agent_research_projects WHERE id=?').get(projectId);
        if (owner?.owner_user_id !== manifest.ownerUserId || owner?.name !== owned.name || owner?.question !== owned.question) throw new Error('Refusing foreign research cleanup');
        db.prepare('DELETE FROM agent_research_qa_links WHERE project_id=? AND owner_user_id=?').run(projectId, manifest.ownerUserId);
        db.prepare('DELETE FROM agent_research_curated_sources WHERE project_id=?').run(projectId);
        db.prepare('DELETE FROM agent_research_artifacts WHERE project_id=?').run(projectId);
        db.prepare('DELETE FROM agent_research_pass_relationships WHERE parent_job_id IN (SELECT id FROM agent_research_jobs WHERE project_id=?) OR child_job_id IN (SELECT id FROM agent_research_jobs WHERE project_id=?)').run(projectId, projectId);
        db.prepare('DELETE FROM agent_research_jobs WHERE project_id=?').run(projectId);
        db.prepare('DELETE FROM agent_research_project_runs WHERE project_id=? AND owner_user_id=?').run(projectId, manifest.ownerUserId);
      })();
    } finally { db.close(); }
  });
  for (const id of sessionIds) await attempt(async () => {
    const rows = localRows('SELECT id,owner_user_id,name FROM agent_sessions WHERE id=?', id);
    if (!rows.length) return;
    expect(rows[0]!.owner_user_id, 'refusing to delete a foreign research session').toBe(manifest.ownerUserId);
    expect((await api.fetch(`/agent-sessions/${id}/hard`, { method: 'DELETE' })).status).toBe(204);
    expect(localRows('SELECT id FROM agent_sessions WHERE id=?', id)).toEqual([]);
  });
  if (artifactId) {
    const frame = `rhythm-artifact://app/${artifactId}`;
    for (const design of localRows('SELECT id,provider,artifact_url FROM agent_designs WHERE artifact_url=?', frame)) await attempt(async () => {
      expect(design).toMatchObject({ provider: 'rhythm-research', artifact_url: frame });
      expect((await api.fetch(`/agent-designs/${design.id}`, { method: 'DELETE' })).status).toBe(204);
    });
    await attempt(() => hardDeleteOwnedLiveArtifact(api, manifest, artifactId, [`${owned.name} — research magazine`]));
  }
  await attempt(() => {
    const db = writableDb(manifest);
    try {
      expect(db.prepare('DELETE FROM agent_research_projects WHERE id=? AND owner_user_id=? AND name=? AND question=?')
        .run(projectId, manifest.ownerUserId, owned.name, owned.question).changes).toBe(1);
    } finally { db.close(); }
  });
  await attempt(() => {
    expect(localRows('SELECT id FROM agent_research_projects WHERE id=?', projectId)).toEqual([]);
    expect(localRows('SELECT id FROM agent_research_project_runs WHERE project_id=?', projectId)).toEqual([]);
    if (artifactId) expect(localRows('SELECT id FROM agent_designs WHERE artifact_url=?', `rhythm-artifact://app/${artifactId}`)).toEqual([]);
  });
  if (failures.length) throw new AggregateError(failures, 'Nonce-owned research cleanup failed');
}

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and explicit bounded model loan required'); });
} else researchTest(title, async ({ page, packaged }) => {
  // Bug: stages silently running on the profile's default model instead of the chosen lead/researcher,
  // a usage ledger that disagrees with the transcripts it sums, a synthesis or source that never reaches
  // the run record, a magazine republished as a new revision for identical bytes, or "Ask" opening a
  // discussion without the run's frozen evidence.
  test.setTimeout(11 * 60_000);
  const { manifest, token } = privateActor();
  const loan = manifest.syntheticActor?.modelLoan;
  expect(loan, 'UNVERIFIED: this run requires the fixture model loan').toBeDefined();
  expect(loan!.stopAt - Date.now(), 'UNRUN: one research run needs at least seven minutes of model loan').toBeGreaterThanOrEqual(7 * 60_000);
  const deadline = loan!.stopAt - 30_000;
  const nonce = randomUUID();
  const sourceUrl = `https://example.com/rhythm-smoke/${nonce}`;
  const name = `[smoke] w2 research ${nonce}`;
  const question = `[smoke] ${nonce}: using only this fixture statement, what color is the smoke lantern? Fixture statement (source ${sourceUrl}, a never-fetched fixture: do not fetch or archive it, and register it only with capture_status "failed"): "The Rhythm smoke lantern for ${nonce} is teal." Begin the final synthesis with the Markdown heading "## Smoke lantern finding".`;
  const goals = [
    'Do not browse, search, fetch, or open any URL, page, or file. The fixture statement in the question is the only evidence.',
    `Do not write vault or memory files. Call rhythm_complete_research_pass with artifacts [] and sources [{"url":"${sourceUrl}","canonical_url":"${sourceUrl}","capture_status":"failed","failure":{"code":"SMOKE_FIXTURE","message":"fixture source is not fetched"}}].`,
    `Answer in at most three sentences and cite ${sourceUrl}. Begin the final synthesis with the Markdown heading "## Smoke lantern finding".`,
  ];
  const owned: { projectId?: string; name: string; question: string; deadline: number } = { name, question, deadline };
  const api = await observedResearchApi(page, token);
  // The disposable engine has no obsidian MCP (the real one needs the operator's Obsidian app); serve the research
  // profile's required one from a fixture-local stdio server over a fixture vault, registered for this run only.
  const obsidian = new FixtureObsidianMcp(api, manifest.fixtureRoot, path.join(packaged.appPath, 'Contents/Resources/node/bin/node'));
  try {
    await obsidian.start();
    // The research profile requires the obsidian (vault) and rhythm MCPs; AgentRunner's readiness preflight fails every
    // stage before any model turn when either is absent, which surfaced only as a zero-token "terminal" run.
    const mcps = await api.json<Array<{ name: string; status: string }>>('/opencode/mcp');
    for (const name of ['obsidian', 'rhythm']) {
      const status = mcps.find(server => server.name === name)?.status ?? 'missing';
      expect(['connected', 'configured'], `UNVERIFIED: the research profile's required ${name} MCP is ${status} in this fixture engine`).toContain(status);
    }
    await page.getByTestId('research-new-project').click();
    const dialog = page.getByTestId('research-project-dialog');
    await dialog.getByLabel('Project name').fill(name);
    await dialog.getByLabel('Research question').fill(question);
    await dialog.getByLabel('Goals (one per line)').fill(goals.join('\n'));
    const provider = loan!.provider === 'anthropic' ? 'anthropic' : 'openai';
    const options = dialog.getByTestId('research-researcher-model').locator('option');
    let values: string[] = [];
    // The picker reloads independently from the worker's catalog request.
    await expect.poll(async () => {
      values = await options.evaluateAll(items => items.map(item => (item as HTMLOptionElement).value));
      const prefix = `${provider}/`;
      return new Set(values.filter(value => value.startsWith(prefix) &&
        affordableResearchModel(value.slice(prefix.length)))).size;
    }, { timeout: 15_000, message: 'Two distinct affordable loaned models must appear in the rendered picker' })
      .toBeGreaterThanOrEqual(2);
    const models = chooseModels(values, provider);
    // With distinct choices, the per-stage actual-model check below proves each stage ran its own policy model.
    expect(models.lead.modelId, 'UNVERIFIED: the loaned catalog must offer two affordable models for distinct lead/researcher stages').not.toBe(models.researcher.modelId);
    await dialog.getByTestId('research-lead-model').selectOption(label(models.lead));
    await dialog.getByTestId('research-researcher-model').selectOption(label(models.researcher));
    await dialog.getByTestId('research-budget-preset-quick').click();
    const creating = responseFor(page, 'POST', '/agent-research/projects');
    await page.getByTestId('research-project-create').click();
    const created = await creating;
    await assertResponse(created, 'POST', '/agent-research/projects', 201);
    expect(created.request().postDataJSON()).toMatchObject({ name, question, goals, profileId: 'research', modelPolicy: models, budget: QUICK,
      criticConfig: { enabled: true }, synthesisConfig: { enabled: true } });
    const project = await created.json() as Project;
    owned.projectId = project.id;
    expect(project).toMatchObject({ name, question, ownerUserId: manifest.ownerUserId });
    await expect(page.getByTestId('research-budget-summary')).toHaveText('Up to 1 pass · 2M tokens · $2 · 10 min');

    const starting = responseFor(page, 'POST', `/agent-research/projects/${project.id}/runs`);
    await page.getByTestId('research-start-run').click();
    const started = await starting;
    await assertResponse(started, 'POST', `/agent-research/projects/${project.id}/runs`, 201);
    const runId = (await started.json() as Run).id;
    let run = await api.json<Run>(`/agent-research/projects/${project.id}/runs/${runId}`);
    expect(run.configSnapshot).toMatchObject({ modelPolicy: models, budget: QUICK, question });
    await expect.poll(async () => (run = await api.json<Run>(`/agent-research/projects/${project.id}/runs/${runId}`)).status,
      { timeout: Math.max(1_000, deadline - Date.now()), intervals: [5_000], message: 'the bounded run must reach a terminal state inside the model loan' })
      .not.toMatch(new RegExp(`^(${ACTIVE.join('|')})$`));

    // Budget ledger: the run's usage is exactly the sum of its stage transcripts, and the run discloses how it ended.
    const stages = run.progress.stages ?? [];
    const ledger = usageFromSqlite(runId);
    expect(['complete', 'degraded'], `run ended ${run.status} ${JSON.stringify(run.diagnostics)}`).toContain(run.status);
    expect(run.usage.tokens).toBeGreaterThan(0);
    expect(run.usage.tokens).toBe(ledger.tokens);
    expect(run.usage.costUsd).toBeCloseTo(ledger.costUsd, 9);
    expect(stages.reduce((sum, stage) => sum + stage.tokens, 0)).toBe(ledger.tokens);
    const exhausted = run.usage.tokens >= QUICK.maxTokens || run.usage.costUsd >= QUICK.maxCostUsd;
    const roles = stages.map(stage => stage.role).sort();
    if (exhausted) {
      expect(run.status).toBe('degraded');
      expect(run.diagnostics).toMatchObject({ budgetExhausted: true, finishedWithCurrentEvidence: true, degraded: true });
      expect(roles).toEqual(['evidence', 'plan', 'synthesis']);
    } else {
      expect(run.status, `run ended ${run.status} ${JSON.stringify(run.diagnostics)}`).toBe('complete');
      expect(run.diagnostics).toEqual({});
      expect(roles).toEqual(['critic', 'evidence', 'plan', 'synthesis']);
    }
    for (const stage of stages) {
      expect(stage.status, `${stage.role} stage`).toBe('done');
      expect(stage.model).toBe(label(stage.role === 'evidence' ? models.researcher : models.lead));
    }
    expect(stages.find(stage => stage.role === 'evidence')?.angle).toEqual(expect.stringMatching(/\S/));
    const synthesis = stages.find(stage => stage.role === 'synthesis')!;
    expect(synthesis.report).toMatch(/teal/i);

    // Actual provider/model per stage, from the real engine transcripts behind each stage session.
    const jobs = localRows('SELECT id,agent_session_id FROM agent_research_jobs WHERE project_run_id=?', runId);
    expect(jobs.map(job => String(job.id)).sort()).toEqual(stages.map(stage => stage.id).sort());
    for (const stage of stages) {
      const sessionId = String(jobs.find(job => job.id === stage.id)!.agent_session_id);
      const { session } = await api.json<{ session: { sdkSessionId: string; cwd: string; ownerUserId: number } }>(`/agent-sessions/${sessionId}`);
      expect(session.ownerUserId).toBe(manifest.ownerUserId);
      const assistants = (await engineMessages(session.sdkSessionId, session.cwd)).filter(message => message.info.role === 'assistant');
      expect(assistants.length, `${stage.role} must have run a real model turn`).toBeGreaterThan(0);
      const expected = stage.role === 'evidence' ? models.researcher : models.lead;
      expect(new Set(assistants.map(message => `${message.info.providerID}/${message.info.modelID}`)), `${stage.role} actual model`).toEqual(new Set([label(expected)]));
      expect(stage.tokens).toBe(ledger.bySession.get(sessionId) ?? 0);
    }

    // The fixture source is recorded once for the run, however many stages registered it.
    expect(run.sources.filter(source => source.canonical_url === sourceUrl)).toHaveLength(1);
    expect(localRows('SELECT capture_status FROM agent_research_curated_sources WHERE project_run_id=? AND canonical_url=?', runId, sourceUrl)).toEqual([{ capture_status: 'failed' }]);
    await page.getByTestId(`research-run-${runId}`).click();
    for (const role of ['plan', 'evidence', 'synthesis']) await expect(page.getByTestId(`research-stage-${role}`)).toContainText('done');
    await expect(page.getByTestId('research-budget-exhausted')).toHaveCount(exhausted ? 1 : 0);
    await expect(page.getByRole('region', { name: 'Curated sources' })).toContainText(sourceUrl);
    const markdown = await api.fetch(`/agent-research/projects/${project.id}/runs/${runId}/export?format=markdown`);
    expect(markdown.status).toBe(200);
    expect(await markdown.text()).toContain(sourceUrl);

    // Living magazine: the watching page publishes exactly one owned artifact for this run.
    let artifactId = '';
    await expect.poll(async () => (artifactId = (await api.json<Project>(`/agent-research/projects/${project.id}`)).magazineArtifactId ?? ''),
      { timeout: 30_000, message: 'a synthesized run watched by the research page must publish its magazine' }).toMatch(/^[0-9a-f-]{36}$/);
    const magazineTitle = `${name} — research magazine`;
    let artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
    expect(artifact).toMatchObject({ id: artifactId, title: magazineTitle, ownerUserId: manifest.ownerUserId, visibility: 'private',
      currentBundleRevision: 1, currentStateRevision: 1, state: { kind: 'research-magazine', projectId: project.id, runId, comments: [] } });
    expect(artifact.state.versions).toEqual([expect.objectContaining({ version: 1, runId })]);
    const html = await (await api.fetch(`/agent-research/projects/${project.id}/runs/${runId}/magazine`)).text();
    const bundles = localRows("SELECT body FROM live_artifact_contents WHERE artifact_id=? AND kind='bundle'", artifactId);
    expect(bundles).toHaveLength(1);
    const bundle = JSON.parse(String(bundles[0]!.body)) as { html: string; css: string; js: string };
    expect(bundle.html).toBe(html.replace(/<meta\s+http-equiv="Content-Security-Policy"[^>]*>/i, ''));
    expect(bundle.js).toContain("'research.ask'");
    expect(localRows('SELECT provider,artifact_url FROM agent_designs WHERE artifact_url=?', `rhythm-artifact://app/${artifactId}`))
      .toEqual([{ provider: 'rhythm-research', artifact_url: `rhythm-artifact://app/${artifactId}` }]);

    // Same run + same bytes is a no-op: a fresh watching document republishes nothing.
    const writes: Request[] = [];
    const recordWrite = (request: Request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() !== 'GET' && (path === '/live-artifacts' || path.startsWith(`/live-artifacts/${artifactId}`))) writes.push(request);
    };
    page.on('request', recordWrite);
    try {
      const reread = page.waitForResponse(response => response.request().method() === 'GET' && new URL(response.url()).pathname === `/live-artifacts/${artifactId}`, { timeout: 30_000 });
      void reread.catch(() => {});
      await page.reload();
      await page.getByTestId(`research-project-${project.id}`).click();
      await page.getByTestId(`research-run-${runId}`).click();
      expect((await reread).status()).toBe(200);
      await delay(3_000);
    } finally { page.off('request', recordWrite); }
    expect(writes.map(request => `${request.method()} ${new URL(request.url()).pathname}`)).toEqual([]);
    expect(localRows('SELECT current_bundle_revision,current_state_revision FROM live_artifacts WHERE id=?', artifactId))
      .toEqual([{ current_bundle_revision: 1, current_state_revision: 1 }]);

    // Magazine opens the sandboxed artifact; its per-source "Ask" seeds the run's exact discussion.
    await page.getByTestId('research-magazine').click();
    await expect(page).toHaveURL(new RegExp(`#/dashboard\\?artifactId=${artifactId}$`));
    const frame = page.frameLocator(`[data-testid="live-artifact-surface"][data-artifact-id="${artifactId}"] [data-testid="live-artifact-frame"]`);
    await expect(frame.locator('header.hero h1')).toHaveText(name);
    await frame.locator('details summary').first().click();
    const discussing = responseFor(page, 'POST', `/agent-research/projects/${project.id}/runs/${runId}/discussions`);
    await frame.getByRole('button', { name: `Ask about ${sourceUrl}`, exact: true }).click();
    const discussion = await discussing;
    await assertResponse(discussion, 'POST', `/agent-research/projects/${project.id}/runs/${runId}/discussions`, 202);
    const { sessionId } = await discussion.json() as { sessionId: string };
    await expect(page).toHaveURL(new RegExp(`#/agents\\?sessionId=${sessionId}$`));
    // The per-source "Ask" sends anchor:null (magazineArtifact.ts), so magazinePrompt cites the whole magazine:
    // label `magazine` (no `#`, which marks an in-page section) and a link with no `&anchor=`.
    await expect(page.getByTestId('composer-input')).toHaveValue(
      `> ${sourceUrl}\n\nSource: ${sourceUrl}\n\nMagazine section: [magazine](#/dashboard?artifactId=${artifactId})\n\n`);
    await page.getByTestId('composer-input').fill('');
    await expect.poll(async () => (artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`)).state.discussionSessionId).toBe(sessionId);
    expect(artifact.currentStateRevision).toBe(2);
    expect(await api.json(`/agent-research/sessions/${sessionId}/magazine`)).toEqual({ projectId: project.id, runId, artifactId });
    const links = localRows('SELECT project_run_id,owner_user_id,agent_session_id,context_snapshot_json FROM agent_research_qa_links WHERE project_id=?', project.id);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ project_run_id: runId, owner_user_id: manifest.ownerUserId, agent_session_id: sessionId });
    const snapshot = JSON.parse(String(links[0]!.context_snapshot_json)) as { synthesis: string; sources: Array<{ url: string; status: string }> };
    expect(snapshot.synthesis).toBe(synthesis.report);
    expect(snapshot.sources).toContainEqual({ id: expect.stringMatching(/^S\d+$/), url: sourceUrl, status: 'failed' });
    await expect.poll(() => String(localRows("SELECT raw_text FROM agent_session_messages WHERE session_id=? AND role='input' ORDER BY id LIMIT 1", sessionId)[0]?.raw_text ?? ''),
      { timeout: 30_000, message: 'the discussion must be grounded in the frozen synthesis and its curated source' })
      .toContain(`] ${sourceUrl} (failed)`);
    expect(String(localRows("SELECT raw_text FROM agent_session_messages WHERE session_id=? AND role='input' ORDER BY id LIMIT 1", sessionId)[0]!.raw_text))
      .toContain(`CANONICAL SYNTHESIS:\n${synthesis.report}`);

    // Regression caught: selected-section Ask must reuse the frozen discussion, and returning via
    // its real anchor must scroll the already-open magazine, not leave the cached frame at the top.
    // Only edit the draft: the discussion's initial turn above is the sole discussion model call.
    await waitIdle(api, sessionId, deadline);
    const { session: discussionSession } = await api.json<{ session: { ownerUserId: number; sdkSessionId: string; cwd: string } }>(`/agent-sessions/${sessionId}`);
    expect(discussionSession.ownerUserId).toBe(manifest.ownerUserId);
    const beforeMessageIds = (await engineMessages(discussionSession.sdkSessionId, discussionSession.cwd)).map(message => message.info.id).sort();
    const beforeArtifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
    const originalViewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    const selectedAskWrites: string[] = [];
    const recordSelectedAskWrite = (request: Request) => {
      const pathname = new URL(request.url()).pathname;
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method()) && (
        pathname === `/live-artifacts/${artifactId}` || pathname.startsWith(`/live-artifacts/${artifactId}/`)
        || pathname === `/agent-sessions/${sessionId}` || pathname.startsWith(`/agent-sessions/${sessionId}/`)
        || pathname === `/agent-research/projects/${project.id}` || pathname.startsWith(`/agent-research/projects/${project.id}/`)
      )) selectedAskWrites.push(`${request.method()} ${pathname}`);
    };
    page.on('request', recordSelectedAskWrite);
    try {
      // Set only this owned page's starting viewport; derive the scroll-control height below.
      await page.setViewportSize({ width: 1100, height: 720 });
      const magazineRoute = `#/dashboard?artifactId=${artifactId}`;
      await page.evaluate(hash => { window.location.hash = hash; }, magazineRoute);
      await expect(page).toHaveURL(`rhythm://app/index.html${magazineRoute}`);
      await expect(frame.locator('header.hero h1')).toHaveText(name);
      const heading = frame.locator('article > h2[id]').filter({ hasText: /^Smoke lantern finding$/ });
      await expect(heading, 'the real synthesis must supply the requested article heading').toHaveCount(1);
      await heading.scrollIntoViewIfNeeded();
      const selected = await heading.evaluate(element => {
        const selection = window.getSelection();
        if (!selection) throw new Error('The real magazine frame has no DOM Selection');
        const range = document.createRange();
        range.selectNodeContents(element);
        selection.removeAllRanges();
        selection.addRange(range);
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return { anchor: element.id, quote: String(selection).trim().slice(0, 1000) };
      });
      expect(selected.anchor).toMatch(/^[A-Za-z0-9_-]{1,120}$/);
      expect(selected.quote).toBe('Smoke lantern finding');
      const selectionActions = frame.getByRole('toolbar', { name: 'Selection actions', exact: true });
      await expect(selectionActions).toBeVisible();
      await selectionActions.getByRole('button', { name: 'Ask about this', exact: true }).click();
      await expect(page).toHaveURL(`rhythm://app/index.html#/agents?sessionId=${sessionId}`);
      const composer = page.getByTestId('composer-input');
      const expectedAnchorRoute = `${magazineRoute}&anchor=${selected.anchor}`;
      await expect(composer).toHaveValue(
        `${selected.quote.split('\n').map(line => `> ${line}`).join('\n')}\n\nMagazine section: [#${selected.anchor}](${expectedAnchorRoute})\n\n`);
      const anchorRoute = (await composer.inputValue()).match(/Magazine section: \[#[A-Za-z0-9_-]+\]\((#\/dashboard\?artifactId=[^\s)]+)\)/)?.[1];
      expect(anchorRoute).toBe(expectedAnchorRoute);
      await composer.fill(''); // never submit another turn

      // Negative control on the actual cached document: remove the selection and put the target
      // strictly below its viewport before following the draft's real link through the app router.
      // No reload, injected heading, application-state mutation, or post-navigation test scroll.
      await page.evaluate(hash => { window.location.hash = hash; }, magazineRoute);
      await expect(page).toHaveURL(`rhythm://app/index.html${magazineRoute}`);
      await expect(frame.locator('header.hero h1')).toHaveText(name);
      const geometry = await heading.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { documentY: rect.top + scrollY, headingHeight: rect.height, frameHeight: innerHeight };
      });
      const targetFrameHeight = Math.floor(geometry.documentY / 2);
      expect(targetFrameHeight, 'the real article must allow a below-fold control and a fully visible heading').toBeGreaterThan(geometry.headingHeight + 1);
      const pageHeight = await page.evaluate(() => innerHeight);
      await page.setViewportSize({ width: 1100, height: Math.min(pageHeight, Math.floor(pageHeight - geometry.frameHeight + targetFrameHeight)) });
      await heading.evaluate(() => {
        window.getSelection()?.removeAllRanges();
        window.scrollTo(0, 0);
      });
      await expect.poll(() => heading.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return innerHeight > 0 && scrollY === 0 && rect.top > innerHeight;
      }), { message: 'anchor target must start outside the real magazine viewport' }).toBe(true);
      await page.evaluate(hash => { window.location.hash = hash; }, `#/agents?sessionId=${sessionId}`);
      await expect(page).toHaveURL(`rhythm://app/index.html#/agents?sessionId=${sessionId}`);
      // The link is in an unsent draft; follow its captured href without paying to render a turn.
      await page.evaluate(hash => { window.location.hash = hash; }, anchorRoute!);
      await expect(page).toHaveURL(`rhythm://app/index.html${expectedAnchorRoute}`);
      await expect.poll(() => heading.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return scrollY > 1 && rect.top >= -1 && rect.bottom <= innerHeight;
      }), { timeout: 30_000, message: 'returning through the anchor must move the cached magazine to the selected section' }).toBe(true);

      const returnedArtifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
      expect(returnedArtifact.currentBundleRevision).toBe(beforeArtifact.currentBundleRevision);
      expect(returnedArtifact.currentStateRevision).toBe(beforeArtifact.currentStateRevision);
      expect(returnedArtifact.state).toEqual(beforeArtifact.state);
      expect(returnedArtifact.state.discussionSessionId).toBe(sessionId);
      expect(await api.json(`/agent-research/sessions/${sessionId}/magazine`)).toEqual({ projectId: project.id, runId, artifactId });
      expect(localRows('SELECT project_run_id,owner_user_id,agent_session_id,context_snapshot_json FROM agent_research_qa_links WHERE project_id=?', project.id)).toEqual(links);
      expect((await engineMessages(discussionSession.sdkSessionId, discussionSession.cwd)).map(message => message.info.id).sort()).toEqual(beforeMessageIds);
      expect(selectedAskWrites, 'selected Ask and anchor focus must neither create another discussion/turn nor write artifact state').toEqual([]);
    } finally {
      page.off('request', recordSelectedAskWrite);
      await page.setViewportSize(originalViewport);
    }
  } finally {
    try { await cleanupResearch(page, api, manifest, owned); } finally { await obsidian.cleanup(); }
  }
});
