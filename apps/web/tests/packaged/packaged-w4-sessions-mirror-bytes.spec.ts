// Wave-4: the mirror-served transcript page a paired device (and so the relay, which forwards its rpc frames
// to this same fixture gateway listener) reads for a session whose history holds pre-#1587 inline attachments.
// The rows are seeded straight into the disposable fixture DB because only an old build wrote inline
// base64 into parts_json; today's ingest hosts attachments as artifacts instead.
import { randomUUID } from 'node:crypto';
import { OwnedRecords, expect, localRows, test, type ObservedApi } from './feature-test';
import { openFixtureDb, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import {
  SyntheticDevice, bindDesktopAuthority, createOwnedProject, deleteOwnedProject, removeOwnedDirectory, type OwnedProject,
} from './helpers/w3-relay-device';

// apps/api_server/src/services/mobile_transcript_bounds.ts and mobile_opencode_proxy.ts.
const PAGE_BUDGET_BYTES = 4 * 1024 * 1024;
const PART_BODY_LIMIT_BYTES = 32 * 1024;
const GATEWAY_RESPONSE_LIMIT_BYTES = 8 * 1024 * 1024;
const PAGE_SIZE = 20; // MOBILE_SESSION_MESSAGE_PAGE_SIZE

type MirrorMessage = { info: { id: string; sessionID: string; role: string };
  parts: Array<{ id: string; type: string; text?: string; metadata?: { truncated?: unknown[] };
    state?: { attachments?: Array<{ id: string; url: string }> } }> };

test('[AI GAP:transcript-byte-bounds] a paired device\'s mirror-served transcript page with historical inline attachments stays under the byte ceiling and pages older history @tier:no-model', async ({ page }) => {
  // Regression caught (#1587 / e150733291): a mirror-served session.messages page skipped the engine's byte bound,
  // so a page holding historical inline base64 attachments (15.7 MB measured) reached mirrorResponse unbounded and
  // was refused with UPSTREAM_RESPONSE_TOO_LARGE — the phone/relay could never reopen that transcript. Also caught:
  // a bound that drops messages/parts (breaks delta attachment), clamps a data URI into a corrupt image, strips
  // small attachments too, rewrites the stored history, or loses the older-page cursor.
  test.setTimeout(180_000);
  const manifest = requireDisposableFixture();
  const sessions = new OwnedRecords(page, 'sessions', 'w4-mirror-bytes');
  const nonce = randomUUID().replaceAll('-', '').slice(0, 12);
  const sdk = `ses_w4mirror${nonce}`;
  const session = { id: randomUUID(), name: `[smoke] w4 mirror bytes ${nonce}` };
  const msgId = (index: number) => `msg_w4${nonce}${String(index).padStart(3, '0')}`;
  const attId = (index: number) => `att_w4${nonce}${index}`;
  const marker = (index: number) => `W4MIRROR-${nonce}-m${index}`;
  const dataUrl = (bytes: number) => `data:image/png;base64,${'A'.repeat(bytes)}`;
  const OVERSIZED = 6_000_000;
  const LARGE = 1_500_000;
  const SMALL = 1_024;
  // m1 (older page) and m10 oversized; m15-m17 large; m20 small enough to stay inline verbatim.
  const attachmentBytes = new Map<number, number>([[1, OVERSIZED], [10, OVERSIZED], [15, LARGE], [16, LARGE], [17, LARGE], [20, SMALL]]);
  const seeded = Array.from({ length: PAGE_SIZE + 2 }, (_, offset) => {
    const index = offset + 1;
    const role = index % 2 ? 'user' : 'assistant';
    const parts: Array<Record<string, unknown>> = [{ id: `prt_w4${nonce}text${index}`, type: 'text', text: marker(index) }];
    const bytes = attachmentBytes.get(index);
    if (bytes) parts.push({ id: `prt_w4${nonce}tool${index}`, type: 'tool', tool: 'screenshot', callID: `call_w4${nonce}${index}`,
      state: { status: 'completed', input: {}, output: 'captured', title: 'screenshot', metadata: {}, time: { start: 1, end: 2 },
        attachments: [{ id: attId(index), type: 'file', mime: 'image/png', filename: `m${index}.png`, url: dataUrl(bytes) }] } });
    return { index, role, parts, info: { id: msgId(index), sessionID: sdk, role, time: { created: Date.UTC(2026, 8, 1, 0, 0, index) } } };
  });
  // Self-check of the seed's strength: without the bound, the newest page alone is over the gateway ceiling.
  expect(Buffer.byteLength(JSON.stringify(seeded.slice(-PAGE_SIZE).map(({ info, parts }) => ({ info, parts })))))
    .toBeGreaterThan(GATEWAY_RESPONSE_LIMIT_BYTES);

  let desktop: ObservedApi | undefined;
  let device: SyntheticDevice | undefined;
  let project: OwnedProject | undefined;
  let inserted = false;
  let primary: unknown;
  try {
    desktop = await bindDesktopAuthority(page, sessions);
    project = await createOwnedProject(desktop, `${sessions.prefix} mirror`);
    // Leave the Agents rail before the engine-unknown sdk id exists, so no desktop surface polls it live.
    await page.goto('rhythm://app/index.html#/tasks');
    const now = new Date().toISOString();
    const db = openFixtureDb(manifest.dbPath);
    try {
      db.transaction(() => {
        expect(db.prepare('SELECT id FROM agent_sessions WHERE id=? OR sdk_session_id=?').all(session.id, sdk)).toEqual([]);
        db.prepare(`INSERT INTO agent_sessions
          (id,agent_kind,profile_id,status,cwd,name,owner_user_id,is_system,category,model_mode,project_id,sdk_session_id,last_activity_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(session.id, 'coding-agent', 'coding-agent', 'closed', project!.dir, session.name,
          manifest.ownerUserId, 0, 'chat', 'fixed', project!.id, sdk, now, now, now);
        inserted = true;
        for (const message of seeded) db.prepare(`INSERT INTO agent_session_messages
          (session_id,role,raw_text,stripped_text,created_at,sdk_message_id,parts_json,info_json) VALUES (?,?,?,?,?,?,?,?)`)
          .run(session.id, message.role === 'user' ? 'input' : 'output', marker(message.index), marker(message.index),
            new Date(message.info.time.created).toISOString(), message.info.id, JSON.stringify(message.parts), JSON.stringify(message.info));
      })();
    } finally { db.close(); }
    expect(localRows('SELECT count(*) AS n FROM agent_session_messages WHERE session_id=? AND info_json IS NOT NULL', session.id)).toEqual([{ n: PAGE_SIZE + 2 }]);

    device = new SyntheticDevice(desktop);
    await device.pair();
    const assertBounded = (messages: MirrorMessage[], index: number) => {
      const message = messages.find(candidate => candidate.info.id === msgId(index))!;
      expect(message.parts.map(part => part.id), `m${index} keeps every part identity`).toEqual(seeded[index - 1].parts.map(part => part.id));
      expect(message.parts[0].text).toBe(marker(index));
      expect(message.parts[1].state!.attachments![0], 'an over-limit data URI is dropped whole, never clamped into a corrupt image')
        .toEqual(expect.objectContaining({ id: attId(index), url: '' }));
      expect(message.parts[1].metadata?.truncated).toContainEqual({ field: `attachments.${attId(index)}.url`,
        originalLength: dataUrl(attachmentBytes.get(index)!).length, keptLength: 0 });
    };

    // Newest page: exactly what a relay rpc frame carries for this session.
    const newest = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message`, { projectId: project.id });
    expect(newest.status, `mirror page: ${newest.text.slice(0, 300)}`).toBe(200);
    const newestBytes = Buffer.byteLength(newest.text);
    expect(newestBytes, 'the mirror-served page must stay under the page budget').toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    expect(newestBytes).toBeLessThan(GATEWAY_RESPONSE_LIMIT_BYTES);
    const newestMessages = newest.body as MirrorMessage[];
    // Served from the mirror: the engine has never seen this sdk id, so only the seeded rows can answer.
    expect(newestMessages.map(message => message.info.id), 'no message is dropped to fit').toEqual(seeded.slice(2).map(message => message.info.id));
    expect(newestMessages.every(message => message.info.sessionID === sdk)).toBe(true);
    for (const index of [10, 15, 16, 17]) assertBounded(newestMessages, index);
    const small = newestMessages.find(message => message.info.id === msgId(20))!;
    expect(small.parts[1].state!.attachments![0].url, 'an in-limit attachment rides along verbatim').toBe(dataUrl(SMALL));
    expect(small.parts[1].metadata?.truncated).toBeUndefined();
    expect(newest.text.includes('A'.repeat(PART_BODY_LIMIT_BYTES + 1)), 'no over-limit inline body reaches the device').toBe(false);

    // Older page through the engine-shaped cursor the phone uses: before = oldest id on the page it holds.
    const older = await device.fetch(`/mobile-gateway/opencode/session/${sdk}/message?before=${encodeURIComponent(msgId(3))}`, { projectId: project.id });
    expect(older.status, `older mirror page: ${older.text.slice(0, 300)}`).toBe(200);
    expect(Buffer.byteLength(older.text)).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    const olderMessages = older.body as MirrorMessage[];
    expect(olderMessages.map(message => message.info.id), 'the cursor walk reaches the oldest rows exactly once').toEqual([msgId(1), msgId(2)]);
    assertBounded(olderMessages, 1);

    // The bound is response-only: the stored history keeps its original bytes.
    const stored = localRows('SELECT parts_json FROM agent_session_messages WHERE session_id=? AND sdk_message_id=?', session.id, msgId(10));
    expect(String(stored[0]?.parts_json)).toContain(dataUrl(OVERSIZED));
  } catch (error) { primary = error; }
  finally {
    const errors: unknown[] = [];
    if (device) { try { await device.cleanup(); } catch (error) { errors.push(error); } }
    if (inserted) {
      try {
        const db = openFixtureDb(manifest.dbPath);
        try {
          db.transaction(() => {
            const owned = db.prepare('SELECT id FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=? AND sdk_session_id=?')
              .all(session.id, session.name, manifest.ownerUserId, sdk);
            if (owned.length !== 1) throw new Error('refusing to delete a mirror session this test did not seed');
            db.prepare('DELETE FROM agent_session_messages WHERE session_id=?').run(session.id);
            if (db.prepare('DELETE FROM agent_sessions WHERE id=? AND name=? AND owner_user_id=?').run(session.id, session.name, manifest.ownerUserId).changes !== 1)
              throw new Error('exact seeded session cleanup failed');
          })();
        } finally { db.close(); }
        expect(localRows('SELECT id FROM agent_sessions WHERE id=?', session.id)).toEqual([]);
      } catch (error) { errors.push(error); }
    }
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(error); }
    if (project) {
      try { if (desktop) await deleteOwnedProject(desktop, project); await removeOwnedDirectory(project.dir); } catch (error) { errors.push(error); }
    }
    if (primary !== undefined) throw primary;
    if (errors.length) throw new AggregateError(errors, 'owned mirror byte-bound cleanup failed');
  }
});
