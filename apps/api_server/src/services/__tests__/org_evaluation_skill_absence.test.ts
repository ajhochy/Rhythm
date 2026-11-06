import {withBodyCopiedWorker} from '../../__tests__/helpers/body_copied_worker_fixture';
import {authorizeIsolatedOrgProposalApplication} from '../../security/org_proposal_human_authority';
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import Database from 'better-sqlite3';
import { retiredSkillUnavailableEvent, skillNotFoundEvent, unpublishedOrgSkillEvent } from '../org_evaluation_skill_absence';
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import { AgentSkillsRepository } from '../../repositories/agent_skills_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { registerAllProposalAppliers } from '../org_proposal_appliers_wiring';
import { applyApprovedProposalAsync } from '../org_proposal_apply_service';
import { readManagedSkillBytes, writeManagedSkill } from '../rhythm_managed_skills';
import { captureOrgPublicationStateAsync } from '../org_evaluation_publication_state';
import { startOrgEvaluationPublishReceiverAsync } from '../org_evaluation_publish_receiver';
import { createHash } from 'node:crypto';
import {join} from 'node:path';

it('proves copied skill retirement and private unpublication only with exact engine denial', async () => {
  await withBodyCopiedWorker((_source,config)=>{
    const previousManaged=process.env.RHYTHM_MANAGED_SKILLS_DIR;process.env.RHYTHM_MANAGED_SKILLS_DIR=join(config,'skills');
    try{
      const skills=new AgentSkillsRepository();
      const survivor=skills.create({title:'scratch-survivor',body:'Before',status:'active'}),retired=skills.create({title:'scratch-retired',body:'Retire me',status:'active'});
      writeManagedSkill({name:survivor.title,body:survivor.body!});writeManagedSkill({name:retired.title,body:retired.body!});return {survivor,retired};
    }finally{if(previousManaged===undefined)delete process.env.RHYTHM_MANAGED_SKILLS_DIR;else process.env.RHYTHM_MANAGED_SKILLS_DIR=previousManaged;}
  },async({db,seed:{survivor,retired}})=>{
    registerAllProposalAppliers();
    const skills = new AgentSkillsRepository();
    const changeJson = JSON.stringify({ survivorSkillId: survivor.id, retiredSkillId: retired.id,
      priorSurvivorBody: survivor.body, priorRetiredBody: retired.body, revisedBody: 'Merged body' });
    const receiptOnly = { type: 'tool', tool: 'skill', callID: 'receipt-only-call',
      state: { status: 'error', input: { name: retired.title },
        error: `Tool execution failed: Skill "${retired.title}" not found. Available skills: scratch-survivor` } };
    const errorPart = { id: 'part-real-engine-call-1', sessionID: 'engine-session-1', messageID: 'engine-message-1',
      type: 'tool', tool: 'skill', callID: 'real-engine-call-1',
      state: { status: 'error', input: { name: retired.title },
        error: `Tool execution failed: Skill "${retired.title}" not found. Available skills: scratch-survivor`,
        time: { start: 1, end: 2 } } };
    const check = (historyParts: unknown[]) => retiredSkillUnavailableEvent({ db,
      targetRef: `skill:${survivor.id}`, changeJson, historyParts, readManagedBytes: readManagedSkillBytes });
    assert.equal(check([errorPart]), null, 'pre-apply cannot claim absent skill');
    const repo = new AgentOrgProposalsRepository();
    const proposal = await repo.createAsync({ kind: 'consolidate-skill', targetRef: `skill:${survivor.id}`,
      title: 'Scratch consolidation', risk: 'high', changeJson });
    const result = await applyApprovedProposalAsync({ proposal, authority:authorizeIsolatedOrgProposalApplication(db,proposal),decidedByUserId: 0, proposalsRepo: repo,
      finalizePostApply: async () => null, measure: async () => 'skipped' });
    assert.equal(result.kind, 'applied');
    assert.equal(skills.getById(retired.id)?.status, 'retired');
    assert.equal(readManagedSkillBytes(retired.title), null);
    assert.equal(check([]), null, 'DB and file absence alone cannot claim engine denial');
    assert.equal(check([{ ...errorPart, state: { ...errorPart.state, error: 'Generic failure' } }]), null);
    assert.equal(check([{ ...errorPart, state: { ...errorPart.state, status: 'completed' } }]), null);
    // Bug this catches: a receipt-shaped error without persisted ToolPart identity could qualify a retired skill without an engine denial.
    assert.equal(check([receiptOnly]), null);
    assert.equal(check([errorPart])?.kind, 'retired-skill-unavailable');
    writeManagedSkill({ name: retired.title, body: 'Unexpectedly restored' });
    assert.equal(check([errorPart]), null, 'reappearing managed bytes invalidate denial');

    const name = 'scratch-org-skill';
    const receiver = await startOrgEvaluationPublishReceiverAsync({ expectedSkillName: name,
      action: 'unpublish', expectedBodyHash: createHash('sha256').update('').digest('hex'),
      token: 'a'.repeat(64), initialPublishedBody: 'Original published skill' });
    try {
      const original = await captureOrgPublicationStateAsync({ skillName: name, baseURL: receiver.baseURL });
      assert.equal(original.published, true);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', ...(await receiver.observations()), historyParts: [] }), null);
      const deletion = await fetch(`${receiver.baseURL}/org-skills/${name}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${'a'.repeat(64)}` } });
      assert.equal(deletion.status, 204);
      const after = await captureOrgPublicationStateAsync({ skillName: name, baseURL: receiver.baseURL });
      assert.equal(after.published, false);
      const workerReadback = await fetch(`${receiver.baseURL}/org-skills/${name}/SKILL.md`,
        { headers: { 'X-Rhythm-Evaluation-Verify': '1' } });
      assert.equal(workerReadback.status, 404);
      // This unmarked catalog read represents the engine HTTP client, while
      // captureOrgPublicationStateAsync supplied the worker readback marker.
      const engineIndex = await fetch(`${receiver.baseURL}/org-skills/index.json`);
      assert.equal(engineIndex.status, 200);
      const engineCatalog = await engineIndex.json() as { skills?: Array<{ name?: string }> };
      const catalogSkillNames = engineCatalog.skills?.map((skill) => skill.name).filter((name): name is string =>
        typeof name === 'string') ?? [];
      assert.deepEqual(catalogSkillNames, []);
      const observations = await receiver.observations();
      const deletedAt = observations.requests.findIndex((entry) => entry.method === 'DELETE' && entry.status === 204);
      const recordedCatalog = observations.requests.find((entry, index) => index > deletedAt && entry.client === 'engine'
        && entry.method === 'GET' && entry.path === '/org-skills/index.json');
      assert.deepEqual(recordedCatalog?.catalogSkillNames, catalogSkillNames);
      const unavailablePart = { id: 'part-real-engine-call-2', sessionID: 'engine-session-2', messageID: 'engine-message-2',
        type: 'tool', tool: 'skill', callID: 'real-engine-call-2',
        state: { status: 'error', input: { name }, error: `Skill "${name}" not found. Available skills: none`,
          time: { start: 3, end: 4 } } };
      // Bug this catches: a delete/readback/catalog request sequence could qualify without an actual terminal engine Skill denial.
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests, historyParts: [] }), null);
      // Bug this catches: the receiver dropped the engine's response-derived catalog, leaving strict unpublish proof inconclusive.
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests, historyParts: [unavailablePart] })?.kind,
      'org-skill-unavailable');
      const catalogMissingRequests = observations.requests.map((entry) => {
        if (entry.client !== 'engine' || entry.method !== 'GET' || entry.path !== '/org-skills/index.json') return entry;
        const { catalogSkillNames: _catalogSkillNames, ...withoutCatalog } = entry;
        return withoutCatalog;
      });
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: catalogMissingRequests, historyParts: [unavailablePart] }), null,
      'an engine index status without the response-derived catalog cannot prove absence');
      const catalogStillPresentRequests = observations.requests.map((entry) => entry.client === 'engine' &&
        entry.method === 'GET' && entry.path === '/org-skills/index.json'
        ? { ...entry, catalogSkillNames: [name] } : entry);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: catalogStillPresentRequests, historyParts: [unavailablePart] }), null);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests, historyParts: [{ ...unavailablePart,
          state: { ...unavailablePart.state, error: 'Generic model-written failure' } }] }), null);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests.filter((entry) => entry.client !== 'engine'), historyParts: [unavailablePart] }), null);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests.filter((entry) => entry.client !== 'worker-verifier'), historyParts: [unavailablePart] }), null);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: null,
        requests: observations.requests.filter((entry, index) => index <= deletedAt || entry.client !== 'engine'),
        historyParts: [unavailablePart] }), null,
        'a catalog read before deletion cannot prove post-delete engine state');
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'publish', ...observations, historyParts: [unavailablePart] }), null);
      assert.equal(unpublishedOrgSkillEvent({ name, action: 'unpublish', publishedBody: 'stale',
        requests: observations.requests, historyParts: [unavailablePart] }), null);
      assert.equal(skillNotFoundEvent([unavailablePart], name)?.kind, 'skill-unavailable');
      // Bug this catches: the fork's exact allowlist denial was ignored, so a retired skill could never supply negative engine evidence.
      assert.equal(skillNotFoundEvent([{ ...unavailablePart, state: { ...unavailablePart.state,
        error: `Tool execution failed: Skill "${name}" is not permitted for this agent. It is outside the agent's allowed skills.` } }], name)?.kind,
      'skill-unavailable');
      assert.equal(skillNotFoundEvent([{ ...unavailablePart, state: { ...unavailablePart.state,
        error: `Skill "${name}" is not permitted for this agent.` } }], name), null);
    } finally { await receiver.close(); }
  });
}, 30_000);
