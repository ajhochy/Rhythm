// Paid tier, ONE real image. The product's image path (#1094): a profile with imageGenerationEnabled offers the
// OpenAI provider-executed `image_generation` tool; the engine writes the returned PNG into its tool-output dir
// and the API's stream bridge registers it as a project-scoped media artifact (GET /artifacts/:id) and stamps
// the hosted id onto the transcript part. That chain is proven here end to end with exact bytes.
//
// The Gallery half of the inventory clause is NOT a product path: the Gallery lists agent_designs records only,
// which exist when an agent calls rhythm_record_design (or POST /agent-designs) with a SELF-DECLARED `provider`
// string and a file it copied under ~/Downloads/Rhythm Studio. Nothing links a generated media artifact to a
// Gallery row, so a Gallery "provider" is never provenance. That case stays an explicit UNVERIFIED stub below.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, localRows, OwnedRecords, type Row } from './feature-test';
import { expandRailGroup, openFixtureDb, preserveRailGroups } from './helpers/w2-sessions-fixture';
import { W2Profiles, w2AssertOwner, w2EnsureLuna, w2LunaTest, w2Fixture, w2Loan, w2NoToolsBoundary, w2ProjectedRules, w2WaitTurn, W2_LUNA,
  type W2Json } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:creative-gallery-media] one real OpenAI image_generation call in a project chat is stored once as a project-scoped media artifact whose served bytes equal the engine output, stamped onto the transcript part of the Luna turn that produced it @tier:paid-model';
const galleryTitle = '[AI GAP:creative-gallery-media] a provider-generated image appears as a Gallery row showing its provider provenance and exact bytes @tier:paid-model';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
type Project = { id: string; name: string; cwd: string };
const WORDS = ['amber', 'birch', 'cedar', 'delta', 'ember', 'fjord', 'grove', 'harbor', 'iris', 'juniper', 'kelp', 'lagoon', 'maple', 'north', 'olive', 'pebble'];

unverified(galleryTitle, () => {
  throw new Error('UNVERIFIED (product gap, not an environment limit): the Gallery reads only agent_designs, written by '
    + 'rhythm_record_design / POST /agent-designs with an agent-declared `provider` string and a copy under ~/Downloads/Rhythm Studio. '
    + 'Native image_generation output becomes a media_artifacts row (GET /artifacts/:id) that no Gallery row references, and the '
    + 'transcript shows it only as tool text, so no Gallery row can carry real provider provenance; the media-artifact chain is '
    + 'covered by the sibling paid case in this file');
});

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: an explicit disposable fixture with the reviewed OpenAI model loan and RHYTHM_FEATURE_MODEL=1 are required'); });
} else w2LunaTest(title, async ({ page }) => {
  // Bug caught: the image_generation grant not projected (tool never offered), a provider-executed result that
  // never becomes a tool part, a generated file never registered (or registered twice, or outside the session's
  // project), served bytes that differ from what the provider returned, or a transcript part that loses its
  // hosted artifact id across a reload.
  test.setTimeout(360_000);
  const { manifest, api, root } = w2Fixture(manifestPath);
  const deadline = w2Loan(manifest, 240_000);
  expect((manifest.syntheticActor.modelLoan as { provider?: string }).provider,
    'UNVERIFIED: image_generation is an OpenAI provider tool; this case needs the reviewed OpenAI loan').toBeUndefined();
  await w2AssertOwner(api, manifest);
  await w2EnsureLuna(api);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
  const profileId = `smoke-w4img-${nonce}`;
  const profiles = new W2Profiles(api, `[smoke] w4 generated media ${nonce} `);
  const projectName = `[smoke] w4 generated media ${nonce}`;
  const toolOutput = path.join(root, 'xdg-data', 'opencode', 'tool-output');
  const mediaRoot = path.join(root, 'media-artifacts');
  let project: Project | undefined;
  let session: Row | undefined;
  let generated: { file: string; bytes: Buffer } | undefined;
  let restoreRail: (() => Promise<void>) | undefined;
  const sessions = new OwnedRecords(page, 'sessions', 'w4-generated-media');
  const errors: unknown[] = [];
  try {
    await sessions.open();
    restoreRail = await preserveRailGroups(page);
    sessions.directory = await mkdtemp('/private/tmp/rhythm-w4-generated-media-');
    await profiles.create('image', { id: profileId, isAgent: true, ocAgent: profileId, modelProvider: W2_LUNA.providerID, modelId: W2_LUNA.modelID,
      reasoningEffort: 'low', imageGenerationEnabled: true, allowedMcpsJson: '[]', allowedSkillsJson: '[]',
      corePermissionsJson: JSON.stringify({ '*': 'deny', task: 'deny', rhythm_delegate_async: 'deny' }),
      systemPrompt: 'When asked for an image, call image_generation exactly once with the smallest, simplest image that satisfies the request. '
        + 'Never call any other tool. After the image is generated, reply with exactly the token the user gave and nothing else.' });
    expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
    // No paid turn before the live engine offers exactly image_generation behind a final deny-all.
    await w2ProjectedRules(api, profileId, sessions.directory, rules => w2NoToolsBoundary(rules, root, ['image_generation'])
      && rules.some(rule => rule.permission === 'image_generation' && rule.action === 'allow'));

    // Generated media registers only for a project-scoped session.
    const createdProject = await api.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: projectName, cwd: sessions.directory }) });
    const projectRow = await createdProject.json() as Project;
    if (projectRow.id && projectRow.name === projectName) project = projectRow;
    expect(createdProject.status, 'POST /projects').toBe(201);
    const createdSession = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${sessions.prefix} image`, profileId, projectId: project!.id, cwd: sessions.directory, isolateWorktree: false }) });
    session = await createdSession.json() as Row;
    if (session.id && sessions.owns(session.name)) sessions.remember(session);
    expect(createdSession.status, 'POST /agent-sessions').toBe(201);
    expect(session).toMatchObject({ projectId: project!.id, profileId, sdkSessionId: expect.stringMatching(/^ses_/) });
    const pinned = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: W2_LUNA.providerID, modelId: W2_LUNA.modelID }) });
    expect(pinned.status, 'pin the session to fixed Luna').toBe(200);

    // The one paid turn, sent through the real composer.
    // Short hyphenated words, nonce-derived: a long opaque code (`W4IMG` + 10 hex) was echoed with its last char dropped.
    const token = [...nonce.slice(0, 3)].map(digit => WORDS[parseInt(digit, 16)]).join('-');
    const prompt = `[smoke] ${nonce}: generate one tiny image of a flat solid teal square with no text, then reply with exactly ${token}.`;
    await page.reload();
    await expandRailGroup(page, project!.id);
    await page.getByTestId(`session-${session.id}`).click();
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();
    const turn = await w2WaitTurn(String(session.sdkSessionId), sessions.directory, prompt, deadline);
    expect(turn.text, 'the turn finished as instructed after the image').toContain(token);
    expect(turn.tools.map(part => part.tool), 'exactly one tool call, and it is the image tool').toEqual(['image_generation']);
    const part = turn.tools[0]!;
    const parts = turn.assistants.flatMap(message => message.parts);
    expect(parts.map(item => item.type === 'text' && (item.text ?? '').includes(token)).lastIndexOf(true),
      'the instructed reply comes after the image call').toBeGreaterThan(parts.indexOf(part));
    expect(part.state?.status, `image_generation failed: ${JSON.stringify(part.state?.error ?? null)}`).toBe('completed');
    const file = String((part.state?.metadata as W2Json | undefined)?.path ?? '');
    expect(path.dirname(file), 'the engine persists the provider image in the fixture tool-output dir').toBe(toolOutput);
    expect(file).toMatch(/\.png$/);
    const bytes = readFileSync(file);
    generated = { file, bytes };
    expect(bytes.subarray(0, 8).equals(PNG), 'the provider returned a real PNG').toBe(true);
    // The producing assistant message is the pinned Luna turn (w2WaitTurn already pinned every assistant to Luna).
    const producer = turn.assistants.find(message => message.parts.includes(part));
    expect(producer?.info).toMatchObject({ providerID: W2_LUNA.providerID, modelID: W2_LUNA.modelID });

    // Registered exactly once, in this session's project, with the provider's exact bytes.
    await expect.poll(() => localRows('SELECT id FROM media_artifacts WHERE session=?', session!.id).length,
      { timeout: 30_000, message: 'the stream bridge must register the generated image' }).toBe(1);
    const [artifact] = localRows('SELECT id,project,session,mime,size,checksum,storage_key,pinned FROM media_artifacts WHERE session=?', session.id);
    expect(artifact).toMatchObject({ project: project!.id, session: session.id, mime: 'image/png', size: bytes.length, checksum: sha(bytes), pinned: 0 });
    const served = await api.fetch(`/artifacts/${encodeURIComponent(String(artifact.id))}`, { headers: { 'X-Rhythm-Project': project!.id } });
    expect(served.status, 'GET /artifacts/:id with the project scope').toBe(200);
    expect(served.headers.get('content-type')).toMatch(/^image\/png/);
    expect(served.headers.get('x-rhythm-artifact-session-id')).toBe(session.id);
    expect(served.headers.get('x-rhythm-artifact-project-id')).toBe(project!.id);
    expect(sha(Buffer.from(await served.arrayBuffer())), 'served bytes are the provider output').toBe(sha(bytes));

    // The transcript part carries the hosted id durably: visible after a reload, not only on the live event.
    await page.reload();
    await expandRailGroup(page, project!.id);
    await page.getByTestId(`session-${session.id}`).click();
    const block = page.getByTestId('transcript').locator('details.tool-block').filter({ has: page.locator('summary code', { hasText: /^image_generation$/ }) });
    await expect(block).toHaveCount(1, { timeout: 30_000 });
    await expect(block.locator('summary small')).toHaveText('completed');
    await block.locator('summary').click();
    await expect(block.locator('dd pre').filter({ hasText: `/artifacts/${artifact.id}` }), 'the transcript part links the hosted artifact').toHaveCount(1);
  } catch (error) { errors.push(error); } finally {
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    // Child rows first: media rows reference the session by id only, so remove them (and their unshared blob) before it.
    if (session?.id) try {
      const db = openFixtureDb(manifest.dbPath);
      try {
        for (const row of db.prepare('SELECT id,project,storage_key,checksum FROM media_artifacts WHERE session=?').all(session.id)) {
          expect(row.project, 'refuse to delete a media row outside this test project').toBe(project?.id);
          expect(db.prepare('DELETE FROM media_artifacts WHERE id=? AND session=?').run(row.id, session.id).changes).toBe(1);
          const blob = path.join(mediaRoot, String(row.storage_key));
          if (!db.prepare('SELECT 1 FROM media_artifacts WHERE storage_key=?').get(row.storage_key) && existsSync(blob)) {
            expect(realpathSync(blob).startsWith(`${mediaRoot}/`) && !lstatSync(blob).isSymbolicLink()).toBe(true);
            expect(sha(readFileSync(blob)), 'refuse to delete a blob with other bytes').toBe(row.checksum);
            unlinkSync(blob);
          }
        }
      } finally { db.close(); }
      expect(localRows('SELECT id FROM media_artifacts WHERE session=?', session.id)).toEqual([]);
    } catch (error) { errors.push(error); }
    if (generated && existsSync(generated.file)) try {
      expect(path.dirname(realpathSync(generated.file))).toBe(toolOutput);
      expect(sha(readFileSync(generated.file))).toBe(sha(generated.bytes));
      unlinkSync(generated.file);
    } catch (error) { errors.push(error); }
    // Also removes the session's mkdtemp directory (the project cwd); the project row is deleted next.
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    try {
      // A POST may have committed with a lost response; adopt only this exact name and cwd.
      const owned = (await api.json<Project[]>('/projects?includeArchived=true')).filter(row => row.name === projectName && row.cwd === sessions.directory);
      for (const row of owned) expect((await api.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM projects WHERE name=?', projectName)).toEqual([]);
    } catch (error) { errors.push(error); }
    const profileErrors: string[] = [];
    await profiles.cleanup(profileErrors);
    errors.push(...profileErrors);
    try { expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200); } catch (error) { errors.push(error); }
    try { await restoreRail?.(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'generated media qualification failed');
});


const projectionTitle = '[AI GAP:creative-gallery-media] gallery-c8: a registered project image appears automatically with exact authenticated bytes after reload @tier:no-model';
if (!manifestPath) unverified(projectionTitle, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
else test(projectionTitle, async ({ page }) => {
  // Regression caught: the real packaged Gallery never projects a canonical generated-image artifact,
  // needs a manual design write, crosses projects, loses owner auth or duplicates rows on reload.
  // This is a synthetic persisted-output projection test. The unchanged paid sibling proves the
  // real provider -> completed tool -> registered artifact chain; provider provenance stays separate.
  test.setTimeout(150_000);
  const { manifest, api, root } = w2Fixture(manifestPath);
  await w2AssertOwner(api, manifest);
  const nonce = randomUUID();
  const projectName = `[smoke] Gallery image projection ${nonce}`;
  const artifactId = randomUUID();
  const bytes = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==', 'base64'), Buffer.from(nonce)]);
  const checksum = sha(bytes);
  const storageKey = `${checksum.slice(0, 2)}/${checksum}`;
  const mediaRoot = path.join(root, 'media-artifacts');
  const blob = path.join(mediaRoot, storageKey);
  const sessions = new OwnedRecords(page, 'sessions', 'gallery-auto-image');
  let project: Project | undefined;
  let session: Row | undefined;
  let blobIdentity: { dev: number; ino: number } | undefined;
  let seeded = false;
  const errors: unknown[] = [];
  try {
    await sessions.open();
    sessions.directory = await mkdtemp('/private/tmp/rhythm-gallery-auto-image-');
    const createdProject = await api.fetch('/projects', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: projectName, cwd: sessions.directory }) });
    const projectRow = await createdProject.json() as Project;
    if (projectRow.id && projectRow.name === projectName) project = projectRow;
    expect(createdProject.status).toBe(201);
    const createdSession = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${sessions.prefix} generated image`, projectId: project!.id, cwd: sessions.directory, isolateWorktree: false }) });
    session = await createdSession.json() as Row;
    if (session.id && sessions.owns(session.name)) sessions.remember(session);
    expect(createdSession.status).toBe(201);
    expect(session).toMatchObject({ ownerUserId: manifest.ownerUserId, projectId: project!.id });
    // Only fixture-owned bytes and metadata are seeded; no provider or engine turn is dispatched.
    for (const dir of [mediaRoot, path.dirname(blob)]) {
      if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
      expect(realpathSync(dir)).toBe(dir);
      const stat = lstatSync(dir);
      expect(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.()).toBe(true);
    }
    expect(existsSync(blob), 'nonce-owned output must not replace an existing artifact').toBe(false);
    writeFileSync(blob, bytes, { mode: 0o600, flag: 'wx' });
    blobIdentity = lstatSync(blob);
    const db = openFixtureDb(manifest.dbPath);
    try {
      expect(db.prepare('SELECT id,project_id,owner_user_id FROM agent_sessions WHERE id=?').get(session.id))
        .toMatchObject({ id: session.id, project_id: project!.id, owner_user_id: manifest.ownerUserId });
      db.prepare(`INSERT INTO media_artifacts (id,project,session,mime,size,checksum,created_at,storage_key,pinned)
        VALUES (?,?,?,'image/png',?,?,?, ?,0)`).run(artifactId, project!.id, session.id, bytes.length, checksum, new Date().toISOString(), storageKey);
      seeded = true;
      expect(db.prepare('SELECT id FROM agent_designs WHERE session_id=?').all(session.id)).toEqual([]);
    } finally { db.close(); }

    await page.addInitScript(() => {
      const bytesByUrl: Record<string, number[]> = Object.create(null);
      (window as unknown as { galleryBlobBytes: typeof bytesByUrl }).galleryBlobBytes = bytesByUrl;
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = blob => {
        const url = create(blob);
        if (blob instanceof Blob) void blob.arrayBuffer().then(bytes => { bytesByUrl[url] = Array.from(new Uint8Array(bytes)); });
        return url;
      };
    });
    // A hash-only route change keeps this document; reload to install the blob recorder first.
    await page.reload();
    const show = async () => {
      await page.goto('rhythm://app/index.html#/tools/gallery');
      await page.getByTestId('gallery-project-select').selectOption(project!.id);
      await expect(page.getByTestId(`generated-image-${artifactId}`)).toHaveCount(1);
      const preview = page.getByTestId('gallery-generated-preview');
      await expect.poll(() => preview.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBe(1);
      const renderedUrl = await preview.getAttribute('src');
      await expect.poll(() => page.evaluate(url => (window as unknown as { galleryBlobBytes: Record<string, number[]> }).galleryBlobBytes[url!], renderedUrl)).toEqual(Array.from(bytes));
      for (const id of ['gallery-design-rename', 'gallery-design-delete', 'gallery-move-select', 'gallery-launch']) await expect(page.getByTestId(id)).toHaveCount(0);
    };
    const assetRead = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === `/artifacts/${artifactId}`);
    void assetRead.catch(() => {});
    await show();
    const served = await assetRead;
    expect(served.status()).toBe(200);
    expect(served.request().headers()['x-rhythm-project-id']).toBe(project!.id);
    expect(served.request().headers().authorization?.startsWith('Bearer ')).toBe(true);
    expect(sha(await served.body())).toBe(checksum);
    const discovery = await api.fetch('/artifacts/projects');
    expect(discovery.status).toBe(200);
    expect((await discovery.json() as Array<{ id: string; name: string }>).filter(row => row.id === project!.id)).toEqual([{ id: project!.id, name: projectName }]);
    const listed = await api.fetch('/artifacts', { headers: { 'X-Rhythm-Project-ID': project!.id } });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toMatchObject([{ id: artifactId, project: project!.id, session: session.id, checksum }]);
    await page.reload();
    await show();
    expect(localRows('SELECT id FROM media_artifacts WHERE session=?', session.id)).toEqual([{ id: artifactId }]);
    expect(localRows('SELECT id FROM agent_designs WHERE session_id=?', session.id)).toEqual([]);
  } catch (error) { errors.push(error); }
  finally {
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    if (seeded && session && project) try {
      const db = openFixtureDb(manifest.dbPath);
      try {
        expect(db.prepare('SELECT id,project,session,checksum,storage_key FROM media_artifacts WHERE id=?').get(artifactId))
          .toEqual({ id: artifactId, project: project.id, session: session.id, checksum, storage_key: storageKey });
        expect(db.prepare('SELECT id,owner_user_id,project_id FROM agent_sessions WHERE id=?').get(session.id))
          .toMatchObject({ id: session.id, owner_user_id: manifest.ownerUserId, project_id: project.id });
        expect(db.prepare('DELETE FROM media_artifacts WHERE id=? AND project=? AND session=?').run(artifactId, project.id, session.id).changes).toBe(1);
        expect(db.prepare('SELECT id FROM media_artifacts WHERE storage_key=?').all(storageKey)).toEqual([]);
      } finally { db.close(); }
    } catch (error) { errors.push(error); }
    if (blobIdentity && existsSync(blob)) try {
      const stat = lstatSync(blob);
      expect(realpathSync(blob)).toBe(blob);
      expect(stat.isFile() && !stat.isSymbolicLink() && stat.dev === blobIdentity.dev && stat.ino === blobIdentity.ino).toBe(true);
      expect(sha(readFileSync(blob))).toBe(checksum);
      // Never remove shared or rebound bytes, including when metadata cleanup failed.
      expect(localRows('SELECT id FROM media_artifacts WHERE storage_key=?', storageKey)).toEqual([]);
      unlinkSync(blob);
    } catch (error) { errors.push(error); }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (sessions.directory) try {
      const owned = (await api.json<Project[]>('/projects?includeArchived=true')).filter(row => row.name === projectName && row.cwd === sessions.directory);
      for (const row of owned) expect((await api.fetch(`/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM projects WHERE name=?', projectName)).toEqual([]);
    } catch (error) { errors.push(error); }
  }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'automatic project Gallery projection failed');
});
