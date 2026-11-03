// CROSS-01: private transcript text never reaches a log or the test evidence.
// A real Rhythm turn (real composer, API, engine and renderer; only the model wire is the in-worker loopback
// ScriptedSessionTransport) carries a unique user and reply sentinel into durable storage; the fixture's private Hermes
// history is opened in the embedded Hermes child; Bot Crossing reads both stores. Then every log the packaged app and
// its children write (app stdout/stderr = the audit's `runtime-output` evidence, the API log, the engine log, the
// Hermes home's logs, any other log dir in the fixture) and this test's evidence directory are scanned for the text.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdtemp, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { PACKAGED_LOG_PATH } from './packaged-app';
import { test as packagedTest, expect, expectedRevision, localRows, OwnedRecords, type Row } from './feature-test';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
import { engineMessages, requireDisposableFixture } from './helpers/w2-sessions-fixture';
import { companionFixture, hermesDesktop, hostInventory, railRecord, waitForHermesUsable, withColonyMode } from './helpers/w2-companions-fixture';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { CROSS_PRIVACY_CAPTURE, CROSS_PRIVACY_TITLE, crossPrivacyArtifactSetup, privacySha256, registerCrossPrivacy } from './helpers/cross-01-privacy';

// Regression caught: Playwright failure captures used to persist the private transcript under test.
// Pinned internal fixture: keep timeout/context defaults, omit raw capture/API diagnostic steps.
// This file contains exactly this one case; all behavioral assertions and the automatic audit still run.
const test = packagedTest.extend({
  _setupArtifacts: [crossPrivacyArtifactSetup, { auto: 'all-hooks-included', box: true, timeout: 0 }],
} as any); // Playwright's public fixture type omits its internal all-hooks-included value.
test.use(CROSS_PRIVACY_CAPTURE);

// tools/testing/qualification_hermes_history.py: the owned Hermes session's private transcript.
const HERMES_TRANSCRIPT = ['[smoke] Private history request', '[smoke] Private history response'];

/** Every regular file below a directory named log/logs inside `root` (symlinks never followed). */
async function logFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, inLog: boolean, depth: number): Promise<void> => {
    if (depth > 32) throw new Error('CROSS-01 log inventory depth limit exceeded');
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(full, inLog || /^logs?$/i.test(entry.name), depth + 1);
      else if (entry.isFile() && inLog) found.push(full);
    }
  };
  await visit(root, false, 0);
  return found;
}

/** Every regular file below `root` (the Playwright per-test evidence directory). */
async function allFiles(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) found.push(full);
    }
  };
  await visit(root);
  return found;
}

const title = CROSS_PRIVACY_TITLE;

test(title, async ({ page }, testInfo) => {
  // Bug: a request/WS/stream-bridge log line, an engine log, an Electron main log of a Hermes or Bot Crossing read, or a
  // Hermes backend log echoes a user prompt, an assistant reply or a saved Hermes transcript, so private conversation
  // text ends up in a log file or in the runtime-output evidence attached to every packaged test.
  // Two auth-watcher engine bounces (provider key write and removal) can each take a packaged cold start.
  test.setTimeout(390_000);
  requireDisposableFixture();
  const fixture = companionFixture('CROSS-01 transcript log privacy');
  const { manifest } = readQualificationFixture(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST!, expectedRevision);
  const hermesIds = (manifest.syntheticActor as { hermesIntentSessions?: { ownedSessionId: string } }).hermesIntentSessions;
  if (!hermesIds) throw new Error('UNVERIFIED: the fixture seeded no Hermes history — requires a qualification fixture built with the bundled Hermes backend (hermesIntentSessions).');
  const hermesTitle = `[smoke] Private Hermes history ${hermesIds.ownedSessionId.replace(/^smoke-/, '').slice(0, 8)}`;

  // These exact full needles are checked here and by the independent final-artifact verifier.
  const userSentinel = `w5-private-user-${randomUUID()}`;
  const replySentinel = `w5-private-reply-${randomUUID()}`;
  const prompt = `Private pastoral note ${userSentinel}`;
  const reply = `Private answer ${replySentinel}`;
  const needles: Array<[label: string, text: string]> = [
    ['user prompt sentinel', userSentinel], ['assistant reply sentinel', replySentinel],
    ['Hermes saved request', HERMES_TRANSCRIPT[0]], ['Hermes saved response', HERMES_TRANSCRIPT[1]],
  ];

  const privacyInput = registerCrossPrivacy(testInfo, { sourceRevision: expectedRevision,
    specSha256: privacySha256(await readFile(new URL(import.meta.url))),
    fixtureIdentitySha256: privacySha256(JSON.stringify({ fixtureRoot: manifest.fixtureRoot, ownerId: manifest.ownerId })),
    needles: needles.map(([, text]) => text),
  });
  await testInfo.attach('cross-01-privacy-input.json', { body: Buffer.from(JSON.stringify(privacyInput)), contentType: 'application/json' });

  const sessions = new OwnedRecords(page, 'sessions', 'w5-cross-private');
  let transport: ScriptedSessionTransport | undefined;
  let sessionName = '';
  let primaryFailed = false;
  let primaryError: unknown;
  try {
    await sessions.open();
    transport = new ScriptedSessionTransport(sessions.api!);
    await transport.start(sessions.prefix);
    // Under the fixture root (0700), as w3-companions-hermes does, so Bot Crossing's Rhythm source lists it.
    sessions.directory = await mkdtemp(path.join(fixture.fixtureRoot, 'w5-cross-private-'));
    await chmod(sessions.directory, 0o700);
    sessionName = `${sessions.prefix} private transcript`;
    const created = await sessions.api!.fetch('/agent-sessions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profileId: transport.profileId, cwd: sessions.directory, name: sessionName, modelMode: 'fixed', permissionMode: 'default' }),
    });
    expect(created.status, 'the scripted session must start').toBe(201);
    const session = await created.json() as Row;
    sessions.remember(session);
    const pinned = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }),
    });
    expect(pinned.status, 'the scripted model must pin onto the session').toBe(200);

    // The real composer sends the private prompt; the loopback wire answers with the private reply.
    const turn = transport.turn(prompt, reply, '', { hold: false });
    await page.reload();
    await page.getByTestId(`session-${session.id}`).click();
    await expect(page.getByTestId('composer-input')).toBeEnabled();
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();
    await Promise.race([turn.started, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(
      `the private turn never reached the loopback receiver (${transport!.diagnostics()})`)), 45_000))]);
    const transcript = page.getByTestId('transcript');
    await expect(transcript.getByText(reply, { exact: true })).toHaveCount(1, { timeout: 30_000 });
    await expect(transcript.getByText(prompt, { exact: true })).toHaveCount(1);
    expect(transport.unexpected, 'only the scripted private turn may reach the wire').toEqual([]);

    // Positive control: the private text is durable in the API DB and the engine, so its absence from logs is meaningful.
    await expect.poll(async () => (await sessions.api!.json<{ messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${session.id}`))
      .messages.filter(message => [prompt, reply].includes(message.rawText.trim())).map(message => message.role),
    { timeout: 30_000, message: 'the API must persist the private prompt and reply' }).toEqual(['input', 'output']);
    const stored = localRows('SELECT role FROM agent_session_messages WHERE session_id=? AND (raw_text LIKE ? OR raw_text LIKE ?) ORDER BY id',
      session.id, `%${userSentinel}%`, `%${replySentinel}%`).map(row => row.role);
    expect(stored, 'the fixture SQLite must hold the private transcript').toEqual(['input', 'output']);
    const row = await sessions.read(session.id);
    expect(typeof row.sdkSessionId, 'the turn must bind an engine session').toBe('string');
    await expect.poll(async () => (await engineMessages(String(row.sdkSessionId), sessions.directory!)).flatMap(message => message.parts)
      .filter(part => part.type === 'text' && [prompt, reply].includes((part.text ?? '').trim())).length,
    { timeout: 30_000, message: 'the engine must store the private prompt and reply' }).toBe(2);

    // The embedded Hermes child opens the fixture's private history (its transcript reaches that renderer).
    const desktop = await hermesDesktop(page);
    await waitForHermesUsable(desktop);
    const all = desktop.getByRole('button', { name: 'All projects', exact: true });
    if (await all.isVisible()) await all.click();
    const search = desktop.getByRole('textbox', { name: 'Search sessions', exact: true });
    await search.fill(hermesTitle);
    await desktop.getByText(hermesTitle, { exact: true }).first().click();
    await expect(desktop.locator('[data-role="user"]').filter({ hasText: HERMES_TRANSCRIPT[0] }), 'the Hermes child must render the saved private request').toHaveCount(1, { timeout: 30_000 });
    await expect(desktop.locator('[data-role="assistant"]').filter({ hasText: HERMES_TRANSCRIPT[1] }), 'the Hermes child must render the saved private response').toHaveCount(1);
    await search.fill('');

    // Bot Crossing's host reads both stores (Rhythm DB and the Hermes home) through main.
    await withColonyMode(page, 'list', async () => {
      await railRecord(page, sessionName);
      await railRecord(page, hermesTitle);
      expect((await hostInventory(page)).threads.length, 'the host inventory must read the stores').toBeGreaterThan(1);
    });
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
  } finally {
    const cleanupErrors: unknown[] = [];
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { cleanupErrors.push(error); }
    try { await sessions.cleanup(); } catch (error) { cleanupErrors.push(error); }
    if (transport) {
      try { await transport.cleanup(); } catch (error) { cleanupErrors.push(error); }
    }
    if (cleanupErrors.length) throw new AggregateError([...(primaryFailed ? [primaryError] : []), ...cleanupErrors], 'owned transcript-privacy cleanup failed');
  }
  if (primaryFailed) throw primaryError;

  // Scanned after cleanup so delete paths are covered too. Findings name the file and the needle label, never the text.
  const appLog = PACKAGED_LOG_PATH;
  const fixtureLogs = await logFiles(fixture.fixtureRoot);
  // Bug (harness): a scan that silently reads nothing proves nothing; the API log is written by every packaged launch.
  expect(fixtureLogs, 'the fixture API log must be among the scanned logs').toContain(path.join(fixture.fixtureRoot, 'logs', 'api_server.log'));
  const evidence = await allFiles(testInfo.outputDir);
  const attached = testInfo.attachments.flatMap(attachment => attachment.path ? [attachment.path] : []);
  const inlineAttachments = testInfo.attachments.filter(attachment => attachment.body).map(attachment => [`attachment:${attachment.name}`, attachment.body!.toString('utf8')] as const);
  const files = [...new Set([appLog, ...fixtureLogs, ...evidence, ...attached])];
  let scannedBytes = 0;
  const leaks: string[] = [];
  const inspect = (source: string, text: string) => {
    scannedBytes += text.length;
    for (const [label, needle] of needles) if (text.includes(needle)) leaks.push(`${source}: ${label}`);
  };
  for (const file of files) {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!info?.isFile()) continue;
    inspect(file, (await readFile(file)).toString('utf8'));
  }
  for (const [source, text] of inlineAttachments) inspect(source, text);
  expect(scannedBytes, 'the app log alone must have been scanned').toBeGreaterThan(0);
  // Bug: any log or evidence file holds private transcript text.
  expect(leaks, 'private transcript text found in a log or in test evidence').toEqual([]);
});
