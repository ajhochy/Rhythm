import { API_PORT, ENGINE_PORT } from './packaged-app';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, API, ENGINE, OwnedRecords, responseFor, assertResponse, reloadJsonFor, localRows, waitForApiEngineReadiness, expectedRevision, expectOwnedEngineRestart, type Row } from './feature-test';
import { listeningPid } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';
import { ScriptedProviderTransport } from './helpers/w2-providers-transport';
import { openFixtureDb, openSessionInspector } from './helpers/w2-sessions-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const reasoningTitle = '[AI GAP:reasoning-transcript] [AI GAP:usage-budget-and-context-gauge] a scripted provider streams reasoning that renders its headline and markdown live, whitespace reasoning gets no row, and completed usage fills the priced footer and the context gauge across reload @tier:no-model';
const credentialTitle = '[AI GAP:provider-runtime-compat] a rejected provider key fails the turn visibly; the corrected key written to auth.json after launch is adopted without an app restart; every write stays inside the disposable fixture @tier:no-model';
const curationTitle = '[AI GAP:router-curation] [AI GAP:agent-settings-provider-model-curation] [AI GAP:agent-settings-models-runtime-accounts] a catalog failure recovers through Retry, hiding a connected model via all/none persists and marks the session picker stale without restart, and re-showing it restores the picker @tier:no-model';
const entitlementTitle = '[AI GAP:router-curation] [AI GAP:agent-settings-models-runtime-accounts] account entitlement boundaries and real provider login/re-auth in the curation flow @tier:paid-model';

type EngineMessage = { info: { id: string; role: string; cost?: number; tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } }; parts: Array<{ type: string; text?: string }> };

function disposable() {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'scripted provider cases must not opt into a real model').not.toBe('1');
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'the scripted provider may only be registered for the disposable synthetic actor').toBeDefined();
  return manifest;
}

async function engineMessages(row: Row, directory: string): Promise<EngineMessage[]> {
  const response = await fetch(`${ENGINE}/session/${row.sdkSessionId}/message?directory=${encodeURIComponent(directory)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
  expect(response.status).toBe(200);
  return await response.json() as EngineMessage[];
}

const reached = (turn: { started: Promise<void> }, label: string, transport: ScriptedProviderTransport) => Promise.race([turn.started,
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${label} never reached the loopback provider (${transport.diagnostics()})`)), 45_000))]);

async function send(page: Page, prompt: string) {
  await expect(page.getByTestId('composer-input')).toBeEnabled({ timeout: 30_000 });
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
}

/** A listener pid that holds still: the provider save's own auth.json write may bounce the engine late. */
async function stablePid(port: number) {
  let last = '';
  let since = Date.now();
  await expect.poll(() => {
    const now = listeningPid(port);
    if (now !== last) { last = now; since = Date.now(); }
    return now !== '' && Date.now() - since >= 4_000;
  }, { timeout: 90_000, intervals: [500], message: `port ${port} listener must settle` }).toBe(true);
  return last;
}

if (!manifestPath) {
  for (const title of [reasoningTitle, credentialTitle, curationTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: the loopback scripted provider requires an explicit disposable qualification fixture manifest'); });
} else {
  test(reasoningTitle, async ({ page }) => {
    // Bug caught: streamed reasoning shown as raw markdown or a generic label, a whitespace-only reasoning
    // part rendered as an empty row, an all-zero in-flight usage footer, an unrounded or missing priced
    // cost, or a context gauge that ignores the real token counts and the model's context limit.
    test.setTimeout(420_000);
    disposable();
    const sessions = new OwnedRecords(page, 'sessions', 'w2-providers-reasoning');
    let transport: ScriptedProviderTransport | undefined;
    const errors: unknown[] = [];
    try {
      await sessions.open();
      transport = new ScriptedProviderTransport(sessions.api!);
      await transport.start(sessions.prefix, { model: { cost: { input: 1.7, output: 13 }, limit: { context: 64_000, output: 8_000 } } });
      sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-providers-reasoning-');
      const row = await transport.session(`${sessions.prefix} reasoning`, sessions.directory) as Row;
      sessions.remember(row);
      await page.reload();
      await page.getByTestId(`session-${row.id}`).click();
      const transcript = page.getByTestId('transcript');
      const nonce = transport.nonce;

      const headline = `Checking ledger ${nonce}`;
      const reasoning = `**${headline}**\n\nReviewing *each* row before answering.`;
      const prompt1 = `${sessions.prefix} REASON-1`;
      const turn1 = transport.turn(prompt1, { reasoning, rest: `R1 ${nonce} done`, usage: { prompt_tokens: 1234, completion_tokens: 56 } });
      await send(page, prompt1);
      await reached(turn1, 'turn one', transport);
      const block = transcript.locator('.reasoning-block').filter({ hasText: headline });
      await expect(block, 'live reasoning must render while the turn is held').toBeVisible({ timeout: 30_000 });
      await expect(block).toHaveAttribute('data-streaming', 'true');
      await expect(block.locator('summary')).toContainText(headline);
      await expect(block.locator('summary')).toContainText('Thinking…');
      await expect(block.locator('summary')).not.toContainText('**');
      await expect(block.locator('.reasoning-content em')).toHaveText('each');
      // `has` is queried inside each article, so it must not be rooted at the transcript (that matched nothing
      // and made the zero-footer check below pass vacuously).
      const ownsBlock = page.locator('.reasoning-block').filter({ hasText: headline });
      const article1 = transcript.locator('article').filter({ has: ownsBlock });
      await expect(article1, 'the reasoning row belongs to exactly one reply article').toHaveCount(1);
      await expect(article1.locator('.cost-line'), 'in-flight usage is all zero and must be hidden').toHaveCount(0);
      turn1.release();
      await expect(transcript.getByText(`R1 ${nonce} done`, { exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(block).not.toHaveAttribute('data-streaming', 'true');
      await expect.poll(async () => (await engineMessages(row, sessions.directory!)).find(message => message.info.role === 'assistant'
        && message.parts.some(part => part.type === 'text' && part.text === `R1 ${nonce} done`))?.info.tokens?.input,
      { timeout: 30_000, message: 'the engine must persist the completed usage' }).toBe(1234);
      const assistant1 = (await engineMessages(row, sessions.directory!)).find(message => message.parts.some(part => part.text === `R1 ${nonce} done`))!;
      expect(assistant1.parts.find(part => part.type === 'reasoning')?.text).toBe(reasoning);
      expect(assistant1.info.tokens).toMatchObject({ input: 1234, output: 56, reasoning: 0, cache: { read: 0, write: 0 } });
      // 1234 × $1.7/M + 56 × $13/M = $0.0028258: shown rounded to significant digits, never raw.
      expect(assistant1.info.cost).toBeCloseTo(0.0028258, 9);
      const footer1 = 'Cost $0.00283 · Input 1234 · Output 56 · Cache read 0 · Cache write 0';
      await expect(article1.locator('.cost-line')).toHaveText(footer1, { timeout: 30_000 });

      await openSessionInspector(page, row.id, 'context');
      // 1234 of the scripted model's 64,000-token limit, not the 200k fallback.
      await expect(page.getByTestId('context-usage-value')).toHaveText('1.2k / 64k', { timeout: 30_000 });
      await expect(page.getByTestId('context-usage-percent')).toHaveText('2%');

      // Whitespace-only reasoning is a real engine part but must never become a row, even mid-stream.
      const prompt2 = `${sessions.prefix} REASON-2`;
      const turn2 = transport.turn(prompt2, { reasoning: '  \n\t  ', first: `W2 ${nonce} alpha`, rest: ' omega', usage: { prompt_tokens: 2345, completion_tokens: 7 } });
      await send(page, prompt2);
      await reached(turn2, 'turn two', transport);
      await expect(transcript).toContainText(`W2 ${nonce} alpha`, { timeout: 30_000 });
      await expect(transcript.locator('article').filter({ hasText: `W2 ${nonce} alpha` }).locator('.reasoning-block')).toHaveCount(0);
      turn2.release();
      const article2 = transcript.locator('article').filter({ hasText: `W2 ${nonce} alpha omega` });
      await expect(article2).toHaveCount(1, { timeout: 30_000 });
      await expect(article2.locator('.reasoning-block')).toHaveCount(0);
      await expect.poll(async () => (await engineMessages(row, sessions.directory!)).find(message => message.parts.some(part => part.text === `W2 ${nonce} alpha omega`))?.info.tokens?.input,
        { timeout: 30_000 }).toBe(2345);
      const assistant2 = (await engineMessages(row, sessions.directory!)).find(message => message.parts.some(part => part.text === `W2 ${nonce} alpha omega`))!;
      expect(assistant2.parts.some(part => part.type === 'reasoning' && part.text === '  \n\t  '), 'the engine kept the whitespace reasoning part the UI hid').toBe(true);
      const footer2 = 'Cost $0.00408 · Input 2345 · Output 7 · Cache read 0 · Cache write 0';
      await expect(article2.locator('.cost-line')).toHaveText(footer2);
      await expect(page.getByTestId('context-usage-value'), 'the gauge follows the latest real usage').toHaveText('2.3k / 64k', { timeout: 30_000 });
      await expect(page.getByTestId('context-usage-percent')).toHaveText('4%');

      // The persisted transcript renders the same reasoning, rows and footers after a reload.
      await page.reload();
      await openSessionInspector(page, row.id, 'context');
      await expect(block).toBeVisible({ timeout: 30_000 });
      await expect(block).not.toHaveAttribute('data-streaming', 'true');
      await expect(block.locator('summary')).toContainText(headline);
      await expect(article1.locator('.cost-line')).toHaveText(footer1);
      await expect(transcript.locator('article').filter({ hasText: `W2 ${nonce} alpha omega` }).locator('.reasoning-block')).toHaveCount(0);
      await expect(transcript.locator('article').filter({ hasText: `W2 ${nonce} alpha omega` }).locator('.cost-line')).toHaveText(footer2);
      await expect(page.getByTestId('context-usage-value')).toHaveText('2.3k / 64k');
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
      expect(transport.turnLog.filter(text => text.includes(sessions.prefix))).toHaveLength(2);
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) try { await transport.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'reasoning/usage qualification failed');
  });

  test(credentialTitle, async ({ page, packaged }) => {
    // Bug caught: a rejected key retried forever or hidden behind a spinner, a key written after launch that
    // the running engine never adopts (or adopts only after an app restart), or a qualification run whose
    // API/engine config, credentials or databases resolve to the operator's real profile.
    test.setTimeout(480_000);
    const manifest = disposable();
    const root = manifest.fixtureRoot;
    const sessions = new OwnedRecords(page, 'sessions', 'w2-providers-credential');
    let transport: ScriptedProviderTransport | undefined;
    const errors: unknown[] = [];
    try {
      // Isolation: every path the packaged API and engine were launched with is inside this fixture.
      const apiPid = listeningPid(API_PORT).split('\n')[0];
      const enginePidAtStart = listeningPid(ENGINE_PORT).split('\n')[0];
      expect(apiPid && enginePidAtStart, 'the packaged API and engine must be listening').toBeTruthy();
      const environment = (pid: string) => execFileSync('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', pid], { encoding: 'utf8', timeout: 10_000 });
      const valueOf = (env: string, key: string) => env.match(new RegExp(`(?:^|\\s)${key}=(\\S+)`))?.[1];
      const apiEnv = environment(apiPid);
      for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME', 'OPENCODE_CONFIG_DIR',
        'RHYTHM_OPENCODE_CONFIG_PATH', 'RHYTHM_ACCOUNTS_FILE', 'RHYTHM_OPENAI_ACCOUNTS_FILE', 'RHYTHM_DECISION_ROUTER_FILE', 'DB_PATH']) {
        const value = valueOf(apiEnv, key);
        expect(value, `UNVERIFIED unless ps exposes the API environment: ${key}`).toBeDefined();
        expect(value!.startsWith(`${root}/`), `API ${key} escaped the qualification fixture`).toBe(true);
      }
      expect(valueOf(apiEnv, 'DB_PATH')).toBe(manifest.dbPath);
      const engineEnv = environment(enginePidAtStart);
      for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'OPENCODE_CONFIG_DIR']) {
        const value = valueOf(engineEnv, key);
        expect(value, `UNVERIFIED unless ps exposes the engine environment: ${key}`).toBeDefined();
        expect(value!.startsWith(`${root}/`), `engine ${key} escaped the qualification fixture`).toBe(true);
      }
      const enginePaths = await (await fetch(`${ENGINE}/path`, { signal: AbortSignal.timeout(10_000) })).json() as Record<string, string>;
      for (const key of ['home', 'state', 'config']) expect(enginePaths[key]?.startsWith(`${root}/`), `engine ${key} path escaped the fixture`).toBe(true);
      const operator = [path.join(homedir(), 'Library/Application Support/Rhythm'), path.join(homedir(), 'Library/Application Support/Rhythm Electron'),
        path.join(homedir(), '.local/share/opencode'), path.join(homedir(), '.config/opencode')];
      for (const pid of [apiPid, enginePidAtStart]) {
        const open = execFileSync('/usr/sbin/lsof', ['-p', pid, '-Fn'], { encoding: 'utf8', timeout: 20_000 }).split('\n')
          .filter(line => line.startsWith('n/')).map(line => line.slice(1));
        expect(open.filter(file => operator.some(prefix => file === prefix || file.startsWith(`${prefix}/`))), `pid ${pid} holds operator profile files`).toEqual([]);
      }
      expect(execFileSync('/usr/sbin/lsof', ['-p', apiPid, '-Fn'], { encoding: 'utf8', timeout: 20_000 }).split('\n'), 'the API serves the fixture database')
        .toContain(`n${manifest.dbPath}`);

      await sessions.open();
      transport = new ScriptedProviderTransport(sessions.api!);
      const badKey = `smoke-provider-bad-${randomUUID()}`;
      await transport.start(sessions.prefix, { registeredKey: badKey });
      const configs = [path.join(root, 'opencode-config', 'opencode.json'), path.join(root, 'xdg-config', 'opencode', 'opencode.json'),
        path.join(root, 'xdg-config', 'opencode', 'opencode.jsonc'), path.join(root, 'xdg-config', 'opencode', 'config.json')];
      expect(configs.filter(file => existsSync(file) && readFileSync(file, 'utf8').includes(transport!.providerId)),
        'the provider save must land in the fixture engine config').not.toEqual([]);
      const authPath = path.join(root, 'xdg-data', 'opencode', 'auth.json');
      const authBefore = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, Record<string, unknown>>;
      expect(authBefore[transport.providerId], 'the provider key must be stored in the fixture engine auth file').toMatchObject({ type: 'api', key: badKey });

      sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-providers-credential-');
      const row = await transport.session(`${sessions.prefix} credential`, sessions.directory) as Row;
      sessions.remember(row);
      await page.reload();
      await page.getByTestId(`session-${row.id}`).click();
      const transcript = page.getByTestId('transcript');
      const rejectedText = `smoke credential rejected ${transport.nonce}`;

      const prompt1 = `${sessions.prefix} CRED-1`;
      await send(page, prompt1);
      await expect(page.getByRole('alert').filter({ hasText: rejectedText }), 'a rejected key must surface as a visible turn error').toBeVisible({ timeout: 90_000 });
      expect(transport.rejected.length, transport.diagnostics()).toBeGreaterThan(0);
      expect(new Set(transport.rejected)).toEqual(new Set([badKey]));
      expect(transport.accepted).toBe(0);
      const failed = await sessions.api!.json<{ session: Row; messages: Array<{ role: string; rawText: string }> }>(`/agent-sessions/${row.id}`);
      expect(failed.session).toMatchObject({ status: 'error', statusMessage: expect.stringContaining(rejectedText) });
      expect(failed.messages.filter(message => message.role === 'system' && message.rawText.includes(rejectedText))).toHaveLength(1);
      const rejectedCount = transport.rejected.length;
      await page.waitForTimeout(6_000);
      expect(transport.rejected.length, 'a 401 must not be retried').toBe(rejectedCount);

      // The corrected key appears in the engine auth file after launch, written in place like a login would.
      const engineBefore = await stablePid(ENGINE_PORT);
      expectOwnedEngineRestart(); // the auth.json rewrite below deliberately bounces the engine
      const appPid = packaged.child.pid;
      const current = JSON.parse(readFileSync(authPath, 'utf8')) as Record<string, Record<string, unknown>>;
      expect(current[transport.providerId]).toMatchObject({ type: 'api', key: badKey });
      current[transport.providerId] = { ...current[transport.providerId], key: transport.goodKey };
      writeFileSync(authPath, JSON.stringify(current, null, 2));
      await expect.poll(() => { const now = listeningPid(ENGINE_PORT); return now !== '' && now !== engineBefore; },
        { timeout: 60_000, intervals: [500], message: 'the credential watcher must bounce the engine onto the new key' }).toBe(true);
      await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
      expect(packaged.child.pid, 'adoption must not need an app restart').toBe(appPid);
      expect(packaged.child.exitCode).toBeNull();
      expect(listeningPid(API_PORT).split('\n')[0], 'adoption must not need an API restart').toBe(apiPid);

      const prompt2 = `${sessions.prefix} CRED-2`;
      const turn2 = transport.turn(prompt2, { first: `C2 ${transport.nonce} accepted` }, { hold: false });
      await send(page, prompt2);
      await reached(turn2, 'turn two', transport);
      await expect(transcript.getByText(`C2 ${transport.nonce} accepted`, { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect.poll(async () => (await sessions.api!.json<{ session: Row }>(`/agent-sessions/${row.id}`)).session.status,
        { timeout: 30_000 }).not.toBe('error');
      expect(transport.accepted).toBeGreaterThan(0);
      expect(transport.rejected.length, 'no request may still carry the stale key').toBe(rejectedCount);
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } catch (error) { errors.push(error); } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) try { await transport.cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'credential qualification failed');
  });

  test(curationTitle, async ({ page }) => {
    // Bug caught: a catalog failure with no visible recovery, an all/none or per-model toggle that does not
    // persist, a hidden model still offered by the session picker (or the picker needing a restart or
    // profile switch to notice), or re-showing that never returns the model to the picker.
    test.setTimeout(420_000);
    const manifest = disposable();
    const sessions = new OwnedRecords(page, 'sessions', 'w2-providers-curation');
    let transport: ScriptedProviderTransport | undefined;
    const catalogFull = (url: URL) => url.origin === API && url.pathname === '/agents/models/catalog/full';
    let routed = false;
    const errors: unknown[] = [];
    try {
      await sessions.open();
      transport = new ScriptedProviderTransport(sessions.api!);
      await transport.start(sessions.prefix);
      const { providerId, modelId } = transport;
      const key = `${providerId}/${modelId}`;
      sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-providers-curation-');
      const row = await transport.session(`${sessions.prefix} curation`, sessions.directory) as Row;
      sessions.remember(row);
      const enginePid = await stablePid(ENGINE_PORT);
      const option = page.getByTestId('composer-model').locator(`option[value="${key}"]`);
      const picker = async (check: () => Promise<void>) => {
        await page.goto('rhythm://app/index.html#/agents');
        await page.getByTestId(`session-${row.id}`).click();
        await page.getByTestId('session-actions').click();
        await expect(page.getByTestId('chat-configuration-dialog')).toBeVisible();
        await check();
        await page.getByTestId('chat-configuration-dialog-close').click();
      };
      const served = async () => (await sessions.api!.json<Array<{ provider: string; modelId: string }>>('/agents/models/catalog'))
        .some(entry => entry.provider === providerId && entry.modelId === modelId);
      const stored = () => localRows('SELECT visible FROM agent_model_visibility WHERE provider=? AND model_id=?', providerId, modelId);

      await page.reload();
      await picker(async () => {
        await expect(option).toHaveCount(1);
        await expect(option).toContainText(`· ${providerId}`);
        await expect(option).not.toContainText('(unavailable)');
      });

      // A failing catalog is reported in the panel and recovers through its Retry control.
      await page.route(catalogFull, route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"smoke catalog outage"}' }));
      routed = true;
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=models');
      await page.reload();
      const panel = page.getByTestId('model-curation-panel');
      const outage = panel.getByRole('alert');
      await expect(outage).toBeVisible({ timeout: 30_000 });
      await page.unroute(catalogFull);
      routed = false;
      const recovered = page.waitForResponse(response => catalogFull(new URL(response.url())), { timeout: 30_000 });
      await outage.getByRole('button', { name: 'Retry' }).click();
      expect((await recovered).status()).toBe(200);
      await expect(outage).toHaveCount(0);
      const sw = panel.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch');
      await expect(sw).toHaveJSProperty('checked', true);
      await expect(sw).toBeEnabled();

      // Hide through the provider all/none control; the write persists and the picker notices without a restart.
      const all = panel.getByTestId(`model-curation-all-${providerId}`);
      await expect(all).toBeChecked();
      const hiding = responseFor(page, 'PATCH', '/agent-models/visibility');
      await all.click();
      const hidden = await hiding;
      await assertResponse(hidden, 'PATCH', '/agent-models/visibility', 200);
      expect(hidden.request().postDataJSON()).toEqual({ updates: [{ provider: providerId, modelId, visible: false }] });
      await expect(sw).toHaveJSProperty('checked', false);
      expect(stored()).toEqual([{ visible: 0 }]);
      expect(await served(), 'a hidden model must leave the picker catalog').toBe(false);
      const { body: reloaded } = await reloadJsonFor<Array<{ provider: string; modelId: string; visible: boolean }>>(page, '/agents/models/catalog/full');
      expect(reloaded.find(entry => entry.provider === providerId && entry.modelId === modelId)).toMatchObject({ visible: false });
      await expect(panel.getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch')).toHaveJSProperty('checked', false);
      await picker(async () => {
        await expect(page.getByTestId('composer-model')).toHaveValue(key);
        await expect(option, 'the session keeps its model but the picker marks it stale').toContainText('(unavailable)');
      });

      // Re-show through the per-model switch; the picker offers it again in the same app run.
      await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=models');
      const showSwitch = page.getByTestId('model-curation-panel').getByTestId(`model-curation-model-${providerId}-${modelId}`).getByRole('switch');
      await expect(showSwitch).toHaveJSProperty('checked', false);
      const showing = responseFor(page, 'PATCH', '/agent-models/visibility');
      await showSwitch.click();
      const shown = await showing;
      await assertResponse(shown, 'PATCH', '/agent-models/visibility', 200);
      expect(shown.request().postDataJSON()).toEqual({ updates: [{ provider: providerId, modelId, visible: true }] });
      await expect(showSwitch).toHaveJSProperty('checked', true);
      expect(stored()).toEqual([{ visible: 1 }]);
      expect(await served()).toBe(true);
      await picker(async () => {
        await expect(option).toContainText(`· ${providerId}`);
        await expect(option).not.toContainText('(unavailable)');
        await expect(option).toBeEnabled();
      });
      expect(listeningPid(ENGINE_PORT), 'curation must apply without an engine restart').toBe(enginePid);
    } catch (error) { errors.push(error); } finally {
      if (routed) try { await page.unroute(catalogFull); } catch (error) { errors.push(error); }
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
      try { await sessions.cleanup(); } catch (error) { errors.push(error); }
      if (transport) {
        try {
          expect(transport.providerId).toMatch(/^smoke-transport-[a-f0-9]{8}$/);
          const db = openFixtureDb(manifest.dbPath);
          try { db.prepare('DELETE FROM agent_model_visibility WHERE provider=? AND model_id=?').run(transport.providerId, transport.modelId); } finally { db.close(); }
          expect(localRows('SELECT provider FROM agent_model_visibility WHERE provider=?', transport.providerId)).toEqual([]);
        } catch (error) { errors.push(error); }
        try { await transport.cleanup(); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'curation qualification failed');
  });
}

unverified(entitlementTitle, () => {
  throw new Error('UNVERIFIED: per-account model entitlement comes only from the real ChatGPT usage endpoint (entitledModels) and provider login/re-auth needs a human OAuth sign-in; neither exists for the synthetic actor. No separate global default-model preference control exists in the packaged UI; the global default account switch is covered in packaged-w2-providers-accounts');
});
