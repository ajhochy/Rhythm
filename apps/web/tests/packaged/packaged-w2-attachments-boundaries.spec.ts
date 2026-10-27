import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, expectOwnedApiErrorLine, localRows, type Row } from './feature-test';
import {
  agentSocket, assertOwnedPath, cleanupSessionMediaArtifacts, engineMessages, privateActor,
} from './helpers/w2-research-owned';

// Wave-2 attachment boundary matrix against the packaged composer, the real /ws/agents gateway,
// the real engine and the hosted media store. Relay byte bounds are not exercised: the packaged
// desktop qualification has no relay uplink, and the outbox stores no row snapshot to inspect.
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const UNAVAILABLE = 'Attachment unavailable for this session. Select an accessible attachment or remove the reference.';
const UNSUPPORTED = 'Unsupported attachment reference. Send selected file bytes, not a remote URL or client-local path.';
const titles = {
  bounds: '[AI GAP:attachments-upload-render] oversize, aggregate and unhosted references are refused before the engine @tier:no-model',
  matrix: '[AI GAP:attachments-upload-render] multiple selected files reach the engine once with bounded workbook reads and project-scoped hosting @tier:paid-model',
  http: '[AI GAP:attachments-upload-render] hosted artifact route refuses a missing id and a mismatched project header @tier:paid-model',
};

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (bytes: Buffer) => {
  let c = 0xffffffff;
  for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** A stored (uncompressed) ZIP: the smallest honest OOXML package the engine's workbook reader accepts. */
function zip(entries: Array<[string, string]>) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, 'utf8');
    const fileName = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(fileName.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); header.writeUInt16LE(20, 4); header.writeUInt16LE(20, 6); header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(crc, 16); header.writeUInt32LE(data.length, 20); header.writeUInt32LE(data.length, 24); header.writeUInt16LE(fileName.length, 28);
    header.writeUInt32LE(offset, 42);
    locals.push(local, fileName, data);
    central.push(header, fileName);
    offset += local.length + fileName.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function workbook(rows: string) {
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  return zip([
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'],
    ['_rels/.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="Smoke" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`],
    ['xl/worksheets/sheet1.xml', `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${main}"><sheetData>${rows}</sheetData></worksheet>`],
  ]);
}

function gifBytes(nonce: string) {
  // A valid 1x1 GIF with a nonce comment: GIF bypasses the re-encoder and the checksum stays unique.
  const base = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64');
  const comment = Buffer.from(`[smoke] ${nonce} `.padEnd(9_216, 'x'), 'ascii');
  const blocks: Buffer[] = [];
  for (let offset = 0; offset < comment.length; offset += 255) {
    const chunk = comment.subarray(offset, offset + 255);
    blocks.push(Buffer.from([chunk.length]), chunk);
  }
  return Buffer.concat([base.subarray(0, -1), Buffer.from([0x21, 0xfe]), ...blocks, Buffer.from([0x00, 0x3b])]);
}

async function openOwnedSession(page: Page, sessions: import('./feature-test').OwnedRecords, suffix: string) {
  await sessions.open();
  const row = await sessions.create(suffix);
  await page.getByTestId(`session-${row.id}`).click();
  await expect(page.getByTestId('composer-input')).toBeVisible();
  return row;
}

async function rejection(socket: Awaited<ReturnType<typeof agentSocket>>, id: string, parts: unknown[]) {
  const before = socket.frames.length;
  socket.send({ type: 'session.input', id, parts });
  await expect.poll(() => socket.frames.slice(before).find(frame => frame.type === 'error' && frame.id === id)?.message,
    { timeout: 15_000, message: 'the gateway must answer a refused attachment with an error frame for this session' }).toEqual(expect.any(String));
  return socket.frames.slice(before).find(frame => frame.type === 'error' && frame.id === id)!.message;
}

if (!manifestPath) {
  for (const title of Object.values(titles)) unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(titles.bounds, async ({ page, sessions }) => {
    // Bug: an oversized or aggregate selection that is encoded and sent anyway closes the 20 MiB socket
    // or bills the provider; a fabricated /artifacts or remote reference would reach the engine as a fetch.
    test.setTimeout(180_000);
    const { manifest, token } = privateActor();
    const nonce = randomUUID();
    const directory = mkdtempSync(join(manifest.fixtureRoot, 'attachment-bounds-'));
    assertOwnedPath(directory, manifest.fixtureRoot, 'directory');
    const file = (name: string, size: number, fill: number) => {
      const path = join(directory, `[smoke]-${nonce}-${name}`);
      writeFileSync(path, Buffer.alloc(size, fill), { flag: 'wx', mode: 0o600 });
      return path;
    };
    const cases = [
      { files: [file('encoded.xlsx', 16 * 1024 * 1024, 0x61)], feedback: /too large after encoding for the 20 MiB attachment limit/ },
      { files: [file('one.xlsx', 8 * 1024 * 1024, 0x61), file('two.xlsx', 8 * 1024 * 1024, 0x62)], feedback: /combined WebSocket message limit/ },
      { files: [file('raw.xlsx', 21 * 1024 * 1024, 0x63)], feedback: /is larger than the 20 MiB limit/ },
    ];
    let row: Row | undefined;
    let socket: Awaited<ReturnType<typeof agentSocket>> | undefined;
    try {
      row = await openOwnedSession(page, sessions, ' attachment bounds');
      for (const [index, entry] of cases.entries()) {
        if (index) { await page.reload(); await page.getByTestId(`session-${row.id}`).click(); }
        const draft = `[smoke] ${nonce} bound ${index}`;
        await page.getByTestId('composer-input').fill(draft);
        await page.getByTestId('composer-live-file-input').setInputFiles(entry.files);
        for (const path of entry.files) await expect(page.getByTestId('live-attachment-list')).toContainText(path.split('/').at(-1)!);
        await page.getByTestId('composer-send').click();
        await expect(page.getByTestId('attachment-feedback')).toContainText(entry.feedback);
        // The rejected selection and draft stay for a retry; nothing was cleared as if sent.
        for (const path of entry.files) await expect(page.getByTestId('live-attachment-list')).toContainText(path.split('/').at(-1)!);
        await expect(page.getByTestId('composer-input')).toHaveValue(draft);
      }

      socket = await agentSocket(token);
      const project = `session:${row.id}`;
      expect(await rejection(socket, row.id, [{ type: 'text', text: `[smoke] ${nonce} missing` },
        { type: 'file', mime: 'image/gif', filename: 'missing.gif', url: `/artifacts/${randomUUID()}`, artifactProject: project }])).toBe(UNAVAILABLE);
      expect(await rejection(socket, row.id, [{ type: 'text', text: `[smoke] ${nonce} remote` },
        { type: 'file', mime: 'image/gif', filename: 'remote.gif', url: `https://example.com/${nonce}.gif` }])).toBe(UNSUPPORTED);
      expect(await rejection(socket, row.id, [{ type: 'text', text: `[smoke] ${nonce} local` },
        { type: 'file', mime: 'image/gif', filename: 'local.gif', url: 'file:local.gif' }])).toBe(UNSUPPORTED);
      expect(await rejection(socket, row.id, [{ type: 'text', text: `[smoke] ${nonce} mime` },
        { type: 'file', mime: 'image/png', filename: 'mime.gif', url: `data:image/gif;base64,${gifBytes(nonce).toString('base64')}` }]))
        .toBe('Invalid attachment bytes. Send a valid base64 file with its actual MIME type.');

      // Durable proof that no refused turn reached the engine, the mirror, or the media store.
      await delay(2_000);
      const detail = await sessions.api!.json<{ session: Row }>(`/agent-sessions/${row.id}`);
      expect((await engineMessages(detail.session.sdkSessionId, String(detail.session.cwd))).filter(message => message.info.role === 'user')).toEqual([]);
      expect(localRows('SELECT id FROM agent_session_messages WHERE session_id=?', row.id)).toEqual([]);
      expect(localRows('SELECT id FROM media_artifacts WHERE session=?', row.id)).toEqual([]);
    } finally {
      socket?.close();
      if (row) cleanupSessionMediaArtifacts(manifest, row.id, []);
      for (const entry of cases) for (const path of entry.files) if (lstatSync(path, { throwIfNoEntry: false })) assertOwnedPath(path, directory, 'file');
      rmSync(directory, { recursive: true });
    }
  });

  const hostedTurn = async (page: Page, sessions: import('./feature-test').OwnedRecords) => {
    expect(process.env.RHYTHM_FEATURE_MODEL, 'UNRUN: bounded real model opt-in required').toBe('1');
    const actor = privateActor();
    expect(actor.manifest.syntheticActor?.modelLoan, 'UNVERIFIED: the attachment turn requires the fixture model loan').toBeDefined();
    const nonce = randomUUID();
    const directory = mkdtempSync(join(actor.manifest.fixtureRoot, 'attachment-matrix-'));
    assertOwnedPath(directory, actor.manifest.fixtureRoot, 'directory');
    const files = [
      { name: `[smoke]-${nonce}-picture.gif`, mime: 'image/gif', bytes: gifBytes(nonce) },
      { name: `[smoke]-${nonce}-ledger.xlsx`, mime: XLSX, bytes: workbook(`<row r="1"><c r="A1" t="inlineStr"><is><t>${nonce}</t></is></c><c r="B1"><v>42</v></c></row>`) },
      { name: `[smoke]-${nonce}-oversized.xlsx`, mime: XLSX, bytes: workbook('<row r="2001"><c r="A2001"><v>1</v></c></row>') },
    ].map(entry => ({ ...entry, path: join(directory, entry.name) }));
    for (const entry of files) writeFileSync(entry.path, entry.bytes, { flag: 'wx', mode: 0o600 });
    const prompt = `[smoke] attachments ${nonce}: acknowledge the three attached files in one short sentence and do not use tools.`;
    const row = await openOwnedSession(page, sessions, ' attachment matrix');
    await page.getByTestId('composer-live-file-input').setInputFiles(files.map(entry => entry.path));
    for (const entry of files) await expect(page.getByTestId('live-attachment-list')).toContainText(entry.name);
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();
    const detail = await sessions.api!.json<{ session: Row }>(`/agent-sessions/${row.id}`);
    const users = async () => (await engineMessages(detail.session.sdkSessionId, sessions.directory!)).filter(message => message.info.role === 'user');
    await expect.poll(async () => (await users()).filter(message => message.parts.some(part => part.type === 'text' && part.text === prompt)).length,
      { timeout: 90_000, message: 'the selected-file send must create exactly one real engine user turn' }).toBe(1);
    const user = (await users()).find(message => message.parts.some(part => part.type === 'text' && part.text === prompt))!;
    return { ...actor, nonce, directory, files, prompt, row, detail, users, user };
  };

  test(titles.matrix, async ({ page, sessions }) => {
    // Bug: a second selected file can be dropped or duplicated, an over-bound workbook can be read
    // unbounded (or poison the turn), and a hosted reference replayed with another project header must not resolve.
    test.setTimeout(300_000);
    let owned: Awaited<ReturnType<typeof hostedTurn>> | undefined;
    let socket: Awaited<ReturnType<typeof agentSocket>> | undefined;
    const manifest = privateActor().manifest;
    try {
      owned = await hostedTurn(page, sessions);
      const { files, user, nonce, row, users, token } = owned;
      for (const entry of files) {
        const parts = user.parts.filter(part => part.type === 'file' && part.filename === entry.name);
        expect(parts, `${entry.name} must reach the engine exactly once`).toHaveLength(1);
        expect(parts[0]).toMatchObject({ mime: entry.mime, url: expect.stringMatching(new RegExp(`^data:${entry.mime.replace(/[.+]/g, '\\$&')};base64,`)) });
        expect(Buffer.from(parts[0]!.url!.split(',', 2)[1]!, 'base64')).toEqual(entry.bytes);
      }
      expect(user.parts.filter(part => part.type === 'file')).toHaveLength(3);
      const synthetic = user.parts.filter(part => part.type === 'text' && part.text?.startsWith('Attachment '));
      expect(synthetic.map(part => part.text)).toEqual(expect.arrayContaining([
        `Attachment ${files[1]!.name}:\n{"format":"xlsx","sheets":[{"name":"Smoke","range":"A1:B1","rows":[{"row":1,"cells":[{"address":"A1","type":"string","value":"${nonce}"},{"address":"B1","type":"number","value":42}]}]}]}`,
        `Attachment ${files[2]!.name}: XLSX_LIMIT: Workbook exceeds safe reading limits. Split the workbook or reduce its rows, cells, or content.`,
      ]));
      expect(synthetic).toHaveLength(2);
      await expect.poll(async () => (await engineMessages(owned!.detail.session.sdkSessionId, sessions.directory!)).some(message => message.info.role === 'assistant'
        && message.info.parentID === user.info.id && Boolean(message.info.time?.completed)),
      { timeout: 120_000, message: 'the real model must complete the multi-attachment turn' }).toBe(true);

      type FilePart = { type: string; filename?: string; mime?: string; url?: string; artifactId?: string; artifactProject?: string; size?: number };
      let hosted: FilePart[] = [];
      await expect.poll(async () => {
        const detail = await sessions.api!.json<{ messages: Array<{ parts?: FilePart[] }> }>(`/agent-sessions/${row.id}`);
        hosted = detail.messages.flatMap(message => message.parts ?? []).filter(part => part.type === 'file' && files.some(entry => entry.name === part.filename));
        return hosted.filter(part => typeof part.artifactId === 'string').length;
      }, { timeout: 30_000, message: 'every selected file must be replaced by one hosted artifact reference' }).toBe(3);
      for (const entry of files) {
        const part = hosted.find(candidate => candidate.filename === entry.name)!;
        expect(part).toMatchObject({ mime: entry.mime, size: entry.bytes.length, url: `/artifacts/${part.artifactId}`, artifactProject: `session:${row.id}` });
        const served = await sessions.api!.fetch(part.url!, { headers: { 'X-Rhythm-Project': part.artifactProject! } });
        expect(served.status).toBe(200);
        expect(served.headers.get('x-rhythm-artifact-session-id')).toBe(row.id);
        expect(Buffer.from(await served.arrayBuffer())).toEqual(entry.bytes);
        expect(localRows('SELECT mime,size,checksum,pinned FROM media_artifacts WHERE id=? AND session=?', part.artifactId, row.id))
          .toEqual([{ mime: entry.mime, size: entry.bytes.length, checksum: createHash('sha256').update(entry.bytes).digest('hex'), pinned: 1 }]);
      }
      const ranged = await sessions.api!.fetch(hosted[0]!.url!, { headers: { 'X-Rhythm-Project': hosted[0]!.artifactProject!, Range: 'bytes=0-5' } });
      expect(ranged.status).toBe(206);
      expect(Buffer.from(await ranged.arrayBuffer())).toEqual(files.find(entry => entry.name === hosted[0]!.filename)!.bytes.subarray(0, 6));
      const stored = String(localRows('SELECT parts_json FROM agent_session_messages WHERE session_id=? AND parts_json LIKE ?', row.id, `%${files[0]!.name}%`)[0]?.parts_json);
      for (const entry of files) expect(stored).not.toContain(entry.bytes.toString('base64'));

      // A replay of a genuinely hosted reference under another project scope must be refused by the gateway, not forwarded.
      socket = await agentSocket(token);
      const gif = hosted.find(part => part.filename === files[0]!.name)!;
      expect(await rejection(socket, row.id, [{ type: 'text', text: `[smoke] ${nonce} foreign project` },
        { type: 'file', mime: gif.mime, filename: gif.filename, url: gif.url, artifactId: gif.artifactId, artifactProject: `session:${randomUUID()}` }])).toBe(UNAVAILABLE);
      await delay(2_000);
      expect(await users()).toHaveLength(1);
    } finally {
      socket?.close();
      if (owned) {
        cleanupSessionMediaArtifacts(manifest, owned.row.id, ['image/gif', XLSX]);
        for (const entry of owned.files) if (lstatSync(entry.path, { throwIfNoEntry: false })) {
          assertOwnedPath(entry.path, owned.directory, 'file');
          expect(readFileSync(entry.path)).toEqual(entry.bytes);
        }
        rmSync(owned.directory, { recursive: true });
      }
    }
  });

  test(titles.http, async ({ page, sessions }) => {
    // Bug: the hosted route must never serve bytes for an id outside the requested project or a missing id.
    test.setTimeout(240_000);
    let owned: Awaited<ReturnType<typeof hostedTurn>> | undefined;
    const manifest = privateActor().manifest;
    try {
      owned = await hostedTurn(page, sessions);
      const gifName = owned.files[0]!.name;
      let hostedId = '';
      await expect.poll(async () => {
        const detail = await sessions.api!.json<{ messages: Array<{ parts?: Array<{ type: string; filename?: string; artifactId?: string }> }> }>(`/agent-sessions/${owned!.row.id}`);
        hostedId = detail.messages.flatMap(message => message.parts ?? []).find(part => part.filename === gifName)?.artifactId ?? '';
        return hostedId;
      }, { timeout: 150_000 }).toMatch(/^[a-f0-9-]{36}$/);
      const missing = randomUUID();
      for (const [id, project] of [[hostedId, `session:${randomUUID()}`], [missing, `session:${owned.row.id}`]] as const) {
        expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /artifacts/${id} — Media artifact not found { authUserId: ${manifest.ownerUserId} }`);
        const response = await sessions.api!.fetch(`/artifacts/${id}`, { headers: { 'X-Rhythm-Project': project } });
        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Media artifact not found' } });
      }
      // Never hard-delete the owned session under a still-running turn.
      await expect.poll(async () => (await engineMessages(owned!.detail.session.sdkSessionId, sessions.directory!)).some(message => message.info.role === 'assistant'
        && message.info.parentID === owned!.user.info.id && Boolean(message.info.time?.completed)), { timeout: 120_000 }).toBe(true);
    } finally {
      if (owned) {
        cleanupSessionMediaArtifacts(manifest, owned.row.id, ['image/gif', XLSX]);
        rmSync(owned.directory, { recursive: true });
      }
    }
  });
}
