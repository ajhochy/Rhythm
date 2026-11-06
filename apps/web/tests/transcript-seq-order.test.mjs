import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

const compile = (url) => ts.transpileModule(readFileSync(url, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const dataModule = (source) => `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
const workspaceAccessUrl = dataModule(compile(new URL('../src/gateway/workspace-access.ts', import.meta.url)));
const sessionsUrl = dataModule(compile(new URL('../src/gateway/sessions.ts', import.meta.url))
  .replace("from './workspace-access'", `from '${workspaceAccessUrl}'`));
const mapper = await import(sessionsUrl);
const reducer = await import(dataModule(compile(new URL('../src/gateway/transcript-reducer.ts', import.meta.url))
  .replace("from './sessions'", `from '${sessionsUrl}'`)));

// REST rows: numeric row id = durable seq, sdkMessageId = engine id. Clocks deliberately disagree.
const row = (rowId, sdkMessageId, role, createdAt, text) => mapper.mapMessage({
  id: rowId, sdkMessageId, role, createdAt, parts: [{ id: `${sdkMessageId}-p`, type: 'text', text }],
});
const seeded = () => reducer.mergeTranscriptPage(reducer.emptyTranscript(), [
  row(7, 'msg_zzz_user', 'user', '2026-10-23T10:00:05.000Z', 'first'),
  row(8, 'msg_aaa_reply', 'assistant', '2026-10-23T10:00:01.000Z', 'second'),
], { mode: 'merge', hasMore: false });

test('seq-order: REST rows order by durable seq even when createdAt and ids disagree', () => {
  // Catches: ordering by createdAt/lexical id put the reply above the prompt it answers.
  assert.deepEqual(seeded().messages.map(m => m.id), ['msg_zzz_user', 'msg_aaa_reply']);
});

test('seq-order: a live update to an older durable row keeps its position', () => {
  // Catches: a live message.updated (no seq) replacing a REST row moved it to the transcript tail.
  const next = reducer.applyTranscriptEvent(seeded(), {
    v: 1, type: 'message.updated', id: 's', info: { id: 'msg_zzz_user', role: 'user', time: { created: 1 } },
  });
  assert.deepEqual(next.messages.map(m => m.id), ['msg_zzz_user', 'msg_aaa_reply']);
});

test('seq-order: mixed durable and live rows sort transitively, live rows after durable', () => {
  // Catches: the nontransitive comparator (seq 2 < live < seq 1) leaving seq 2 ahead of seq 1.
  let state = seeded();
  state = reducer.applyTranscriptEvent(state, {
    v: 1, type: 'message.updated', id: 's', info: { id: 'msg_000_live', role: 'assistant', time: { created: 0 } },
  });
  assert.deepEqual(state.messages.map(m => m.id), ['msg_zzz_user', 'msg_aaa_reply', 'msg_000_live']);
});
