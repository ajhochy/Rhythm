import {expect,test,type Page} from '@playwright/test';
const challenge={proposalRevision:4,decisionNonce:`org_4_${'a'.repeat(32)}`,payloadDigest:'a'.repeat(64)};
const state={body:'Current <instructions>\nKeep exact spaces.  ',description:'File description',storedBody:'Different saved text',status:'active',managedFile:'present'};
const bodyReview={kind:'exact-body-review-v1',contentState:'complete',action:'refine-skill',implicitProfileGrant:false,targets:[{role:'skill',title:'Exact procedure',before:state,after:{...state,body:'Result <instructions>\nKeep this exact ending.\n',storedBody:'Result <instructions>\nKeep this exact ending.\n'}}]};
async function installBodyReview(page:Page,mode:'apply'|'restore'|'invalid'|'consolidate'|'applied-recipe'|'applied-consolidation'='apply'){
 const inverse={...bodyReview,action:'restore-consolidation',targets:[{...bodyReview.targets[0],role:'survivor',before:bodyReview.targets[0].after,after:bodyReview.targets[0].before},{...bodyReview.targets[0],role:'retired',title:'Other procedure',before:{...state,body:null,status:'retired',managedFile:'absent'},after:state}]};
 const consolidation={...bodyReview,action:'consolidate-skill',targets:[{...bodyReview.targets[0],role:'survivor'},{...bodyReview.targets[0],role:'retired',title:'Other procedure',after:{...state,body:null,status:'retired',managedFile:'absent'}}]};
 const recipeState={body:'[\"Current step\"]',storedBody:'[\"Current step\"]',description:null,status:'not-applicable',managedFile:'not-applicable'};
 const recipeReview={...bodyReview,action:'refine-recipe',targets:[{role:'recipe',title:'Exact recipe',before:recipeState,after:{...recipeState,body:'[\"Reviewed step\"]',storedBody:'[\"Reviewed step\"]'}}]};
 let row:Record<string,unknown>={id:'body-row',title:'Review exact procedure',kind:mode==='restore'||mode==='consolidate'?'consolidate-skill':'refine-skill',risk:'high',status:mode==='restore'?'measuring':'proposed',ownerUserId:1,
 bodyReview:mode==='consolidate'?consolidation:mode==='invalid'?{kind:'exact-body-review-v1',contentState:'expansion-required',action:'refine-skill'}:bodyReview,humanApprovalChallenge:challenge,
 ...(mode==='restore'?{rollbackReview:inverse,humanRollbackChallenge:challenge}:{})};
 if(mode==='applied-recipe')row={...row,kind:'refine-recipe',status:'applied',bodyReview:recipeReview,humanApprovalChallenge:null,rollbackReview:{...recipeReview,action:'restore-recipe',targets:recipeReview.targets.map(target=>({...target,before:target.after,after:target.before}))},humanRollbackChallenge:challenge};
 if(mode==='applied-consolidation')row={...row,kind:'consolidate-skill',status:'applied',bodyReview:consolidation,humanApprovalChallenge:null,rollbackReview:inverse,humanRollbackChallenge:challenge};
 const posts:unknown[]=[];
 await page.addInitScript(()=>{const w=window as unknown as {__bodySigns:unknown[];rhythmShell:unknown};w.__bodySigns=[];w.rhythmShell={humanApproval:{signDecision:async(...args:unknown[])=>{w.__bodySigns.push(args);return{capability:'synthetic-capability',signature:'synthetic-signature'};}}};});
 await page.routeWebSocket(/.*/,socket=>socket.close());
 await page.route(/https?:\/\/(127\.0\.0\.1:(4098|4097)|api\.vcrcapps\.com)\/.*/,async route=>{
  const path=new URL(route.request().url()).pathname;let result:unknown=[];
  if(path==='/auth/me')result={user:{id:1,name:'Human body reviewer',email:'body@fixture.invalid',role:'user'}};
  if(path==='/health'||path==='/global/health')result={healthy:true};
  if(path==='/agent-org-proposals/evaluations/settings')result={tokenLimit:100000,candidateCount:2,lookbackDays:7};
  if(path==='/agent-org-proposals/evaluations')result={jobs:[]};
  if(path==='/agent-org-proposals')result=[row];
  if(path==='/agent-org-proposals/body-row/approve'||path==='/agent-org-proposals/body-row/revert'){posts.push(route.request().postDataJSON());result={...row,status:path.endsWith('/revert')?'reverted':'measuring'};}
  await route.fulfill({contentType:'application/json',body:JSON.stringify(result)});
 });
 return{posts,inverse,replace(){row={...row,humanApprovalChallenge:{proposalRevision:5,decisionNonce:`org_5_${'b'.repeat(32)}`,payloadDigest:'b'.repeat(64)}};}};
}
test('B-U01 exact body review shows current file, divergent saved text and result before signing the held row',async({page})=>{
 const server=await installBodyReview(page);await page.goto('/#/tools/review');const details=page.getByTestId('proposal-body-row-details');
 await expect(details.getByTestId('body-skill-before')).toHaveText(state.body);await expect(details.getByTestId('body-skill-before-saved')).toHaveText(state.storedBody);
 await expect(details.getByTestId('body-skill-after')).toHaveText(bodyReview.targets[0].after.body);await expect(details.getByTestId('body-skill-after-saved')).toHaveCount(0);
 await expect(details).toContainText('File description');await expect(details).toContainText('No agent profile receives a skill grant');
 await page.getByTestId('proposal-approve-body-row').click();const dialog=page.getByTestId('proposal-confirm-dialog');await expect(dialog.getByTestId('body-skill-before')).toHaveText(state.body);await expect(dialog.getByTestId('body-skill-after')).toHaveText(bodyReview.targets[0].after.body);
 expect(await dialog.getByTestId('body-skill-before').textContent()).toBe(state.body);expect(await dialog.getByTestId('body-skill-after').textContent()).toBe(bodyReview.targets[0].after.body);expect(await details.getByTestId('body-skill-before-saved').textContent()).toBe(state.storedBody);
 expect(server.posts).toEqual([]);server.replace();await dialog.getByTestId('proposal-confirm').click();await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
 expect(await page.evaluate(()=>(window as unknown as {__bodySigns:unknown[]}).__bodySigns)).toEqual([['body-row','approved',challenge.decisionNonce,challenge.payloadDigest]]);
});
test('B-U02 consolidation inverse displays both targets and known absent file before a separate exact human decision',async({page})=>{
 const server=await installBodyReview(page,'restore');await page.goto('/#/tools/review');await page.getByTestId('review-filter').selectOption('measuring');await page.getByTestId('proposal-revert-body-row').click();const dialog=page.getByTestId('proposal-revert-dialog');
 await expect(dialog).toContainText('Restore both skills');await expect(dialog.getByTestId('body-target-survivor')).toContainText('Exact procedure');await expect(dialog.getByTestId('body-target-retired')).toContainText('Other procedure');
 await expect(dialog.getByTestId('body-retired-before')).toHaveText('(no managed file)');await expect(dialog.getByTestId('body-target-retired')).toContainText('No managed file exists.');await expect(dialog.getByTestId('body-retired-after')).toHaveText(state.body);
 expect(await dialog.getByTestId('body-retired-after').textContent()).toBe(state.body);
 expect(server.posts).toEqual([]);await dialog.getByTestId('proposal-revert-confirm').click();await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
});
test('B-U03 incomplete full body review cannot open a signing confirmation',async({page})=>{
 const server=await installBodyReview(page,'invalid');await page.goto('/#/tools/review');await expect(page.getByTestId('body-review-unavailable')).toContainText('Approval is unavailable');await expect(page.getByTestId('proposal-approve-body-row')).toBeDisabled();expect(server.posts).toEqual([]);expect(await page.evaluate(()=>(window as unknown as {__bodySigns:unknown[]}).__bodySigns)).toEqual([]);
});

test('B-U04 consolidation shows both complete targets and the explicit retirement effect before approval',async({page})=>{
 const server=await installBodyReview(page,'consolidate');await page.goto('/#/tools/review');await page.getByTestId('proposal-approve-body-row').click();const dialog=page.getByTestId('proposal-confirm-dialog');
 await expect(dialog).toContainText('Consolidate two skills');await expect(dialog.getByTestId('body-target-survivor')).toContainText('Exact procedure · Keep');await expect(dialog.getByTestId('body-target-retired')).toContainText('Other procedure · Retire');
 await expect(dialog.getByTestId('body-survivor-before')).toHaveText(state.body);await expect(dialog.getByTestId('body-retired-before')).toHaveText(state.body);await expect(dialog.getByTestId('body-retired-after')).toHaveText('(no managed file)');await expect(dialog.getByTestId('body-target-retired')).toContainText('Status: retired');
 expect(await dialog.getByTestId('body-survivor-after').textContent()).toBe(bodyReview.targets[0].after.body);expect(server.posts).toEqual([]);await dialog.getByTestId('proposal-confirm').click();await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
});

for(const [mode,label] of [['applied-recipe','Restore recipe'],['applied-consolidation','Restore both skills']] as const){
 test(`B-U05 ${mode} offers an immediate separate signed inverse without inventing a measuring state`,async({page})=>{
  const server=await installBodyReview(page,mode);await page.goto('/#/tools/review');await page.getByTestId('review-filter').selectOption('applied');
  await expect(page.getByTestId('proposal-approve-body-row')).toHaveCount(0);await page.getByTestId('proposal-revert-body-row').click();const dialog=page.getByTestId('proposal-revert-dialog');await expect(dialog).toContainText(label);
  if(mode==='applied-recipe')await expect(dialog.getByTestId('body-recipe-after')).toHaveText('["Current step"]');else { await expect(dialog.getByTestId('body-target-retired')).toContainText('Other procedure'); expect(await dialog.getByTestId('body-survivor-before').textContent()).toBe(bodyReview.targets[0].after.body); expect(await dialog.getByTestId('body-survivor-after').textContent()).toBe(state.body); }
  expect(server.posts).toEqual([]);await dialog.getByTestId('proposal-revert-confirm').click();await expect.poll(()=>server.posts).toEqual([{...challenge,signature:'synthetic-signature'}]);
  expect(await page.evaluate(()=>(window as unknown as {__bodySigns:unknown[]}).__bodySigns)).toEqual([['body-row','approved',challenge.decisionNonce,challenge.payloadDigest]]);
 });
}
