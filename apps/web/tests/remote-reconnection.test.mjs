import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

// Actual mapper + reducer + gateway, not a stand-in transcript/cache implementation.
function load(path, imports = {}) {
  const compiled = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('require', 'module', 'exports', compiled)((name) => {
    if (!(name in imports)) throw new Error(`Unexpected import ${name}`);
    return imports[name];
  }, module, module.exports);
  return module.exports;
}
const workspaceAccess = load('../src/gateway/workspace-access.ts');
const mapper = load('../src/gateway/sessions.ts', { './workspace-access': workspaceAccess });
const reducer = load('../src/gateway/transcript-reducer.ts', { './sessions': mapper });
const { createLiveRemoteSessionsGateway } = load('../src/gateway/remote-sessions.ts', {
  './sessions': mapper, './transcript-reducer': reducer,
});
const row = (id, text = id) => ({ info: { id, role: 'assistant', time: { created: Number(id.replace(/\D/g, '')) || 1 } }, parts: [{ id: `p_${id}`, messageID: id, type: 'text', text }] });
const ok = (rows, cursor) => ({ state: 'ok', status: 200, body: JSON.stringify(rows), headers: cursor ? { 'x-next-cursor': cursor } : {} });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const flush = async () => { for (let i = 0; i < 25; i++) await Promise.resolve(); };
function fixture(request = async () => ok([]), subscribeResult = () => ({ state: 'ok' })) {
  const attempts = [], requests = [];
  const bridge = {
    enabled: true, list: async () => ({ state: 'ok', environments: [] }),
    connect: async environmentId => ({ state: 'connected', environmentId, deviceId: 'device' }), disconnect: async () => {},
    request: async r => { requests.push(r); return request(r); },
    subscribe: async (id, feed, end, headers) => { const a = { id, feed, end, headers, stops: 0 }; attempts.push(a); return { ...subscribeResult(a), unsubscribe: async () => { a.stops++; } }; },
  };
  return { gateway: createLiveRemoteSessionsGateway(bridge), bridge, attempts, requests };
}

// Bug: reconnect replay alone cannot restore messages produced while no stream was attached.
test('remote recovery fetches missed pages to overlap, retains older history, and dedupes replay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let recovering = false;
  const f = fixture(async r => !recovering ? ok([row('m1')]) : r.path.includes('before=m3') ? ok([row('m1'), row('m2')]) : ok([row('m3'), row('m4')], 'm3'));
  await f.gateway.detail('s1');
  const updates = [], states = [];
  const socket = f.gateway.connectSession('s1', messages => updates.push(messages), state => states.push(state));
  try {
    await flush(); assert.equal(states.at(-1).state, 'live');
    recovering = true; f.attempts[0].end(); await flush();
    assert.equal(f.attempts.length, 1, 'no immediate reconnect loop');
    t.mock.timers.tick(250); await flush();
    assert.equal(f.attempts.length, 2);
    assert.deepEqual(updates.at(-1).map(m => m.id), ['m1','m2','m3','m4']);
    const before = updates.at(-1);
    f.attempts[1].feed(`data: ${JSON.stringify({ type: 'message.updated', info: row('m4').info })}\n\n`);
    assert.equal(updates.at(-1).filter(m => m.id === 'm4').length, 1);
    assert.equal(updates.at(-1).find(m => m.id === 'm4').blocks[0].content, before.find(m => m.id === 'm4').blocks[0].content);
    assert.ok(f.requests.some(r => r.path.endsWith('?before=m3')));
  } finally { socket.close(); }
});

for (const status of [401,403,404]) test(`remote history HTTP ${status} is terminal, clears private transcript and does not retry`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(async () => ({ state: 'ok', status, body: '[]' }));
  const updates = [], states = [];
  const socket = f.gateway.connectSession('s1', m => updates.push(m), s => states.push(s));
  try {
    await flush(); assert.equal(states.at(-1).state, 'stopped'); assert.deepEqual(updates.at(-1), []);
    t.mock.timers.tick(60000); await flush(); assert.equal(f.attempts.length, 1);
    assert.equal(f.attempts[0].stops, 1);
  } finally { socket.close(); }
});
for (const status of [403,404]) test(`remote stream HTTP ${status} survives bridge classification and stops`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(undefined, () => ({ state: 'error', status })); const states = [];
  const socket = f.gateway.connectSession('s1', () => {}, s => states.push(s));
  try { await flush(); assert.equal(states.at(-1).state, 'stopped'); t.mock.timers.tick(60000); await flush(); assert.equal(f.attempts.length, 1); }
  finally { socket.close(); }
});

test('transient history HTTP 503 backs off and retries same session without resending prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] }); let failures = 2;
  const f = fixture(async () => failures-- > 0 ? { state: 'ok', status: 503 } : ok([row('m1')])); const states = [];
  const socket = f.gateway.connectSession('s1', () => {}, s => states.push(s));
  try {
    await flush(); assert.equal(f.attempts.length, 1);
    t.mock.timers.tick(249); await flush(); assert.equal(f.attempts.length, 1);
    t.mock.timers.tick(1); await flush(); assert.equal(f.attempts.length, 2);
    t.mock.timers.tick(499); await flush(); assert.equal(f.attempts.length, 2);
    t.mock.timers.tick(1); await flush(); assert.equal(f.attempts.length, 3); assert.equal(states.at(-1).state, 'live');
    assert.ok(f.requests.every(r => r.method === 'GET')); assert.ok(f.attempts.every(a => a.id === 's1'));
  } finally { socket.close(); }
});

test('close/disconnect fences pending canonical response and late stream events', async () => {
  const pending = deferred(), f = fixture(() => pending.promise), updates = [];
  const socket = f.gateway.connectSession('s1', m => updates.push(m)); await flush();
  socket.close(); await f.gateway.disconnect(); pending.resolve(ok([row('m_secret')])); await flush();
  f.attempts[0].feed(`data: ${JSON.stringify({ type:'message.updated', info:row('m_late').info })}\n\n`);
  assert.deepEqual(updates, []); assert.equal(f.attempts[0].stops, 1);
});

test('late detail/list from previous environment cannot repopulate cache or project scope', async () => {
  const pending = deferred(); const f = fixture(() => pending.promise);
  const detail = f.gateway.detail('same_session'); await f.gateway.connect('new_environment');
  pending.resolve(ok([row('m_old')])); await assert.rejects(detail, { code: 'remote_cancelled' });
  f.bridge.request = async () => ok([row('m_new')]);
  assert.deepEqual((await f.gateway.detail('same_session')).messages.map(m => m.id), ['m_new']);
});

test('repeated pagination cursor and oversized/malformed canonical history are held, not declared live', async () => {
  for (const response of [() => ok([row('m2')], 'loop'), () => ({ state:'ok', status:200, body:'{' }), () => ({ state:'ok', status:200, body:JSON.stringify([row('m2', 'x'.repeat(4 * 1024 * 1024))]) })]) {
    let first = true; const f = fixture(async () => first ? (first=false, ok([row('m1')])) : response());
    await f.gateway.detail('s1'); const states=[]; const socket=f.gateway.connectSession('s1',()=>{},s=>states.push(s));
    try { await flush(); assert.equal(states.at(-1).state,'held'); assert.ok(f.requests.length <= 10); }
    finally { socket.close(); }
  }
});

test('new stream gets a fresh framer and old attempt callbacks cannot end or write new attempt', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] }); const f=fixture(); const updates=[];
  const socket=f.gateway.connectSession('s1',m=>updates.push(m));
  try {
    await flush(); f.attempts[0].feed('data: {"type":'); f.attempts[0].end();
    t.mock.timers.tick(250); await flush(); const count=updates.length;
    f.attempts[0].feed(`data: ${JSON.stringify({type:'message.updated',info:row('m_old').info})}\n\n`); f.attempts[0].end();
    f.attempts[1].feed(`data: ${JSON.stringify({type:'message.updated',info:row('m_new').info})}\n\n`);
    assert.equal(updates.length,count+1); assert.deepEqual(updates.at(-1).map(m=>m.id),['m_new']);
    t.mock.timers.tick(30000); await flush(); assert.equal(f.attempts.length,2);
  } finally { socket.close(); }
});

for (const canonicalIncludesLast of [false, true]) for (const engineEnvelope of [false, true]) {
  test(`same-part recovery restores missing middle exactly once (canonical includes last=${canonicalIncludesLast}, engine envelope=${engineEnvelope})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = deferred(); let mode = 'initial', recoveryReads = 0;
    const f = fixture(async () => {
      if (mode === 'initial') return ok([row('m1', 'before')]);
      recoveryReads++;
      if (mode === 'gap') return pending.promise;
      return ok([row('m1', 'before missing last')]);
    });
    await f.gateway.detail('s1'); const updates = [], states = [];
    const socket = f.gateway.connectSession('s1', m => updates.push(m), s => states.push(s));
    const text = () => updates.at(-1)?.find(m => m.id === 'm1')?.blocks.find(b => b.id === 'p_m1')?.content;
    try {
      await flush(); assert.equal(states.at(-1).state, 'live');
      f.attempts[0].feed(`data: ${JSON.stringify({ type: 'message.part.updated', part: { id:'p_m1',messageID:'m1',type:'text',text:'before' } })}\n\n`);
      mode = 'gap'; f.attempts[0].end(); t.mock.timers.tick(250); await flush();
      const delta = engineEnvelope
        ? { directory: 'synthetic-project', payload: { type:'message.part.delta',properties:{sessionID:'s1',messageID:'m1',partID:'p_m1',field:'text',delta:' last'} } }
        : { type:'message.part.delta',messageId:'m1',partId:'p_m1',field:'text',delta:' last' };
      f.attempts[1].feed(`data: ${JSON.stringify(delta)}\n\n`);
      assert.equal(text(), 'before', 'ambiguous delta must stay buffered rather than append to the pre-gap body');
      mode = 'settled'; pending.resolve(ok([row('m1', canonicalIncludesLast ? 'before missing last' : 'before missing')])); await flush();
      assert.equal(states.at(-1).state,'live'); assert.equal(text(),'before missing last');
      assert.equal(updates.at(-1).find(m => m.id === 'm1').blocks.filter(b=>b.id==='p_m1').length,1);
      assert.equal(recoveryReads,2,'the second read starts after receipt of the ambiguous delta');
      f.attempts[1].feed(`data: ${JSON.stringify({payload:{type:'message.part.delta',properties:{sessionID:'s1',messageID:'m1',partID:'p_m1',field:'text',delta:' end'}}})}\n\n`);
      assert.equal(text(),'before missing last end','ordinary streaming resumes after the canonical boundary');
    } finally { socket.close(); }
  });
}

test('actual engine snapshot envelope reaches real mapper/reducer after recovery',async()=>{
  const f=fixture(),updates=[];const socket=f.gateway.connectSession('s1',m=>updates.push(m));
  try {
    await flush();
    for(const payload of [
      {type:'message.updated',properties:{sessionID:'s1',info:row('m2').info}},
      {type:'message.part.updated',properties:{sessionID:'s1',part:{id:'p_m2',messageID:'m2',type:'text',text:'actual shaped engine frame'}}},
    ])f.attempts[0].feed(`data: ${JSON.stringify({directory:'synthetic',payload})}\n\n`);
    assert.equal(updates.at(-1).find(m=>m.id==='m2').blocks[0].content,'actual shaped engine frame');
  } finally {socket.close();}
});

test('fatal gateway.error from an already-open HTTP200 stream is terminal',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});const f=fixture(),states=[],updates=[];
  const socket=f.gateway.connectSession('s1',m=>updates.push(m),s=>states.push(s));
  try {
    await flush();f.attempts[0].feed(`data: ${JSON.stringify({type:'gateway.error',properties:{code:'FORBIDDEN'}})}\n\n`);
    assert.equal(states.at(-1).state,'stopped');assert.deepEqual(updates.at(-1),[]);
    t.mock.timers.tick(60000);await flush();assert.equal(f.attempts.length,1);
  }finally{socket.close();}
});

test('continuously overlapping recovery is bounded and held without duplicating deltas',async()=>{
  let recovering=false;let f;f=fixture(async()=>{
    if(recovering)f.attempts.at(-1).feed(`data: ${JSON.stringify({type:'message.part.delta',messageId:'m1',partId:'p_m1',field:'text',delta:' again'})}\n\n`);
    return ok([row('m1','canonical')]);
  });
  await f.gateway.detail('s1');recovering=true;const states=[],updates=[];
  const socket=f.gateway.connectSession('s1',m=>updates.push(m),s=>states.push(s));
  try{await flush();await flush();assert.equal(states.at(-1).state,'held');assert.ok(f.requests.length<=9);assert.equal(updates.length,0);}
  finally{socket.close();}
});

// Regression: consumer overflow errors must escape the JSON parser and hold recovery.
for (const limit of ['frame-count', 'aggregate-bytes']) test(`recovery ${limit} overflow holds and retires the deferred canonical response`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = deferred(), updates = [], states = [];
  const f = fixture(() => pending.promise);
  const socket = f.gateway.connectSession('s1', m => updates.push(m), s => states.push(s));
  try {
    await flush();
    assert.equal(f.requests.length, 1, 'canonical history is actually awaiting the deferred response');
    f.attempts[0].feed('data: {not-json}\n\n');
    assert.equal(states.at(-1).state, 'connecting', 'malformed JSON alone is still skipped');
    const count = limit === 'frame-count' ? 4097 : 5;
    for (let i = 0; i < count; i++) {
      const event = limit === 'frame-count'
        ? { type: 'message.updated', info: row(`m${i}`).info }
        : { type: 'message.part.delta', messageID: 'm1', partID: 'p_m1', field: 'text', delta: 'x'.repeat(1024 * 1024) };
      f.attempts[0].feed(`data: ${JSON.stringify(event)}\n\n`);
    }
    assert.equal(states.at(-1).state, 'held');
    assert.equal(states.at(-1).error.code, 'remote_history_limit');
    assert.equal(f.attempts[0].stops, 1, 'the overflowing subscription is disposed');
    assert.equal(states.some(s => s.state === 'live'), false);
    assert.deepEqual(updates, [], 'no partial recovery transcript is published');
    pending.resolve(ok([row('m_late', 'late canonical response')]));
    await flush();
    t.mock.timers.tick(60000); await flush();
    assert.equal(f.attempts.length, 1, 'held recovery never automatically retries');
    assert.equal(f.requests.length, 1, 'late canonical completion cannot start a new recovery read');
    assert.equal(states.at(-1).state, 'held');
    assert.deepEqual(updates, [], 'retired canonical completion cannot publish');
  } finally { pending.resolve(ok([])); socket.close(); await flush(); }
});
