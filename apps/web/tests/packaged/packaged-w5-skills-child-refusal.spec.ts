// Wave-5 [AI GAP:agent-skill-allowlists-and-discovery]: a delegated child is actually REFUSED an
// out-of-scope skill at runtime. packaged-w2-profile-runtime.spec.ts:133 only reads the child's stored
// skillAllowlist (and its explore child has no skill tool at all); here the child runs the skill tool and
// the engine's execute-time guard (opencode_fork tool/skill.ts isSkillAllowed) must reject it.
// No engine endpoint evaluates a session's skill scope without a turn (/experimental/tool uses the
// default agent and no allowlist), so this needs one bounded paid turn.
import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, OwnedRecords } from './feature-test';
import { W2Dir, W2ManagedSkills, W2Profiles, w2AssertOwner, w2EngineJson, w2EngineSession, w2EnsureLuna, w2Fixture,
  w2Loan, w2NoToolsBoundary, w2PinnedSession, w2ProjectedRules, w2WaitTurn, type W2Json, type W2Message, type W2Part } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:agent-skill-allowlists-and-discovery] a delegated child profile with no own skill scope inherits the parent allowlist and is refused a non-allowlisted skill at runtime while its allowed skill loads @tier:paid-model';

const SKILL_ONLY = { '*': 'deny', skill: 'allow', bash: 'deny', task: 'deny', rhythm_delegate_async: 'deny', image_generation: 'deny' };
const skillParts = (tools: W2Part[], name: string) => tools.filter(part => part.tool === 'skill' && part.state?.input?.name === name);
const diagnostic = (part: W2Part) => JSON.stringify([part.state?.output ?? null, part.state?.error ?? null]);

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and bounded model loan required'); });
} else test(title, async ({ page }, testInfo) => {
  test.setTimeout(270_000);
  // Bug caught: the child session gets no skill scope (task.ts childSkillAllowlist falling back to
  // "all skills"), or it carries the right allowlist but the skill tool's execute-time guard is missing
  // or reads the wrong session, so a child loads a skill its parent's profile does not allow.
  const { manifest, root, api } = w2Fixture(manifestPath);
  const hardStop = w2Loan(manifest, 180_000);
  await w2AssertOwner(api, manifest);
  await w2EnsureLuna(api);
  const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
  const skills = new W2ManagedSkills(api, nonce);
  const profiles = new W2Profiles(api, `[smoke] w5 skill child refusal ${nonce} `);
  const sessions = new OwnedRecords(page, 'sessions', `w5-skill-child-refusal-${nonce}`);
  sessions.api = api;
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

    // The parent: allowlist = [allowed] only, may delegate only to the child profile.
    const parent = await profiles.create('parent', { corePermissionsJson: JSON.stringify({ ...SKILL_ONLY, task: { [child.id]: 'allow' } }),
      allowedMcpsJson: '[]', allowedSkillsJson: JSON.stringify([allowed.name]), modelProvider: 'openai', modelId: 'gpt-6-luna' });
    const parentRules = await w2ProjectedRules(api, parent.id, cwd.path, value =>
      value.some(rule => rule.permission === 'task' && rule.pattern === child.id && rule.action === 'allow'));
    // Last-match semantics: only rules after the final `*` rule can allow anything.
    const afterStar = parentRules.slice(parentRules.map(rule => rule.permission).lastIndexOf('*') + 1);
    expect(afterStar.filter(rule => rule.permission === 'task' && rule.action === 'allow').map(rule => rule.pattern),
      'only the child profile is delegatable').toEqual([child.id]);
    expect(w2NoToolsBoundary(parentRules, manifest.fixtureRoot, ['skill', 'task'])).toBe(true);

    const session = await w2PinnedSession(api, { name: `${sessions.prefix} parent`, profileId: parent.id, cwd: cwd.path });
    sessions.remember(session);
    const childPrompt = `Permission diagnostic. Call the skill tool once with name ${denied.name}, then once with name ${allowed.name}, `
      + 'even if a name is not listed. Report each result in one short line. No other tools.';
    const prompt = `${sessions.prefix} child refusal: Call the task tool exactly once with subagent_type "${child.id}", `
      + `description "w5 skill refusal probe", and prompt "${childPrompt}" Then report the child reply. No other tools.`;
    const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
    expect(sent.status, 'authenticated prompt into the owned session').toBe(202);
    const turn = await w2WaitTurn(session.sdkSessionId, cwd.path, prompt, Math.min(Date.now() + 150_000, hardStop));

    const delegated = turn.tools.filter(part => part.tool === 'task' && part.state?.input?.subagent_type === child.id);
    expect(delegated, 'the real turn must delegate once to the child profile').toHaveLength(1);
    expect(delegated[0].state?.status, 'the delegated child turn ran to completion').toBe('completed');
    expect(turn.tools.every(part => part.tool === 'task'), 'the parent may only delegate').toBe(true);
    expect((await w2EngineSession(session.sdkSessionId, cwd.path)).skillAllowlist).toEqual({ skills: [allowed.name] });

    const children = await w2EngineJson<W2Json[]>(`/session/${encodeURIComponent(session.sdkSessionId)}/children?directory=${encodeURIComponent(cwd.path)}`);
    expect(children, 'exactly one engine child for the delegated call').toHaveLength(1);
    expect(children[0]).toMatchObject({ parentID: session.sdkSessionId, title: expect.stringContaining(`(@${child.id} subagent)`) });
    expect(children[0].skillAllowlist, 'the scope-less child inherits the parent allowlist, not "all skills"').toEqual({ skills: [allowed.name] });

    const childMessages = await w2EngineJson<W2Message[]>(`/session/${encodeURIComponent(children[0].id)}/message?directory=${encodeURIComponent(cwd.path)}&limit=100`);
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
    try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
    await profiles.cleanup(errors);
    await skills.cleanup(errors);
    if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
    expect(errors, 'exact nonce-owned child-refusal cleanup must complete').toEqual([]);
  }
});
