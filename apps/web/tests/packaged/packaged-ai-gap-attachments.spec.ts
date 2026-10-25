import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, API, ENGINE, expectedRevision, localRows, type Row } from './feature-test';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI attachments] selected owned GIF reaches the engine once, becomes a hosted artifact, and renders from its bytes @tier:paid-model';
const requireApi = createRequire(new URL('../../../api_server/package.json', import.meta.url));

type EnginePart = { id?: string; type: string; text?: string; filename?: string; mime?: string; url?: string };
type EngineMessage = { info: { id: string; role: string; parentID?: string; providerID?: string; modelID?: string; time?: { completed?: number } }; parts: EnginePart[] };
type FilePart = { id?: string; type: string; filename?: string; mime?: string; url?: string; artifactId?: string; artifactProject?: string; size?: number };
type SessionDetail = { messages: Array<{ parts?: FilePart[] }> };
type ArtifactRow = { id: string; project: string; session: string; mime: string; size: number; checksum: string; storage_key: string; pinned: number };
type WritableDb = {
  prepare(sql: string): { all(...args: unknown[]): Array<Record<string, unknown>>; run(...args: unknown[]): { changes: number } };
  close(): void;
};

function gifBytes(nonce: string) {
  // A valid 1×1 GIF with a nonce-unique comment extension. GIF bypasses the image re-encoder,
  // while the comment makes the artifact checksum unique even when packaged workers run together.
  const base = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const comment = Buffer.from(`[smoke] ${nonce} `.padEnd(9_216, 'x'), 'ascii');
  const blocks: Buffer[] = [];
  for (let offset = 0; offset < comment.length; offset += 255) {
    const chunk = comment.subarray(offset, offset + 255);
    blocks.push(Buffer.from([chunk.length]), chunk);
  }
  return Buffer.concat([base.subarray(0, -1), Buffer.from([0x21, 0xfe]), ...blocks, Buffer.from([0x00, 0x3b])]);
}

async function engineMessages(row: Row, directory: string): Promise<EngineMessage[]> {
  expect(typeof row.sdkSessionId, 'owned session must have a real engine identity').toBe('string');
  const response = await fetch(`${ENGINE}/session/${encodeURIComponent(String(row.sdkSessionId))}/message?directory=${encodeURIComponent(directory)}&limit=50`, {
    signal: AbortSignal.timeout(20_000),
  });
  expect(response.status, 'real engine transcript').toBe(200);
  return await response.json() as EngineMessage[];
}

function assertOwnedDirectory(directory: string, fixtureRoot: string, prefix: string) {
  expect(directory.startsWith(`${fixtureRoot}/`) && directory.startsWith(`${fixtureRoot}/${prefix}`)).toBe(true);
  const stat = lstatSync(directory);
  expect(stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && realpathSync(directory) === directory).toBe(true);
}

function artifactPath(mediaRoot: string, storageKey: string) {
  expect(storageKey).toMatch(/^[a-f0-9]{2}\/[a-f0-9]{64}$/);
  const file = resolve(mediaRoot, storageKey);
  expect(relative(mediaRoot, file).startsWith('..') || file === mediaRoot).toBe(false);
  return file;
}

function cleanupOwnedArtifacts(manifest: { fixtureRoot: string; dbPath: string }, session: Row) {
  const rows = localRows('SELECT id,project,session,mime,size,checksum,storage_key,pinned FROM media_artifacts WHERE session=?', session.id) as unknown as ArtifactRow[];
  if (!rows.length) return;
  const mediaRoot = join(manifest.fixtureRoot, 'media-artifacts');
  assertOwnedDirectory(mediaRoot, manifest.fixtureRoot, 'media-artifacts');
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: boolean }) => WritableDb;
  const db = new Database(manifest.dbPath, { fileMustExist: true });
  try {
    for (const artifact of rows) {
      expect(artifact).toMatchObject({ session: session.id, mime: 'image/gif', size: expect.any(Number), checksum: expect.stringMatching(/^[a-f0-9]{64}$/) });
      const file = artifactPath(mediaRoot, artifact.storage_key);
      const references = db.prepare('SELECT id,project,session,checksum FROM media_artifacts WHERE storage_key=?').all(artifact.storage_key);
      expect(references, 'a checksum-addressed blob must not be removed while another record references it')
        .toEqual([{ id: artifact.id, project: artifact.project, session: artifact.session, checksum: artifact.checksum }]);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat) {
        expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && realpathSync(file) === file).toBe(true);
        expect(readFileSync(file)).toHaveLength(artifact.size);
        expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(artifact.checksum);
      }
      expect(db.prepare('DELETE FROM media_artifacts WHERE id=? AND project=? AND session=? AND checksum=?')
        .run(artifact.id, artifact.project, artifact.session, artifact.checksum).changes).toBe(1);
      if (stat) rmSync(file, { force: false });
      expect(lstatSync(file, { throwIfNoEntry: false })).toBeUndefined();
    }
  } finally {
    db.close();
  }
  expect(localRows('SELECT id FROM media_artifacts WHERE session=?', session.id)).toEqual([]);
}

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => {
    throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and explicit bounded model loan required');
  });
} else test(title, async ({ page, sessions }) => {
  // Catches selected bytes being dropped, duplicated, left inline, or rendered without the hosted artifact’s project scope.
  test.setTimeout(240_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor?.modelLoan, 'UNVERIFIED: the attachment turn requires the fixture model loan').toBeDefined();
  expect(process.env.ARTIFACT_STORAGE_ROOT ?? join(manifest.fixtureRoot, 'media-artifacts'),
    'UNVERIFIED: hosted attachment bytes must remain inside the disposable fixture root').toBe(join(manifest.fixtureRoot, 'media-artifacts'));
  const nonce = randomUUID();
  const filename = `[smoke]-attachment-${nonce}.gif`;
  const bytes = gifBytes(nonce);
  const prompt = `[smoke] attachment ${nonce}: acknowledge the attached GIF in one short sentence and do not use tools.`;
  const inputDirectory = mkdtempSync(join(manifest.fixtureRoot, 'attachment-smoke-'));
  assertOwnedDirectory(inputDirectory, manifest.fixtureRoot, 'attachment-smoke-');
  const input = join(inputDirectory, filename);
  writeFileSync(input, bytes, { flag: 'wx', mode: 0o600 });
  let row: Row | undefined;
  try {
    await sessions.open();
    row = await sessions.create(' attachment artifact');
    await page.getByTestId(`session-${row.id}`).click();
    await page.getByTestId('composer-live-file-input').setInputFiles(input);
    await expect(page.getByTestId('live-attachment-list')).toContainText(filename);
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();

    await expect.poll(async () => (await engineMessages(row!, sessions.directory!)).filter(message => message.info.role === 'user'
      && message.parts.some(part => part.type === 'text' && part.text === prompt)).length,
    { timeout: 90_000, message: 'the selected-file UI send must create exactly one real engine user turn' }).toBe(1);
    const engine = await engineMessages(row, sessions.directory!);
    const users = engine.filter(message => message.info.role === 'user' && message.parts.some(part => part.type === 'text' && part.text === prompt));
    expect(users).toHaveLength(1);
    const engineFiles = users[0]!.parts.filter(part => part.type === 'file' && part.filename === filename);
    expect(engineFiles, 'the engine must receive exactly one selected file part').toHaveLength(1);
    expect(engineFiles[0]).toMatchObject({ mime: 'image/gif', url: expect.stringMatching(/^data:image\/gif;base64,/) });
    expect(Buffer.from(engineFiles[0]!.url!.split(',', 2)[1]!, 'base64')).toEqual(bytes);

    await expect.poll(async () => (await engineMessages(row!, sessions.directory!)).some(message => message.info.role === 'assistant'
      && message.info.parentID === users[0]!.info.id && Boolean(message.info.time?.completed)
      && typeof message.info.providerID === 'string' && typeof message.info.modelID === 'string'),
    { timeout: 120_000, message: 'the real model must complete the attachment turn after the engine receives its file' }).toBe(true);

    let persisted: FilePart | undefined;
    await expect.poll(async () => {
      const detail = await sessions.api!.json<SessionDetail>(`/agent-sessions/${row!.id}`);
      persisted = detail.messages.flatMap(message => message.parts ?? [])
        .find(part => part.type === 'file' && part.filename === filename);
      return persisted?.artifactId ?? '';
    }, { timeout: 30_000, message: 'the API mirror must replace the inline GIF with a hosted artifact reference' }).toMatch(/^[a-f0-9-]{36}$/);
    expect(persisted).toMatchObject({ type: 'file', filename, mime: 'image/gif', size: bytes.length,
      url: expect.stringMatching(/^\/artifacts\/[a-f0-9-]{36}$/), artifactId: expect.any(String), artifactProject: `session:${row.id}` });
    const artifactResponse = await sessions.api!.fetch(persisted!.url!, { headers: { 'X-Rhythm-Project': persisted!.artifactProject! } });
    expect(artifactResponse.status).toBe(200);
    expect(artifactResponse.headers.get('content-type')).toContain('image/gif');
    expect(Buffer.from(await artifactResponse.arrayBuffer())).toEqual(bytes);
    const durable = localRows('SELECT id,project,session,mime,size,checksum,storage_key,pinned FROM media_artifacts WHERE id=?', persisted!.artifactId) as unknown as ArtifactRow[];
    expect(durable).toMatchObject([{ id: persisted!.artifactId, project: persisted!.artifactProject, session: row.id,
      mime: 'image/gif', size: bytes.length, checksum: createHash('sha256').update(bytes).digest('hex'), pinned: 1 }]);
    const storedPart = localRows('SELECT parts_json FROM agent_session_messages WHERE session_id=? AND parts_json LIKE ?', row.id, `%${filename}%`);
    expect(storedPart).toHaveLength(1);
    expect(String(storedPart[0]!.parts_json)).toContain(persisted!.url!);
    expect(String(storedPart[0]!.parts_json)).not.toContain(`data:image/gif;base64,${bytes.toString('base64')}`);

    const thumbnailRead = page.waitForResponse(response => new URL(response.url()).origin === API
      && response.request().method() === 'GET' && new URL(response.url()).pathname === persisted!.url
      && response.request().headers()['x-rhythm-project'] === persisted!.artifactProject, { timeout: 30_000 });
    await page.reload();
    await page.getByTestId(`session-${row.id}`).click();
    expect((await thumbnailRead).status()).toBe(200);
    const thumbnail = page.getByTestId('transcript').getByAltText(`Preview of ${filename}`, { exact: true });
    await expect(thumbnail).toBeVisible();
    await expect(thumbnail).toHaveAttribute('src', /^blob:/);
  } finally {
    if (row) cleanupOwnedArtifacts(manifest, row);
    const stat = lstatSync(input, { throwIfNoEntry: false });
    if (stat) {
      expect(stat.isFile() && !stat.isSymbolicLink() && stat.uid === process.getuid?.() && realpathSync(input) === input).toBe(true);
      expect(readFileSync(input)).toEqual(bytes);
    }
    rmSync(inputDirectory, { recursive: true, force: false });
    expect(lstatSync(inputDirectory, { throwIfNoEntry: false })).toBeUndefined();
  }
});
