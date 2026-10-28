import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test as unverified, type Page, type Request } from '@playwright/test';
import { test, expect, assertResponse, localRows, responseFor } from './feature-test';
import { privateActor } from './helpers/w2-research-owned';
import { cleanupResearchSeed, createResearchProject, seedCompletedRun, type SeededProject } from './helpers/w3-quality-research-seed';

// Model-free: real research runs need a model loan and the obsidian MCP, which the fixture engine lacks (the paid
// packaged-w2-research-run spec stops UNVERIFIED there). Completed runs are seeded as durable rows; publication,
// versioning, the sandboxed viewer, comments and next-run guidance all go through the shipped research page,
// the magazine artifact tab and the real live-artifact routes. Not covered: "Ask about this" (it opens a
// discussion that runs a model turn) and the native export save dialog.
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const titles = {
  versions: '[AI GAP:research-magazine-artifact] a second completed run publishes v2 onto the same magazine with a heading diff, v1 stays readable read-only, comments persist per version and only the current version\'s comments guide the next run @tier:no-model',
  older: '[AI GAP:research-magazine-artifact] reopening an older run on the research page does not regress the living magazine\'s current version @tier:no-model',
};
type Artifact = { id: string; title: string; ownerUserId: number; currentBundleRevision: number; currentStateRevision: number; currentBundleHash: string;
  state: { kind?: string; projectId?: string; runId?: string; versions?: Array<{ version: number; runId: string; headings: string[] }>;
    comments?: Array<{ id: string; version: number; anchor: string | null; quote: string; text: string }> } };

const reports = (nonce: string) => ({
  first: `## Lantern findings ${nonce}\n\nThe smoke lantern for ${nonce} is teal and steady.\n`,
  second: `## Lantern findings ${nonce}\n\nThe smoke lantern for ${nonce} is teal and steady.\n\n## Revised angle ${nonce}\n\nA second run found the lantern for ${nonce} is also bright at dusk.\n`,
});

/** Open the project on the research page (pre-selected, so no other project is ever watched). */
async function watchProject(page: Page, projectId: string) {
  const runs = responseFor(page, 'GET', `/agent-research/projects/${projectId}/runs`);
  await page.goto(`rhythm://app/index.html#/tools/deep-research?researchProjectId=${projectId}`);
  await page.reload();
  await assertResponse(await runs, 'GET', `/agent-research/projects/${projectId}/runs`, 200);
}

function magazineFrame(page: Page, artifactId: string) {
  return page.frameLocator(`[data-testid="live-artifact-surface"][data-artifact-id="${artifactId}"] [data-testid="live-artifact-frame"]`);
}

/** Select a paragraph inside the sandboxed magazine, choose its in-frame Comment action, and save `text`. */
async function comment(page: Page, artifactId: string, paragraph: string, heading: string, text: string) {
  const frame = magazineFrame(page, artifactId);
  const target = frame.locator('article p', { hasText: paragraph });
  const anchor = await frame.locator('article :is(h1,h2,h3)', { hasText: heading }).getAttribute('id');
  expect(anchor).toMatch(/^[A-Za-z0-9_-]{1,120}$/);
  const quote = (await target.innerText()).trim();
  await target.click({ clickCount: 3 });
  await frame.getByRole('toolbar', { name: 'Selection actions' }).getByRole('button', { name: 'Comment', exact: true }).click();
  const dialog = page.getByTestId('research-magazine-comment-dialog');
  await dialog.locator('textarea[name="comment"]').fill(text);
  const saving = responseFor(page, 'PUT', `/live-artifacts/${artifactId}/state`);
  await page.getByTestId('research-magazine-comment-save').click();
  await assertResponse(await saving, 'PUT', `/live-artifacts/${artifactId}/state`, 200);
  await expect(dialog).toHaveCount(0);
  return { anchor: anchor!, quote, text };
}

if (!manifestPath) {
  for (const title of Object.values(titles)) unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(titles.versions, async ({ page }) => {
    // Bugs caught: a second run creating a second magazine (or a new artifact) instead of a version; a
    // version entry without its run or heading diff; the old version rendered live/scriptable or showing the
    // new bytes; a comment saved to the wrong version, anchor or quote, or lost when the next run publishes;
    // and guidance that carries old-version comments (or none) into the next run.
    test.setTimeout(240_000);
    const { manifest, api } = privateActor();
    const nonce = randomUUID().slice(0, 8);
    const report = reports(nonce);
    let project: SeededProject | null = null;
    try {
      project = await createResearchProject(api, `[smoke] w3 magazine ${nonce}`, `[smoke] ${nonce}: what color is the smoke lantern?`);
      const t0 = Date.now() - 120_000;
      const run1 = seedCompletedRun(manifest, project, report.first, new Date(t0).toISOString());

      // Watching the finished run publishes version 1 of the project's single living magazine.
      await watchProject(page, project.id);
      let artifactId = '';
      await expect.poll(async () => (artifactId = (await api.json<{ magazineArtifactId: string | null }>(`/agent-research/projects/${project!.id}`)).magazineArtifactId ?? ''),
        { timeout: 30_000, message: 'a watched synthesized run must publish its magazine' }).toMatch(/^[0-9a-f-]{36}$/);
      let artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
      expect(artifact).toMatchObject({ title: `${project.name} — research magazine`, ownerUserId: manifest.ownerUserId, currentBundleRevision: 1,
        state: { kind: 'research-magazine', projectId: project.id, runId: run1, versions: [{ version: 1, runId: run1 }], comments: [] } });
      expect(artifact.state.versions![0].headings).toContain(`Lantern findings ${nonce}`);

      // Comment on version 1 from inside the sandboxed magazine.
      await page.getByTestId('research-magazine').click();
      // The Dashboard opens exactly this magazine. Bug: the research list's late auto-select wrote
      // `researchProjectId` onto the Dashboard URL as it unmounted.
      await expect.poll(() => new URL(page.url()).hash).toBe(`#/dashboard?artifactId=${encodeURIComponent(artifactId)}`);
      await expect(magazineFrame(page, artifactId).locator('header.hero h1')).toHaveText(project.name);
      await expect(page.getByTestId('research-magazine-diff')).toContainText('First version');
      const c1 = await comment(page, artifactId, 'is teal and steady', `Lantern findings ${nonce}`, `[smoke] ${nonce} v1 comment`);
      artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
      expect(artifact.state.comments).toEqual([expect.objectContaining({ version: 1, ...c1 })]);

      // A second completed run publishes onto the same artifact as version 2, keeping the v1 comment.
      const run2 = seedCompletedRun(manifest, project, report.second, new Date(t0 + 60_000).toISOString());
      await watchProject(page, project.id);
      await expect.poll(async () => (artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`)).state.versions?.length,
        { timeout: 30_000, message: 'the newer run must publish version 2' }).toBe(2);
      expect(artifact).toMatchObject({ currentBundleRevision: 2, state: { runId: run2,
        versions: [{ version: 1, runId: run1 }, { version: 2, runId: run2 }], comments: [expect.objectContaining({ version: 1, ...c1 })] } });
      expect(artifact.state.versions![1].headings).toEqual(expect.arrayContaining([`Lantern findings ${nonce}`, `Revised angle ${nonce}`]));
      expect(artifact.state.versions![0].headings).not.toContain(`Revised angle ${nonce}`);
      expect((await api.json<{ magazineArtifactId: string }>(`/agent-research/projects/${project.id}`)).magazineArtifactId).toBe(artifactId);
      expect(localRows('SELECT count(*) n FROM live_artifacts WHERE title=?', `${project.name} — research magazine`)).toEqual([{ n: 1 }]);

      // The viewer shows v2 as current with its section diff; v1 opens read-only with its own bytes.
      await page.getByTestId('research-magazine').click();
      const frame = magazineFrame(page, artifactId);
      await expect(frame.locator('article')).toContainText(`Revised angle ${nonce}`);
      const versions = page.getByTestId('research-magazine-versions');
      await expect(versions).toHaveValue('2');
      await expect(versions.locator('option')).toHaveText([`v2 (current) · run ${run2.slice(0, 8)}`, `v1 · run ${run1.slice(0, 8)}`]);
      await expect(page.getByTestId('research-magazine-diff')).toContainText(`Added: Revised angle ${nonce}`);
      await expect(page.getByTestId('research-magazine-diff')).not.toContainText('Removed');
      const loadingOld = responseFor(page, 'GET', `/agent-research/projects/${project.id}/runs/${run1}/magazine`);
      await versions.selectOption('1');
      await assertResponse(await loadingOld, 'GET', `/agent-research/projects/${project.id}/runs/${run1}/magazine`, 200);
      const old = page.getByTestId('research-magazine-version-frame');
      await expect(old).toHaveAttribute('sandbox', '');
      const srcdoc = await old.getAttribute('srcdoc');
      expect(srcdoc).toContain('Content-Security-Policy');
      expect(srcdoc).toContain('is teal and steady');
      expect(srcdoc).not.toContain(`Revised angle ${nonce}`);
      await expect(page.getByTestId('research-magazine-diff')).toContainText('First version');
      await versions.selectOption('2');
      await expect(old).toHaveCount(0);

      // A comment on the current version is recorded against version 2 beside the v1 comment.
      const c2 = await comment(page, artifactId, 'also bright at dusk', `Revised angle ${nonce}`, `[smoke] ${nonce} v2 comment`);
      artifact = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
      expect(artifact.state.comments).toEqual([expect.objectContaining({ version: 1, ...c1 }), expect.objectContaining({ version: 2, ...c2 })]);
      // Saving a comment opens the list itself (ResearchMagazineTools saveComment), so it is already open here;
      // the toggle then closes and reopens it with both versions' comments.
      const toggle = page.getByTestId('research-magazine-comments-toggle');
      const list = page.getByTestId('research-magazine-comments');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(toggle).toHaveText('Comments (2)');
      for (const pass of ['saved', 'reopened']) {
        if (pass === 'reopened') {
          await toggle.click();
          await expect(list).toHaveCount(0);
          await toggle.click();
        }
        await expect(list).toContainText(c1.text);
        await expect(list).toContainText(c2.text);
      }

      // Starting the next run carries exactly the current version's comments as guidance. The request is held at
      // the network boundary: letting it through would start a real model run.
      await watchProject(page, project.id);
      let started: Record<string, unknown> | null = null;
      const runsPath = `/agent-research/projects/${project.id}/runs`;
      const isRuns = (url: URL) => url.pathname === runsPath;
      await page.route(isRuns, async route => {
        if (route.request().method() !== 'POST') return route.fallback();
        started = route.request().postDataJSON() as Record<string, unknown>;
        await route.abort('blockedbyclient');
      });
      try {
        await page.getByTestId('research-start-run').click();
        await expect.poll(() => started, { message: 'Start run must send its guidance' }).not.toBeNull();
      } finally { await page.unroute(isRuns); }
      expect(started).toEqual({ triggerType: 'manual', guidance: [{ anchor: c2.anchor, quote: c2.quote, text: c2.text }] });
      expect(localRows('SELECT id FROM agent_research_project_runs WHERE project_id=? ORDER BY created_at', project.id))
        .toEqual([{ id: run1 }, { id: run2 }]);
    } finally {
      await cleanupResearchSeed(page, api, manifest, project);
    }
  });

  test(titles.older, async ({ page }) => {
    // Bug: selecting an older run in the history republishes it into the living magazine — the current bundle
    // is overwritten with the old report and the old run is appended as the newest version, so readers, new
    // comments and next-run guidance all attach to stale content. Found by this spec; the publisher is
    // apps/web/src/research/magazineArtifact.ts (publishMagazine) via ToolWorkspace's watch effect.
    test.setTimeout(150_000);
    const { manifest, api } = privateActor();
    const nonce = randomUUID().slice(0, 8);
    const report = reports(nonce);
    let project: SeededProject | null = null;
    const writes: string[] = [];
    try {
      project = await createResearchProject(api, `[smoke] w3 magazine older ${nonce}`, `[smoke] ${nonce}: does an old run regress the magazine?`);
      const t0 = Date.now() - 120_000;
      const run1 = seedCompletedRun(manifest, project, report.first, new Date(t0).toISOString());
      const run2 = seedCompletedRun(manifest, project, report.second, new Date(t0 + 60_000).toISOString());
      await watchProject(page, project.id);
      let artifactId = '';
      await expect.poll(async () => (artifactId = (await api.json<{ magazineArtifactId: string | null }>(`/agent-research/projects/${project!.id}`)).magazineArtifactId ?? ''),
        { timeout: 30_000, message: 'the newest run must publish the magazine' }).toMatch(/^[0-9a-f-]{36}$/);
      const current = await api.json<Artifact>(`/live-artifacts/${artifactId}`);
      expect(current.state).toMatchObject({ runId: run2, versions: [{ version: 1, runId: run2 }] });

      const record = (request: Request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== 'GET' && path.startsWith(`/live-artifacts/${artifactId}`)) writes.push(`${request.method()} ${path}`);
      };
      page.on('request', record);
      const detail = responseFor(page, 'GET', `/agent-research/projects/${project.id}/runs/${run1}`);
      await page.getByTestId(`research-run-${run1}`).click();
      await assertResponse(await detail, 'GET', `/agent-research/projects/${project.id}/runs/${run1}`, 200);
      await delay(3_000);
      page.off('request', record);
      expect(writes, 'viewing an older run must not write the living magazine').toEqual([]);
      expect(await api.json<Artifact>(`/live-artifacts/${artifactId}`)).toMatchObject({ currentBundleRevision: current.currentBundleRevision,
        currentBundleHash: current.currentBundleHash, state: { runId: run2, versions: [{ version: 1, runId: run2 }] } });
    } finally {
      await cleanupResearchSeed(page, api, manifest, project);
    }
  });
}
