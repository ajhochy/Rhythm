import { lstatSync, realpathSync } from 'node:fs';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';
/** Test fixture only: shipped held UI + actual Electron signer/network, never a signer factory. */
import type { Locator, Page, Response, Route, Request } from '@playwright/test';
import type { OrgProposal, OrgProposalHumanApprovalChallenge } from '../../../src/gateway/org-proposals';
import { API, ObservedApi, expect, responseFor, expectedRevision } from '../feature-test';
import { aiSurfaces, openAiSurface, readAiCollection } from '../ai-surfaces';

type Owner = { ownerUserId: number };
export type HeldOrgDecision = { proposal: OrgProposal; action: 'approve' | 'revert';
  challenge: OrgProposalHumanApprovalChallenge; dialog: Locator; api?: ObservedApi; visibleRows?: OrgProposal[] };

/** Reuse transport emitted by the actual signed-in app, then prove its actual account. */
export async function observeOrgReviewOwner(page: Page, manifest: Owner) {
  expect(Number.isSafeInteger(manifest.ownerUserId) && manifest.ownerUserId > 0).toBe(true);
  expect(process.env.RHYTHM_QUALIFICATION_SANDBOX).toBe('1');
  expect(new URL(API).port).toBe('4098');
  const response = await openAiSurface(page, aiSurfaces.find(item => item.slug === 'review')!);
  expect(response.status()).toBe(200); expect(new URL(response.url()).origin).toBe(API);
  expect(Boolean(response.request().headers().authorization)).toBe(true);
  const api = ObservedApi.from(response);
  expect(await api.json<{ user: { id: number } }>('/auth/me')).toMatchObject({ user: { id: manifest.ownerUserId } });
  return { api, observedResponse: response, rows: await readAiCollection(response, aiSurfaces.find(item => item.slug === 'review')!) as OrgProposal[] };
}

async function exactBody(scope: Locator, review: OrgProposal['bodyReview']) {
  expect(review?.contentState, 'complete exact review must be displayed, never a held substitute').toBe('complete');
  if (review?.contentState !== 'complete') throw new Error('Actual complete body review required');
  for (const target of review.targets) {
    const section = scope.getByTestId(`body-target-${target.role}`);
    await expect(section).toContainText(target.title);
    for (const phase of ['before', 'after'] as const) {
      const state = target[phase], visible = state.body === null ? '(no managed file)' : state.body === '' ? '(empty instructions)' : state.body;
      expect(await section.getByTestId(`body-${target.role}-${phase}`).textContent()).toBe(visible);
      if (state.storedBody !== state.body)
        expect(await section.getByTestId(`body-${target.role}-${phase}-saved`).textContent()).toBe(state.storedBody ?? '(not set)');
      if (target.role !== 'recipe') {
        const phaseView = section.getByTestId(`body-${target.role}-${phase}`).locator('xpath=..');
        await expect(phaseView).toContainText(`Status: ${state.status}`);
        await expect(phaseView).toContainText(`Description: ${state.description ?? '(not set)'}`);
      }
    }
  }
  await expect(scope).toContainText('No agent profile receives a skill grant from this decision.');
}
const scalarText = (value: string | null, field: string) => value !== null ? value
  : field === 'corePermissionsJson' ? 'Use inherited defaults' : field === 'allowedDelegatesJson' ? 'No delegates configured' : '(not set)';
async function exactDecision(scope: Locator, row: OrgProposal, action: 'approve' | 'revert') {
  if (action === 'revert') {
    const review = row.rollbackReview; expect(review).toBeTruthy();
    if (!review) throw new Error('Actual complete rollback review required');
    if ('kind' in review) await exactBody(scope, review);
    else {
      expect(await scope.getByTestId('rollback-current-value').textContent()).toBe(scalarText(review.currentValue, review.field));
      expect(await scope.getByTestId('rollback-restored-value').textContent()).toBe(scalarText(review.restoredValue, review.field));
      if (review.targetType === 'scheduled_task' && 'currentNextRunAt' in review) {
        expect(await scope.getByTestId('rollback-current-next-run').textContent()).toBe(review.currentNextRunAt ?? '(not scheduled)');
        expect(await scope.getByTestId('rollback-restored-next-run').textContent()).toBe(review.restoredNextRunAt);
      }
    }
  } else if (row.bodyReview) await exactBody(scope, row.bodyReview);
  else if (row.generatedSkillReview) {
    const review = row.generatedSkillReview; expect(review.contentState).toBe('complete');
    if (review.contentState !== 'complete') throw new Error('Prepare the exact generated action before approving');
    expect(await scope.getByTestId('generated-skill-description').textContent()).toBe(review.description ?? 'No description');
    expect(await scope.getByTestId('generated-skill-prior').textContent()).toBe(review.priorBody ?? 'New skill; no prior instructions.');
    expect(await scope.getByTestId('generated-skill-reviewed').textContent()).toBe(review.reviewedBody ?? 'Disable this draft; no replacement instructions.');
    const action = {create:'Create skill',refine:'Refine skill','promote-legacy':'Promote existing draft','replace-legacy':'Replace existing draft','disable-legacy':'Disable existing draft'}[review.action];
    await expect(scope.getByTestId('generated-skill-review')).toContainText(review.skillName);
    expect(await scope.getByTestId('generated-skill-action').textContent()).toBe(`${action} · Resulting status: ${review.resultingStatus}`);
  } else {
    if (row.kind === 'tool-install' || !row.changeJson) throw new Error('This helper requires an actual ordinary public change; tool safety has its own held UI');
    expect(await scope.getByTestId('proposal-change-raw').textContent()).toBe(row.changeJson);
  }
}

/** Caller opens the actual selected card/filter. The held copy is public review text, never authority. */
export async function holdDisplayedOrgDecision(page: Page, owner: Owner, shown: OrgProposal, action: 'approve' | 'revert'): Promise<HeldOrgDecision> {
  const proposal = structuredClone(shown);
  expect(proposal.ownerUserId, 'only the explicit synthetic manifest owner').toBe(owner.ownerUserId);
  const challenge = action === 'approve' ? proposal.humanApprovalChallenge : proposal.humanRollbackChallenge;
  expect(challenge, 'fresh server challenge required').toBeTruthy();
  if (!challenge) throw new Error('Actual displayed challenge is unavailable');
  const details = page.getByTestId(`proposal-${proposal.id}-details`); await expect(details).toBeVisible();
  // Rollback contents live in its held dialog; ordinary apply text is visible in both places.
  if (action === 'approve') await exactDecision(details, proposal, action);
  await expect(page.getByTestId(`proposal-${action}-${proposal.id}`)).toBeEnabled();
  await page.getByTestId(`proposal-${action}-${proposal.id}`).click();
  const dialog = page.getByTestId(action === 'revert' ? 'proposal-revert-dialog' : 'proposal-confirm-dialog');
  await expect(dialog).toBeVisible(); await exactDecision(dialog, proposal, action);
  return { proposal, action, challenge, dialog };
}

/** Compare only public proof fields; never include raw signature/header in an assertion diff. */
export function assertHeldOrgRequest(response: Response, held: HeldOrgDecision, expectedStatus = 200) {
  expect(new URL(response.url()).origin).toBe(API); expect(response.status()).toBe(expectedStatus);
  const request = response.request(), body = request.postDataJSON() as Record<string, unknown>;
  expect(body.proposalRevision).toBe(held.challenge.proposalRevision);
  expect(body.decisionNonce).toBe(held.challenge.decisionNonce); expect(body.payloadDigest).toBe(held.challenge.payloadDigest);
  expect(typeof body.signature === 'string' && body.signature.length > 0).toBe(true);
  expect(Boolean(request.headers()['x-rhythm-human-approval'])).toBe(true);
  expect(Object.hasOwn(body, 'decidedByUserId')).toBe(false);
  expect(Object.keys(body).sort()).toEqual((held.action === 'approve' && held.proposal.preReviewEvaluation
    ? ['proposalRevision','decisionNonce','payloadDigest','signature','expectedEvaluationId','originalHash','finalCandidateHash']
    : ['proposalRevision','decisionNonce','payloadDigest','signature']).sort());
  if (expectedStatus === 200 && held.action === 'approve' && held.proposal.preReviewEvaluation) {
    const proof = held.proposal.preReviewEvaluation;
    expect({expectedEvaluationId:body.expectedEvaluationId,finalCandidateHash:body.finalCandidateHash,originalHash:body.originalHash})
      .toEqual({expectedEvaluationId:proof.evaluationId,finalCandidateHash:proof.finalCandidateHash,originalHash:proof.originalHash});
  }
}
export async function confirmHeldOrgDecision(page: Page, held: HeldOrgDecision, expectedStatus = 200, doubleClick = false) {
  await exactDecision(held.dialog, held.proposal, held.action);
  const pending = responseFor(page, 'POST', `/agent-org-proposals/${held.proposal.id}/${held.action}`);
  const button = held.dialog.getByTestId(held.action === 'revert' ? 'proposal-revert-confirm' : 'proposal-confirm');
  if (doubleClick) await button.dblclick(); else await button.click();
  const response = await pending; assertHeldOrgRequest(response, held, expectedStatus); return response;
}

/** Named sibling to legacy token-file fixtures. Validates the same private root/account. */
export async function observePrivateActor(page: Page) {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath).toBeTruthy();
  if (!manifestPath) throw new Error('Explicit disposable synthetic fixture required');
  const {manifest} = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor).toBeDefined(); expect(manifest.publicUserSeed.email).toMatch(/\.invalid$/);
  expect(realpathSync(manifest.dbPath)).toBe(manifest.dbPath);
  const root = realpathSync(manifest.fixtureRoot), info = lstatSync(root);
  expect(root.startsWith('/private/tmp/') && info.isDirectory() && !info.isSymbolicLink()
    && info.uid === process.getuid?.() && (info.mode & 0o777) === 0o700).toBe(true);
  const observed = await observeOrgReviewOwner(page, manifest);
  expect(await observed.api.json<{user:{id:number;email:string}}>('/auth/me')).toMatchObject({user:{id:manifest.ownerUserId,email:manifest.publicUserSeed.email}});
  return {manifest,manifestPath,root,...observed};
}
export async function holdOrgDecision(page: Page, owner: Owner, id: string, action: 'approve'|'revert') {
  const pending = responseFor(page, 'GET', '/agent-org-proposals');
  await page.getByTestId('review-refresh').click();
  const response = await pending; expect(response.status()).toBe(200); expect(new URL(response.url()).origin).toBe(API);
  const rows = await response.json() as OrgProposal[], row = rows.find(item=>item.id===id);
  if (!row) throw new Error('Exact owned review row unavailable in current filter');
  await page.getByTestId(`proposal-${id}`).click();
  return {...await holdDisplayedOrgDecision(page,owner,row,action),api:ObservedApi.from(response),visibleRows:rows};
}

type EvaluationProof = {evaluationId:string;originalHash:string;finalCandidateHash:string};
/** Only the five declared negative attempts use this case-local real-network forwarding seam. */
async function stageSignedApproval(page: Page, held: HeldOrgDecision, rewrite?: {targetId:string;proof:EvaluationProof}) {
  expect(held.action).toBe('approve'); expect(held.proposal.preReviewEvaluation?.status).toBe('qualified');
  if (!held.api) throw new Error('Observed owned review transport required');
  const targetId = rewrite?.targetId ?? held.proposal.id;
  if (rewrite) {
    expect(targetId).not.toBe(held.proposal.id);
    expect(held.visibleRows?.find(row=>row.id===targetId)).toMatchObject({ownerUserId:held.proposal.ownerUserId,preReviewEvaluation:null});
    expect(Object.keys(rewrite.proof).sort()).toEqual(['evaluationId','finalCandidateHash','originalHash']);
  }
  const sourcePath=`/agent-org-proposals/${held.proposal.id}/approve`, targetPath=`/agent-org-proposals/${targetId}/approve`;
  const pattern=API+sourcePath; let release!:(forward:boolean)=>void, entered=false, settled=false, forwarded=false, wireClosed=false;
  const gate=new Promise<boolean>(resolve=>{release=resolve;});
  let resolveResponse!:(response:Response)=>void, rejectResponse!:(error:Error)=>void;
  const response=new Promise<Response>((resolve,reject)=>{resolveResponse=resolve;rejectResponse=reject;});
  const responseTimer=setTimeout(()=>rejectResponse(new Error('Owned approval response deadline; retain fixture')),30000);
  void response.catch(()=>undefined); // Abandoned owned requests are settled in abort(), never unhandled.
  const ownedRequest=(request:Request)=>request.method()==='POST' && new URL(request.url()).origin===API
    && [sourcePath,targetPath].includes(new URL(request.url()).pathname);
  const onResponse=(result:Response)=>{if(ownedRequest(result.request())){wireClosed=true;clearTimeout(responseTimer);resolveResponse(result);}};
  const onFailure=(request:Request)=>{if(ownedRequest(request)){wireClosed=true;clearTimeout(responseTimer);rejectResponse(new Error('Owned paused request was aborted'));}};
  page.on('response',onResponse);page.on('requestfailed',onFailure);
  const handler=async(route:Route)=>{
    try {
      const request=route.request(),body=request.postDataJSON() as Record<string,unknown>;
      expect(ownedRequest(request)).toBe(true);expect(new URL(request.url()).pathname).toBe(sourcePath);
      expect(body.proposalRevision).toBe(held.challenge.proposalRevision);expect(body.decisionNonce).toBe(held.challenge.decisionNonce);expect(body.payloadDigest).toBe(held.challenge.payloadDigest);
      expect(typeof body.signature==='string' && body.signature.length>0 && Boolean(request.headers()['x-rhythm-human-approval'])).toBe(true);
      entered=true;
      if (!await gate) {await route.abort('failed');return;}
      forwarded=true;
      if(rewrite) await route.continue({url:API+targetPath,postData:JSON.stringify({...body,expectedEvaluationId:rewrite.proof.evaluationId,originalHash:rewrite.proof.originalHash,finalCandidateHash:rewrite.proof.finalCandidateHash})});
      else await route.continue(); // Actual retired request is delivered unchanged to the real API.
    } catch(error) {rejectResponse(error instanceof Error?error:new Error('Owned route validation failed'));await route.abort('failed').catch(()=>undefined);}
  };
  await page.route(pattern,handler,{times:1});
  const cleanup=async()=>{clearTimeout(responseTimer);page.off('response',onResponse);page.off('requestfailed',onFailure);await page.unroute(pattern,handler);};
  try {await held.dialog.getByTestId('proposal-confirm').click();await expect.poll(()=>entered,{timeout:10000}).toBe(true);}
  catch(error){release(false);if(!entered){rejectResponse(new Error('Native request did not reach the owned route; late request remains default-aborted'));clearTimeout(responseTimer);page.off('response',onResponse);page.off('requestfailed',onFailure);/* Keep the one-shot default-abort route: a late native request must never apply. */throw error;}await response.catch(()=>undefined);await cleanup();throw error;}
  return {
    async finish(){
      try {
        // A normal paused request may leave only after real retirement; no successful apply merely harvests a capability.
        const rows=await held.api!.json<OrgProposal[]>(`/agent-org-proposals?status=${rewrite?'proposed':'revision-requested'}`);
        expect(rows.find(row=>row.id===targetId)).toMatchObject({ownerUserId:held.proposal.ownerUserId,status:rewrite?'proposed':'revision-requested',...(rewrite?{preReviewEvaluation:null}:{})});
        release(true);const actual=await response;assertHeldOrgRequest(actual,held,409);
        expect(new URL(actual.url()).pathname).toBe(targetPath);
        if(rewrite){const sent=actual.request().postDataJSON();expect({evaluationId:sent.expectedEvaluationId,originalHash:sent.originalHash,finalCandidateHash:sent.finalCandidateHash}).toEqual(rewrite.proof);}
        settled=true;return actual;
      } finally {if(!settled)release(false);await response.catch(()=>undefined);await cleanup();if(forwarded&&!wireClosed)throw new Error('Owned HTTP closure unverified; retain fixture');}
    },
    async abort(){if(!settled){release(false);await response.catch(()=>undefined);await cleanup();if(forwarded&&!wireClosed)throw new Error('Owned HTTP closure unverified; retain fixture');settled=true;}},
  };
}
export async function rejectMalformedEvaluationInUi(page:Page,held:HeldOrgDecision,targetId:string,proof:EvaluationProof){
  const attempt=await stageSignedApproval(page,held,{targetId,proof});try{return await attempt.finish();}finally{await attempt.abort();}
}
export const pauseHeldApprovalUntilRetired=(page:Page,held:HeldOrgDecision)=>stageSignedApproval(page,held);
