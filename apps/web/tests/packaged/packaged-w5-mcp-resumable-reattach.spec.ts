// Resumable reattach through the real routes. No live code path writes agent_sessions.status='resumable' any more
// (only listResumable and the resume() guard read it), so the legacy state is planted on a nonce-owned row in the
// disposable fixture DB, exactly as a pre-migration/restart-recovered row would look: a session_token and the SDK id of
// a real engine session. Everything after the seed is real: the rail's Resume action (POST /agent-sessions/:id/resume),
// the engine re-attach, and an authenticated HTTP prompt answered by the scripted loopback model.
import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, ENGINE, OwnedRecords, expectOwnedApiErrorLine, localRows, responseFor, type Row } from './feature-test';
import { W2Dir, w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';
import { withFixtureDb } from './helpers/w2-schedules-fixture';
import { engineMessages } from './helpers/w2-sessions-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
import { engineBusy } from './helpers/w2-questions-transport';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:prompt-existing-session-http-mcp] resumable reattach: the rail Resume action re-attaches a resumable '
  + 'session to its existing engine session, an authenticated HTTP prompt then lands in that same session with an '
  + 'accepted prompt-log entry, and a resumable row whose engine session is gone gets an honest 410 with nothing '
  + 'created @tier:no-model';

type EngineSession = { id: string; directory?: string; parentID?: string };

async function engineRootsIn(directory: string): Promise<string[]> {
  const response = await fetch(`${ENGINE}/session?directory=${encodeURIComponent(directory)}`, { signal: AbortSignal.timeout(20_000) });
  expect(response.status, 'engine session list').toBe(200);
  return (await response.json() as EngineSession[]).filter(item => item.directory === directory && !item.parentID).map(item => item.id).sort();
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(title, async ({ page }) => {
    test.setTimeout(480_000);
    // Regression caught: resume that creates a fresh SDK session (dropping the conversation) instead of re-attaching,
    // a resume that leaves the row resumable or never becomes promptable, a post-resume prompt that lands in a new
    // engine session or is not recorded as accepted in the immutable prompt log, and a gone engine session that is
    // silently replaced (or mutates the row) instead of an honest 410.
    const { manifest, root, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const sessions = new OwnedRecords(page, 'sessions', 'w5-resumable');
    sessions.api = api;
    const transport = new ScriptedSessionTransport(api);
    const seeded = new Map<string, { name: string; token: string }>();
    let cwd: W2Dir | undefined;
    const errors: string[] = [];
    try {
      cwd = new W2Dir(root, `w5-resumable-${transport.nonce}`);
      const dir = cwd.path;
      await transport.start(sessions.prefix);
      const create = async (label: string) => {
        const name = `${sessions.prefix} ${label}`;
        const created = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileId: transport.profileId, cwd: dir, name, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }) });
        expect(created.status).toBe(201);
        const row = await created.json() as Row;
        sessions.remember(row);
        const pinned = await api.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, { method: 'PATCH',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) });
        expect(pinned.status).toBe(200);
        const sdk = String(row.sdkSessionId);
        expect(sdk).toMatch(/^ses_/);
        return { id: row.id, name, sdk };
      };
      // Plant the legacy resumable state on the exact nonce row (id, name, owner and SDK id must all match).
      const seed = (session: { id: string; name: string; sdk: string }) => {
        const token = `w5-resumable-${randomUUID()}`;
        withFixtureDb(manifest, db => {
          const changed = db.prepare(`UPDATE agent_sessions SET status='resumable', session_token=?
            WHERE id=? AND name=? AND owner_user_id=? AND sdk_session_id=?`).run(token, session.id, session.name, manifest.ownerUserId, session.sdk);
          expect(changed.changes, 'seed exactly the nonce-owned row').toBe(1);
        });
        seeded.set(session.id, { name: session.name, token });
      };
      const live = await create('live');
      const gone = await create('gone');
      expect(await engineRootsIn(dir)).toEqual([live.sdk, gone.sdk].sort());
      seed(live);
      seed(gone);
      const legacy = await api.json<{ resumable: Row[] }>('/agent-sessions');
      expect(legacy.resumable.map(row => row.id).filter(id => seeded.has(id)).sort(), 'both rows are listed as resumable for their owner')
        .toEqual([live.id, gone.id].sort());

      // A gone engine session: the resume route must answer 410 and change nothing (no fresh session, no row mutation).
      const removed = await fetch(`${ENGINE}/session/${encodeURIComponent(gone.sdk)}?directory=${encodeURIComponent(dir)}`,
        { method: 'DELETE', signal: AbortSignal.timeout(20_000) });
      expect(removed.status, 'the engine session is really gone').toBe(200);
      expect(await engineRootsIn(dir)).toEqual([live.sdk]);
      const goneResume = await api.fetch(`/agent-sessions/${encodeURIComponent(gone.id)}/resume`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(goneResume.status, 'a gone SDK session is an honest 410').toBe(410);
      expect(String((await goneResume.json() as { error?: string }).error)).toContain(gone.sdk);
      expect(localRows('SELECT status,sdk_session_id,session_token FROM agent_sessions WHERE id=?', gone.id))
        .toEqual([{ status: 'resumable', sdk_session_id: gone.sdk, session_token: seeded.get(gone.id)!.token }]);
      expect(await engineRootsIn(dir), 'the 410 path must not create a substitute session').toEqual([live.sdk]);
      // Remove the gone row now, so the rail below never selects a row without an engine session. Owned cleanup's
      // later readback of this id is then the exact, expected 404.
      expect(localRows('SELECT name,owner_user_id FROM agent_sessions WHERE id=?', gone.id)).toEqual([{ name: gone.name, owner_user_id: manifest.ownerUserId }]);
      expect((await api.fetch(`/agent-sessions/${encodeURIComponent(gone.id)}/hard`, { method: 'DELETE' })).status).toBe(204);
      expect(localRows('SELECT id FROM agent_sessions WHERE id=?', gone.id)).toEqual([]);
      seeded.delete(gone.id);
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET /agent-sessions/${gone.id} — AgentSession not found { authUserId: ${manifest.ownerUserId} }`);

      // The rail's own Resume action on the live row.
      await sessions.open();
      await expect(page.getByTestId(`session-${live.id}`)).toContainText(live.name);
      expect(localRows('SELECT status FROM agent_sessions WHERE id=?', live.id)).toEqual([{ status: 'resumable' }]);
      await page.getByTestId(`session-menu-${live.id}`).click();
      const resumed = responseFor(page, 'POST', `/agent-sessions/${live.id}/resume`);
      await page.getByTestId(`resume-${live.id}`).click();
      const response = await resumed;
      expect(response.status(), 'POST /agent-sessions/:id/resume').toBe(200);
      expect(await response.json()).toMatchObject({ id: live.id, status: 'starting', sdkSessionId: live.sdk });
      await expect(page.getByText('Session resumed', { exact: true })).toBeVisible();
      expect(localRows('SELECT status,sdk_session_id FROM agent_sessions WHERE id=?', live.id)[0], 'the row re-attached to its own SDK session')
        .toMatchObject({ sdk_session_id: live.sdk });
      expect(localRows('SELECT status FROM agent_sessions WHERE id=?', live.id)[0].status).not.toBe('resumable');
      expect(await engineRootsIn(dir), 'resume re-attaches; it never creates a fresh engine session').toEqual([live.sdk]);
      expect((await api.json<{ resumable: Row[] }>('/agent-sessions')).resumable.some(row => row.id === live.id)).toBe(false);

      // An authenticated HTTP prompt into the resumed session lands in the SAME engine session and is logged accepted.
      const prompt = `${sessions.prefix} after resume`;
      const reply = `RESUMED ${transport.nonce}`;
      transport.turn(prompt, reply, '', { hold: false });
      const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(live.id)}/prompt`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
      expect(sent.status).toBe(202);
      const accepted = await sent.json() as { sessionId: string; accepted: boolean; auditId: number };
      expect(accepted).toMatchObject({ sessionId: live.id, accepted: true, auditId: expect.any(Number) });
      await expect.poll(async () => !(await engineBusy(live.sdk, dir))
        && (await engineMessages(live.sdk, dir)).some(message => message.info.role === 'assistant' && Boolean(message.info.time?.completed)
          && message.parts.some(part => part.type === 'text' && part.text === reply)),
      { timeout: 90_000, message: `the post-resume turn must complete in the re-attached engine session (${transport.diagnostics()})` }).toBe(true);
      const users = (await engineMessages(live.sdk, dir)).filter(message => message.info.role === 'user'
        && message.parts.some(part => part.type === 'text' && part.text?.includes(prompt)));
      expect(users, 'exactly one engine user message for the prompt').toHaveLength(1);
      expect(await engineRootsIn(dir)).toEqual([live.sdk]);
      const log = await api.json<{ injections: Array<Record<string, unknown>> }>(`/agent-sessions/${encodeURIComponent(live.id)}/prompt-log`);
      expect(log.injections.filter(entry => entry.prompt === prompt)).toEqual([expect.objectContaining({
        id: accepted.auditId, source: 'http', prompt, callerUserId: manifest.ownerUserId, accepted: true })]);
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } finally {
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); }
      if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
      expect(errors, 'exact nonce-owned resumable cleanup must complete').toEqual([]);
    }
  });
}
