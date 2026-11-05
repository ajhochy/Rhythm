import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, OwnedRecords, localRows } from './feature-test';
import { W2Dir, W2Profiles, W2_NO_TOOLS, w2AssertOwner, w2EnsureLuna, w2LunaTest, w2Fixture, w2Loan, w2MemoryNote,
  w2NoToolsBoundary, w2PinnedSession, w2ProjectedRules, w2WaitTurn, type W2Json } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:memory-auto-retrieval] a named-subject nonce fact reaches the real engine prompt and model, and a short follow-up abstains @tier:paid-model';
const consentTitle = '[AI GAP:automatic-memory-injection-consent] shared-agent consent on/off changes the next real turn @tier:paid-model';
const semanticStates = ['disabled', 'backend_unavailable', 'timeout', 'http_error', 'malformed', 'no_hits',
  'no_confidence', 'unmapped', 'lexical_gate', 'used'];

// Consent is the Hermes accounts memory-search grant (apps/electron/src/hermes-accounts-main.mjs).
// Enabling or revoking it requires a native modal dialog (dialog.showMessageBox via confirmNative)
// that CDP cannot click, and the grant applies only on the next Hermes backend start.
unverified(consentTitle, () => {
  throw new Error('UNVERIFIED: memory-search consent on/off needs a native macOS confirmation dialog '
    + '(hermes-accounts-main.mjs confirmNative → dialog.showMessageBox) plus a Hermes backend restart; '
    + 'neither is drivable from Playwright over CDP, and no test-only consent path exists');
});

// Capitalized invented words: memory_retrieval treats a run of capitalized words as the named subject.
const word = () => Array.from(randomBytes(7), byte => 'bcdfghjklmnprstvz'[byte % 17]).join('').replace(/^./, c => c.toUpperCase());

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and bounded model loan required'); });
} else w2LunaTest(title, async ({ page }, testInfo) => {
  test.setTimeout(300_000);
  // Bug caught: retrieval finds the fact but the excerpt never reaches the engine's system
  // context (or is judged on text other than what is injected), or a bare "Thanks." still
  // drags the previous turn's private fact into the next prompt.
  const { manifest, root, api } = w2Fixture(manifestPath);
  const hardStop = w2Loan(manifest, 240_000);
  await w2AssertOwner(api, manifest);
  await w2EnsureLuna(api);

  const nonce = randomUUID().slice(0, 8);
  const subject = `${word()} ${word()}`;
  const room = `Juniper ${randomInt(1000, 9999)}`;
  const note = w2MemoryNote(api, id => `${subject} rehearsal checklist room and layout.\n`
    + `The invented rehearsal room for the ${subject} rehearsal checklist is ${room}. `
    + `The room checklist places a keyboard on the north platform and an attendance sheet on the west table.\n`
    + `[smoke] synthetic qualification fact ${id}.`);
  const profiles = new W2Profiles(api, `[smoke] w2 memory ${nonce} `);
  const sessions = new OwnedRecords(page, 'sessions', `w2-memory-${nonce}`);
  let cwd: W2Dir | undefined;
  const errors: string[] = [];
  try {
    const indexId = await note.create();
    // Preconditions of the automatic lane, from the durable mirror (never the private body).
    expect(note.sourceId!.split('/'), 'kind=fact notes live under a canonical fact folder').toContain('fact');
    expect(localRows('SELECT auto_injectable, status FROM agent_memory WHERE id=?', indexId))
      .toEqual([{ auto_injectable: 1, status: expect.any(String) }]);

    cwd = new W2Dir(root, `w2-memory-${nonce}-cwd`);
    const profile = await profiles.create('no tools', { corePermissionsJson: JSON.stringify(W2_NO_TOOLS),
      allowedMcpsJson: '[]', allowedSkillsJson: '[]', modelProvider: 'openai', modelId: 'gpt-6-luna',
      systemPrompt: 'Answer from the provided context only. Do not use tools.' });
    const rules = await w2ProjectedRules(api, profile.id, cwd.path, value => w2NoToolsBoundary(value, manifest.fixtureRoot));
    expect(w2NoToolsBoundary(rules, manifest.fixtureRoot), 'paid turn must run behind a last-match no-tools boundary').toBe(true);

    sessions.api = api;
    const session = await w2PinnedSession(api, { name: `${sessions.prefix} named subject`, profileId: profile.id, cwd: cwd.path });
    sessions.remember(session);

    // Real entry: the Agents composer for this owned session.
    await sessions.open();
    await page.getByTestId(`session-${session.id}`).click();
    const question = `What is known about the ${subject} rehearsal checklist room? Use only currently retrieved Memory evidence, `
      + 'reply with only the room name and number, and do not use tools.';
    await page.getByTestId('composer-input').fill(question);
    await page.getByTestId('composer-send').click();
    const first = await w2WaitTurn(session.sdkSessionId, cwd.path, question, Math.min(Date.now() + 75_000, hardStop));
    expect(first.tools, 'the no-tools profile must not execute a tool').toEqual([]);

    // Engine receipt: the injected system text the engine stored for this exact user message.
    const injected = first.user.info.system ?? '';
    expect(injected, 'the fact sentence must be in the engine prompt for this turn').toContain(`rehearsal checklist is ${room}`);
    expect(injected).toContain(subject);
    expect(injected, 'the title line is not the injected evidence').not.toContain(`${subject} rehearsal checklist room and layout.`);
    // Model receipt: only the injected context carries this invented room.
    expect(first.text).toContain(room.split(' ')[1]);

    const receipts = () => localRows(`SELECT query_mode,decision,semantic_status,candidates_json,injected_count,injected_chars
      FROM agent_memory_turn_receipts WHERE session_id=? ORDER BY id`, session.id);
    const [current] = receipts();
    expect(current).toMatchObject({ query_mode: 'current', decision: 'injected' });
    expect(Number(current.injected_count)).toBeGreaterThanOrEqual(1);
    expect(Number(current.injected_chars)).toBeGreaterThan(0);
    const candidate = (JSON.parse(String(current.candidates_json)) as W2Json[]).find(item => item.memoryId === indexId);
    expect(candidate, 'the owned fact must be an admitted candidate').toMatchObject({ memoryId: indexId, admitted: true });
    // Degradation is honest: a known status, identical in the body-free API provenance.
    expect(semanticStates).toContain(current.semantic_status);
    const provenance = await api.json<W2Json>(`/agent-sessions/${encodeURIComponent(session.id)}/memory-provenance`);
    expect(provenance).toMatchObject({ recorded: true, semanticStatus: current.semantic_status });
    expect(provenance.memoryIds).toContain(indexId);
    expect(provenance.notePaths).toContain(note.sourceId);
    expect(JSON.stringify(provenance.items), 'provenance stays body-free').not.toContain(room);

    // The session inspector shows the same provenance the API recorded.
    const details = page.getByTestId('session-details');
    if (await details.getAttribute('aria-expanded') !== 'true') await details.click();
    await page.getByTestId('inspector-context').click();
    const panel = page.locator('section.memory-provenance').filter({ has: page.getByRole('heading', { name: 'Memory provenance', exact: true }) });
    await panel.getByRole('button', { name: 'Refresh provenance' }).click();
    await expect(panel.getByText(`Memory · ${indexId}`, { exact: true })).toBeVisible();

    // A bare acknowledgement must abstain on the very next turn.
    const followUp = 'Thanks.';
    await page.getByTestId('composer-input').fill(followUp);
    await page.getByTestId('composer-send').click();
    const second = await w2WaitTurn(session.sdkSessionId, cwd.path, followUp, Math.min(Date.now() + 60_000, hardStop));
    expect(second.tools).toEqual([]);
    expect(second.user.info.system ?? '', 'the private fact must not ride along on an abstained turn').not.toContain(room);
    const latest = receipts();
    expect(latest).toHaveLength(2);
    expect(latest[1]).toMatchObject({ query_mode: 'abstain', injected_count: 0 });
    expect(['abstained', 'none_relevant']).toContain(latest[1].decision);
    expect((JSON.parse(String(latest[1].candidates_json)) as W2Json[]).some(item => item.memoryId === indexId && item.admitted)).toBe(false);
    expect(await api.json<W2Json>(`/agent-sessions/${encodeURIComponent(session.id)}/memory-provenance`))
      .toMatchObject({ recorded: true, memoryIds: [] });
    await panel.getByRole('button', { name: 'Refresh provenance' }).click();
    await expect(panel.getByText('No memories used in the latest turn.', { exact: true })).toBeVisible();

    await testInfo.attach('w2-memory-injection-observation.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify({
      sessionId: session.id, memoryId: indexId, semanticStatus: current.semantic_status, firstDecision: current.decision,
      followUpDecision: latest[1].decision, modelTurns: 2,
    }, null, 2)) });
  } finally {
    // Sessions first (they reference the profile), then the profile, the note and the cwd.
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
    await profiles.cleanup(errors);
    try { await note.cleanup(); } catch (error) { errors.push(`memory: ${String(error)}`); }
    if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
    expect(errors, 'exact nonce-owned memory injection cleanup must complete').toEqual([]);
  }
});
