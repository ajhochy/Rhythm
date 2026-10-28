// Research budgets end-to-end with NO model: every stage of a real lead/researcher run (plan, parallel researchers,
// synthesis) is a real AgentRunner session on the real packaged engine, answered by the in-worker loopback
// transport, which reports provider usage. Only the model wire is scripted; the research API, orchestrator,
// budget ledger (engine-reported message tokens), renderer and magazine publisher are the real packaged ones.
// The transport holds researcher turns open, so the test controls exactly when each one finishes and spends.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test as unverified } from '@playwright/test';
import { assertResponse, expect, expectOwnedApiErrorLine, localRows, responseFor, test } from './feature-test';
import { privateActor } from './helpers/w2-research-owned';
import { W3ScriptedTransport, within, type W3Step } from './helpers/w3-sessions-transport';
import { ACTIVE_RUN, cleanupOwnedResearch, researchRun, watchResearchProject, type OwnedResearchProject, type ResearchRun } from './helpers/w5-research-owned';

const title = '[AI GAP:research-model-planning-budget] [AI GAP:research-projects-and-magazine-artifacts] concurrent researchers stay within the pool and the token budget: a budget spent mid-run launches no further researcher, waits for the in-flight ones, then finishes explicitly with a degraded synthesis that discloses the gap; a budget spent before launch dispatches nothing; an uncatalogued model is refused @tier:no-model';
type CatalogRow = { provider: string; modelId: string; authorized: boolean; available: boolean | 'unknown'; visible?: boolean };
const BUDGET = { maxPasses: 5, maxTokens: 50_000, maxCostUsd: 5, maxWallClockMs: 10 * 60_000 };
const usage = (prompt_tokens: number, completion_tokens: number) => ({ prompt_tokens, completion_tokens });

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: the loopback research provider may only be registered inside an explicit disposable qualification fixture'); });
} else test(title, async ({ page }) => {
  // Bugs caught: (1) more than MAX_PARALLEL_RESEARCHERS (3) researchers in flight, or fewer (no real parallelism);
  // (2) a researcher launched after the run's engine-reported tokens passed maxTokens; (3) the run finalized (or
  // its synthesis started) while researchers were still in flight, i.e. two terminal writers; (4) budget exhaustion
  // ending silently: no synthesis, a critic run anyway, a synthesis prompt that hides the missing passes, or
  // diagnostics/UI that do not say the budget ran out; (5) usage that loses or double-counts engine-reported tokens
  // (AgentRunner's completion write nulled the bridge's tokens_json: patch B-research-usage-tokens); (6) a
  // budget already spent at launch still dispatching a stage; (7) a model outside the live catalog accepted.
  test.setTimeout(540_000);
  const { manifest, api } = privateActor();
  const nonce = randomUUID().slice(0, 8);
  const transport = new W3ScriptedTransport(api);
  const steps: W3Step[] = [];
  const main: OwnedResearchProject = { name: `[smoke] w5 research budget ${nonce}`, question: `[smoke] ${nonce}: what color is the budget lantern?` };
  const before: OwnedResearchProject = { name: `[smoke] w5 research prelaunch ${nonce}`, question: `[smoke] ${nonce}: is any pass allowed?` };
  const refused: OwnedResearchProject = { name: `[smoke] w5 research refused ${nonce}`, question: `[smoke] ${nonce}: uncatalogued model` };
  const errors: unknown[] = [];
  try {
    await transport.start('[smoke] w5 research budget');
    const ref = { providerId: transport.providerId, modelId: transport.modelId };
    const label = `${ref.providerId}/${ref.modelId}`;
    await expect.poll(async () => (await api.json<CatalogRow[]>('/agents/models/catalog')).some(row => row.provider === ref.providerId
      && row.modelId === ref.modelId && row.authorized && row.available !== false && row.visible !== false), { timeout: 60_000,
      message: 'UNVERIFIED: the loopback research model must be a selectable catalog model' }).toBe(true);
    const create = (project: OwnedResearchProject, budget: Record<string, number>, researcher: typeof ref = ref) => api.fetch('/agent-research/projects', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: project.name, question: project.question, goals: [], profileId: transport.profileId,
        modelPolicy: { lead: ref, researcher }, criticConfig: { enabled: true, profileId: transport.profileId },
        synthesisConfig: { enabled: true, profileId: transport.profileId }, budget }),
    });

    // (7) A researcher model the live catalog does not offer is refused before any project exists.
    const missing = { providerId: transport.providerId, modelId: `w5-missing-${nonce}` };
    const rejected = await create(refused, BUDGET, missing);
    const message = `modelPolicy.researcher ${missing.providerId}/${missing.modelId} is not an available model`;
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled BAD_REQUEST POST /agent-research/projects — ${message} { authUserId: ${manifest.ownerUserId} }`);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({ error: { code: 'BAD_REQUEST', message } });
    expect(localRows('SELECT id FROM agent_research_projects WHERE name=?', refused.name)).toEqual([]);

    // (6) maxPasses 0: the budget is spent before launch, so the run ends budget_exhausted with no stage at all.
    const created0 = await create(before, { ...BUDGET, maxPasses: 0 });
    expect(created0.status).toBe(201);
    before.id = (await created0.json() as { id: string }).id;
    const start0 = await api.fetch(`/agent-research/projects/${before.id}/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ triggerType: 'manual' }) });
    expect(start0.status).toBe(201);
    const run0 = (await start0.json() as ResearchRun).id;
    let pre: ResearchRun | undefined;
    await expect.poll(async () => (pre = await researchRun(api, before.id!, run0)).status, { timeout: 30_000 }).toBe('budget_exhausted');
    expect(pre!.diagnostics).toEqual({ budgetExhausted: true, reasons: ['pass_count'] });
    expect(localRows('SELECT id FROM agent_research_jobs WHERE project_run_id=?', run0), 'no stage may be created once the budget is spent').toEqual([]);
    expect(transport.turnLog, 'no model request may be made for a run whose budget is spent at launch').toEqual([]);
    await watchResearchProject(page, before.id);
    await page.getByTestId(`research-run-${run0}`).click();
    await expect(page.getByTestId('research-budget-exhausted')).toHaveText('Budget ran out (pass count).');
    await expect(page.getByTestId('research-report-unavailable')).toHaveText('This run stopped before gathering any evidence, so there is no report. Adjust the budget if needed and start a new run.');
    await expect(page.getByTestId('research-finish')).toHaveCount(0);
    await expect(page.getByTestId('research-export')).toBeDisabled();

    // The main run: the lead plans five angles; three researchers run at once and are held open.
    const created = await create(main, BUDGET);
    expect(created.status).toBe(201);
    main.id = (await created.json() as { id: string }).id;
    const angles = ['A', 'B', 'C', 'D', 'E'].map(letter => `Lantern angle ${letter} ${nonce}`);
    const plan = transport.script(`research-plan-v1). You are the lead researcher.\n\nQuestion: ${main.question}`, JSON.stringify(angles), { usage: usage(100, 20) });
    // Researcher A alone spends past maxTokens (60,010 > 50,000); B and C are cheap.
    const researchers = angles.map((angle, index) => transport.script(`Your research angle: ${angle}\n`, `Finding ${index} ${nonce}: the lantern is teal.`,
      { hold: true, usage: index === 0 ? usage(60_000, 10) : usage(100, 10) }));
    const synthesisText = `## Lantern report ${nonce}\n\nOnly three of five angles were researched before the token budget ran out; the lantern is teal.`;
    const synthesis = transport.script(`Code-owned synthesis stage (research-synthesis-v1).\n\nQuestion: ${main.question}`, synthesisText, { usage: usage(100, 20) });
    steps.push(plan, ...researchers, synthesis);

    await watchResearchProject(page, main.id);
    const starting = responseFor(page, 'POST', `/agent-research/projects/${main.id}/runs`);
    await page.getByTestId('research-start-run').click();
    const started = await starting;
    await assertResponse(started, 'POST', `/agent-research/projects/${main.id}/runs`, 201);
    const runId = (await started.json() as ResearchRun).id;
    expect((await researchRun(api, main.id, runId)).configSnapshot).toMatchObject({ modelPolicy: { lead: ref, researcher: ref }, budget: BUDGET });
    const jobs = () => localRows('SELECT pass_role,pass_ordinal,status FROM agent_research_jobs WHERE project_run_id=? ORDER BY pass_ordinal', runId);

    // (1) Exactly three researchers in flight at once; angles D and E wait for a free slot.
    await within(plan.started, transport, 'the lead plan turn', 120_000);
    await within(Promise.all(researchers.slice(0, 3).map(step => step.started)), transport, 'three parallel researcher turns', 120_000);
    await delay(2_000);
    expect(transport.maxActiveTurns, 'researchers in flight at once').toBe(3);
    expect(researchers.slice(3).map(step => step.requests), 'D and E must not start while the pool is full').toEqual([0, 0]);
    expect(jobs()).toEqual([
      ...[0, 1, 2].map(ordinal => ({ pass_role: 'evidence', pass_ordinal: ordinal, status: 'gathering' })),
      { pass_role: 'plan', pass_ordinal: 999, status: 'done' },
    ]);

    // (2) A finishes and spends past maxTokens. Its freed worker must re-check the engine-reported usage and stop.
    researchers[0].release();
    await expect.poll(async () => (await researchRun(api, main.id!, runId)).usage.tokens, { timeout: 30_000,
      message: 'the run ledger must hold the plan and researcher A tokens the engine reported (120 + 60,010)' }).toBe(60_130);
    await delay(3_000);
    expect(researchers.slice(3).map(step => step.requests), 'no researcher may launch once the token budget is spent').toEqual([0, 0]);
    // (3) Still one writer: B and C are in flight, so the run is neither finalized nor synthesizing.
    let run = await researchRun(api, main.id, runId);
    expect(run.status).toBe('running');
    expect(jobs()).toEqual([
      { pass_role: 'evidence', pass_ordinal: 0, status: 'done' },
      { pass_role: 'evidence', pass_ordinal: 1, status: 'gathering' },
      { pass_role: 'evidence', pass_ordinal: 2, status: 'gathering' },
      { pass_role: 'plan', pass_ordinal: 999, status: 'done' },
    ]);
    expect(synthesis.requests).toBe(0);

    // (4) The in-flight researchers finish; the run then writes ONE synthesis from the evidence it has, skipping the critic.
    researchers[1].release();
    researchers[2].release();
    await within(synthesis.started, transport, 'the budget-exhausted synthesis turn', 120_000);
    const prompt = transport.turnLog.find(text => text.includes('Code-owned synthesis stage (research-synthesis-v1).'))!;
    expect(prompt).toContain('DEGRADED SYNTHESIS: 2 missing pass result(s). State the gap explicitly and never fabricate consensus.');
    expect(prompt).toContain('Contrarian review: No contrarian review: the research budget ran out, so the critic stage was skipped. Say so in the report.');
    for (const index of [0, 1, 2]) expect(prompt).toContain(`Finding ${index} ${nonce}: the lantern is teal.`);
    await expect.poll(async () => (run = await researchRun(api, main.id!, runId)).status, { timeout: 60_000 })
      .not.toMatch(new RegExp(`^(${ACTIVE_RUN.join('|')})$`));
    expect(run.status).toBe('degraded');
    expect(run.diagnostics).toEqual({ budgetExhausted: true, reasons: ['tokens'], finishedWithCurrentEvidence: true, degraded: true, criticAvailable: false });
    expect(run.progress).toMatchObject({ totalPasses: 5, completedPasses: 3, failedPasses: 0 });
    expect(run.completedAt).toEqual(expect.any(String));
    const stages = [...(run.progress.stages ?? [])].sort((a, b) => a.ordinal - b.ordinal);
    expect(stages.map(stage => ({ role: stage.role, status: stage.status, model: stage.model, angle: stage.angle, tokens: stage.tokens }))).toEqual([
      { role: 'evidence', status: 'done', model: label, angle: angles[0], tokens: 60_010 },
      { role: 'evidence', status: 'done', model: label, angle: angles[1], tokens: 110 },
      { role: 'evidence', status: 'done', model: label, angle: angles[2], tokens: 110 },
      { role: 'plan', status: 'done', model: label, angle: null, tokens: 120 },
      { role: 'synthesis', status: 'done', model: label, angle: null, tokens: 120 },
    ]);
    expect(stages.find(stage => stage.role === 'synthesis')!.report).toBe(synthesisText);
    expect(run.usage).toEqual({ tokens: 60_470, costUsd: 0 });
    expect(transport.turnLog.some(text => text.includes('research-critic-v1')), 'the critic must be skipped once the budget is spent').toBe(false);

    // One terminal outcome: nothing re-opens, re-dispatches or rewrites the finished run.
    await delay(4_000);
    const settled = await researchRun(api, main.id, runId);
    expect({ status: settled.status, completedAt: settled.completedAt, diagnostics: settled.diagnostics })
      .toEqual({ status: run.status, completedAt: run.completedAt, diagnostics: run.diagnostics });
    expect(jobs()).toHaveLength(5);
    expect(steps.map(step => step.requests), 'each scripted turn is requested at most once').toEqual([1, 1, 1, 1, 0, 0, 1]);
    expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    expect(transport.maxActiveTurns).toBe(3);

    // The user sees the explicit, degraded finish; the report still exists and is publishable.
    await watchResearchProject(page, main.id);
    await page.getByTestId(`research-run-${runId}`).click();
    await expect(page.getByTestId(`research-run-${runId}`)).toContainText('degraded');
    await expect(page.getByTestId('research-budget-exhausted'))
      .toHaveText('Budget ran out (tokens); the report was written from the evidence gathered so far, without a critic review.');
    await expect(page.getByTestId('research-stage-evidence')).toHaveCount(3);
    await expect(page.getByTestId('research-stage-critic')).toHaveCount(0);
    await expect(page.getByTestId('research-stage-synthesis')).toContainText('done');
    await expect(page.getByTestId('research-report-unavailable')).toHaveCount(0);
    await expect(page.getByTestId('research-export')).toBeEnabled();
    // The watched synthesized run publishes its magazine; the report states the degraded status.
    await expect.poll(async () => (await api.json<{ magazineArtifactId: string | null }>(`/agent-research/projects/${main.id}`)).magazineArtifactId ?? '',
      { timeout: 30_000, message: 'a degraded run with a synthesis must still publish its magazine' }).toMatch(/^[0-9a-f-]{36}$/);
    const magazine = await api.fetch(`/agent-research/projects/${main.id}/runs/${runId}/magazine`);
    expect(magazine.status).toBe(200);
    const html = await magazine.text();
    expect(html).toContain('<div class="stats"><span>degraded</span><span>60470 tokens</span>');
    expect(html).toContain(`<h2 id="lantern-report-${nonce}">Lantern report ${nonce}</h2>`);
  } catch (error) { errors.push(error); } finally {
    for (const step of steps) step.release();
    try { await cleanupOwnedResearch(page, api, manifest, [main, before, refused], Date.now() + 120_000); } catch (error) { errors.push(error); }
    try { await transport.cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'w5 research budget failed');
});
