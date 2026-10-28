// HTML export of a research run, model-free: the finished run is seeded as the durable rows a synthesized run
// leaves (synthesis + critic stages, curated sources with a legacy duplicate URL); the export itself is the real
// packaged API route the research page's "Export HTML" button fetches. The final native save sheet
// (shell:save-file -> dialog.showSaveDialog) is not driven: unlike Colony's open dialog there is no
// qualification stand-in for it, and an unanswered macOS save sheet would wedge the shared app window.
import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { expect, expectOwnedApiErrorLine, test } from './feature-test';
import { privateActor, writableDb } from './helpers/w2-research-owned';
import { cleanupResearchSeed, createResearchProject, seedCompletedRun, type SeededProject } from './helpers/w3-quality-research-seed';
import { watchResearchProject } from './helpers/w5-research-owned';

const title = '[AI GAP:research-magazine-artifact] the HTML export is a self-contained, script-free attachment of the exact magazine: escaped title, rendered synthesis with TOC anchors, critic, deduplicated curated sources and run footer; a run without a synthesis refuses export and the page keeps Export disabled @tier:no-model';
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; script-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

if (!process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught: an export that is not an .html attachment or not the same bytes the magazine viewer renders; the
  // report's raw HTML/script or javascript: links surviving into the saved file (it opens outside the sandbox);
  // project name/question injected unescaped; headings without the anchors the TOC links to; the critic, sources or
  // run identity dropped; a duplicate source URL listed twice; and an export served (or offered) before a synthesis.
  test.setTimeout(150_000);
  const { manifest, api } = privateActor();
  const nonce = randomUUID().slice(0, 8);
  let project: SeededProject | null = null;
  try {
    project = await createResearchProject(api, `[smoke] w5 export ${nonce} <b>"Q&A"</b>`, `[smoke] ${nonce}: what <i>color</i> is the export lantern?`);
    const t0 = Date.now() - 120_000;
    const urlA = `https://example.com/rhythm-smoke/${nonce}/a`;
    const urlB = `https://example.com/rhythm-smoke/${nonce}/b`;
    const report = [`## Lantern export ${nonce}`, '', `The lantern for ${nonce} is teal [per the log](${urlA}).`, '',
      `<script>window.__w5Export = '${nonce}'</script>`, '', `[unsafe link](javascript:alert('${nonce}'))`, '',
      `### Uncertainty ${nonce}`, '', 'Dusk readings disagree.', ''].join('\n');
    const critic = `Contrarian ${nonce}: the dusk reading may be glare.`;
    const run1 = seedCompletedRun(manifest, project, report, new Date(t0).toISOString());
    const run2 = randomUUID();
    const db = writableDb(manifest);
    try {
      db.transaction(() => {
        const job = db.prepare(`INSERT INTO agent_research_jobs (id,query,status,sources_json,report,title,agent_profile_id,requested_by_user_id,
          project_id,project_run_id,pass_role,pass_ordinal,run_config_json,research_type,origin,created_at,updated_at)
          VALUES (?,?,'done','[]',?,?,'research',?,?,?,?,?,'{}','generic','project-pass',?,?)`);
        job.run(randomUUID(), project!.question, critic, 'critic', manifest.ownerUserId, project!.id, run1, 'critic', 1000, new Date(t0).toISOString(), new Date(t0).toISOString());
        const source = db.prepare(`INSERT INTO agent_research_curated_sources (id,project_id,project_run_id,canonical_url,capture_status,created_at) VALUES (?,?,?,?,?,?)`);
        // A legacy per-pass duplicate of urlA (registered before run+url idempotency) must collapse to its first row.
        source.run(randomUUID(), project!.id, run1, urlA, 'failed', new Date(t0 + 1_000).toISOString());
        source.run(randomUUID(), project!.id, run1, urlA, 'archived', new Date(t0 + 2_000).toISOString());
        source.run(randomUUID(), project!.id, run1, urlB, 'metadata-only', new Date(t0 + 3_000).toISOString());
        // A newer run that stopped on budget before its synthesis: evidence only.
        db.prepare(`INSERT INTO agent_research_project_runs (id,project_id,owner_user_id,trigger_type,config_snapshot_json,status,progress_json,
          diagnostics_json,started_at,completed_at,created_at) VALUES (?,?,?,'manual',?,'budget_exhausted','{}',?,?,?,?)`)
          .run(run2, project!.id, manifest.ownerUserId, JSON.stringify({ projectId: project!.id, name: project!.name, question: project!.question }),
            JSON.stringify({ budgetExhausted: true, reasons: ['tokens'] }), new Date(t0 + 60_000).toISOString(), new Date(t0 + 60_000).toISOString(), new Date(t0 + 60_000).toISOString());
        job.run(randomUUID(), project!.question, `Evidence ${nonce}`, 'evidence', manifest.ownerUserId, project!.id, run2, 'evidence', 0,
          new Date(t0 + 60_000).toISOString(), new Date(t0 + 60_000).toISOString());
      })();
    } finally { db.close(); }

    const exported = await api.fetch(`/agent-research/projects/${project.id}/runs/${run1}/export?format=html`);
    expect(exported.status).toBe(200);
    expect(exported.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(exported.headers.get('content-disposition')).toBe(`attachment; filename="research-${project.id}-${run1}.html"`);
    expect(exported.headers.get('content-security-policy')).toBe(CSP);
    expect(exported.headers.get('x-content-type-options')).toBe('nosniff');
    expect(exported.headers.get('cache-control')).toBe('private, no-store');
    const html = await exported.text();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    // The saved file is the viewer's magazine, byte for byte.
    expect(await (await api.fetch(`/agent-research/projects/${project.id}/runs/${run1}/magazine`)).text()).toBe(html);
    expect(html).toContain('<h1>[smoke] w5 export ' + nonce + ' &lt;b&gt;&quot;Q&amp;A&quot;&lt;/b&gt;</h1>');
    expect(html).not.toMatch(/<script|javascript:|\son[a-z]+=/i);

    // Parsed exactly as a browser opening the saved file would see it (DOMParser runs no script).
    const dom = await page.evaluate(source => {
      const doc = new DOMParser().parseFromString(source, 'text/html');
      const text = (selector: string) => doc.querySelector(selector)?.textContent ?? null;
      return {
        title: doc.title,
        csp: doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? null,
        h1: text('header.hero h1'),
        summary: text('header.hero .summary'),
        stats: [...doc.querySelectorAll('header.hero .stats span')].map(span => span.textContent),
        toc: [...doc.querySelectorAll('nav.table-of-contents a')].map(link => [link.getAttribute('href'), link.textContent]),
        headings: [...doc.querySelectorAll('article h2, article h3')].map(heading => [heading.tagName, heading.id, heading.textContent]),
        links: [...doc.querySelectorAll('article > p a')].map(link => [link.getAttribute('href'), link.textContent, link.getAttribute('rel')]),
        paragraphs: [...doc.querySelectorAll('article > p')].map(paragraph => paragraph.textContent ?? ''),
        scripts: doc.querySelectorAll('script, iframe, object, embed').length,
        // The critic is rendered markdown (`<p>…</p>\n`): its paragraph is the exact text; the block's trailing
        // newline is marked's inter-block whitespace, not content.
        critic: text('aside.critic[aria-label="Contrarian review"] > p'),
        sourcesSummary: text('article details summary'),
        sources: [...doc.querySelectorAll('article details li')].map(item => [item.querySelector('a')?.getAttribute('href'), item.querySelector('span')?.textContent]),
        footer: text('article footer'),
      };
    }, html);
    expect(dom).toMatchObject({
      title: `${project.name} — Research`,
      csp: CSP,
      h1: project.name,
      summary: project.question,
      stats: ['complete', '0 tokens', '$0.00', '2/2 stages'],
      toc: [[`#lantern-export-${nonce}`, `Lantern export ${nonce}`], [`#uncertainty-${nonce}`, `Uncertainty ${nonce}`]],
      headings: [['H2', `lantern-export-${nonce}`, `Lantern export ${nonce}`], ['H3', `uncertainty-${nonce}`, `Uncertainty ${nonce}`]],
      links: [[urlA, 'per the log', 'noreferrer noopener']],
      scripts: 0,
      critic,
      sourcesSummary: 'Curated sources (2)',
      sources: [[urlA, 'failed'], [urlB, 'metadata-only']],
    });
    expect(dom.paragraphs).toEqual(expect.arrayContaining([`The lantern for ${nonce} is teal per the log.`, 'unsafe link', 'Dusk readings disagree.']));
    expect(dom.paragraphs.find(paragraph => paragraph.includes('__w5Export')), 'raw HTML in the report is shown as text').toContain(`<script>window.__w5Export = '${nonce}'</script>`);
    expect(dom.footer).toContain(`Run ${run1}`);

    // Markdown is the other format (and the only other one): a distinct .md attachment of the same report.
    const markdown = await api.fetch(`/agent-research/projects/${project.id}/runs/${run1}/export?format=markdown`);
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get('content-disposition')).toBe(`attachment; filename="research-${project.id}-${run1}.md"`);
    expect(await markdown.text()).toContain(`- ${urlA} — failed\n- ${urlB} — metadata-only`);

    // No synthesis yet: the export is refused with the next step, never an empty or partial report.
    const message = 'This run stopped before its final report (budget exhausted). Choose "Finish with current evidence" to write the report from the evidence already gathered.';
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled SYNTHESIS_UNAVAILABLE GET /agent-research/projects/${project.id}/runs/${run2}/export?format=html — ${message} { authUserId: ${manifest.ownerUserId} }`);
    const refused = await api.fetch(`/agent-research/projects/${project.id}/runs/${run2}/export?format=html`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: { code: 'SYNTHESIS_UNAVAILABLE', message } });

    // The research page offers Export HTML for the synthesized run only.
    await watchResearchProject(page, project.id);
    await page.getByTestId(`research-run-${run2}`).click();
    await expect(page.getByTestId('research-export')).toBeDisabled();
    await expect(page.getByTestId('research-export')).toHaveAttribute('aria-describedby', 'research-report-unavailable');
    await expect(page.getByTestId('research-report-unavailable'))
      .toHaveText('This run stopped before its final report (budget exhausted). Finish with current evidence to write it from what was gathered.');
    await page.getByTestId(`research-run-${run1}`).click();
    await expect(page.getByTestId('research-export')).toBeEnabled();
    await expect(page.getByTestId('research-export')).toHaveText('Export HTML');
    await expect(page.getByTestId('research-export-markdown')).toBeEnabled();
    // Selecting the synthesized run publishes its magazine; wait for it so cleanup removes exactly that artifact.
    await expect.poll(async () => (await api.json<{ magazineArtifactId: string | null }>(`/agent-research/projects/${project!.id}`)).magazineArtifactId ?? '',
      { timeout: 30_000 }).toMatch(/^[0-9a-f-]{36}$/);
  } finally {
    await cleanupResearchSeed(page, api, manifest, project);
  }
});
