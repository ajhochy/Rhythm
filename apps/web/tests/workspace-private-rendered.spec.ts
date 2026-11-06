import { expect, test, type Page } from '@playwright/test';
import { fulfillJson, openPhase7Live, type SeenRequest } from './post-m1-phase-7-live-harness';

const project={id:'private-project',name:'Private project sentinel',cwd:'/synthetic/private',ownerUserId:1};
const person={userId:2,name:'Actual Other Person',email:'other@fixture.invalid'};
async function sockets(page:Page, holdAcknowledgements=false) {
  await page.addInitScript((holdAcknowledgements)=>{
    class FixtureSocket {
      static OPEN=1;static CONNECTING=0;static CLOSED=3;
      readyState=0;listeners=new Map<string,Array<(event:any)=>void>>();sent:unknown[]=[];
      constructor(public url:string){(window as any).privateSockets.push(this);queueMicrotask(()=>{this.readyState=1;this.emit('open',{});});}
      addEventListener(type:string,callback:(event:any)=>void){const rows=this.listeners.get(type)??[];rows.push(callback);this.listeners.set(type,rows);}
      emit(type:string,event:any){for(const callback of this.listeners.get(type)??[])callback(event);}
      message(frame:unknown){this.emit('message',{data:JSON.stringify(frame)});}
      send(raw:string){const frame=JSON.parse(raw);this.sent.push(frame);if(frame.type==='session.authenticate')queueMicrotask(()=>{if(this.readyState===1&&(window as any).privateAcksEnabled){(window as any).privateAcksSent++;this.message({type:'session.authenticated'});}});}
      close(code=1000){this.readyState=3;this.emit('close',{code});}
    }
    (window as any).privateSockets=[];(window as any).privateAcksEnabled=!holdAcknowledgements;(window as any).privateAcksSent=0;(window as any).WebSocket=FixtureSocket;
  },holdAcknowledgements);
}
async function openSharing(page:Page, userId=1, failFirst=false) {
  await sockets(page);
  const seen:SeenRequest[]=[];let members:typeof person[]=[],readsUnavailable=failFirst,posts=0;
  await openPhase7Live(page,'/agents',seen,async(route,request)=>{
    const url=new URL(request.url()),method=request.method();
    if(url.pathname==='/auth/me')return fulfillJson(route,200,{user:{id:userId,name:'Fixture reviewer',email:'reviewer@fixture.invalid',role:'admin'}}).then(()=>true);
    if(url.pathname==='/projects')return fulfillJson(route,200,[project]).then(()=>true);
    if(url.pathname===`/projects/${project.id}/share-options`)return fulfillJson(route,200,[person]).then(()=>true);
    if(url.pathname===`/projects/${project.id}/members`) {
      if(method==='GET')return fulfillJson(route,readsUnavailable?503:200,readsUnavailable?{error:'unavailable'}:members).then(()=>true);
      if(method==='POST'){posts++;expect(request.postDataJSON()).toEqual({userId:2});members=[person];return fulfillJson(route,201,members).then(()=>true);}
    }
    if(url.pathname===`/projects/${project.id}/members/2`&&method==='DELETE'){members=[];return route.fulfill({status:204,headers:{'access-control-allow-origin':request.headers().origin??'*'}}).then(()=>true);}
    return false;
  });
  return {seen,getMembers:()=>members,getPosts:()=>posts,enableReads:()=>{readsUnavailable=false;}};
}

test('workspace-ui-1 owner shares and removes access using actual named options and server members',async({page})=>{
  const state=await openSharing(page);
  await page.getByTestId('project-sharing-toggle-private-project').click();
  const panel=page.getByTestId('project-sharing-private-project');await expect(panel).toContainText('Only you have access.');
  await expect(panel.getByTestId('project-share-person').locator('option')).toContainText(['Choose a person','Actual Other Person · other@fixture.invalid']);
  await panel.getByTestId('project-share-person').selectOption('2');await panel.getByTestId('project-share-submit').click();
  await expect(panel.getByRole('button',{name:'Remove access for Actual Other Person'})).toBeVisible();
  expect(state.getPosts()).toBe(1);expect(state.getMembers()).toEqual([person]);
  await panel.getByTestId('project-revoke-2').click();await expect(panel).toContainText('Only you have access.');expect(state.getMembers()).toEqual([]);
  await expect(panel.getByTestId('project-share-person')).toBeFocused();
});

test('workspace-ui-2 failed sharing reads offer a real retry without a grant',async({page})=>{
  const state=await openSharing(page,1,true);await page.getByTestId('project-sharing-toggle-private-project').click();
  const panel=page.getByTestId('project-sharing-private-project');await expect(panel.getByRole('alert')).toBeVisible();
  await expect(panel.getByTestId('project-share-submit')).toBeDisabled();expect(state.getPosts()).toBe(0);
  state.enableReads();
  await panel.getByRole('button',{name:'Refresh sharing'}).click();await expect(panel).toContainText('Only you have access.');
  await panel.getByTestId('project-share-person').selectOption('2');await expect(panel.getByTestId('project-share-submit')).toBeEnabled();expect(state.getPosts()).toBe(0);
});

test('workspace-ui-3 a member sees the shared folder without owner controls or member-directory requests',async({page})=>{
  const state=await openSharing(page,2);await expect(page.getByText('Shared with you',{exact:true})).toBeVisible();
  await expect(page.getByTestId('project-sharing-toggle-private-project')).toHaveCount(0);
  expect(state.seen.filter(request=>request.pathname===`/projects/${project.id}/members`||request.pathname===`/projects/${project.id}/share-options`)).toEqual([]);
});

for (const scenario of [
  {delayed:false,firstAck:false,title:'workspace-ui-4 missed outage revocation clears a visible private Gallery blob on authenticated reconnect'},
  {delayed:true,firstAck:false,title:'workspace-ui-4 missed outage revocation clears a pending Gallery response on authenticated reconnect'},
  {delayed:false,firstAck:true,title:'workspace-ui-6 first never-ACKed socket retry retires private HTTP views on its first authenticated ACK'},
]) test(scenario.title,async({page})=>{
  const {delayed,firstAck}=scenario;
  await sockets(page,firstAck);
  await page.addInitScript(()=>{
    (window as any).privateCreatedUrls=[];(window as any).privateRevokedUrls=[];(window as any).privateAssetBodiesSettled=0;
    const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL),blob=Response.prototype.blob;
    URL.createObjectURL=object=>{const url=create(object);(window as any).privateCreatedUrls.push(url);return url;};
    URL.revokeObjectURL=url=>{(window as any).privateRevokedUrls.push(url);revoke(url);};
    // Observe actual native body completion without changing bytes, errors, or cancellation.
    Response.prototype.blob=async function(){const value=await blob.call(this);if(new URL(this.url,location.href).pathname==='/artifacts/private-image-sentinel')(window as any).privateAssetBodiesSettled++;return value;};
  });
  let allowed=true,release!:()=>void,holdAssets=false;const pending=new Promise<void>(resolve=>{release=resolve;});let assetReads=0,heldResponses=0,fulfilledHeldResponses=0;
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL/nwAAAABJRU5ErkJggg==','base64');
  const image={id:'private-image-sentinel',project:project.id,session:'owned-session',mime:'image/png',size:png.length,checksum:'a'.repeat(64),createdAt:'2026-11-05T00:00:00Z',artifactUrl:'/artifacts/private-image-sentinel'};
  const seen:SeenRequest[]=[];
  await openPhase7Live(page,'/tools/gallery',seen,async(route,request)=>{
    const path=new URL(request.url()).pathname;
    if(path==='/auth/me')return fulfillJson(route,200,{user:{id:1,name:'Fixture reviewer',email:'reviewer@fixture.invalid',role:'admin'}}).then(()=>true);
    if(path==='/projects')return fulfillJson(route,200,allowed?[project]:[]).then(()=>true);
    if(path==='/agent-designs')return fulfillJson(route,200,[]).then(()=>true);
    if(path==='/artifacts/projects')return fulfillJson(route,200,allowed?[project]:[]).then(()=>true);
    if(path==='/artifacts')return fulfillJson(route,200,allowed?[image]:[]).then(()=>true);
    if(path===image.artifactUrl){
      assetReads++;const held=holdAssets;
      if(held){heldResponses++;await pending;}
      await route.fulfill({headers:{'access-control-allow-origin':request.headers().origin??'*','content-type':'image/png'},body:png});
      if(held)fulfilledHeldResponses++;
      return true;
    }
    return false;
  });
  await page.route(/\/artifacts(?:\/|$|\?)/,async route=>{
    if(route.request().method()==='OPTIONS')await route.fulfill({status:204,headers:{'access-control-allow-origin':route.request().headers().origin??'*','access-control-allow-methods':'GET,OPTIONS','access-control-allow-headers':'authorization,content-type,x-rhythm-project-id'}});
    else await route.fallback();
  });
  try {
    await page.getByTestId('gallery-project-select').selectOption(project.id);const preview=page.getByTestId('gallery-generated-preview');
    await expect.poll(()=>preview.evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBe(1);
    const oldUrl=await preview.getAttribute('src');
    if(delayed){holdAssets=true;await page.getByTestId('gallery-generated-refresh').click();await expect.poll(()=>heldResponses).toBeGreaterThan(0);}
    allowed=false;
    if(firstAck){
      expect(await page.evaluate(()=>(window as any).privateAcksSent)).toBe(0);
      await page.evaluate(()=>{(window as any).privateAcksEnabled=true;});
      // No fixture close or synthetic ACK: the actual five-second authentication timeout retries.
      await expect.poll(()=>page.evaluate(()=>(window as any).privateAcksSent),{timeout:12_000}).toBeGreaterThan(0);
    } else {
      await page.evaluate(()=>{const all=(window as any).privateSockets;all[all.length-1].close(1006);});
    }
    // The missed revoke is not replayed; only an actual server-shaped ACK can invalidate caches.
    await expect.poll(()=>page.evaluate(()=>(window as any).privateSockets.filter((socket:any)=>socket.sent.some((frame:any)=>frame.type==='session.authenticate')).length)).toBeGreaterThan(1);
    await expect(page.getByTestId('gallery-project-select').locator(`option[value="${project.id}"]`)).toHaveCount(0);
    release();
    if(delayed){
      // Multiple refresh effect requests are all retained, fulfilled, and consumed; no exact-count scheduling assumption.
      await expect.poll(()=>fulfilledHeldResponses).toBe(heldResponses);
      await expect.poll(()=>page.evaluate(()=>(window as any).privateAssetBodiesSettled)).toBe(assetReads);
      await page.evaluate(()=>new Promise<void>(resolve=>setTimeout(resolve,0)));
    }
    await expect(preview).toHaveCount(0);
    await expect.poll(()=>page.evaluate(url=>(window as any).privateRevokedUrls.includes(url),oldUrl)).toBe(true);await expect(page.getByTestId('generated-image-private-image-sentinel')).toHaveCount(0);
    await expect.poll(()=>page.evaluate(()=>{
      const created:string[]=(window as any).privateCreatedUrls,revoked:string[]=(window as any).privateRevokedUrls;
      return created.length>0&&created.every(url=>revoked.includes(url));
    })).toBe(true);
    await expect(page.getByTestId('gallery-project-select').locator(`option[value="${project.id}"]`)).toHaveCount(0);
    if(!firstAck)await expect(page.getByTestId('workspace-access-notice')).toContainText('Connection restored.');
  } finally {release();}
});

test('workspace-ui-5 same-owner gateway replacement retires a pending sharing result and restores usable controls',async({page})=>{
  await page.route('**/sharing-contract.html',route=>route.fulfill({contentType:'text/html',body:`<div id="sharing-root"></div><script type="module">
import RefreshRuntime from '/@react-refresh';
RefreshRuntime.injectIntoGlobalHook(window);
window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;
window.__vite_plugin_react_preamble_installed__=true;
await import('/tests/fixtures/workspace-sharing-mount.tsx');
</script>`}));
  await page.goto('/sharing-contract.html');const panel=page.getByTestId('project-sharing-private-project');
  await expect(panel.getByTestId('project-share-person')).toBeEnabled();await panel.getByTestId('project-share-person').selectOption('2');
  await panel.getByTestId('project-share-submit').click();await expect(panel.getByTestId('project-share-submit')).toHaveText('Saving…');
  await page.evaluate(()=>(window as any).replaceSharingGateway());await expect(panel.getByTestId('project-share-person')).toBeEnabled();
  await page.evaluate(()=>(window as any).releaseRetiredSharing());
  await expect(panel).not.toContainText('Project shared with');await panel.getByTestId('project-share-person').selectOption('3');
  await expect(panel.getByTestId('project-share-submit')).toBeEnabled();await panel.getByTestId('project-share-submit').click();
  await expect(panel).toContainText('Project shared with New Current Person.');
});
