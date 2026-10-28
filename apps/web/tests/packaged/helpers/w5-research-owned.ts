// Shared, nonce-owned research-project helpers for the packaged-w5-research-* specs. Creation goes through the
// real research API; cleanup re-proves ownership (owner, name, question) before it removes anything, cancels a
// still-active run, waits for its stage sessions to stop, then removes rows children-first and the stage sessions
// and any magazine the watching page published. Mirrors packaged-w2-research-run.spec.ts cleanupResearch (a spec
// cannot be imported without re-registering its test).
import type { Page } from '@playwright/test';
import { assertResponse, expect, localRows, responseFor, type ObservedApi } from '../feature-test';
import { hardDeleteOwnedLiveArtifact, restoreArtifactTabs, writableDb, type Manifest } from './w2-research-owned';

export const ACTIVE_RUN = ['pending', 'running', 'resumable', 'working'];
export type ResearchStage = { id: string; role: string; ordinal: number; status: string; model: string | null; angle: string | null; tokens: number; report: string | null };
export type ResearchRun = { id: string; projectId: string; status: string; configSnapshot: Record<string, unknown>; startedAt: string | null; completedAt: string | null;
  progress: { stages?: ResearchStage[]; totalPasses?: number; completedPasses?: number; failedPasses?: number; activeJobs?: number };
  diagnostics: Record<string, unknown>; sources: Array<Record<string, unknown>>; usage: { tokens: number; costUsd: number } };
export type OwnedResearchProject = { id?: string; name: string; question: string };

/** Open exactly this project on the research page (pre-selected, so no other project is watched). */
export async function watchResearchProject(page: Page, projectId: string) {
  const runs = responseFor(page, 'GET', `/agent-research/projects/${projectId}/runs`);
  await page.goto(`rhythm://app/index.html#/tools/deep-research?researchProjectId=${projectId}`);
  await page.reload();
  await assertResponse(await runs, 'GET', `/agent-research/projects/${projectId}/runs`, 200);
}

export async function researchRun(api: ObservedApi, projectId: string, runId: string) {
  return api.json<ResearchRun>(`/agent-research/projects/${projectId}/runs/${runId}`);
}

/** Remove exactly the owned projects, their runs, stage sessions and published magazine. */
export async function cleanupOwnedResearch(page: Page, api: ObservedApi, manifest: Manifest, owned: OwnedResearchProject[], deadline: number) {
  const failures: unknown[] = [];
  const attempt = async (step: () => unknown) => { try { await step(); } catch (error) { failures.push(error); } };
  // Leave the research page first: watching a synthesized run would republish the magazine being deleted.
  await attempt(() => page.goto('rhythm://app/index.html#/tasks'));
  for (const project of owned) {
    const rows = localRows('SELECT id,magazine_artifact_id FROM agent_research_projects WHERE owner_user_id=? AND name=? AND question=?',
      manifest.ownerUserId, project.name, project.question);
    if (rows.length > 1) { failures.push(new Error(`refusing ambiguous research cleanup for ${project.name}`)); continue; }
    if (!rows.length) continue;
    const projectId = String(rows[0]!.id);
    if (project.id && project.id !== projectId) { failures.push(new Error(`research project ${project.name} changed identity`)); continue; }
    const artifactId = rows[0]!.magazine_artifact_id ? String(rows[0]!.magazine_artifact_id) : null;
    for (const { id: runId } of localRows('SELECT id FROM agent_research_project_runs WHERE project_id=? AND owner_user_id=?', projectId, manifest.ownerUserId)) {
      const run = await api.json<ResearchRun>(`/agent-research/projects/${projectId}/runs/${runId}`).catch(() => null);
      if (run && ACTIVE_RUN.includes(run.status)) await attempt(async () => {
        expect((await api.fetch(`/agent-research/projects/${projectId}/runs/${runId}/cancel`, { method: 'POST' })).status).toBe(200);
      });
    }
    const sessionIds = new Set<string>([
      ...localRows('SELECT agent_session_id FROM agent_research_jobs WHERE project_id=? AND agent_session_id IS NOT NULL', projectId).map(row => String(row.agent_session_id)),
      ...localRows('SELECT agent_session_id FROM agent_research_qa_links WHERE project_id=? AND agent_session_id IS NOT NULL', projectId).map(row => String(row.agent_session_id)),
    ]);
    for (const id of sessionIds) await attempt(() => expect.poll(async () => (await api.json<{ session: { status: string } }>(`/agent-sessions/${id}`)).session.status,
      { timeout: Math.max(5_000, deadline - Date.now()), message: `owned research session ${id} must stop before cleanup` }).not.toMatch(/^(starting|working)$/));
    if (artifactId) await attempt(() => restoreArtifactTabs(api, new Set([artifactId])));
    await attempt(() => {
      const db = writableDb(manifest);
      try {
        db.transaction(() => {
          const owner = db.prepare('SELECT owner_user_id,name,question FROM agent_research_projects WHERE id=?').get(projectId);
          if (owner?.owner_user_id !== manifest.ownerUserId || owner?.name !== project.name || owner?.question !== project.question) throw new Error('Refusing foreign research cleanup');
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
      const session = localRows('SELECT owner_user_id FROM agent_sessions WHERE id=?', id);
      if (!session.length) return;
      expect(session[0]!.owner_user_id, 'refusing to delete a foreign research session').toBe(manifest.ownerUserId);
      expect((await api.fetch(`/agent-sessions/${id}/hard`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM agent_sessions WHERE id=?', id)).toEqual([]);
    });
    if (artifactId) {
      const frame = `rhythm-artifact://app/${artifactId}`;
      for (const design of localRows('SELECT id,provider FROM agent_designs WHERE artifact_url=?', frame)) await attempt(async () => {
        expect(design.provider).toBe('rhythm-research');
        expect((await api.fetch(`/agent-designs/${design.id}`, { method: 'DELETE' })).status).toBe(204);
      });
      await attempt(() => hardDeleteOwnedLiveArtifact(api, manifest, artifactId, [`${project.name} — research magazine`]));
    }
    await attempt(() => {
      const db = writableDb(manifest);
      try {
        expect(db.prepare('DELETE FROM agent_research_projects WHERE id=? AND owner_user_id=? AND name=? AND question=?')
          .run(projectId, manifest.ownerUserId, project.name, project.question).changes).toBe(1);
      } finally { db.close(); }
      expect(localRows('SELECT id FROM agent_research_projects WHERE id=?', projectId)).toEqual([]);
    });
  }
  if (failures.length) throw new AggregateError(failures, 'Nonce-owned research cleanup failed');
}
