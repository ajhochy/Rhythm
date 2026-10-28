// Seeded, model-free research runs for the packaged magazine specs. A real run needs a model loan and the
// obsidian MCP (absent from the fixture engine), so each "completed run" here is the durable shape a finished
// run leaves behind: one done synthesis pass with its report. Everything else (publication, versions, comments,
// guidance) goes through the shipped research page, magazine artifact and live-artifact routes.
import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, localRows, type ObservedApi } from '../feature-test';
import { hardDeleteOwnedLiveArtifact, restoreArtifactTabs, writableDb, type Manifest } from './w2-research-owned';

export type SeededProject = { id: string; name: string; question: string };

export async function createResearchProject(api: ObservedApi, name: string, question: string): Promise<SeededProject> {
  const response = await api.fetch('/agent-research/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, question, goals: [] }) });
  expect(response.status).toBe(201);
  const project = await response.json() as SeededProject & { magazineArtifactId: string | null };
  expect(project).toMatchObject({ name, question, magazineArtifactId: null });
  return { id: project.id, name, question };
}

/** One finished run whose only stage is a done synthesis carrying `report`. */
export function seedCompletedRun(manifest: Manifest, project: SeededProject, report: string, createdAt: string): string {
  const runId = randomUUID();
  const db = writableDb(manifest);
  try {
    db.transaction(() => {
      db.prepare(`INSERT INTO agent_research_project_runs (id,project_id,owner_user_id,trigger_type,config_snapshot_json,status,
        progress_json,diagnostics_json,started_at,completed_at,created_at) VALUES (?,?,?,'manual',?,'complete','{}','{}',?,?,?)`)
        .run(runId, project.id, manifest.ownerUserId, JSON.stringify({ projectId: project.id, name: project.name, question: project.question,
          triggerType: 'manual', createdAt }), createdAt, createdAt, createdAt);
      db.prepare(`INSERT INTO agent_research_jobs (id,query,status,sources_json,report,title,agent_profile_id,requested_by_user_id,
        project_id,project_run_id,pass_role,pass_ordinal,run_config_json,research_type,origin,created_at,updated_at)
        VALUES (?,?,'done','[]',?,'synthesis','research',?,?,?,'synthesis',0,'{}','generic','project-pass',?,?)`)
        .run(randomUUID(), project.question, report, manifest.ownerUserId, project.id, runId, createdAt, createdAt);
    })();
  } finally { db.close(); }
  return runId;
}

/** Leave the page, clear and re-read the tab preference, then remove exactly this project's rows and magazine. */
export async function cleanupResearchSeed(page: Page, api: ObservedApi, manifest: Manifest, project: SeededProject | null) {
  if (!project) return;
  const failures: unknown[] = [];
  const attempt = async (step: () => unknown) => { try { await step(); } catch (error) { failures.push(error); } };
  // Leave the research page first: watching a synthesized run would republish the magazine being deleted.
  await attempt(() => page.goto('rhythm://app/index.html#/tasks'));
  const rows = localRows('SELECT id,magazine_artifact_id FROM agent_research_projects WHERE id=? AND owner_user_id=? AND name=? AND question=?',
    project.id, manifest.ownerUserId, project.name, project.question);
  const artifactId = rows[0]?.magazine_artifact_id ? String(rows[0].magazine_artifact_id) : null;
  if (artifactId) await attempt(() => restoreArtifactTabs(api, new Set([artifactId])));
  // The mounted shell keeps its own tab list; reload so it re-reads the cleared preference.
  await attempt(() => page.reload());
  if (artifactId) {
    const frame = `rhythm-artifact://app/${artifactId}`;
    for (const design of localRows('SELECT id,provider FROM agent_designs WHERE artifact_url=?', frame)) await attempt(async () => {
      expect(design.provider).toBe('rhythm-research');
      expect((await api.fetch(`/agent-designs/${design.id}`, { method: 'DELETE' })).status).toBe(204);
    });
    await attempt(() => hardDeleteOwnedLiveArtifact(api, manifest, artifactId, [`${project.name} — research magazine`]));
  }
  if (rows.length) await attempt(() => {
    const db = writableDb(manifest);
    try {
      db.transaction(() => {
        db.prepare('DELETE FROM agent_research_qa_links WHERE project_id=? AND owner_user_id=?').run(project.id, manifest.ownerUserId);
        db.prepare('DELETE FROM agent_research_curated_sources WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM agent_research_artifacts WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM agent_research_jobs WHERE project_id=?').run(project.id);
        db.prepare('DELETE FROM agent_research_project_runs WHERE project_id=? AND owner_user_id=?').run(project.id, manifest.ownerUserId);
        if (db.prepare('DELETE FROM agent_research_projects WHERE id=? AND owner_user_id=? AND name=? AND question=?')
          .run(project.id, manifest.ownerUserId, project.name, project.question).changes !== 1) throw new Error('exact project cleanup failed');
      })();
    } finally { db.close(); }
  });
  await attempt(() => expect(localRows('SELECT id FROM agent_research_projects WHERE id=?', project.id)).toEqual([]));
  if (failures.length) throw new AggregateError(failures, 'Nonce-owned research cleanup failed');
}
