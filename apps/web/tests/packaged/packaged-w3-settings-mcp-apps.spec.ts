// MCP Apps in the packaged default (RHYTHM_MCP_APPS_MODE unset = `off`, the documented rollback mode) against a
// hostile loopback MCP App server (helpers/w3-settings-mcp-oauth.ts with `app`): its tool declares a ui:// view whose
// HTML runs script, fetches a private-network address and floods messages. Only the model wire is scripted.
import { mkdtemp } from 'node:fs/promises';
import { test as unverified } from '@playwright/test';
import { test, expect, OwnedRecords, expectOwnedApiErrorLine, localRows, type Row } from './feature-test';
import { w2AssertOwner, w2EngineJson, w2EnsureRhythmMcp, w2Fixture, type W2Json } from './helpers/w2-memory-shared';
import { engineMessages } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, within } from './helpers/w2-questions-transport';
import { OAuthMcpStub } from './helpers/w3-settings-mcp-oauth';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:mcp-apps-ga-security] in the packaged default (off) a hostile MCP App server is never negotiated, its ui:// view is '
  + 'never fetched or rendered, and resource, capability and replayed broker requests all fail closed while the text fallback works @tier:no-model';

type ToolPart = { type: string; tool?: string; callID?: string; state?: { status?: string; output?: unknown; mcpAppResource?: unknown } };

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(title, async ({ page }) => {
    test.setTimeout(480_000);
    // Bug caught: the packaged runtime negotiating MCP Apps (or serving an app resource, issuing a capability or brokering
    // an app tools/call) while the mode is off; the hostile ui:// HTML being fetched or rendered in the desktop; or the
    // off-mode rollback losing the ordinary text result of the same tool.
    expect(process.env.RHYTHM_MCP_APPS_MODE, 'this case qualifies the packaged default; the window must not set a mode').toBeUndefined();
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const stub = new OAuthMcpStub({ open: true, app: true });
    await stub.start();
    const name = `w3app${stub.nonce}`;
    const sessions = new OwnedRecords(page, 'sessions', 'w3-mcp-apps');
    let transport: ToolScriptedTransport | undefined;
    let added = false;
    const errors: string[] = [];
    try {
      await sessions.open();
      const add = await api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url: stub.url }) });
      added = add.status === 200;
      expect(add.status).toBe(200);
      await expect.poll(async () => (await w2EngineJson<Record<string, { status?: string }>>('/mcp'))[name]?.status,
        { timeout: 30_000, message: stub.diagnostics() }).toBe('connected');
      expect((await w2EngineJson<string[]>('/mcp/tools')).filter(id => id.startsWith(`${name}_`)).sort())
        .toEqual([`${name}_w3_app`, `${name}_w3_echo`, `${name}_w3_probe`]);
      // Off means no descriptor advertisement: the engine never offers the UI extension to the server.
      expect(stub.initializeCapabilities.length).toBeGreaterThan(0);
      for (const capabilities of stub.initializeCapabilities)
        expect(JSON.stringify(capabilities ?? {})).not.toContain('io.modelcontextprotocol/ui');

      transport = new ToolScriptedTransport(sessions.api!);
      await transport.start(sessions.prefix);
      await transport.permit({ '*': 'deny', mcp_dispatch: 'allow', [`${name}_*`]: 'allow' });
      const cwd = await mkdtemp('/private/tmp/rhythm-w3-mcp-apps-');
      sessions.directory = cwd;
      const created = await sessions.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: transport.profileId, cwd, name: `${sessions.prefix} app`, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }) });
      expect(created.status).toBe(201);
      const session = await created.json() as Row;
      sessions.remember(session);
      expect((await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) })).status).toBe(200);

      await page.reload();
      await page.getByTestId(`session-${session.id}`).click();
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      const reply = `APP-DONE ${transport.nonce}`;
      const step = transport.script(`${sessions.prefix} OPEN APP`, {
        tool: { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name: `${name}_w3_app`, arguments: {} } }, reply });
      await page.getByTestId('composer-input').fill(step.prompt);
      await page.getByTestId('composer-send').click();
      const result = await within(step.answered, transport, 'the app tool result', 60_000);
      expect(result, 'off-mode rollback keeps the ordinary text result').toContain(`W3-APP-FALLBACK ${stub.nonce}`);
      const transcript = page.getByTestId('transcript');
      await expect(transcript.getByText(reply, { exact: true })).toHaveCount(1, { timeout: 30_000 });
      const sdk = String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0]?.s ?? '');
      expect(sdk).toMatch(/^ses_/);
      const part = (await engineMessages(sdk, cwd)).flatMap(message => message.parts as ToolPart[])
        .find(item => item.type === 'tool' && item.callID === step.callId);
      expect(part?.state?.status).toBe('completed');
      expect(part?.state?.mcpAppResource, 'off mode must not persist app provenance on the call').toBeUndefined();

      // Every app surface fails closed with the same non-disclosing 404.
      const base = `/agent-sessions/${encodeURIComponent(String(session.id))}`;
      const callId = step.callId!;
      const resourcePath = `${base}/mcp-app-resource/${callId}`;
      const capabilityPath = `${base}/mcp-app-capability/${callId}`;
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND GET ${resourcePath} — McpAppResource not found { authUserId: ${manifest.ownerUserId} }`);
      const resource = await api.fetch(resourcePath);
      expect(resource.status).toBe(404);
      expect(await resource.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'McpAppResource not found' } });
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND POST ${capabilityPath} — McpAppCapability not found { authUserId: ${manifest.ownerUserId} }`);
      const capability = await api.fetch(capabilityPath, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      expect(capability.status, 'no capability may be issued in off mode').toBe(404);
      // A replayed/forged capability for an app tools/call is refused before any engine work.
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled NOT_FOUND POST ${capabilityPath}/request — McpAppCapability not found { authUserId: ${manifest.ownerUserId} }`);
      const brokered = await api.fetch(`${capabilityPath}/request`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ capability: `forged-${stub.nonce}`, id: '1', method: 'tools/call', params: { name: 'w3_echo', arguments: { text: 'x' } } }) });
      expect(brokered.status).toBe(404);
      const echoes = stub.authorized.filter(item => item.method === 'tools/call').length;
      expect(echoes, 'only the model-originated call reached the server').toBe(1);

      // The hostile view was never fetched, and nothing app-shaped rendered in the desktop transcript.
      expect(stub.resourceReads.filter(uri => uri === stub.appResourceUri), 'the ui:// view must never be read in off mode').toEqual([]);
      await expect(transcript.locator('iframe')).toHaveCount(0);
      expect(await page.content()).not.toContain(`W3-APP ${stub.nonce}`);
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } finally {
      if (added) try {
        expect(name).toMatch(/^w3app[a-f0-9]{8}$/);
        const config = await api.json<W2Json[]>('/opencode/mcp');
        if (config.some(item => item.name === name)) expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(`mcp: ${String(error)}`); }
      try { await sessions.cleanup(); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      try { await transport?.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); }
      await stub.stop();
      expect(errors).toEqual([]);
    }
  });
}
