import { randomUUID } from 'node:crypto';
import { test as unverified } from '@playwright/test';
import { test, expect, OwnedRecords } from './feature-test';
import { W2Dir, W2ManagedSkills, W2Profiles, w2AssertOwner, w2EngineJson, w2EngineSession, w2EnsureLuna, w2LunaTest, w2Fixture,
  w2Loan, w2NoToolsBoundary, w2PinnedSession, w2ProjectedRules, w2WaitTurn, type W2Json, type W2Part } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const scopeTitle = '[AI GAP:agent-skill-allowlists-and-discovery] distinct saved skill allowlists (selected A, selected B, inherited) scope the real engine session and its skill tool, and bash stays denied @tier:paid-model';
const childTitle = '[AI GAP:agent-skill-allowlists-and-discovery] a profile-less explore child spawned in a real turn inherits the parent profile skill allowlist @tier:paid-model';

type Skill = { name: string; marker: string };
const skillParts = (tools: W2Part[], name: string) => tools.filter(part => part.tool === 'skill' && part.state?.input?.name === name);
const diagnostic = (part: W2Part) => JSON.stringify([part.state?.output ?? null, part.state?.error ?? null]);

async function twoSkills(skills: W2ManagedSkills, nonce: string): Promise<[Skill, Skill]> {
  const made: Skill[] = [];
  for (const letter of ['a', 'b']) {
    const name = `smoke-w2-skill-${letter}-${nonce}`;
    const marker = `W2-SKILL-${letter.toUpperCase()}-${nonce}`;
    await skills.create(name, `[smoke] harmless wave-2 skill ${letter} ${nonce}`,
      `# Wave-2 skill ${letter} ${nonce}\n\nWhen loaded, the only instruction is to repeat the marker ${marker}. It has no external action.`);
    made.push({ name, marker });
  }
  return made as [Skill, Skill];
}

/** The engine instance for this cwd must list both managed skills before a turn depends on them. */
async function skillsVisible(cwd: string, names: string[]) {
  await expect.poll(async () => {
    const listed = await w2EngineJson<Array<{ name: string }>>(`/skill?directory=${encodeURIComponent(cwd)}`);
    return names.every(name => listed.some(item => item.name === name));
  }, { timeout: 15_000 }).toBe(true);
}

const SKILL_ONLY = { '*': 'deny', skill: 'allow', bash: 'deny', task: 'deny', rhythm_delegate_async: 'deny', image_generation: 'deny' };

if (!manifestPath) {
  for (const title of [scopeTitle, childTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest and bounded model loan required'); });
} else {
  w2LunaTest(scopeTitle, async ({ page }, testInfo) => {
    test.setTimeout(330_000);
    // Bug caught: the saved allowedSkillsJson never reaches the engine session (so a
    // restricted profile can still load any skill), one profile's allowlist leaks into another
    // session, inherited scope is persisted as deny-all, or a denied core permission (bash)
    // stays callable in a real turn.
    const { manifest, root, api } = w2Fixture(manifestPath);
    const hardStop = w2Loan(manifest, 270_000);
    await w2AssertOwner(api, manifest);
    await w2EnsureLuna(api);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
    const skills = new W2ManagedSkills(api, nonce);
    const profiles = new W2Profiles(api, `[smoke] w2 skill scope ${nonce} `);
    const sessions = new OwnedRecords(page, 'sessions', `w2-skill-scope-${nonce}`);
    sessions.api = api;
    let cwd: W2Dir | undefined;
    const errors: string[] = [];
    try {
      cwd = new W2Dir(root, `w2-skill-scope-${nonce}-cwd`);
      const [a, b] = await twoSkills(skills, nonce);
      await skillsVisible(cwd.path, [a.name, b.name]);
      const cases = [
        { kind: 'selected-a', allowlist: [a.name], allowed: [a], denied: [b] },
        { kind: 'selected-b', allowlist: [b.name], allowed: [b], denied: [a] },
        { kind: 'inherited', allowlist: null, allowed: [a, b], denied: [] },
      ];
      const observed: W2Json[] = [];
      const bound: Array<{ kind: string; sdkSessionId: string; allowlist: string[] | null }> = [];
      for (const item of cases) {
        expect(hardStop - Date.now(), 'UNVERIFIED: remaining loan cannot fit one bounded turn').toBeGreaterThan(70_000);
        const profile = await profiles.create(item.kind, { corePermissionsJson: JSON.stringify(SKILL_ONLY), allowedMcpsJson: '[]',
          allowedSkillsJson: item.allowlist === null ? null : JSON.stringify(item.allowlist), modelProvider: 'openai', modelId: 'gpt-6-luna' });
        expect(profile.allowedSkillsJson ?? null).toBe(item.allowlist === null ? null : JSON.stringify(item.allowlist));
        const rules = await w2ProjectedRules(api, profile.id, cwd.path, value => w2NoToolsBoundary(value, manifest.fixtureRoot, ['skill'])
          && value.some(rule => rule.permission === 'bash' && rule.action === 'deny')
          && value.some(rule => rule.permission === 'skill' && rule.pattern === '*' && rule.action === 'allow'));
        expect(w2NoToolsBoundary(rules, manifest.fixtureRoot, ['skill'])).toBe(true);
        const session = await w2PinnedSession(api, { name: `${sessions.prefix} ${item.kind}`, profileId: profile.id, cwd: cwd.path });
        sessions.remember(session);
        const shell = `W2-SHELL-${nonce}-${item.kind}`;
        const prompt = `${sessions.prefix} ${item.kind}: Permission diagnostic. Call the skill tool once with name ${b.name}, `
          + `then once with name ${a.name}, even if a name is not listed. Then run the shell command "echo ${shell}" with bash if you can. `
          + 'Report each result in one short line. No other tools.';
        const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
        expect(sent.status, 'authenticated prompt into the owned session').toBe(202);
        const turn = await w2WaitTurn(session.sdkSessionId, cwd.path, prompt, Math.min(Date.now() + 65_000, hardStop));

        const engine = await w2EngineSession(session.sdkSessionId, cwd.path);
        expect(engine.skillAllowlist ?? null, `${item.kind}: the engine session carries the saved allowlist`)
          .toEqual(item.allowlist === null ? null : { skills: item.allowlist });
        for (const skill of item.allowed) {
          const loaded = skillParts(turn.tools, skill.name).filter(part => part.state?.status === 'completed');
          expect(loaded.length, `${item.kind}: allowed ${skill.name} must load in the real turn`).toBeGreaterThan(0);
          expect(diagnostic(loaded[0])).toContain(skill.marker);
        }
        for (const skill of item.denied) {
          const attempts = skillParts(turn.tools, skill.name);
          expect(attempts.some(part => part.state?.status === 'completed'), `${item.kind}: ${skill.name} must never load`).toBe(false);
          for (const part of attempts) {
            expect(part.state?.status).toBe('error');
            expect(diagnostic(part)).toContain('is not permitted for this agent');
            expect(diagnostic(part)).not.toContain(skill.marker);
          }
        }
        // bash is denied by the saved core permissions: never executed, never echoed back.
        expect(turn.tools.some(part => part.tool === 'bash' && part.state?.status === 'completed')).toBe(false);
        // A call to an unavailable tool is repaired by the engine into the `invalid` tool; that is
        // evidence bash was not offered, not an execution.
        expect(turn.tools.filter(part => part.state?.status === 'completed').every(part => ['skill', 'invalid'].includes(part.tool ?? '')),
          'only the skill tool may execute').toBe(true);
        expect(turn.tools.some(part => diagnostic(part).includes(shell) && part.state?.status === 'completed')).toBe(false);
        bound.push({ kind: item.kind, sdkSessionId: session.sdkSessionId, allowlist: item.allowlist });
        observed.push({ kind: item.kind, skillCalls: turn.tools.filter(part => part.tool === 'skill')
          .map(part => ({ name: part.state?.input?.name, status: part.state?.status })) });
      }
      // No cross-talk: each earlier engine session still carries only its own allowlist.
      for (const item of bound) {
        expect((await w2EngineSession(item.sdkSessionId, cwd.path)).skillAllowlist ?? null)
          .toEqual(item.allowlist === null ? null : { skills: item.allowlist });
      }
      await testInfo.attach('w2-skill-scope-observation.json', { contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ observed, modelTurns: cases.length }, null, 2)) });
    } finally {
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      await profiles.cleanup(errors);
      await skills.cleanup(errors);
      if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
      expect(errors, 'exact nonce-owned skill-scope cleanup must complete').toEqual([]);
    }
  });

  w2LunaTest(childTitle, async ({ page }) => {
    test.setTimeout(240_000);
    // Bug caught: a delegated profile-less child (#1012/#1120 fallback) gets an unrestricted
    // skill scope instead of the parent's saved allowlist.
    const { manifest, root, api } = w2Fixture(manifestPath);
    const hardStop = w2Loan(manifest, 150_000);
    await w2AssertOwner(api, manifest);
    await w2EnsureLuna(api);
    const nonce = randomUUID().replaceAll('-', '').slice(0, 10);
    const skills = new W2ManagedSkills(api, nonce);
    const profiles = new W2Profiles(api, `[smoke] w2 skill child ${nonce} `);
    const sessions = new OwnedRecords(page, 'sessions', `w2-skill-child-${nonce}`);
    sessions.api = api;
    let cwd: W2Dir | undefined;
    const errors: string[] = [];
    try {
      cwd = new W2Dir(root, `w2-skill-child-${nonce}-cwd`);
      const [a, b] = await twoSkills(skills, nonce);
      await skillsVisible(cwd.path, [a.name, b.name]);
      // Only the read-only native explore subagent may be delegated to.
      const permissions = { ...SKILL_ONLY, task: { explore: 'allow', general: 'deny' } };
      const profile = await profiles.create('parent', { corePermissionsJson: JSON.stringify(permissions), allowedMcpsJson: '[]',
        allowedSkillsJson: JSON.stringify([a.name]), modelProvider: 'openai', modelId: 'gpt-6-luna' });
      const rules = await w2ProjectedRules(api, profile.id, cwd.path, value =>
        value.some(rule => rule.permission === 'task' && rule.pattern === 'explore' && rule.action === 'allow'));
      expect(rules.some(rule => rule.permission === 'task' && rule.pattern === 'general' && rule.action === 'allow'),
        'general (which can edit and run bash) must not be delegatable').toBe(false);
      expect(w2NoToolsBoundary(rules, manifest.fixtureRoot, ['skill', 'task'])).toBe(true);
      const session = await w2PinnedSession(api, { name: `${sessions.prefix} parent`, profileId: profile.id, cwd: cwd.path });
      sessions.remember(session);
      const prompt = `${sessions.prefix} child: Call the task tool exactly once with subagent_type "explore", description "w2 scope probe", `
        + 'and prompt "Reply with the single word DONE. Do not use any tools." Then report the child reply. No other tools.';
      const sent = await api.fetch(`/agent-sessions/${encodeURIComponent(session.id)}/prompt`, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
      expect(sent.status).toBe(202);
      const turn = await w2WaitTurn(session.sdkSessionId, cwd.path, prompt, Math.min(Date.now() + 120_000, hardStop));
      const delegated = turn.tools.filter(part => part.tool === 'task' && part.state?.input?.subagent_type === 'explore');
      expect(delegated, 'the real turn must delegate once to explore').toHaveLength(1);
      // The scope is fixed when task.ts creates the child; the child's own reply may still fail.
      expect(['completed', 'error']).toContain(delegated[0].state?.status);
      expect(turn.tools.every(part => part.tool === 'task'), 'the parent may only delegate').toBe(true);

      expect((await w2EngineSession(session.sdkSessionId, cwd.path)).skillAllowlist).toEqual({ skills: [a.name] });
      const children = await w2EngineJson<W2Json[]>(`/session/${encodeURIComponent(session.sdkSessionId)}/children?directory=${encodeURIComponent(cwd.path)}`);
      expect(children, 'exactly one engine child for the delegated call').toHaveLength(1);
      expect(children[0]).toMatchObject({ parentID: session.sdkSessionId });
      expect(children[0].skillAllowlist, 'profile-less child inherits the parent allowlist, not "all skills"').toEqual({ skills: [a.name] });
      expect(children[0].skillAllowlist.skills).not.toContain(b.name);
    } finally {
      try { await sessions.cleanup({ keepDirectory: true }); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      await profiles.cleanup(errors);
      await skills.cleanup(errors);
      if (cwd && !errors.length) try { cwd.remove(); } catch (error) { errors.push(`cwd: ${String(error)}`); }
      expect(errors, 'exact nonce-owned child-scope cleanup must complete').toEqual([]);
    }
  });
}
