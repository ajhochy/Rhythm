import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { env } from '../config/env';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentDesignsRepository } from '../repositories/agent_designs_repository';
import { AgentResearchRepository, type ResearchProject } from '../repositories/agent_research_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { guidancePrompt } from '../services/research_project_orchestrator';
import { startTestServer } from './helpers/real_server';

// Source integration only: completed reports are owned fixtures, not model output.
// Runtime imports run the real web publisher/gateways without adding web source to the API tsc rootDir.
const webSource = (relative: string) => path.resolve(__dirname, '../../../web/src', relative);

describe('research magazine production publisher over real HTTP and SQLite', () => {
  let db: Database.Database;
  let previousDb: Database.Database | null;
  let baseUrl: string;
  let close: (() => Promise<void>) | undefined;
  let storageRoot: string;
  let ownerId: number;
  let token: string;
  let foreignToken: string;
  let repository: AgentResearchRepository;
  const defaults = {
    researchProjectsEnabled: env.researchProjectsEnabled,
    agentExecutionEnabled: env.agentExecutionEnabled,
    dbClient: env.dbClient,
    liveArtifactStorageDir: env.liveArtifactStorageDir,
  };

  beforeEach(async () => {
    env.researchProjectsEnabled = true;
    env.agentExecutionEnabled = true;
    env.dbClient = 'sqlite';
    storageRoot = await mkdtemp(path.join(tmpdir(), 'gap-research-magazine-'));
    env.liveArtifactStorageDir = storageRoot;
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    previousDb = setDb(db);
    const users = new UsersRepository();
    ownerId = users.create({ name: 'Research owner', email: `${randomUUID()}@example.test` }).id;
    const foreignId = users.create({ name: 'Other owner', email: `${randomUUID()}@example.test` }).id;
    token = (await new SessionsRepository().createAsync(ownerId)).token;
    foreignToken = (await new SessionsRepository().createAsync(foreignId)).token;
    repository = new AgentResearchRepository();
    ({ baseUrl, close } = await startTestServer(createApp()));
    expect((await api('/workspaces', 'POST', { name: 'Disposable research workspace' })).status).toBe(201);
  });

  afterEach(async () => {
    await close?.();
    close = undefined;
    setDb(previousDb);
    db?.close();
    Object.assign(env, defaults);
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  });

  function api(route: string, method = 'GET', body?: unknown, bearer = token) {
    return fetch(`${baseUrl}${route}`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async function clients() {
    const [researchModule, artifactModule, magazine] = await Promise.all([
      import(webSource('gateway/research.ts')),
      import(webSource('gateway/live-artifacts.ts')),
      import(webSource('research/magazineArtifact.ts')),
    ]);
    return {
      research: researchModule.createLiveResearchGateway(baseUrl, token),
      artifacts: artifactModule.createLiveArtifactsGateway(baseUrl, token),
      magazine,
    };
  }

  async function project(): Promise<ResearchProject> {
    const response = await api('/agent-research/projects', 'POST', {
      name: 'Owned evidence magazine', question: 'Which observations are supported?', goals: ['Preserve source evidence'],
      profileId: 'research', passConfig: [], modelPolicy: {},
      criticConfig: { enabled: false }, synthesisConfig: { enabled: false },
    });
    expect(response.status).toBe(201);
    return response.json() as Promise<ResearchProject>;
  }

  async function completedRun(input: ResearchProject, heading: string, finding: string) {
    const run = (await repository.createProjectRun(input.id, ownerId, 'manual'))!;
    const synthesis = await repository.createProjectPassJob({
      projectId: input.id, projectRunId: run.id, ownerUserId: ownerId,
      question: input.question, role: 'synthesis', ordinal: 1001, profileId: 'research', config: {},
    });
    await repository.updateProjectPassJob(synthesis.id, ownerId, {
      status: 'done', report: `## ${heading}\n\n${finding}\n\n[Evidence](https://example.test/evidence)`,
    });
    await repository.updateProjectRunState(run.id, ownerId, {
      status: 'complete', startedAt: '2026-10-25T12:00:00.000Z', completedAt: '2026-10-25T12:01:00.000Z',
    });
    db.prepare(`INSERT INTO agent_research_curated_sources
      (id,project_id,project_run_id,job_id,canonical_url,title,capture_status)
      VALUES (?,?,?,?,?,?,?)`).run(randomUUID(), input.id, run.id, synthesis.id,
      'https://example.test/evidence', 'Owned source fixture', 'metadata-only');
    return { run: (await repository.getProjectRun(run.id, ownerId))!, synthesisId: synthesis.id };
  }

  async function linkedProject(id: string) {
    const response = await api(`/agent-research/projects/${id}`);
    expect(response.status).toBe(200);
    return response.json() as Promise<ResearchProject>;
  }

  it('publishes, reads, no-ops, revises and versions the same durable magazine through real gateways', async () => {
    // Bug caught: publication can appear successful while losing its real bundle, link, no-op semantics or run history.
    const { research, artifacts, magazine } = await clients();
    const originalProject = await project();
    const first = await completedRun(originalProject, 'Initial findings', 'The first observation is supported.');
    const artifactId = await magazine.publishMagazine(research, artifacts, originalProject, first.run);
    const linked = await linkedProject(originalProject.id);
    expect(linked.magazineArtifactId).toBe(artifactId);
    const initial = await artifacts.get(artifactId);
    expect(initial).toMatchObject({ ownerUserId: ownerId, visibility: 'private', currentBundleRevision: 1, currentStateRevision: 1 });
    expect(initial.state).toMatchObject({
      kind: 'research-magazine', projectId: linked.id, runId: first.run.id,
      versions: [{ version: 1, runId: first.run.id, headings: ['Owned evidence magazine', 'Initial findings'] }], comments: [],
    });
    const rendered = await artifacts.render(artifactId);
    expect(rendered).toContain('The first observation is supported.');
    expect(rendered).toContain('Curated sources (1)');
    expect(rendered).toContain('https://example.test/evidence');
    expect(rendered).toContain("'research.ask'");
    expect(rendered).toContain("'research.comment'");
    expect(rendered).not.toMatch(/script-src (?:'|&#39;)none/);
    const storedBundle = db.prepare(`SELECT body FROM live_artifact_contents
      WHERE artifact_id=? AND kind='bundle' AND hash=?`).get(artifactId, initial.currentBundleHash) as { body: string };
    expect(JSON.parse(storedBundle.body).html).toContain('The first observation is supported.');

    expect(await magazine.publishMagazine(research, artifacts, linked, first.run)).toBe(artifactId);
    expect(await artifacts.get(artifactId)).toEqual(initial);
    expect(db.prepare('SELECT COUNT(*) AS count FROM live_artifact_bundle_revisions WHERE artifact_id=?').get(artifactId)).toEqual({ count: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM live_artifact_state_revisions WHERE artifact_id=?').get(artifactId)).toEqual({ count: 1 });

    await repository.updateProjectPassJob(first.synthesisId, ownerId, {
      status: 'done', report: '## Initial findings\n\nThe corrected observation is supported.',
    });
    await magazine.publishMagazine(research, artifacts, linked, (await repository.getProjectRun(first.run.id, ownerId))!);
    const corrected = await artifacts.get(artifactId);
    expect(corrected).toMatchObject({ currentBundleRevision: 2, currentStateRevision: 1 });
    expect(corrected.state.versions).toHaveLength(1);
    expect(await artifacts.render(artifactId)).toContain('The corrected observation is supported.');

    const second = await completedRun(linked, 'Follow-up findings', 'A second observation is supported.');
    expect(await magazine.publishMagazine(research, artifacts, linked, second.run)).toBe(artifactId);
    const latest = await artifacts.get(artifactId);
    expect(latest).toMatchObject({ currentBundleRevision: 3, currentStateRevision: 2 });
    expect(latest.state).toMatchObject({ runId: second.run.id, versions: [
      { version: 1, runId: first.run.id }, { version: 2, runId: second.run.id },
    ] });
    expect(magazine.versionDiff(latest.state.versions[0], latest.state.versions[1]))
      .toEqual({ added: ['Follow-up findings'], removed: ['Initial findings'] });
    expect(await artifacts.render(artifactId)).toContain('A second observation is supported.');
    expect(await research.magazine(linked.id, first.run.id)).toContain('The corrected observation is supported.');
    expect(await research.exportRun(linked.id, second.run.id, 'markdown')).toContain('A second observation is supported.');
    expect(await new AgentDesignsRepository().listAllAsync()).toEqual([expect.objectContaining({
      provider: 'rhythm-research', artifactUrl: `rhythm-artifact://app/${artifactId}`, artifactType: 'html',
    })]);
    expect((await artifacts.list()).map((artifact: { id: string }) => artifact.id)).toEqual([artifactId]);
    expect((await api(`/live-artifacts/${artifactId}`, 'GET', undefined, foreignToken)).status).toBe(404);
  });

  it('round-trips comments across publication and carries only current-version guidance into a durable next run', async () => {
    // Bug caught: a report update drops comments, or stale-version comments leak into the next run's frozen guidance.
    const { research, artifacts, magazine } = await clients();
    const input = await project();
    const first = await completedRun(input, 'Initial findings', 'Original observation.');
    const artifactId = await magazine.publishMagazine(research, artifacts, input, first.run);
    const linked = await linkedProject(input.id);
    const original = await artifacts.get(artifactId);
    const oldComment = { id: randomUUID(), version: 1, anchor: 'initial-findings', quote: 'Original observation.', text: 'Old-version question', createdAt: new Date().toISOString() };
    await artifacts.updateState(artifactId, original.currentStateRevision, { ...original.state, comments: [oldComment] });
    const second = await completedRun(linked, 'Follow-up findings', 'Current observation.');
    await magazine.publishMagazine(research, artifacts, linked, second.run);
    const updated = await artifacts.get(artifactId);
    expect(updated.state.comments).toEqual([oldComment]);
    const currentComment = { id: randomUUID(), version: 2, anchor: 'follow-up-findings', quote: 'Current observation.', text: 'Verify the observation independently', createdAt: new Date().toISOString() };
    await artifacts.updateState(artifactId, updated.currentStateRevision, { ...updated.state, comments: [...updated.state.comments, currentComment] });
    const reloaded = await artifacts.get(artifactId);
    expect(reloaded.state.comments).toEqual([oldComment, currentComment]);
    await expect(artifacts.updateState(artifactId, updated.currentStateRevision, { ...updated.state, comments: [] }))
      .rejects.toMatchObject({ status: 409 });
    expect((await artifacts.get(artifactId)).state.comments).toEqual([oldComment, currentComment]);
    const guidance = magazine.guidanceFrom(magazine.magazineState(reloaded.state));
    expect(guidance).toEqual([{ anchor: currentComment.anchor, quote: currentComment.quote, text: currentComment.text }]);

    // A real zero-cost budget gate stops before any engine/model dispatch; the next-run snapshot is still durable.
    await research.updateProject(linked.id, { budget: { maxCostUsd: 0 } });
    const nextRun = await research.startRun(linked.id, guidance);
    await expect.poll(async () => (await research.getRun(linked.id, nextRun.id)).status).toBe('budget_exhausted');
    const persisted = (await repository.getProjectRun(nextRun.id, ownerId))!;
    expect(persisted.configSnapshot.guidance).toEqual(guidance);
    expect(guidancePrompt(persisted)).toContain('Reader comment (section #follow-up-findings) on "Current observation.": Verify the observation independently');
    expect(guidancePrompt(persisted)).not.toContain('Old-version question');
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_sessions').get()).toEqual({ count: 0 });
  });

  it('rejects missing synthesis, mismatched runs and ineligible discussion selections before creating a session', async () => {
    // Bug caught: Ask starts an ungrounded or cross-project discussion before validating the report and selected evidence.
    const { research } = await clients();
    const input = await project();
    const pending = (await repository.createProjectRun(input.id, ownerId, 'manual'))!;
    await expect(research.startDiscussion(input.id, pending.id, []))
      .rejects.toMatchObject({ status: 409, code: 'SYNTHESIS_UNAVAILABLE' });
    const complete = await completedRun(input, 'Findings', 'Grounded fixture.');
    await expect(research.startDiscussion(input.id, complete.run.id, ['not-a-full-text-artifact']))
      .rejects.toMatchObject({ status: 400, message: expect.stringContaining('not an eligible full-text artifact') });
    const otherProject = await project();
    await expect(research.startDiscussion(otherProject.id, complete.run.id, []))
      .rejects.toMatchObject({ status: 404 });
    const denied = await api(`/agent-research/projects/${input.id}/runs/${complete.run.id}/discussions`, 'POST', { selectedArtifactIds: [] }, foreignToken);
    expect(denied.status).toBe(404);
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_research_qa_links').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM agent_sessions').get()).toEqual({ count: 0 });
  });
});
