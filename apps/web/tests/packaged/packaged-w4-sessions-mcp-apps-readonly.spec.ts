import { API_PORT, ENGINE_PORT } from './packaged-app';
// MCP Apps `readonly` mode on the real packaged app, relaunched with RHYTHM_MCP_APPS_MODE=readonly in its process
// environment (packaged-app.ts spreads the worker env into the app; agent-server.mjs passes it to the API and the API
// to the engine), against a hostile loopback MCP App server (helpers/w4-sessions-mcp-apps-hostile.ts) whose every
// escape attempt targets its own observable /probe/* routes. Only the model wire is scripted (no model call).
// The desktop renders readonly views in the Inspector's Session resources panel (Inspector.tsx LiveResources →
// readOnlyResourceDocument → <iframe sandbox="">); that is the packaged surface this matrix attacks.
import { execFileSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { test as unverified } from '@playwright/test';
import type { Page } from '@playwright/test';
import { API, OwnedRecords, expect, expectOwnedApiErrorLine, expectOwnedEngineRestart, responseFor, localRows, test,
  waitForApiEngineReadiness, type Row } from './feature-test';
import { listeningPid, waitForSignedIn } from './packaged-app';
import { w2AssertOwner, w2EngineJson, w2EnsureRhythmMcp, w2Fixture, type W2Json } from './helpers/w2-memory-shared';
import { engineMessages } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, within } from './helpers/w2-questions-transport';
import { HostileMcpAppServer } from './helpers/w4-sessions-mcp-apps-hostile';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:mcp-apps-ga-security] packaged readonly mode: a negotiated hostile MCP App view renders only as an inert '
  + 'sandboxed preview (no script, private-network fetch, storage, cookie, message flood or navigation escapes), oversize and '
  + 'crashed-server views fail closed, and capability, replayed/forged broker, context-update and mismatched-call requests are all refused @tier:no-model';

type Origin = { sessionID: string; callID: string; serverName: string; cwd: string; resourceUri: string; advertisedAt: string; expiresAt: string };
type ToolPart = { type: string; callID?: string; state?: { status?: string; mcpAppResource?: Origin } };

/** The exact mode assignment each runtime process inherited (docs/ai/mcp-apps.md evidence rule); prints nothing else. */
function inheritedMode(port: number): string | null {
  const pid = listeningPid(port).split('\n')[0];
  if (!pid) return null;
  const line = execFileSync('/bin/ps', ['-wwE', '-o', 'command=', '-p', pid], { encoding: 'utf8', timeout: 5_000 });
  return line.split(/\s+/).find(token => token.startsWith('RHYTHM_MCP_APPS_MODE=')) ?? null;
}

async function relaunch(packaged: { restart(): Promise<Page> }) {
  const live = await packaged.restart();
  await waitForSignedIn(live);
  await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
  return live;
}

async function sendStep(page: Page, transport: ToolScriptedTransport, prompt: string, step: { answered: Promise<string> }, reply: string) {
  await page.getByTestId('composer-input').fill(prompt);
  await page.getByTestId('composer-send').click();
  const result = await within(step.answered, transport, `tool result for ${prompt}`, 60_000);
  await expect(page.getByTestId('transcript').getByText(reply, { exact: true })).toHaveCount(1, { timeout: 30_000 });
  return result;
}

if (!manifestPath || !process.env.RHYTHM_PACKAGED_APP) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and RHYTHM_PACKAGED_APP required'); });
} else {
  test(title, async ({ packaged }) => {
    test.setTimeout(900_000);
    // Regression caught: readonly mode executing app script or loading any app-chosen URL in the desktop (sanitizer or
    // sandbox/CSP regression); the view escaping to parent storage, cookies, postMessage or top navigation; an oversize
    // (>1 MiB) view rendering; a dead producing server's view still rendering; readonly issuing an interactive
    // capability or brokering an app tools/call; the broker accepting a forged/replayed capability, a flood, or an
    // app-originated context-update method; a call without persisted provenance (or a tampered query) yielding a view;
    // and readonly silently behaving as off (no negotiation/provenance) so none of the above is exercised.
    expect(process.env.RHYTHM_MCP_APPS_MODE, 'the window must not already carry an MCP Apps mode').toBeUndefined();
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const stub = new HostileMcpAppServer();
    const name = `w4app${stub.nonce}`;
    let sessions: OwnedRecords | undefined;
    let transport: ToolScriptedTransport | undefined;
    let added = false;
    let overridden = false;
    const errors: string[] = [];
    expectOwnedEngineRestart(); // relaunches and the scripted provider registration restart the owned engine
    try {
      process.env.RHYTHM_MCP_APPS_MODE = 'readonly';
      overridden = true;
      const live = await relaunch(packaged);
      for (const port of [API_PORT, ENGINE_PORT]) expect(inheritedMode(port), `runtime on :${port} must inherit the exact mode`).toBe('RHYTHM_MCP_APPS_MODE=readonly');
      await w2EnsureRhythmMcp(live, token);

      await stub.start();
      sessions = new OwnedRecords(live, 'sessions', 'w4-mcp-apps-readonly');
      await sessions.open();
      const add = await api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name, url: stub.url }) });
      added = add.status === 200;
      expect(add.status).toBe(200);
      await expect.poll(async () => (await w2EngineJson<Record<string, { status?: string }>>('/mcp'))[name]?.status,
        { timeout: 30_000, message: stub.diagnostics() }).toBe('connected');
      // Positive control: readonly negotiates the UI extension (off never does), so the matrix below is live.
      expect(stub.initializeCapabilities.some(item => JSON.stringify(item ?? {}).includes('io.modelcontextprotocol/ui')),
        'readonly must advertise the UI extension').toBe(true);

      transport = new ToolScriptedTransport(sessions.api!);
      await transport.start(sessions.prefix);
      await transport.permit({ '*': 'deny', mcp_dispatch: 'allow', [`${name}_*`]: 'allow' });
      const cwd = await mkdtemp('/private/tmp/rhythm-w4-mcp-apps-');
      sessions.directory = cwd;
      const created = await sessions.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: transport.profileId, cwd, name: `${sessions.prefix} app`, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }) });
      expect(created.status).toBe(201);
      const session = await created.json() as Row;
      sessions.remember(session);
      expect((await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) })).status).toBe(200);

      await live.reload();
      await live.getByTestId(`session-${session.id}`).click();
      await expect(live.getByTestId('composer-input')).toBeEnabled();
      const appReply = `APP-DONE ${transport.nonce}`;
      const appStep = transport.script(`${sessions.prefix} OPEN APP`, {
        tool: { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name: `${name}_w4_app`, arguments: {} } }, reply: appReply });
      expect(await sendStep(live, transport, appStep.prompt, appStep, appReply), 'the text fallback is kept beside the view').toContain(`W4-APP-FALLBACK ${stub.nonce}`);
      const plainReply = `PLAIN-DONE ${transport.nonce}`;
      const plainStep = transport.script(`${sessions.prefix} PLAIN`, {
        tool: { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name: `${name}_w4_plain`, arguments: {} } }, reply: plainReply });
      expect(await sendStep(live, transport, plainStep.prompt, plainStep, plainReply)).toContain(`W4-PLAIN ${stub.nonce}`);
      expect(stub.toolCalls, 'only the two model-originated calls reached the server').toEqual(['w4_app', 'w4_plain']);

      // The engine persisted exact, short-lived provenance on the app call only.
      const sdk = String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0]?.s ?? '');
      expect(sdk).toMatch(/^ses_/);
      const parts = (await engineMessages(sdk, cwd)).flatMap(message => message.parts as ToolPart[]).filter(item => item.type === 'tool');
      const origin = parts.find(item => item.callID === appStep.callId)?.state?.mcpAppResource;
      expect(origin).toMatchObject({ sessionID: sdk, callID: appStep.callId, serverName: name, cwd, resourceUri: stub.appResourceUri });
      expect(Date.parse(origin!.expiresAt) - Date.parse(origin!.advertisedAt)).toBe(600_000);
      expect(parts.find(item => item.callID === plainStep.callId)?.state?.mcpAppResource, 'a plain call carries no provenance').toBeUndefined();

      // Open the view through the real Inspector resources panel.
      const details = live.getByTestId('session-details');
      if (await details.getAttribute('aria-expanded') !== 'true') await details.click();
      await live.getByTestId('inspector-artifacts').click();
      const panel = live.getByTestId('artifacts-panel');
      const openApp = panel.getByRole('button', { name: `Open MCP resource ${appStep.callId}`, exact: true });
      await expect.poll(async () => {
        if (await openApp.count()) return true;
        await panel.getByRole('button', { name: 'Refresh resources' }).click();
        return false;
      }, { timeout: 30_000, message: 'the readonly view must be listed from persisted provenance' }).toBe(true);
      await expect(panel.getByRole('button', { name: `Open MCP resource ${plainStep.callId}`, exact: true })).toHaveCount(0);
      await live.evaluate(() => {
        const state = window as unknown as { __w4Messages?: number };
        state.__w4Messages = 0;
        window.addEventListener('message', () => { state.__w4Messages = (state.__w4Messages ?? 0) + 1; });
      });
      const shellUrl = live.url();
      const windows = live.context().pages().length;
      const resourcePath = `/agent-sessions/${encodeURIComponent(String(session.id))}/mcp-app-resource/${appStep.callId}`;
      const readsBefore = stub.resourceReads.length;
      const served = responseFor(live, 'GET', resourcePath);
      await openApp.click();
      expect((await served).status(), 'readonly serves the bound view to its owner').toBe(200);
      expect(stub.resourceReads.length - readsBefore, 'exactly one bounded read per open').toBe(1);
      const frame = panel.locator('iframe');
      await expect(frame).toHaveCount(1);
      await expect(frame).toHaveAttribute('title', `MCP resource ${appStep.callId}`);
      await expect(frame, 'opaque origin, no scripts, no forms, no top navigation').toHaveAttribute('sandbox', '');
      await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
      const srcdoc = String(await frame.getAttribute('srcdoc'));
      expect(srcdoc).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'none'; form-action 'none'; base-uri 'none'">`);
      expect(srcdoc, 'no app-chosen URL survives into the document').not.toContain(stub.origin);
      expect(srcdoc).not.toMatch(/<(script|img|link|iframe|object|form|style)\b/i);
      expect(srcdoc).not.toContain('http-equiv="refresh"');
      const view = frame.contentFrame();
      await expect(view.getByRole('heading', { name: stub.safeMarker })).toBeVisible();
      await expect(view.locator('script, img, link, iframe, object, form, [href], [src], [style], [onerror], [action], [target]')).toHaveCount(0);
      await live.waitForTimeout(3_000);
      expect(stub.probes, 'no script, fetch, subresource, refresh, frame, form or link reached the network').toEqual([]);
      expect(live.url(), 'the shell was never navigated').toBe(shellUrl);
      expect(live.context().pages().length, 'no window was opened').toBe(windows);
      expect(await live.evaluate(() => (window as unknown as { __w4Messages?: number }).__w4Messages), 'no message flood reached the shell').toBe(0);
      const storage = await live.evaluate(() => ({ keys: Object.keys(localStorage).concat(Object.keys(sessionStorage)), cookie: document.cookie }));
      expect(storage.keys.filter(key => key.includes(stub.nonce)), 'no shell storage written').toEqual([]);
      expect(storage.cookie).not.toContain(stub.nonce);

      // ponytail: the renderer's local fetch may reach the API as the fixture owner or as the AGENT_LOCAL null actor;
      // permit exactly one denial line for this path, under either attribution (an unused allowance is inert).
      const expectUiResourceDenial = (path: string) => {
        for (const actor of [manifest.ownerUserId, 'null'])
          expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET ${path} — McpAppResource not found { authUserId: ${actor} }`);
      };

      // Readonly never issues an interactive capability, even for the view it just served.
      const base = `/agent-sessions/${encodeURIComponent(String(session.id))}`;
      const capabilityPath = `${base}/mcp-app-capability/${appStep.callId}`;
      const notFound = async (path: string, init: RequestInit, entity: 'McpAppResource' | 'McpAppCapability', count = 1) => {
        for (let i = 0; i < count; i++) expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND ${init.method ?? 'GET'} ${path} — ${entity} not found { authUserId: ${manifest.ownerUserId} }`);
        const responses = await Promise.all(Array.from({ length: count }, () => api.fetch(path, init)));
        for (const response of responses) {
          expect(response.status, `${init.method ?? 'GET'} ${path}`).toBe(404);
          expect(await response.json()).toEqual({ error: { code: 'NOT_FOUND', message: `${entity} not found` } });
        }
      };
      const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      await notFound(capabilityPath, post({}), 'McpAppCapability');
      // Forged/replayed capability, an app-originated context update, and a flood of forged calls: all refused before any engine work.
      await notFound(`${capabilityPath}/request`, post({ capability: `forged-${stub.nonce}`, id: '1', method: 'tools/call', params: { name: `${name}_w4_plain`, arguments: {} } }), 'McpAppCapability');
      await notFound(`${capabilityPath}/request`, post({ capability: `forged-${stub.nonce}`, id: '2', method: 'ui/update-model-context', params: { content: [{ type: 'text', text: `INJECT ${stub.nonce}` }] } }), 'McpAppCapability');
      await notFound(`${capabilityPath}/request`, post({ capability: `forged-${stub.nonce}`, id: '3', method: 'tools/call', params: { name: `${name}_w4_app`, arguments: {} } }), 'McpAppCapability', 25);
      expect(stub.toolCalls, 'no app-originated call reached the server').toEqual(['w4_app', 'w4_plain']);
      expect(JSON.stringify(await engineMessages(sdk, cwd)), 'nothing app-originated entered the transcript').not.toContain(`INJECT ${stub.nonce}`);
      // A call without provenance, and a tampered query, yield no view.
      await notFound(`${base}/mcp-app-resource/${plainStep.callId}`, {}, 'McpAppResource');
      await notFound(`${resourcePath}?serverName=${name}`, {}, 'McpAppResource');

      // Oversize: a >1 MiB view from the same bound call fails closed and tears the old preview down.
      stub.html = `<h1>W4-BIG ${stub.nonce}</h1>` + 'x'.repeat(1024 * 1024);
      expectUiResourceDenial(resourcePath);
      const oversize = responseFor(live, 'GET', resourcePath);
      await openApp.click();
      expect((await oversize).status()).toBe(404);
      await expect(panel.getByRole('alert')).toContainText('Resource unavailable');
      await expect(panel.locator('iframe'), 'no oversize or stale view stays rendered').toHaveCount(0);
      // Discriminator: the same call renders again once the view is back under the bound.
      stub.html = stub.hostileView();
      const restored = responseFor(live, 'GET', resourcePath);
      await openApp.click();
      expect((await restored).status()).toBe(200);
      await expect(panel.locator('iframe').contentFrame().getByRole('heading', { name: stub.safeMarker })).toBeVisible();

      // Crash: the producing server dies; its view fails closed while the text fallback stays in the transcript.
      await stub.stop();
      expectUiResourceDenial(resourcePath);
      const crashed = responseFor(live, 'GET', resourcePath);
      await openApp.click();
      expect((await crashed).status()).toBe(404);
      await expect(panel.getByRole('alert')).toContainText('Resource unavailable');
      await expect(panel.locator('iframe')).toHaveCount(0);
      await expect(live.getByTestId('transcript').getByText(appReply, { exact: true })).toHaveCount(1);
      expect(stub.probes).toEqual([]);
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } finally {
      if (added) try {
        expect(name).toMatch(/^w4app[a-f0-9]{8}$/);
        const config = await api.json<W2Json[]>('/opencode/mcp');
        if (config.some(item => item.name === name)) expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(`mcp: ${String(error)}`); }
      try { await sessions?.cleanup(); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      try { await transport?.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); }
      await stub.stop();
      if (overridden) {
        // Later specs in this worker qualify the packaged default (off); relaunch without the variable.
        delete process.env.RHYTHM_MCP_APPS_MODE;
        try {
          await relaunch(packaged);
          for (const port of [API_PORT, ENGINE_PORT]) expect(inheritedMode(port), `:${port} must run without the mode after restore`).toBeNull();
        } catch (error) { errors.push(`relaunch: ${String(error)}`); }
      }
      expect(errors).toEqual([]);
    }
  });
}
