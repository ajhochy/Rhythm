import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

// Actual shell, magazine hook and helpers; only service/DOM boundaries are in memory.
// Like the existing component tests, use the installed matching mobile React/test renderer.
const requireWeb = createRequire(new URL('../package.json', import.meta.url));
const requireMobile = createRequire(new URL('../../mobile/package.json', import.meta.url));
const ts = requireWeb('typescript');
const React = requireMobile('react');
const { act, create } = requireMobile('react-test-renderer');
const jsx = requireMobile('react/jsx-runtime');
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function load(relative, imports = {}) {
  const source = await readFile(new URL(`../src/${relative}`, import.meta.url), 'utf8');
  const module = { exports: {} };
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  new Function('require', 'module', 'exports', compiled)((id) => {
    if (Object.hasOwn(imports, id)) return imports[id];
    throw new Error(`Unexpected isolated artifact test import: ${id}`);
  }, module, module.exports);
  return module.exports;
}

const apiTypes = await load('gateway/live-artifacts.ts');
const magazine = await load('research/magazineArtifact.ts', { '../gateway/live-artifacts': apiTypes });
const bridgeIdentity = await load('pages/dashboard/liveArtifactBridgeIdentity.ts');
const selectionHash = await load('components/selection-hash.ts');
const forbidden = () => { throw new Error('Unexpected external effect in isolated artifact test'); };
const visual = { FocusDialog: () => null, Timestamp: () => null };
const tools = await load('pages/dashboard/ResearchMagazineTools.tsx', {
  react: React, 'react/jsx-runtime': jsx,
  '../../components/FocusDialog': visual, '../../components/Timestamp': visual,
  '../../components/Shell': { navigate: forbidden }, '../../composerSeed': { seedComposer: forbidden },
  '../../gateway/live-artifacts': apiTypes, '../../research/magazineArtifact': magazine,
  '../../saveTextFile': { researchExportName: forbidden, saveTextFile: forbidden },
});
let activeFixture;
const { LiveArtifactsShell } = await load('pages/dashboard/LiveArtifactsShell.tsx', {
  react: React, 'react/jsx-runtime': jsx,
  '../../components/FocusDialog': visual, '../../components/Timestamp': visual,
  '../../gateway/context': { useGateway: () => activeFixture.gateway },
  '../../gateway/auth': { useAuthUser: () => activeFixture.auth },
  '../../gateway/live-artifacts': apiTypes, '.': { DashboardPage: () => null },
  '../../research/magazineArtifact': magazine, './ResearchMagazineTools': tools,
  './liveArtifactBridgeIdentity': bridgeIdentity, '../../components/selection-hash': selectionHash,
  './liveArtifacts.css': {},
});

const ID = '0b6f7d1e-6a1c-4c7e-9a55-3f2d1c0b9a8e';
const BASE = `#/dashboard?artifactId=${ID}`;
const STATE = {
  kind: 'research-magazine', projectId: 'owned-project', runId: 'owned-run', discussionSessionId: 'owned-discussion',
  versions: [{ version: 1, runId: 'owned-run', createdAt: '2026-11-02T12:00:00Z', headings: ['Finding'] }],
  comments: [{ id: 'owned-comment', version: 1, anchor: 'finding', quote: 'Finding', text: 'Keep this', createdAt: '2026-11-02T12:00:00Z' }],
};

async function fixture(t, { tabs = [ID], hash = '#/agents' } = {}) {
  const listeners = new Map();
  const frames = [];
  const reads = [], renders = [], writes = [], preferences = [];
  let gate, failure;
  let detail = {
    id: ID, type: 'html', title: 'Owned research magazine', ownerUserId: 81, visibility: 'private', workspaceId: 8,
    currentBundleRevision: 1, currentBundleHash: 'a'.repeat(64), currentStateRevision: 2,
    declaredCapabilities: [], state: structuredClone(STATE), updatedAt: '2026-11-02T12:00:00Z',
  };
  const emit = (type, event) => { for (const listener of [...(listeners.get(type) ?? [])]) listener(event); };
  globalThis.window = {
    location: { hash, protocol: 'rhythm:' },
    addEventListener(type, listener) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); },
    removeEventListener(type, listener) { listeners.get(type)?.delete(listener); },
    open: forbidden,
  };
  globalThis.requestAnimationFrame = (callback) => { callback(); return 1; };
  const liveArtifacts = {
    async get(id) {
      assert.equal(id, ID); reads.push(id);
      if (failure) { const error = failure; failure = undefined; throw error; }
      if (gate) { const pending = gate; gate = undefined; await pending; }
      return structuredClone(detail);
    },
    async render(id) { assert.equal(id, ID); renders.push(id); return '<article><h2 id="finding">Finding</h2></article>'; },
    async updateState(id, revision, state) {
      assert.equal(id, ID); assert.equal(revision, detail.currentStateRevision);
      writes.push({ id, revision, state: structuredClone(state) });
      detail = { ...detail, currentStateRevision: revision + 1, state: structuredClone(state) };
      return structuredClone(detail);
    },
  };
  activeFixture = {
    auth: { user: { id: 81, artifactTabIds: tabs }, setArtifactTabIds() {} },
    gateway: { mode: 'live', domains: {
      liveArtifacts,
      userPreferences: { async updateArtifactTabIds(ids) { preferences.push([...ids]); } },
      messages: { users: forbidden }, research: { startDiscussion: forbidden },
    } },
  };
  let tree;
  await act(async () => {
    tree = create(React.createElement(LiveArtifactsShell, { route: '/dashboard' }), {
      createNodeMock(element) {
        if (element.type !== 'iframe') return { focus() {} };
        const node = { contentWindow: { document: frames.length + 1 } };
        frames.push(node); return node;
      },
    });
  });
  t.after(async () => { await act(async () => tree.unmount()); });
  const frameElements = () => tree.root.findAllByProps({ 'data-testid': 'live-artifact-frame' });
  const navigate = async (next) => {
    await act(async () => { window.location.hash = next; emit('hashchange', {}); });
  };
  function bridge() {
    const source = frames.at(-1).contentWindow;
    const token = frames.length.toString(16).padStart(32, '0');
    const responses = [];
    const port = { closed: 0, start() {}, close() { this.closed++; }, postMessage(value) { responses.push(value); }, onmessage: null };
    emit('message', { source, data: { __rhythmBridgeDocument: true, documentToken: token }, ports: [port] });
    assert.equal(typeof port.onmessage, 'function', 'the real host accepts the exact mounted frame handshake');
    let serial = 0;
    return {
      port,
      async request(method, params = {}) {
        const id = String(++serial);
        await act(async () => port.onmessage({ data: { __rhythmBridge: true, documentToken: token, id, method, params } }));
        const response = responses.find(value => value.id === id);
        assert.ok(response, 'real host must deliver the requested response');
        assert.equal(response.error, undefined);
        return response.result;
      },
    };
  }
  return {
    tree, frames, reads, renders, writes, preferences, frameElements, navigate, bridge,
    stored: () => structuredClone(detail),
    holdRead() { let release; gate = new Promise(resolve => { release = resolve; }); return async () => { await act(async () => release()); }; },
    failRead(error) { failure = error; },
  };
}

test('anchor-return-c1: an anchored return remounts the cached frame and delivers focus without changing stored context', async (t) => {
  // Regression: changing focusAnchor on an already-loaded document never repeats research.focus.
  const f = await fixture(t);
  const before = f.stored();
  const oldFrame = f.frames.at(-1);
  const oldBridge = f.bridge();
  assert.deepEqual(await oldBridge.request('research.focus'), { anchor: null });
  const release = f.holdRead();
  await f.navigate(`${BASE}&anchor=finding`);
  assert.equal(f.frameElements().length, 0, 'cached iframe must be removed while the anchored document reloads');
  assert.equal(oldBridge.port.closed, 1);
  await release();
  assert.notEqual(f.frames.at(-1), oldFrame);
  assert.equal(f.frames.length, 2);
  assert.equal(f.frameElements()[0].props.src, `rhythm-artifact://app/${ID}`);
  assert.equal(f.frameElements()[0].props.sandbox, 'allow-scripts');
  const current = f.bridge();
  assert.deepEqual(await current.request('research.focus'), { anchor: 'finding' });
  assert.deepEqual(await current.request('state.get', null), { state: STATE, stateRevision: 2 });
  assert.deepEqual(f.stored(), before);
  assert.equal(f.renders.length, 2);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.preferences, []);
});

test('anchor-return-c2: ordinary and invalid-anchor navigation retain the ready document', async (t) => {
  const f = await fixture(t);
  const original = f.frames.at(-1);
  const channel = f.bridge();
  for (const route of [BASE, `${BASE}&anchor=bad%2Fanchor`, `${BASE}&anchor=${'x'.repeat(121)}`]) {
    await f.navigate('#/agents');
    await f.navigate(route);
    assert.equal(f.frames.at(-1), original);
    assert.deepEqual(await channel.request('research.focus'), { anchor: null });
  }
  const reads = f.reads.length;
  await f.navigate('#/dashboard?artifactId=foreign&anchor=finding');
  assert.equal(f.reads.length, reads);
  assert.equal(f.renders.length, 1);
  assert.equal(channel.port.closed, 0);
  assert.deepEqual(f.writes, []);
});

test('anchor-return-c3: repeated and changed section requests refresh, while later unanchored navigation clears focus', async (t) => {
  const f = await fixture(t);
  for (const anchor of ['finding', 'finding', 'other-section']) {
    const previous = f.frames.at(-1);
    await f.navigate('#/agents');
    const release = f.holdRead();
    await f.navigate(`${BASE}&anchor=${anchor}`);
    assert.equal(f.frameElements().length, 0);
    await release();
    assert.notEqual(f.frames.at(-1), previous);
    const channel = f.bridge();
    assert.deepEqual(await channel.request('research.focus'), { anchor });
    await f.navigate('#/agents');
    await f.navigate(BASE);
    assert.deepEqual(await channel.request('research.focus'), { anchor: null });
  }
  assert.equal(f.renders.length, 4);
  assert.deepEqual(f.stored().state, STATE);
  assert.deepEqual(f.writes, []);
});

test('anchor-return-c4: a first anchored open creates one document and one saved tab', async (t) => {
  const f = await fixture(t, { tabs: [], hash: `${BASE}&anchor=finding` });
  assert.equal(f.frames.length, 1);
  assert.equal(f.renders.length, 1);
  assert.deepEqual(f.preferences, [[ID]]);
  assert.deepEqual(await f.bridge().request('research.focus'), { anchor: 'finding' });
  assert.deepEqual(f.writes, []);
});

test('anchor-return-c5: a normal state update preserves the document and its responding bridge', async (t) => {
  const f = await fixture(t);
  const original = f.frames.at(-1);
  const channel = f.bridge();
  const next = { ...STATE, comments: [] };
  assert.deepEqual(await channel.request('state.update', { expectedStateRevision: 2, state: next }), { stateRevision: 3 });
  assert.equal(f.frames.at(-1), original);
  assert.equal(f.frames.length, 1);
  assert.equal(channel.port.closed, 0);
  assert.deepEqual(await channel.request('state.get', null), { state: next, stateRevision: 3 });
  assert.equal(f.renders.length, 1);
});

test('anchor-return-c6: a missing artifact on anchored refresh removes stale content and reports unavailable', async (t) => {
  const f = await fixture(t);
  const channel = f.bridge();
  const before = f.stored();
  f.failRead(new apiTypes.LiveArtifactsGatewayError(404, 'missing'));
  await f.navigate(`${BASE}&anchor=finding`);
  assert.equal(f.frameElements().length, 0);
  assert.match(JSON.stringify(f.tree.toJSON()), /This live artifact is unavailable/);
  assert.equal(channel.port.closed, 1);
  assert.deepEqual(f.stored(), before);
  assert.deepEqual(f.writes, []);
});
