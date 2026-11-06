import { expect, test } from '@playwright/test';
import { createLiveGateway } from '../../src/gateway/index';
import { createLiveSessionsGateway } from '../../src/gateway/sessions';

const api = 'http://127.0.0.1:4098', bearer = 'public-workspace-contract-owner';
class Socket {
  static OPEN = 1;
  static CLOSED = 3;
  static instances: Socket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  listeners = new Map<string, Array<(event: any) => void>>();
  constructor(readonly url: string) { Socket.instances.push(this); }
  addEventListener(type: string, listener: (event: any) => void) { const rows = this.listeners.get(type) ?? []; rows.push(listener); this.listeners.set(type, rows); }
  emit(type: string, event: unknown = {}) { for (const listener of this.listeners.get(type) ?? []) listener(event); }
  open() { this.readyState = 1; this.emit('open'); }
  message(frame: unknown) { this.emit('message', { data: JSON.stringify(frame) }); }
  send(raw: string) { this.sent.push(JSON.parse(raw)); }
  close(code = 1000) { this.readyState = 3; this.emit('close', { code }); }
}
const transport: typeof fetch = async () => Response.json({});
const gateway = () => createLiveSessionsGateway(api, bearer, transport, Socket as unknown as typeof WebSocket);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
test.beforeEach(() => { Socket.instances = []; });

test('workspace-web-g1 actual top-level catalog/member mutations preserve private identity and actual owner', async () => {
  const calls: Array<{path:string;method:string;authorization:string|null;body:unknown}> = [];
  const person = { userId: 2, name: 'Actual Person', email: 'actual@fixture.invalid' };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? 'GET';
    calls.push({ path: url.pathname + url.search, method, authorization: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json(url.pathname === '/projects' ? [{id:'private /project',name:'Private folder',ownerUserId:1}] : [person]);
  };
  const actual = createLiveGateway({ apiBase: api, engineBase:'http://127.0.0.1:4097',expectedApiBase:api,expectedEngineBase:'http://127.0.0.1:4097',productionApiBase:'https://api.example.test',taskToken:bearer }, fetcher).domains.sessions!;
  expect((await actual.projectLabels!())[0]).toMatchObject({ownerUserId:1,name:'Private folder'});
  expect(await actual.projectMembers!('private /project')).toEqual([person]);
  expect(await actual.projectShareOptions!('private /project')).toEqual([person]);
  expect(await actual.shareProject!('private /project',2)).toEqual([person]);
  await actual.revokeProjectMember!('private /project',2);
  expect(calls.every(call => call.authorization === `Bearer ${bearer}`)).toBe(true);
  expect(calls.map(call => [call.method,call.path,call.body])).toEqual([
    ['GET','/projects?includeArchived=true',null],['GET','/projects/private%20%2Fproject/members',null],
    ['GET','/projects/private%20%2Fproject/share-options',null],['POST','/projects/private%20%2Fproject/members',{userId:2}],
    ['DELETE','/projects/private%20%2Fproject/members/2',null],
  ]);
});

test('workspace-web-g2 initial ACK cancels stale queued work and fresh subscriptions authenticate before receiving data', () => {
  const events: unknown[] = []; const connection = gateway().connect(event => events.push(event), () => {});
  try {
    connection.send({type:'session.subscribe',id:'private-session'});
    const socket = Socket.instances[0]; socket.open();
    socket.message({type:'sessions.list',sessions:[{id:'anonymous-catalog'}]});
    expect(socket.sent).toEqual([{v:1,type:'session.authenticate',bearer}]); expect(events).toEqual([]);
    socket.message({type:'session.authenticated'});
    expect(socket.sent).toEqual([{v:1,type:'session.authenticate',bearer}]);
    connection.send({type:'session.subscribe',id:'fresh-private-session'});
    expect(socket.sent).toEqual([{v:1,type:'session.authenticate',bearer},{type:'session.subscribe',id:'fresh-private-session'}]);
    socket.message({type:'sessions.list',sessions:[{id:'owned-catalog'}]}); expect(events).toHaveLength(1);
  } finally { connection.close(); }
});

test('workspace-web-g3 retired socket messages cannot authenticate or publish during a reconnect', async () => {
  const events: unknown[] = []; let reconnected = 0, failures=0;
  const access=await import('../../src/gateway/workspace-access').catch(()=>({subscribeWorkspaceAccess:(_listener:(change:any)=>void)=>()=>{}}));
  const changes:any[]=[];const unsubscribe=access.subscribeWorkspaceAccess(change=>{changes.push(change);});
  const connection = gateway().connect(event => events.push(event), () => {failures++;}, () => { reconnected++; });
  try {
    const old = Socket.instances[0]; old.open(); old.message({type:'session.authenticated'}); changes.length=0; old.close(1006);
    connection.send({type:'session.subscribe',id:'queued-owned'}); await sleep(280);
    const next = Socket.instances[1]; expect(next).toBeDefined(); next.open();
    old.message({type:'session.authenticated'}); old.message({type:'output',id:'retired',data:'PRIVATE OLD'});
    expect(events).toEqual([]); expect(next.sent).toEqual([{v:1,type:'session.authenticate',bearer}]); expect(reconnected).toBe(0);
    next.message({type:'session.authenticated'}); expect(reconnected).toBe(1);
    expect(next.sent).toEqual([{v:1,type:'session.authenticate',bearer}]);
    expect(failures).toBe(1);expect(changes).toEqual([{reason:'reconnected',pendingCancelled:1}]);
  } finally { connection.close(); unsubscribe(); }
});

for(const opened of [false,true])test(`workspace-web-g4 finite deadline covers ${opened?'an open socket missing ACK':'a connection that never opens'} without flushing private frames`, async () => {
  let failures = 0; const connection = gateway().connect(() => {}, () => { failures++; });
  try {
    connection.send({type:'session.input',id:'private',data:'PRIVATE INPUT'}); const socket=Socket.instances[0];if(opened)socket.open();
    await sleep(5100); expect(socket.readyState).toBe(3); expect(failures).toBeGreaterThan(0);
    expect(socket.sent).toEqual(opened?[{v:1,type:'session.authenticate',bearer}]:[]);
  } finally { connection.close(); }
});

test('workspace-web-g5 explicit policy denial permanently retires this gateway token and clears queued sends', async () => {
  const actual = gateway(); let errors=0; const one=actual.connect(()=>{},()=>{errors++;});
  try {
    one.send({type:'session.input',data:'UNSENT PRIVATE'}); const socket=Socket.instances[0];socket.open();socket.close(1008);
    one.send({type:'session.input',data:'LATE PRIVATE'}); await sleep(280); expect(Socket.instances).toHaveLength(1);
    expect(socket.sent).toEqual([{v:1,type:'session.authenticate',bearer}]); expect(errors).toBeGreaterThan(0);
    const two=actual.connect(()=>{},()=>{errors++;}); try {await Promise.resolve();expect(Socket.instances).toHaveLength(1);}finally{two.close();}
  } finally {one.close();}
});

test('workspace-web-g6 revocation retires the socket before another private frame and clears queued work', async () => {
  // The fallback keeps the original-source comparison behavioral even before the new observer exists.
  const access = await import('../../src/gateway/workspace-access').catch(() => ({subscribeWorkspaceAccess: (_listener:()=>void) => () => {}}));
  let invalidations=0; const unsubscribe=access.subscribeWorkspaceAccess(()=>{invalidations++;}); const events:unknown[]=[];
  const connection=gateway().connect(event=>events.push(event),()=>{});
  try {
    const socket=Socket.instances[0];socket.open();socket.message({type:'session.authenticated'}); invalidations=0;
    socket.message({type:'project.access.revoked',projectId:'private-project'});
    socket.message({type:'output',id:'private-session',data:'LATE PRIVATE BYTES'});
    expect(invalidations).toBe(1);expect(events).toEqual([]);expect(socket.readyState).toBe(3);
  } finally {connection.close();unsubscribe();}
});


test('workspace-web-g7 retry after an unacknowledged first socket invalidates the initial private cache and cancels old work', async () => {
  const access = await import('../../src/gateway/workspace-access').catch(() => ({subscribeWorkspaceAccess: (_listener:(change:any)=>void) => () => {}}));
  const changes:any[]=[]; const unsubscribe=access.subscribeWorkspaceAccess(change=>changes.push(change));
  let reconnects=0; const actual=gateway(); const one=actual.connect(()=>{},()=>{},()=>{reconnects++;});
  try {
    const old=Socket.instances[0]; old.open(); one.send({type:'session.input',data:'PRIVATE STALE DRAFT'}); old.close(1006);
    await sleep(280); const next=Socket.instances[1]; next.open(); next.message({type:'session.authenticated'});
    expect(changes).toEqual([{reason:'reconnected',pendingCancelled:1}]); expect(reconnects).toBe(1);
    expect(next.sent).toEqual([{v:1,type:'session.authenticate',bearer}]);
  } finally {one.close();unsubscribe();}
});

test('workspace-web-g8 synchronous privacy remount transfers a lease without a second socket or stale callback', async () => {
  const access = await import('../../src/gateway/workspace-access').catch(() => ({subscribeWorkspaceAccess: (_listener:(change:any)=>void) => () => {}}));
  const actual=gateway();const retiredEvents:unknown[]=[];const freshEvents:unknown[]=[];let fresh:ReturnType<typeof actual.connect>|undefined;
  let oldErrors=0;const old=actual.connect(event=>retiredEvents.push(event),()=>{oldErrors++;});
  old.send({type:'session.input',data:'PRIVATE OLD WORK'});
  const changes:any[]=[];const unsubscribe=access.subscribeWorkspaceAccess(change=>{
    changes.push(change);old.close();fresh=actual.connect(event=>freshEvents.push(event),()=>{});
    fresh.send({type:'session.subscribe',id:'fresh-owned'});
  });
  try {
    const physical=Socket.instances[0];physical.open();physical.message({type:'session.authenticated'});
    expect(changes).toEqual([{reason:'connected',pendingCancelled:1}]);expect(Socket.instances).toHaveLength(1);
    expect(physical.sent).toEqual([{v:1,type:'session.authenticate',bearer},{type:'session.subscribe',id:'fresh-owned'}]);
    physical.message({type:'output',id:'fresh-owned',data:'FRESH PRIVATE'});
    expect(retiredEvents).toEqual([]);expect(freshEvents).toHaveLength(1);expect(oldErrors).toBe(1);
    old.send({type:'session.input',data:'CLOSED LEASE'});expect(physical.sent).toHaveLength(2);
    await sleep(280);expect(Socket.instances).toHaveLength(1);expect(physical.readyState).toBe(1);
  } finally {old.close();fresh?.close();unsubscribe();}
});

test('workspace-web-g9 zero-lease ACK is recorded without callbacks or invalidating a different account', async () => {
  const access = await import('../../src/gateway/workspace-access').catch(() => ({subscribeWorkspaceAccess: (_listener:(change:any)=>void) => () => {}}));
  const changes:any[]=[];const unsubscribe=access.subscribeWorkspaceAccess(change=>changes.push(change));
  const actual=gateway();let oldCallbacks=0;const one=actual.connect(()=>{oldCallbacks++;},()=>{oldCallbacks++;});
  const old=Socket.instances[0];old.open();one.send({type:'session.input',data:'REMOVED LEASE WORK'});one.close();
  const other=gateway();let otherEvents=0;const accountB=other.connect(()=>{otherEvents++;},()=>{});
  const current=Socket.instances[1];current.open();current.message({type:'session.authenticated'});changes.length=0;
  let fresh:ReturnType<typeof actual.connect>|undefined;
  try {
    old.message({type:'session.authenticated'});old.message({type:'project.access.revoked',projectId:'private-old'});old.emit('error');
    expect(changes).toEqual([]);expect(oldCallbacks).toBe(0);expect(otherEvents).toBe(0);
    expect(old.sent).toEqual([{v:1,type:'session.authenticate',bearer}]);
    fresh=actual.connect(()=>{},()=>{});fresh.send({type:'session.subscribe',id:'fresh-view'});
    expect(Socket.instances).toHaveLength(2);expect(old.sent).toEqual([{v:1,type:'session.authenticate',bearer},{type:'session.subscribe',id:'fresh-view'}]);
    expect(changes).toEqual([]);expect(oldCallbacks).toBe(0);
  } finally {fresh?.close();accountB.close();unsubscribe();}
});
