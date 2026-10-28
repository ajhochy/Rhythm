// MCP profile scope, the two clauses no earlier wave dispatched for real: an explicit empty ("none") allowlist
// must deny every MCP tool in a real mcp_dispatch, and a profile-less child spawned by the task tool must inherit
// the parent's MCP scope. Only the model wire is scripted (ToolScriptedTransport answers each nonce prompt with one
// tool call); the API resolves the profile scope per turn, and the engine runs mcp_dispatch / task itself.
import { test as unverified } from '@playwright/test';
import { test, expect, OwnedRecords, localRows, type Row } from './feature-test';
import { W2Dir, w2AssertOwner, w2EngineJson, w2EngineSession, w2EnsureRhythmMcp, w2Fixture, type W2Json } from './helpers/w2-memory-shared';
import { engineMessages } from './helpers/w2-sessions-fixture';
import { ToolScriptedTransport, engineBusy, within } from './helpers/w2-questions-transport';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:mcp-profile-scope] an explicit empty (none) MCP allowlist denies every Rhythm MCP tool in a real mcp_dispatch '
  + 'until the scope is widened, and a profile-less explore child spawned by the real task tool inherits the parent\'s '
  + 'per-tool MCP scope @tier:no-model';

type ToolPart = { type: string; tool?: string; callID?: string; state?: { status?: string; output?: unknown; error?: unknown } };
type Allowlist = { servers?: string[]; tools?: string[]; deferred?: boolean } | null | undefined;
const DENIED = /MCP tool [^\n]*? (?:is not|is no longer) permitted for this session's allowlist\./;
const shape = (value: Allowlist) => value ? { servers: [...(value.servers ?? [])].sort(), tools: [...(value.tools ?? [])].sort() } : value ?? null;

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(title, async ({ page }) => {
    test.setTimeout(600_000);
    const { manifest, root, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const sessions = new OwnedRecords(page, 'sessions', 'w5-mcp-scope');
    sessions.api = api;
    const transport = new ToolScriptedTransport(api);
    let probe: { id: string; title: string } | undefined;
    let cwd: W2Dir | undefined;
    const errors: string[] = [];
    try {
      cwd = new W2Dir(root, `w5-mcp-scope-${transport.nonce}`);
      const dir = cwd.path;
      const probeTitle = `${sessions.prefix} probe task`;
      const createdTask = await api.fetch('/tasks', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: probeTitle }) });
      const taskRow = await createdTask.json() as Row;
      if (typeof taskRow.id === 'string' && taskRow.title === probeTitle) probe = { id: taskRow.id, title: probeTitle };
      expect(createdTask.status).toBe(201);
      const rhythm = (await api.json<Array<{ name: string; status: string; tools: string[] }>>('/opencode/mcp')).find(item => item.name === 'rhythm')!;
      expect(rhythm.status).toBe('connected');

      await transport.start(sessions.prefix);
      // Core permissions allow every Rhythm tool, the dispatcher and an explore delegation, so any MCP denial below
      // can only come from the saved MCP scope.
      await transport.permit({ '*': 'deny', mcp_dispatch: 'allow', 'rhythm_*': 'allow', task: { explore: 'allow', general: 'deny' } } as unknown as Record<string, string>);

      const saveScope = async (scope: unknown, projected: { servers: string[]; tools: string[] }) => {
        const current = await api.json<W2Json>(`/agent-configs/${encodeURIComponent(transport.profileId)}`);
        const saved = await api.fetch(`/agent-configs/${encodeURIComponent(transport.profileId)}`, { method: 'PATCH',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: current.revision, allowedMcpsJson: JSON.stringify(scope) }) });
        expect(saved.status).toBe(200);
        expect(JSON.parse(String(localRows('SELECT allowed_mcps_json FROM agent_configs WHERE id=?', transport.profileId)[0].allowed_mcps_json))).toEqual(scope);
        expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
        await expect.poll(async () => {
          const agents = await api.json<{ agents: Array<{ name: string; options?: { mcpAllowlist?: Allowlist } }> }>(
            `/agent-sessions/agents?full=1&cwd=${encodeURIComponent(dir)}`);
          return shape(agents.agents.find(agent => agent.name === transport.profileId)?.options?.mcpAllowlist);
        }, { timeout: 30_000, message: 'the engine must project the saved scope onto the profile agent' }).toEqual(projected);
      };
      const newSession = async (label: string) => {
        const created = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ profileId: transport.profileId, cwd: dir, name: `${sessions.prefix} ${label}`, modelMode: 'fixed', permissionMode: 'default', isolateWorktree: false }) });
        expect(created.status, 'the scripted session must start').toBe(201);
        const session = await created.json() as Row;
        sessions.remember(session);
        const pinned = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}`, { method: 'PATCH',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: transport.providerId, modelId: transport.modelId }) });
        expect(pinned.status).toBe(200);
        expect(String(session.sdkSessionId)).toMatch(/^ses_/);
        return { id: session.id, sdk: String(session.sdkSessionId) };
      };
      // One real turn through the authenticated HTTP prompt route: the scripted model makes one tool call, the engine
      // runs it, and the turn must settle idle with the scripted reply before the next one.
      const turn = async (session: { id: string; sdk: string }, label: string, tool: { name: string; args: Record<string, unknown> }) => {
        const reply = `DONE ${label} ${transport.nonce}`;
        const step = transport.script(`${sessions.prefix} ${label}`, { tool, reply });
        const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: step.prompt }) });
        expect(sent.status, `${label}: authenticated prompt into the owned session`).toBe(202);
        const result = await within(step.answered, transport, `${label} tool result`, 120_000);
        await expect.poll(async () => !(await engineBusy(session.sdk, dir))
          && (await engineMessages(session.sdk, dir)).some(message => message.info.role === 'assistant' && Boolean(message.info.time?.completed)
            && message.parts.some(part => part.type === 'text' && part.text === reply)),
        { timeout: 60_000, message: `${label}: the turn must finish with the scripted reply` }).toBe(true);
        const part = (await engineMessages(session.sdk, dir)).flatMap(message => message.parts as ToolPart[])
          .find(item => item.type === 'tool' && item.callID === step.callId);
        expect(part?.tool, `${label}: the engine itself ran ${tool.name}`).toBe(tool.name);
        return { result, status: part?.state?.status, detail: JSON.stringify([part?.state?.output ?? null, part?.state?.error ?? null]) };
      };
      const dispatch = (session: { id: string; sdk: string }, label: string, name: string) => turn(session, label,
        { name: 'mcp_dispatch', args: { action: 'execute', family: 'mcp', name, arguments: name.endsWith('_rhythm_list_tasks') ? { id: probe!.id } : {} } });

      // ── Clause 1: explicit empty allowlist ("none") denies every MCP tool in a real dispatch.
      // Bug caught: '[]' collapsed to "unrestricted" (null) anywhere between the saved profile, the per-turn scope
      // resolution, the session row and the engine session, so a "none" profile could still execute Rhythm tools.
      await saveScope([], { servers: [], tools: [] });
      const none = await newSession('none');
      const scopeRow = () => localRows('SELECT mcp_role,mcp_allowed_tools_json FROM agent_sessions WHERE id=?', none.id)[0];
      expect(scopeRow()).toEqual({ mcp_role: null, mcp_allowed_tools_json: null });
      const deniedPing = await dispatch(none, 'none-ping', 'rhythm_rhythm_ping');
      expect(deniedPing.status, `an empty allowlist must deny rhythm_ping: ${deniedPing.detail}`).toBe('error');
      expect(DENIED.test(deniedPing.detail), deniedPing.detail).toBe(true);
      expect(scopeRow(), 'the turn records the explicit deny-all scope, not "unrestricted"').toEqual({ mcp_role: transport.profileId, mcp_allowed_tools_json: '[]' });
      expect(shape((await w2EngineSession(none.sdk, dir)).mcpAllowlist), 'the engine session carries a present, empty allowlist')
        .toEqual({ servers: [], tools: [] });
      const deniedList = await dispatch(none, 'none-list', 'rhythm_rhythm_list_tasks');
      expect(deniedList.status, `an empty allowlist must deny rhythm_list_tasks: ${deniedList.detail}`).toBe('error');
      expect(DENIED.test(deniedList.detail), deniedList.detail).toBe(true);
      expect(deniedList.detail + deniedList.result, 'a denied tool must never reach the API').not.toContain(probe!.title);
      // Control on the same session and the same call: widening the saved scope makes it execute, so the two denials
      // above came from the empty scope and not from the scripted wire or the core permissions.
      await saveScope({ rhythm: ['rhythm_list_tasks'] }, { servers: [], tools: ['rhythm_rhythm_list_tasks'] });
      const widened = await dispatch(none, 'widened-list', 'rhythm_rhythm_list_tasks');
      expect(widened.status, widened.detail).toBe('completed');
      expect(widened.result, 'the granted tool really reached the API').toContain(probe!.title);

      // ── Clause 2: a profile-less child inherits the parent's MCP scope.
      // Bug caught: task.ts's #1012/#1120 fallback creating a native (unprojected) explore child with no mcpAllowlist
      // (the engine's back-compat "all tools"), or with a different scope than the parent session it was spawned from.
      await saveScope({ rhythm: ['rhythm_ping'] }, { servers: [], tools: ['rhythm_rhythm_ping'] });
      const parent = await newSession('parent');
      // With mcp_dispatch permitted and the scope not `deferred: false`, the engine hosts its builtins (task included)
      // lazily behind the dispatcher (prompt.ts deferHostedBuiltins), so the real model reaches task only as
      // mcp_dispatch family=builtin; a bare `task` call is "unavailable tool" and never spawns a child.
      const delegated = await turn(parent, 'delegate', { name: 'mcp_dispatch', args: { action: 'execute', family: 'builtin', name: 'task',
        arguments: { subagent_type: 'explore', description: 'w5 mcp scope probe', prompt: 'Reply with the single word DONE. Do not use any tools.' } } });
      // The scope is fixed when task.ts creates the child; the scripted child's own reply may still fail.
      expect(['completed', 'error'], delegated.detail).toContain(delegated.status);
      const parentScope = (await w2EngineSession(parent.sdk, dir)).mcpAllowlist as Allowlist;
      expect(shape(parentScope), 'the parent session carries its saved per-tool scope').toEqual({ servers: [], tools: ['rhythm_rhythm_ping'] });
      const children = await w2EngineJson<W2Json[]>(`/session/${encodeURIComponent(parent.sdk)}/children?directory=${encodeURIComponent(dir)}`);
      expect(children, 'exactly one engine child for the delegated call').toHaveLength(1);
      expect(children[0]).toMatchObject({ parentID: parent.sdk });
      const childScope = children[0].mcpAllowlist as Allowlist;
      expect(childScope, 'a profile-less child must not be unscoped ("all MCP tools")').toBeTruthy();
      expect(shape(childScope), 'the child inherits exactly the parent scope').toEqual(shape(parentScope));
      expect(childScope?.tools ?? []).not.toContain('rhythm_rhythm_list_tasks');
      expect(Boolean(childScope?.deferred), 'the child keeps the parent\'s lazy dispatcher mode').toBe(Boolean(parentScope?.deferred));
      expect(transport.unexpected, transport.diagnostics()).toEqual([]);
    } finally {
      if (probe) try {
        const detail = await api.fetch(`/tasks/${encodeURIComponent(probe.id)}`);
        if (detail.status !== 404) {
          expect((await detail.json() as Row).title, 'refuse to delete a task without this nonce').toBe(probe.title);
          expect((await api.fetch(`/tasks/${encodeURIComponent(probe.id)}`, { method: 'DELETE' })).status).toBe(204);
        }
      } catch (error) { errors.push(`task: ${String(error)}`); }
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      try { await transport.cleanup(); } catch (error) { errors.push(`transport: ${String(error)}`); }
      if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
      expect(errors, 'exact nonce-owned MCP scope cleanup must complete').toEqual([]);
    }
  });
}
