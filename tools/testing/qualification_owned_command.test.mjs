import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { runOwnedCommand } from './qualification_owned_command.mjs';

function setup() {
  const signals = new EventEmitter();
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  const sent = [];
  child.kill = signal => { sent.push(signal); return true; };
  return { signals, child, sent, spawn: () => child };
}

test('owned command: interruption forwards once and waits for child close before returning', async () => {
  // Regression: synchronous wrappers died before Playwright fixture teardown, orphaning services.
  const f = setup();
  let returned = false;
  const result = runOwnedCommand('fake', [], {}, f).then(value => { returned = true; return value; });
  f.signals.emit('SIGINT'); f.signals.emit('SIGTERM');
  await Promise.resolve();
  assert.deepEqual(f.sent, ['SIGINT']);
  assert.equal(returned, false);
  f.child.emit('exit', 0, null);
  await Promise.resolve();
  assert.equal(returned, false, 'exit is not close: wait for all stdio and cleanup');
  f.child.emit('close', 0, null);
  assert.deepEqual(await result, { status: 130, signal: null, aborted: true });
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) assert.equal(f.signals.listenerCount(signal), 0);
});

test('owned command: ordinary completion preserves the exit status without signaling', async () => {
  const f=setup(); const result=runOwnedCommand('fake',[],{},f);
  f.child.emit('close', 7, null);
  assert.deepEqual(await result, { status: 7, signal: null, aborted: false });
  assert.deepEqual(f.sent, []);
});

test('owned command: a signal during spawn is forwarded after the owned handle exists', async () => {
  const f=setup();
  f.spawn=()=> { f.signals.emit('SIGHUP'); return f.child; };
  const result=runOwnedCommand('fake',[],{},f);
  assert.deepEqual(f.sent,['SIGINT']);
  f.child.emit('close', null, 'SIGINT');
  assert.deepEqual(await result, { status: 130, signal: 'SIGINT', aborted: true });
});

test('owned command: spawn errors clean signal handlers and remain failures', async () => {
  const f=setup(); const result=runOwnedCommand('fake',[],{},f);
  f.child.emit('error',new Error('synthetic spawn failure'));
  await assert.rejects(result,/synthetic spawn failure/);
  for (const signal of ['SIGINT','SIGTERM','SIGHUP']) assert.equal(f.signals.listenerCount(signal),0);
});

test('owned command: errors after spawn still wait for the running child to close', async () => {
  const f=setup(); f.child.pid=12345;
  let settled=false;
  const result=runOwnedCommand('fake',[],{},f).finally(() => { settled=true; });
  f.child.emit('error',new Error('synthetic running-child error'));
  await Promise.resolve();
  assert.equal(settled,false);
  f.child.emit('close',1,null);
  await assert.rejects(result,/synthetic running-child error/);
});
