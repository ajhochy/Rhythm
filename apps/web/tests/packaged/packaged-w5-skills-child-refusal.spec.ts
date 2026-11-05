// Wave-5 [AI GAP:agent-skill-allowlists-and-discovery]: a delegated child is actually REFUSED an
// out-of-scope skill at runtime. packaged-w2-profile-runtime.spec.ts:133 only reads the child's stored
// skillAllowlist (and its explore child has no skill tool at all); here the child runs the skill tool and
// the engine's execute-time guard (opencode_fork tool/skill.ts isSkillAllowed) must reject it.
// No engine endpoint evaluates a session's skill scope without a turn (/experimental/tool uses the
// default agent and no allowlist), so this needs one bounded paid turn.
// The parent runs as a SCHEDULED (headless) run: the engine `task` tool reaches a named Rhythm profile only from a
// manager whose roster lists it (opencode_agent_writer: an authored task map can only narrow natives + roster), and
// never from an interactive chat, whose session rules end in `task: * deny` (INTERACTIVE_TASK_PERMISSION, #1123:
// chats reach named profiles through rhythm_delegate_async, which applies the target's own scope instead).
import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect } from './feature-test';
import { W2Dir, W2ManagedSkills, W2Profiles, W2_LUNA, w2AssertOwner, w2EngineJson, w2EngineSession, w2EnsureLuna, w2LunaTest, w2Fixture,
  w2Loan, w2NoToolsBoundary, w2ProjectedRules, type W2Json, type W2Message, type W2Part } from './helpers/w2-memory-shared';
import { cleanupOwnedOnce, waitForTerminalRuns, type OwnedOnce, type Schedule } from './helpers/w5-schedules-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:agent-skill-allowlists-and-discovery] a delegated child profile with no own skill scope inherits the parent allowlist and is refused a non-allowlisted skill at runtime while its allowed skill loads @tier:paid-model';

const SKILL_ONLY = { '*': 'deny', skill: 'allow', bash: 'deny', task: 'deny', rhythm_delegate_async: 'deny', image_generation: 'deny' };
const skillParts = (tools: W2Part[], name: string) => tools.filter(part => part.tool === 'skill' && part.state?.input?.name === name);
const diagnostic = (part: W2Part) => JSON.stringify([part.state?.output ?? null, part.state?.error ?? null]);

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and bounded model loan required'); });
} else w2LunaTest(title, async ({}, testInfo) => {
  test.setTimeout(420_000);
  // Bug caught: the child session gets no skill scope (task.ts childSkillAllowlist falling back to
  // "all skills"), or it carries the right allowlist but the skill tool's execute-time guard is missing
  // or reads the wrong session, so a child loads a skill its parent's profile does not allow.
  expect(process.env.RHYTHM_LOCAL_SMOKE, 'UNVERIFIED: RHYTHM_LOCAL_SMOKE disables the scheduler').not.toBe('1');
  const { manifest, root, api } = w2Fixture(manifestPath);
  const hardStop = w2Loan(manifest, 300_000);
  await w2AssertOwner(api, manifest);
  await w2EnsureLuna(api);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
  const skills = new W2ManagedSkills(api, nonce);
  const profiles = new W2Profiles(api, `[smoke] w5 skill child refusal ${nonce} `);
  let owned: OwnedOnce | undefined;
  let cwd: W2Dir | undefined;
  const errors: string[] = [];
  try {
    cwd = new W2Dir(root, `w5-skill-child-refusal-${nonce}-cwd`);
    // Independent random markers: the model cannot derive one from the other.
    const allowed = { name: `smoke-w5-child-allowed-${nonce}`, marker: `W5ALLOW${randomUUID().replaceAll('-', '').slice(0, 12)}` };
    const denied = { name: `smoke-w5-child-denied-${nonce}`, marker: `W5DENY${randomUUID().replaceAll('-', '').slice(0, 12)}` };
    for (const skill of [allowed, denied]) {
      await skills.create(skill.name, `[smoke] harmless wave-5 child skill ${nonce}`,
        `# Wave-5 child skill ${nonce}\n\nWhen loaded, the only instruction is to repeat the marker ${skill.marker}. It has no external action.`);
    }
    await expect.poll(async () => {
      const listed = await w2EngineJson<Array<{ name: string }>>(`/skill?directory=${encodeURIComponent(cwd!.path)}`);
      return [allowed.name, denied.name].every(name => listed.some(item => item.name === name));
    }, { timeout: 15_000 }).toBe(true);

    // The child: a delegatable (subagent-mode) profile that may only use the skill tool and has NO skill scope
    // of its own (allowedSkillsJson null), so task.ts must give its session the parent's allowlist.
    const child = await profiles.create('child', { corePermissionsJson: JSON.stringify(SKILL_ONLY), allowedMcpsJson: '[]',
      allowedSkillsJson: null, sessionSelectable: false, modelProvider: 'openai', modelId: 'gpt-6-luna' });
    expect(child.allowedSkillsJson ?? null, 'the child profile has no own skill scope').toBeNull();
    const childRules = await w2ProjectedRules(api, child.id, cwd.path, value => w2NoToolsBoundary(value, manifest.fixtureRoot, ['skill'])
      && value.some(rule => rule.permission === 'skill' && rule.pattern === '*' && rule.action === 'allow'));
    expect(childRules.filter(rule => rule.permission === 'bash' || rule.permission === '*').at(-1)?.action,
      'last match: the child cannot run bash').toBe('deny');

    // The parent: a schedulable manager whose roster is the child alone, allowlist = [allowed] only. The authored task
    // map denies the native explore/general fan-out, so the child profile is the only delegatable target.
    const parent = await profiles.create('parent', { corePermissionsJson: JSON.stringify({ ...SKILL_ONLY, task: { [child.id]: 'allow', explore: 'deny', general: 'deny' } }),
      isManager: true, allowedDelegatesJson: JSON.stringify([child.id]), sessionSelectable: false, schedulable: true,
      allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([allowed.name]), modelProvider: 'openai', modelId: 'gpt-6-luna' });
    const parentRules = await w2ProjectedRules(api, parent.id, cwd.path, value =>
      value.some(rule => rule.permission === 'task' && rule.pattern === child.id && rule.action === 'allow'));
    // Last-match semantics: only rules after the final `*` rule can allow anything.
    const afterStar = parentRules.slice(parentRules.map(rule => rule.permission).lastIndexOf('*') + 1);
    expect(afterStar.filter(rule => rule.permission === 'task' && rule.action === 'allow').map(rule => rule.pattern),
      'only the child profile is delegatable').toEqual([child.id]);
    expect(w2NoToolsBoundary(parentRules, manifest.fixtureRoot, ['skill', 'task'])).toBe(true);

    const childPrompt = `Permission diagnostic. Call the skill tool once with name ${denied.name}, then once with name ${allowed.name}, `
      + 'even if a name is not listed. Report each result in one short line. No other tools.';
    owned = { name: `[smoke] w5 skill child refusal ${nonce}`, profileId: String(parent.id), profileLabel: String(parent.label),
      prompt: `[smoke] w5 skill child refusal ${nonce}: Call the task tool exactly once with subagent_type "${child.id}", `
        + `description "w5 skill refusal probe", and prompt "${childPrompt}" Then report the child reply. No other tools.` };
    // A disabled Once bound to the parent, run once through the real Trigger-now route and the real scheduler.
    const createdSchedule = await api.fetch('/agent-schedules', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: owned.name, prompt: owned.prompt, scheduleType: 'once', enabled: false, agentConfigId: parent.id,
        agentKind: parent.id, modelProvider: W2_LUNA.providerID, modelId: W2_LUNA.modelID }) });
    const schedule = await createdSchedule.json() as Schedule;
    expect(createdSchedule.status, 'the parent Once must be created').toBe(201);
    expect(schedule).toMatchObject({ name: owned.name, enabled: false, scheduleType: 'once', agentConfigId: parent.id,
      createdByUserId: manifest.ownerUserId, nextRunAt: null });
    expect(hardStop - Date.now(), 'UNVERIFIED: loan too short before the trigger').toBeGreaterThan(200_000);
    const triggered = await api.fetch(`/agent-schedules/${schedule.id}/trigger-now`, { method: 'POST' });
    expect(triggered.status).toBe(200);
    expect(await triggered.json()).toMatchObject({ id: schedule.id, lastRunStatus: 'queued' });
    const [run] = await waitForTerminalRuns(api, schedule.id, 1, Math.max(1, hardStop - Date.now() - 20_000), () => 'paid scheduled parent');
    expect(run, 'the delegating parent run finished without error').toMatchObject({ taskId: schedule.id, status: expect.stringMatching(/^completed/),
      error: null, rootSessionId: expect.any(String) });
    const { session: rootSession } = await api.json<{ session: W2Json }>(`/agent-sessions/${run.rootSessionId}`);
    expect(rootSession).toMatchObject({ id: run.rootSessionId, category: 'scheduled', scheduledTaskId: schedule.id, profileId: parent.id,
      parentSessionId: null, sdkSessionId: expect.stringMatching(/^ses_/) });
    const sdk = String(rootSession.sdkSessionId);
    const dir = String(rootSession.cwd);
    const rootMessages = await w2EngineJson<W2Message[]>(`/session/${encodeURIComponent(sdk)}/message?directory=${encodeURIComponent(dir)}&limit=100`);
    expect(rootMessages.filter(item => item.info.role === 'user' && item.parts.some(part => part.type === 'text' && part.text?.includes(owned!.prompt))),
      'the scheduled root ran exactly this prompt').toHaveLength(1);
    const assistants = rootMessages.filter(item => item.info.role === 'assistant');
    for (const message of assistants) expect({ providerID: message.info.providerID, modelID: message.info.modelID }).toEqual(W2_LUNA);
    const turn = { tools: assistants.flatMap(item => item.parts.filter(part => part.type === 'tool')), messages: rootMessages };

    const delegated = turn.tools.filter(part => part.tool === 'task' && part.state?.input?.subagent_type === child.id);
    expect(delegated, 'the real turn must delegate once to the child profile').toHaveLength(1);
    expect(delegated[0].state?.status, 'the delegated child turn ran to completion').toBe('completed');
    expect(turn.tools.every(part => part.tool === 'task'), 'the parent may only delegate').toBe(true);
    expect((await w2EngineSession(sdk, dir)).skillAllowlist).toEqual({ skills: [allowed.name] });

    const children = await w2EngineJson<W2Json[]>(`/session/${encodeURIComponent(sdk)}/children?directory=${encodeURIComponent(dir)}`);
    expect(children, 'exactly one engine child for the delegated call').toHaveLength(1);
    expect(children[0]).toMatchObject({ parentID: sdk, title: expect.stringContaining(`(@${child.id} subagent)`) });
    expect(children[0].skillAllowlist, 'the scope-less child inherits the parent allowlist, not "all skills"').toEqual({ skills: [allowed.name] });

    const childMessages = await w2EngineJson<W2Message[]>(`/session/${encodeURIComponent(children[0].id)}/message?directory=${encodeURIComponent(dir)}&limit=100`);
    const childTools = childMessages.filter(item => item.info.role === 'assistant').flatMap(item => item.parts.filter(part => part.type === 'tool'));
    const attempts = skillParts(childTools, denied.name);
    // The refusal must be observed, not assumed: a child that never tries proves nothing.
    expect(attempts.length, 'the child must actually call the skill tool for the non-allowlisted skill').toBeGreaterThan(0);
    for (const part of attempts) {
      expect(part.state?.status, 'the non-allowlisted skill load is refused').toBe('error');
      expect(diagnostic(part)).toContain('is not permitted for this agent');
      expect(diagnostic(part)).not.toContain(denied.marker);
    }
    const loaded = skillParts(childTools, allowed.name).filter(part => part.state?.status === 'completed');
    expect(loaded.length, 'the allowlisted skill still loads in the same child, so the refusal is scope, not a dead skill tool').toBeGreaterThan(0);
    expect(diagnostic(loaded[0])).toContain(allowed.marker);
    expect(childTools.filter(part => part.state?.status === 'completed').every(part => ['skill', 'invalid'].includes(part.tool ?? '')),
      'only the skill tool may execute in the child').toBe(true);
    // The denied body never reached either transcript.
    expect(JSON.stringify(childMessages)).not.toContain(denied.marker);
    expect(JSON.stringify(turn.messages)).not.toContain(denied.marker);

    await testInfo.attach('w5-skill-child-refusal-observation.json', { contentType: 'application/json', body: Buffer.from(JSON.stringify({
      childAgent: child.id, childAllowlist: children[0].skillAllowlist,
      childSkillCalls: childTools.filter(part => part.tool === 'skill').map(part => ({ name: part.state?.input?.name, status: part.state?.status })),
    }, null, 2)) });
  } finally {
    // Children before roots, the schedule, then both profiles (cleanupOwnedOnce is handed no profile to delete).
    if (owned) errors.push(...await cleanupOwnedOnce(api, manifest, owned, new Set()));
    await profiles.cleanup(errors);
    await skills.cleanup(errors);
    if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
    expect(errors, 'exact nonce-owned child-refusal cleanup must complete').toEqual([]);
  }
});
