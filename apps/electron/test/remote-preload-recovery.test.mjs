import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

// Real complete preload in a VM; IPC alone is synthetic, not the bridge being tested.
test('preload identifies attempts, removes failed listeners, and old unsubscribe cannot target replacement', async () => {
  let shell; const listeners=new Map(), calls=[];
  const ipcRenderer={sendSync:()=>'',send(){},on(channel,fn){const rows=listeners.get(channel)??new Set();rows.add(fn);listeners.set(channel,rows);},removeListener(channel,fn){listeners.get(channel)?.delete(fn);},
    invoke:async(channel,...args)=>{calls.push([channel,...args]);return channel==='remote-env:subscribe'?{state:'ok'}:undefined;}};
  runInNewContext(await readFile(new URL('../src/preload.cjs',import.meta.url),'utf8'),{
    require:name=>{assert.equal(name,'electron');return {contextBridge:{exposeInMainWorld:(_name,value)=>{shell=value;}},ipcRenderer};},
    process:{argv:[],env:{},platform:'darwin'},window:{addEventListener(){},dispatchEvent(){}},
  });
  const chunks=[],ends=[]; const remote=shell.remoteEnvironments;
  const old=await remote.subscribe('same',x=>chunks.push(['old',x]),()=>ends.push('old'));
  const next=await remote.subscribe('same',x=>chunks.push(['new',x]),()=>ends.push('new'));
  const [a,b]=calls.filter(([c])=>c==='remote-env:subscribe').map(c=>c[2]);assert.notEqual(a,b);
  const emit=(channel,payload)=>{for(const fn of [...listeners.get(channel)??[]])fn(null,payload);};
  emit('remote-env:sse-end',{sessionId:'same',attemptId:a});
  emit('remote-env:sse-chunk',{sessionId:'same',attemptId:a,chunk:'stale'});
  emit('remote-env:sse-chunk',{sessionId:'same',attemptId:b,chunk:'current'});
  assert.deepEqual(chunks,[['new','current']]); assert.deepEqual(ends,['old']);
  await old.unsubscribe(); assert.deepEqual(calls.at(-1),['remote-env:unsubscribe','same',a]);
  await next.unsubscribe(); assert.equal(listeners.get('remote-env:sse-chunk').size,0);assert.equal(listeners.get('remote-env:sse-end').size,0);
  ipcRenderer.invoke=async()=>({state:'error',status:403});const failed=await remote.subscribe('same',()=>{});
  assert.equal(failed.status,403);assert.equal(listeners.get('remote-env:sse-chunk').size,0);
  ipcRenderer.invoke=async()=>{throw new Error('synthetic IPC failure');};await assert.rejects(remote.subscribe('same',()=>{}));
  assert.equal(listeners.get('remote-env:sse-end').size,0);
});
