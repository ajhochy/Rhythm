// MCP profile scope across a two-server matrix: the saved per-tool allowlist must reach the engine's projected
// agent and the real mcp_dispatch gate of a session on that profile. Only the model wire is scripted
// (ToolScriptedTransport answers each nonce prompt with one mcp_dispatch call); the engine runs the dispatch itself.
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { statSync } from 'node:fs';
import { test as unverified } from '@playwright/test';
import { test, expect, API, OwnedRecords, localRows, type Row } from './feature-test';
import { w2AssertOwner, w2EngineJson, w2EnsureRhythmMcp, w2Fixture, type W2Json } from './helpers/w2-memory-shared';
import { engineMessages } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, within } from './helpers/w2-questions-transport';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:mcp-profile-scope] a two-server per-tool profile scope is projected to the engine agent and enforced by the real '
  + 'mcp_dispatch gate on each server, before and after the second server is removed @tier:no-model';

type ToolPart = { type: string; tool?: string; callID?: string; state?: { status?: string; input?: W2Json; output?: unknown; error?: unknown } };
const DENIED = /MCP tool [^\n]*? (?:is not|is no longer) permitted for this session's allowlist\./;

async function engineStatus(name: string) {
  return (await w2EngineJson<Record<string, { status?: string }>>('/mcp'))[name]?.status ?? 'absent';
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(title, async ({ page, packaged }) => {
    test.setTimeout(600_000);
    // Bug caught: a saved two-server scope that only lives in the profile row (never projected to the engine's agent
    // options), a dispatcher that lets a session reach a tool outside its per-tool grant on either server (or blocks a
    // granted one), a grant matched by tool name alone across servers (rhythm_list_tasks granted on the second server
    // leaking onto rhythm), or a removed server whose granted tool stays reachable.
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const node = path.join(packaged.appPath, 'Contents/Resources/node/bin/node');
    const mcp = path.join(packaged.appPath, 'Contents/Resources/mcp_server/dist/index.js');
    expect(statSync(node).isFile() && statSync(mcp).isFile()).toBe(true);
    expect(/\s/.test(node + mcp), 'the API splits local commands on whitespace').toBe(false);
    const sessions = new OwnedRecords(page, 'sessions', 'w3-mcp-scope');
    let transport: ToolScriptedTransport | undefined;
    let name = '';
    let added = false;
    let probe: { id: string; title: string } | undefined;
    const errors: string[] = [];
    try {
      await sessions.open();
      // A nonce task the granted list tool must return by id (and a denied one must never reveal).
      const probeTitle = `${sessions.prefix} probe task`;
      const createdTask = await api.fetch('/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: probeTitle }) });
      const taskRow = await createdTask.json() as Row;
      if (typeof taskRow.id === 'string' && taskRow.title === probeTitle) probe = { id: taskRow.id, title: probeTitle };
      expect(createdTask.status).toBe(201);
      transport = new ToolScriptedTransport(sessions.api!);
      name = `w3scope${transport.nonce}`;
      const rhythm = (await api.json<Array<{ name: string; status: string; tools: string[] }>>('/opencode/mcp')).find(item => item.name === 'rhythm')!;
      expect(rhythm.status).toBe('connected');
      const add = await api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, command: `${node} ${mcp}`, environment: { RHYTHM_API_TOKEN: token, RHYTHM_API_URL: API, RHYTHM_AGENT_URL: API } }) });
      added = add.status === 200;
      expect(add.status).toBe(200);
      await expect.poll(() => engineStatus(name), { timeout: 30_000 }).toBe('connected');
      await expect.poll(async () => (await w2EngineJson<string[]>('/mcp/tools')).filter(id => id.startsWith(`${name}_`)).length,
        { timeout: 30_000 }).toBe(rhythm.tools.length);

      await transport.start(sessions.prefix);
      // Core permissions allow every tool of both servers, so any denial below can only come from the MCP scope.
      await transport.permit({ '*': 'deny', mcp_dispatch: 'allow', 'rhythm_*': 'allow', [`${name}_*`]: 'allow' });
      const scope = { rhythm: ['rhythm_ping'], [name]: ['rhythm_list_tasks'] };
      const current = await sessions.api!.json<W2Json>(`/agent-configs/${encodeURIComponent(transport.profileId)}`);
      const saved = await sessions.api!.fetch(`/agent-configs/${encodeURIComponent(transport.profileId)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedRevision: current.revision, allowedMcpsJson: JSON.stringify(scope) }) });
      expect(saved.status).toBe(200);
      expect(JSON.parse(String(localRows('SELECT allowed_mcps_json FROM agent_configs WHERE id=?', transport.profileId)[0].allowed_mcps_json))).toEqual(scope);
      expect((await sessions.api!.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);

      const cwd = await mkdtemp('/private/tmp/rhythm-w3-mcp-scope-');
      sessions.directory = cwd;
      // The engine's own projected agent carries the expanded per-tool allowlist (server_tool ids, no whole server).
      const expectedTools = ['rhythm_rhythm_ping', `${name}_rhythm_list_tasks`].sort();
      await expect.poll(async () => {
        const agents = await api.json<{ agents: Array<{ name: string; options?: { mcpAllowlist?: { servers?: string[]; tools?: string[] } } }> }>(
          `/agent-sessions/agents?full=1&cwd=${encodeURIComponent(cwd)}`);
        const allowlist = agents.agents.find(agent => agent.name === transport!.profileId)?.options?.mcpAllowlist;
        return allowlist ? { servers: allowlist.servers ?? [], tools: [...(allowlist.tools ?? [])].sort() } : null;
      }, { timeout: 30_000, message: 'the engine must project the saved scope onto the profile agent' }).toEqual({ servers: [], tools: expectedTools });

      const created = await sessions.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profileId: transport.profileId, cwd, name: `${sessions.prefix} scope`, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }) });
      expect(created.status, 'the scripted session must start').toBe(201);
      const session = await created.json() as Row;
      sessions.remember(session);
      const pinned = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) });
      expect(pinned.status).toBe(200);
      // Contract (ws_gateway #765, as packaged-ai-private-mcp-profile-scope asserts): POST /agent-sessions persists a
      // scope only for an explicit mcpRole; a profile's scope is resolved and written onto the row by the first turn.
      const scopeRow = () => localRows('SELECT mcp_role,mcp_allowed_tools_json FROM agent_sessions WHERE id=?', session.id)[0];
      expect(scopeRow()).toEqual({ mcp_role: null, mcp_allowed_tools_json: null });

      await page.reload();
      await page.getByTestId(`session-${session.id}`).click();
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      let sdk = '';
      const dispatch = async (label: string, tool: string) => {
        const args = tool.endsWith('_rhythm_list_tasks') ? { id: probe!.id } : {};
        const reply = `DONE ${label} ${transport!.nonce}`;
        const step = transport!.script(`${sessions.prefix} ${label}`, {
          tool: { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name: tool, arguments: args } }, reply });
        await page.getByTestId('composer-input').fill(step.prompt);
        await page.getByTestId('composer-send').click();
        const result = await within(step.answered, transport!, `${label} dispatch result`, 60_000);
        await expect(page.getByTestId('transcript').getByText(reply, { exact: true })).toHaveCount(1, { timeout: 30_000 });
        if (!sdk) sdk = String(localRows('SELECT sdk_session_id AS s FROM agent_sessions WHERE id=?', session.id)[0]?.s ?? '');
        expect(sdk).toMatch(/^ses_/);
        const part = (await engineMessages(sdk, cwd)).flatMap(message => message.parts as ToolPart[])
          .find(item => item.type === 'tool' && item.callID === step.callId);
        expect(part?.tool, `${label}: the engine itself ran mcp_dispatch`).toBe('mcp_dispatch');
        return { result, status: part?.state?.status, detail: JSON.stringify([part?.state?.output ?? null, part?.state?.error ?? null]) };
      };

      const allowedPing = await dispatch('allowed-rhythm-ping', 'rhythm_rhythm_ping');
      expect(allowedPing.status, allowedPing.detail).toBe('completed');
      expect(DENIED.test(allowedPing.result)).toBe(false);
      const policy = scopeRow();
      expect(policy?.mcp_role, 'the first turn must record the profile as the session scope').toBe(transport.profileId);
      expect(JSON.parse(String(policy?.mcp_allowed_tools_json)), 'the session must carry the profile scope').toEqual(scope);
      const allowedList = await dispatch('allowed-second-list', `${name}_rhythm_list_tasks`);
      expect(allowedList.status, allowedList.detail).toBe('completed');
      expect(DENIED.test(allowedList.result)).toBe(false);
      expect(allowedList.result, 'the granted second-server tool really reached the API').toContain(probe!.title);
      const deniedPing = await dispatch('denied-second-ping', `${name}_rhythm_ping`);
      expect(deniedPing.status).toBe('error');
      expect(DENIED.test(deniedPing.detail), deniedPing.detail).toBe(true);
      const deniedList = await dispatch('denied-rhythm-list', 'rhythm_rhythm_list_tasks');
      expect(deniedList.status, 'a tool granted on one server must not leak onto another').toBe('error');
      expect(DENIED.test(deniedList.detail), deniedList.detail).toBe(true);
      expect(deniedList.detail).not.toContain(probe!.title);

      // Remove the second server: its granted tool is no longer reachable; the other server's grant is unaffected.
      // Regression caught (41f36c9d1c): Remove disconnected the server only in the engine's default directory, so this
      // session's own directory kept its live client and the removed server's tool still completed (engine
      // MCP.disconnect now closes the server in every open directory).
      expect(name).toMatch(/^w3scope[a-f0-9]{8}$/);
      expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      added = false;
      expect(await engineStatus(name)).not.toBe('connected');
      expect((await w2EngineJson<string[]>('/mcp/tools')).some(id => id.startsWith(`${name}_`))).toBe(false);
      const removedList = await dispatch('removed-second-list', `${name}_rhythm_list_tasks`);
      expect(removedList.status, 'a removed server tool must not execute').toBe('error');
      expect(removedList.detail).not.toContain(probe!.title);
      const stillPing = await dispatch('after-remove-rhythm-ping', 'rhythm_rhythm_ping');
      expect(stillPing.status, stillPing.detail).toBe('completed');
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } finally {
      if (added && name) try {
        expect(name).toMatch(/^w3scope[a-f0-9]{8}$/);
        expect((await api.fetch(`/opencode/mcp/${name}`, { method: 'DELETE' })).status).toBe(204);
      } catch (error) { errors.push(`mcp: ${String(error)}`); }
      if (probe) try {
        const detail = await api.fetch(`/tasks/${encodeURIComponent(probe.id)}`);
        if (detail.status !== 404) {
          expect((await detail.json() as Row).title, 'refuse to delete a task without this nonce').toBe(probe.title);
          expect((await api.fetch(`/tasks/${encodeURIComponent(probe.id)}`, { method: 'DELETE' })).status).toBe(204);
        }
      } catch (error) { errors.push(`task: ${String(error)}`); }
      try { await sessions.cleanup(); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      try { await transport?.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); }
      expect(errors).toEqual([]);
    }
  });
}
