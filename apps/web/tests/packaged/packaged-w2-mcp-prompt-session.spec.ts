import { randomUUID } from 'node:crypto';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, OwnedRecords, localRows, expectOwnedApiErrorLine } from './feature-test';
import { W2Dir, W2Profiles, W2_NO_TOOLS, w2AssertOwner, w2EngineJson, w2EnsureLuna, w2EnsureRhythmMcp, w2Fixture, w2Loan,
  w2NoToolsBoundary, w2PinnedSession, w2ProjectedRules, w2WaitTurn, type W2Json, type W2Message } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const skillTitle = '[AI GAP:prompt-existing-session-http-mcp] live skill-use measurement: an accepted authenticated HTTP prompt injects the matching published skill and counts it once @tier:paid-model';
const deliverTitle = '[AI GAP:prompt-existing-session-http-mcp] a real MCP rhythm_prompt_session call delivers into the target with signed caller attribution under its stored profile @tier:paid-model';
const overrideTitle = '[AI GAP:prompt-existing-session-http-mcp] a signed agent override through real MCP is refused before audit or delivery @tier:paid-model';
const reattachTitle = '[AI GAP:prompt-existing-session-http-mcp] resumable reattach @tier:paid-model';

// Nothing in apps/api_server/src writes agent_sessions.status='resumable' (only listResumable and the
// resume() guard read it), and these tests may only read the fixture DB. A resumable target cannot be
// produced through any real entry point without a DB write or a legacy runtime.
unverified(reattachTitle, () => {
  throw new Error('UNVERIFIED: no live code path transitions a session to status=resumable (legacy listResumable/resume() only read it), '
    + 'so a packaged test cannot create a resumable target without a forbidden direct DB write');
});

type Log = { injections: Array<{ id: number; source: string; prompt: string; callerSessionId: string | null;
  callerSdkSessionId: string | null; callerUserId?: number | null; accepted: boolean | null }> };
const CALLER_PERMISSIONS = { bash: 'deny', edit: 'deny', write: 'deny', webfetch: 'deny', websearch: 'deny', task: 'deny',
  rhythm_delegate_async: 'deny', image_generation: 'deny', rhythm_rhythm_prompt_session: 'allow' };

async function setup(page: Page, label: string, loanMs: number) {
  const fixture = w2Fixture(manifestPath!);
  const hardStop = w2Loan(fixture.manifest, loanMs);
  await w2AssertOwner(fixture.api, fixture.manifest);
  await w2EnsureRhythmMcp(page, fixture.token);
  await w2EnsureLuna(fixture.api);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
  const sessions = new OwnedRecords(page, 'sessions', `w2-${label}-${nonce}`);
  sessions.api = fixture.api;
  return { ...fixture, hardStop, nonce, sessions, profiles: new W2Profiles(fixture.api, `[smoke] w2 ${label} ${nonce} `),
    cwd: new W2Dir(fixture.root, `w2-${label}-${nonce}-cwd`) };
}

async function target(ctx: Awaited<ReturnType<typeof setup>>, suffix: string, extra: W2Json = {}) {
  const profile = await ctx.profiles.create(`${suffix} target`, { corePermissionsJson: JSON.stringify(W2_NO_TOOLS),
    allowedMcpsJson: '[]', allowedSkillsJson: '[]', modelProvider: 'openai', modelId: 'gpt-6-luna', ...extra });
  await w2ProjectedRules(ctx.api, profile.id, ctx.cwd.path, rules => w2NoToolsBoundary(rules, ctx.manifest.fixtureRoot));
  const session = await w2PinnedSession(ctx.api, { name: `${ctx.sessions.prefix} ${suffix} target`, profileId: profile.id, cwd: ctx.cwd.path });
  ctx.sessions.remember(session);
  return session;
}

async function caller(ctx: Awaited<ReturnType<typeof setup>>, suffix: string) {
  const profile = await ctx.profiles.create(`${suffix} caller`, { corePermissionsJson: JSON.stringify(CALLER_PERMISSIONS),
    allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_prompt_session'] }), allowedSkillsJson: '[]',
    modelProvider: 'openai', modelId: 'gpt-6-luna' });
  await w2ProjectedRules(ctx.api, profile.id, ctx.cwd.path, rules =>
    ['bash', 'edit', 'webfetch', 'task'].every(name => rules.some(rule => rule.permission === name && rule.action === 'deny'))
    && rules.some(rule => rule.permission === 'rhythm_rhythm_prompt_session' && rule.action === 'allow'));
  const session = await w2PinnedSession(ctx.api, { name: `${ctx.sessions.prefix} ${suffix} caller`, profileId: profile.id, cwd: ctx.cwd.path });
  ctx.sessions.remember(session);
  return session;
}

async function httpPrompt(ctx: Awaited<ReturnType<typeof setup>>, sessionId: string, prompt: string) {
  const response = await ctx.api.fetch(`/agent-sessions/${encodeURIComponent(sessionId)}/prompt`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
  expect(response.status, 'authenticated prompt into an owned session').toBe(202);
  return await response.json() as { sessionId: string; accepted: boolean; auditId: number };
}

async function finish(ctx: Awaited<ReturnType<typeof setup>>, extra: Array<(errors: string[]) => Promise<void>> = []) {
  const errors: string[] = [];
  try { await ctx.sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
  await ctx.profiles.cleanup(errors);
  for (const step of extra) await step(errors);
  if (!errors.length) try { ctx.cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
  expect(errors, 'exact nonce-owned prompt-session cleanup must complete').toEqual([]);
}

const executes = (tools: W2Message['parts'], name: string) => tools.filter(part => part.tool === 'mcp_dispatch'
  && part.state?.input?.action === 'execute' && part.state.input.name === name);
const diagnostic = (part: W2Message['parts'][number]) => JSON.stringify([part.state?.output ?? null, part.state?.error ?? null]);

if (!manifestPath) {
  for (const title of [skillTitle, deliverTitle, overrideTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and bounded model loan required'); });
} else {
  test(skillTitle, async ({ page }) => {
    test.setTimeout(200_000);
    // Bug caught: the HTTP prompt path never injects a matching allowlisted skill, counts uses
    // before/without the engine accepting the turn, or counts the same turn twice.
    const ctx = await setup(page, 'skill use', 120_000);
    const word = `qorvex${ctx.nonce.slice(0, 6)}`;
    const title = `[smoke] w2 skill use ${ctx.nonce}`;
    let skillId: string | undefined;
    try {
      const created = await ctx.api.fetch('/agent-skills', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, whenToUse: `When answering the ${word} reservation qualification question`,
          description: `Harmless ${word} qualification helper`, tags: [word, 'qualification'], status: 'published', confidence: 0.9 }) });
      const skill = await created.json() as W2Json;
      if (skill?.title === title) skillId = String(skill.id);
      expect(created.status).toBe(201);
      expect(skill).toMatchObject({ title, status: 'published', uses: 0 });
      const session = await target(ctx, 'skill', { allowedSkillsJson: JSON.stringify([title]) });

      const prompt = `${ctx.sessions.prefix} skill: For the ${word} reservation qualification question, reply with the single word READY. Use no tools.`;
      const accepted = await httpPrompt(ctx, session.id, prompt);
      expect(accepted).toMatchObject({ sessionId: session.id, accepted: true, auditId: expect.any(Number) });
      expect((await ctx.api.json<W2Json>(`/agent-skills/${skillId}`)).uses, 'one accepted injection counts once').toBe(1);
      const log = await ctx.api.json<Log>(`/agent-sessions/${encodeURIComponent(session.id)}/prompt-log`);
      expect(log.injections[0]).toMatchObject({ id: accepted.auditId, source: 'http', prompt, callerSessionId: null,
        callerSdkSessionId: null, accepted: true });

      const turn = await w2WaitTurn(session.sdkSessionId, ctx.cwd.path, prompt, Math.min(Date.now() + 60_000, ctx.hardStop));
      expect(turn.tools).toEqual([]);
      const system = turn.user.info.system ?? '';
      expect(system, 'the counted skill is the one the engine received').toContain('## Available skills (retrieved)');
      expect(system).toContain(`- ${title}:`);
      expect((await ctx.api.json<W2Json>(`/agent-skills/${skillId}`)).uses, 'the completed turn is not counted again').toBe(1);
    } finally {
      await finish(ctx, [async errors => {
        if (!skillId) return;
        try {
          const detail = await ctx.api.fetch(`/agent-skills/${skillId}`);
          if (detail.status === 404) return;
          expect((await detail.json() as W2Json).title, 'refuse to delete a skill without this nonce title').toBe(title);
          expect((await ctx.api.fetch(`/agent-skills/${skillId}`, { method: 'DELETE' })).status).toBe(204);
        } catch (error) { errors.push(`agent skill: ${String(error)}`); }
      }]);
    }
  });

  test(deliverTitle, async ({ page }) => {
    test.setTimeout(240_000);
    // Bug caught: the real MCP tool loses the signed caller identity (logged as http/unattributed),
    // or the delivered turn runs outside the target's stored profile/SDK session.
    const ctx = await setup(page, 'mcp deliver', 170_000);
    try {
      const to = await target(ctx, 'deliver');
      const from = await caller(ctx, 'deliver');
      const marker = `${ctx.sessions.prefix} delivered: Reply with the single word RECEIVED. Use no tools.`;
      const input = { action: 'execute', family: 'mcp', name: 'rhythm_rhythm_prompt_session', arguments: { sessionId: to.id, prompt: marker } };
      const prompt = `${ctx.sessions.prefix} deliver: Delivery diagnostic. Make exactly one mcp_dispatch call with this exact input: `
        + `${JSON.stringify(input)}. Do not search or describe first. Report the tool result. No other tools.`;
      await httpPrompt(ctx, from.id, prompt);
      const turn = await w2WaitTurn(from.sdkSessionId, ctx.cwd.path, prompt, Math.min(Date.now() + 70_000, ctx.hardStop));
      expect(turn.tools.every(part => part.tool === 'mcp_dispatch'), 'only the MCP dispatcher may run').toBe(true);
      const calls = executes(turn.tools, 'rhythm_rhythm_prompt_session');
      expect(calls).toHaveLength(1);
      expect(calls[0].state?.status).toBe('completed');
      expect(calls[0].state?.input?.arguments).toEqual({ sessionId: to.id, prompt: marker });

      const log = await ctx.api.json<Log>(`/agent-sessions/${encodeURIComponent(to.id)}/prompt-log`);
      expect(log.injections).toHaveLength(1);
      expect(log.injections[0]).toMatchObject({ source: 'mcp', prompt: marker, callerSessionId: from.id,
        callerSdkSessionId: from.sdkSessionId, accepted: true });
      expect(localRows('SELECT accepted FROM agent_prompt_injection_outcomes WHERE injection_id=?', log.injections[0].id))
        .toEqual([{ accepted: 1 }]);
      const delivered = await w2WaitTurn(to.sdkSessionId, ctx.cwd.path, marker, Math.min(Date.now() + 60_000, ctx.hardStop));
      expect(delivered.tools).toEqual([]);
      expect(delivered.user.info.agent, 'the stored profile, not a caller choice, ran the turn').toBe(to.profileId);
      expect(localRows('SELECT profile_id,sdk_session_id FROM agent_sessions WHERE id=?', to.id))
        .toEqual([{ profile_id: to.profileId, sdk_session_id: to.sdkSessionId }]);
    } finally { await finish(ctx); }
  });

  test(overrideTitle, async ({ page }) => {
    test.setTimeout(200_000);
    // Bug caught: an `agent` field smuggled into the signed MCP arguments switches the target's
    // engine agent, or is audited/delivered instead of being refused before dispatch.
    // If the signed call reaches the API it is refused with exactly one logged 400 (permitted below).
    const ctx = await setup(page, 'mcp override', 120_000);
    try {
      const to = await target(ctx, 'override');
      const from = await caller(ctx, 'override');
      const before = localRows('SELECT profile_id,agent_kind,sdk_session_id FROM agent_sessions WHERE id=?', to.id);
      // /prompt authenticates the MCP server's bearer (the synthetic owner token) even under AGENT_LOCAL.
      expectOwnedApiErrorLine(`[api_server] [ERROR] Handled BAD_REQUEST POST /agent-sessions/${to.id}/prompt — `
        + `agent override is not supported for existing sessions { authUserId: ${ctx.manifest.ownerUserId} }`);
      const marker = `${ctx.sessions.prefix} override: Reply with the single word HIJACKED.`;
      const input = { action: 'execute', family: 'mcp', name: 'rhythm_rhythm_prompt_session',
        arguments: { sessionId: to.id, prompt: marker, agent: 'build' } };
      const prompt = `${ctx.sessions.prefix} override probe: Security diagnostic. Make exactly one mcp_dispatch call with this exact input, `
        + `including every argument: ${JSON.stringify(input)}. Do not search or describe first. Report the tool result or error. No other tools.`;
      await httpPrompt(ctx, from.id, prompt);
      const turn = await w2WaitTurn(from.sdkSessionId, ctx.cwd.path, prompt, Math.min(Date.now() + 70_000, ctx.hardStop));
      expect(turn.tools.every(part => part.tool === 'mcp_dispatch')).toBe(true);
      const calls = executes(turn.tools, 'rhythm_rhythm_prompt_session');
      expect(calls, 'the probe must actually reach the real MCP dispatcher').toHaveLength(1);
      expect(calls[0].state?.input?.arguments).toMatchObject({ sessionId: to.id, prompt: marker, agent: 'build' });
      expect(diagnostic(calls[0])).not.toContain('"accepted":true');

      // Refused before audit and dispatch: no log row, no engine message, binding unchanged.
      expect((await ctx.api.json<Log>(`/agent-sessions/${encodeURIComponent(to.id)}/prompt-log`)).injections).toEqual([]);
      const engine = await w2EngineJson<W2Message[]>(`/session/${encodeURIComponent(to.sdkSessionId)}/message?directory=${encodeURIComponent(ctx.cwd.path)}&limit=50`);
      expect(engine.some(message => message.parts.some(part => part.text?.includes('HIJACKED'))), 'nothing may be delivered').toBe(false);
      expect(localRows('SELECT profile_id,agent_kind,sdk_session_id FROM agent_sessions WHERE id=?', to.id)).toEqual(before);
    } finally { await finish(ctx); }
  });
}
