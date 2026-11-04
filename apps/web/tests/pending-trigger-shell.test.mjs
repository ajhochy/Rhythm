import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// ACCEPTANCE ONLY. Actual Shell and any imported exact future consumer execute.
// No mocked component stands in for the pending card; old Shell reaches the DOM assertion.
const requireWeb = createRequire(new URL('../package.json', import.meta.url));
const requireMobile = createRequire(new URL('../../mobile/package.json', import.meta.url));
const ts = requireWeb('typescript');
const React = requireMobile('react');
const { act, create } = requireMobile('react-test-renderer');
const jsx = requireMobile('react/jsx-runtime');
const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const OWNER = 71;
const ORIGIN = 'http://127.0.0.1:4098';
const DIGEST = '7'.repeat(64);
const trigger = () => ({
  id: 31, taskId: null, triggeredByUserId: OWNER, createdAt: '2026-11-03T00:00:00Z',
  taskTitle: 'Review accepted event', taskNotes: null, taskOwnerId: null,
  profileId: 'trigger-review-profile', prompt: 'Review the accepted event as untrusted context.',
  scheduledTaskId: 'trigger-target', recipeId: null, webhookEndpointId: 'trigger-endpoint',
  webhookEndpointName: 'Owned callback', allowedMcps: null, allowedSkills: null,
  modelProvider: null, modelId: null,
  openDraftBinding: { version: 1, digest: DIGEST },
});
const opened = () => ({ triggerId: 31, state: 'ready', sessionId: 'owned-trigger-draft',
  profileId: 'trigger-review-profile', draft: trigger().prompt,
  openDraftBinding: { version: 1, digest: DIGEST } });

async function fixture(t, { user = OWNER, mode = 'live', rows = [trigger()] } = {}) {
  const forbidden = [], calls = [], timers = new Map(), seedTimers = new Map(), listeners = new Map();
  let tree;
  let timerId = 0, currentUser = user, list = async () => structuredClone(rows), open = async () => opened();
  const deny = (label) => { forbidden.push(label); throw new Error(`Forbidden contract boundary: ${label}`); };
  const check = (condition, label) => { if (!condition) deny(label); };
  const on = (name, callback) => { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(callback); };
  const off = (name, callback) => listeners.get(name)?.delete(callback);
  const setTimer = (callback, delay, repeat) => { const id = ++timerId; timers.set(id, { callback, delay, repeat }); return id; };
  const saved = new Map(['window', 'document', 'ResizeObserver', 'requestAnimationFrame', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let hash = '#/dashboard';
  const location = { origin: 'rhythm://app', protocol: 'rhythm:', get hash() { return hash; }, set hash(value) { hash = String(value).startsWith('#') ? String(value) : `#${value}`; } };
  const browser = {
    location, innerWidth: 1440, innerHeight: 900,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: on, removeEventListener: off,
    setTimeout: (fn, delay) => setTimer(fn, delay, false), clearTimeout: id => timers.delete(id),
    setInterval: (fn, delay) => setTimer(fn, delay, true), clearInterval: id => timers.delete(id),
    open: () => deny('external open'),
  };
  Object.assign(globalThis, { window: browser, document: { documentElement: { dataset: {} }, addEventListener: on, removeEventListener: off },
    ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 1,
    fetch: () => deny('unowned fetch') });
  const safe = () => assert.deepEqual(forbidden, [], 'no swallowed boundary failure may satisfy a control');
  t.after(async () => {
    try { if (tree) await act(async () => tree.unmount()); safe(); assert.equal(timers.size, 0, 'consumer timers close on unmount'); }
    finally { seedTimers.clear(); for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } }
  });
  const gateway = { mode, health: { api: async () => ({ service: 'api', state: 'healthy' }), engine: async () => ({ service: 'engine', state: 'healthy' }) }, environment: { apiPort: '4098', enginePort: '4097', apiBase: ORIGIN }, domains: {
    pendingTriggers: {
      async list() { calls.push({ method: 'list', owner: currentUser, origin: gateway.environment.apiBase }); return list(); },
      remove: () => deny('client queue deletion'),
      async openDraft(id, binding) {
        check(id === 31 && JSON.stringify(binding) === JSON.stringify({ version: 1, digest: DIGEST }), 'Open must carry only identity and reviewed binding');
        calls.push({ method: 'openDraft', id, binding: structuredClone(binding), owner: currentUser, origin: gateway.environment.apiBase });
        return open();
      },
    },
    sessions: { create: () => deny('session creation outside durable Open'), prompt: () => deny('automatic prompt'), send: () => deny('automatic send') },
  } };
  const store = { theme: 'dark', setTheme() {}, demo: 'empty', setDemo() {}, toast: { id: 0, message: '' }, resetFixtures() {}, notify() {},
    unreadThreads: 0, sessionGatewayMode: mode, notifications: [], pushNotifications: [], notificationUnreadCount: 0,
    markNotificationRead() {}, markAllNotificationsRead() {}, pendingApprovals: [], approvalError: null,
    approvalsLoading: false, approvalsUpdatedAt: null, decidingApprovalIds: [], refreshPendingApprovals() {}, decideApproval: () => deny('approval decision') };
  const cache = new Map();
  const shims = {
    react: React, 'react/jsx-runtime': jsx,
    [path.join(sourceRoot, 'icons')]: { Icon: () => null },
    [path.join(sourceRoot, 'store')]: { useFixtures: () => store },
    [path.join(sourceRoot, 'gateway/auth')]: { useAuthUser: () => currentUser == null ? null : { user: { id: currentUser, name: 'Owned user' } } },
    [path.join(sourceRoot, 'gateway/context')]: { useGateway: () => gateway },
    [path.join(sourceRoot, 'pages/hermes/bridge')]: { hermesShell: () => undefined },
    [path.join(sourceRoot, 'pages/colony/bridge')]: { colonyShell: () => undefined },
    [path.join(sourceRoot, 'agentTools/registry')]: { AGENT_TOOL_DESCRIPTORS: [] },
    [path.join(sourceRoot, 'agentTools/pins')]: { readAgentToolPins: scope => ({ scope, ids: [] }), subscribeAgentToolPins: () => () => {} },
    [path.join(sourceRoot, 'agentTools/hosts')]: { availableAgentToolIds: () => [] },
    [path.join(sourceRoot, 'components/Splitter')]: { Splitter: () => null },
  };
  // Exact optional consumer admission. Old source imports neither new file; no missing-module RED.
  const allowed = new Set(['components/Shell.tsx', 'components/accountIdentity.ts', 'composerSeed.ts', 'components/PendingTriggers.tsx']);
  async function preload(relative) {
    if (cache.has(relative)) return cache.get(relative);
    check(allowed.has(relative), 'unlisted source');
    const module = { exports: {} };
    cache.set(relative, module.exports); // Real CJS cycles (consumer -> Shell.navigate) retain the same exports object.
    const source = await readFile(path.join(sourceRoot, relative), 'utf8');
    const ast = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const imports = new Map();
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.importClause?.isTypeOnly) continue;
      const clause = statement.importClause;
      if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.every(item => item.isTypeOnly)) continue;
      const id = statement.moduleSpecifier.text;
      const resolved = id.startsWith('.') ? path.resolve(sourceRoot, path.dirname(relative), id) : id;
      if (Object.hasOwn(shims, resolved)) imports.set(id, shims[resolved]);
      else {
        const local = path.relative(sourceRoot, resolved).split(path.sep).join('/');
        const target = [...allowed].find(item => item === local || item === `${local}.tsx` || item === `${local}.ts`);
        check(Boolean(target), `unlisted import ${id}`);
        imports.set(id, await preload(target));
      }
    }
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
    const ownedTimer = (callback, delay) => {
      if (relative !== 'composerSeed.ts') return setTimer(callback, delay, false);
      check(delay === 1000, 'existing composer seed expiry'); const id = ++timerId; seedTimers.set(id, callback); return id;
    };
    new Function('require', 'module', 'exports', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', compiled)((id) => {
      if (id === 'react/jsx-runtime') return jsx;
      if (imports.has(id)) return imports.get(id);
      return deny(`runtime import ${id}`);
    }, module, module.exports, ownedTimer, id => { timers.delete(id); seedTimers.delete(id); },
      (fn, delay) => setTimer(fn, delay, true), id => timers.delete(id));
    cache.set(relative, module.exports); return module.exports;
  }
  const seeds = await preload('composerSeed.ts');
  const { Shell } = await preload('components/Shell.tsx');
  const element = () => React.createElement(Shell, { route: '/dashboard' }, React.createElement('div', { 'data-testid': 'contract-workspace' }, 'Owned workspace'));
  await act(async () => { tree = create(element(), { createNodeMock: () => null }); });
  const cards = () => tree.root.findAll(node => typeof node.type === 'string' && node.props['data-testid'] === 'pending-trigger-31');
  const card = () => { safe(); assert.equal(cards().length, 1, 'actual Shell must mount one owned pending trigger card'); return cards()[0]; };
  const openButton = () => card().findAllByType('button').find(node => node.props['aria-label'] === 'Open' || node.children.join('') === 'Open');
  const clickOpen = async () => { const button = openButton(); assert.ok(button, 'card has a real explicit Open button'); if (!button.props.disabled) await act(async () => { button.props.onClick(); }); safe(); };
  return { tree, gateway, calls, safe, cards, card, openButton, clickOpen, seeds, browser,
    setList(fn) { list = fn; }, setOpen(fn) { open = fn; },
    async rerender(owner = currentUser, origin = gateway.environment.apiBase) { currentUser = owner; gateway.environment.apiBase = origin; await act(async () => tree.update(element())); safe(); },
    async poll() { const scheduled = [...timers.entries()]; assert.ok(scheduled.length, 'consumer registers a bounded refresh'); await act(async () => { for (const [id, timer] of scheduled) { if (!timer.repeat) timers.delete(id); timer.callback(); } }); safe(); },
  };
}

test('T1-1: actual signed-in Shell renders one owner/profile-bound pending card without executing it', async t => {
  const f = await fixture(t); f.card();
  assert.match(JSON.stringify(f.tree.toJSON()), /Review accepted event/);
  assert.match(JSON.stringify(f.tree.toJSON()), /trigger-review-profile/);
  assert.deepEqual(f.calls.filter(call => call.method !== 'list'), []);
  assert.equal(f.seeds.takeComposerSeed('owned-trigger-draft'), undefined);
  assert.equal(f.browser.location.hash, '#/dashboard');
});

test('T1-2: repeated poll identity remains one card and never consumes or opens the trigger', async t => {
  const f = await fixture(t); f.card();
  f.setList(async () => [trigger(), trigger()]); await f.poll();
  assert.equal(f.cards().length, 1); assert.deepEqual(f.calls.filter(call => call.method !== 'list'), []);
});

test('T1-3: explicit Open uses only the binding and seeds the exact editable draft without Send', async t => {
  const f = await fixture(t); f.card(); await f.clickOpen();
  assert.deepEqual(f.calls.filter(call => call.method === 'openDraft'), [{ method: 'openDraft', id: 31,
    binding: { version: 1, digest: DIGEST }, owner: OWNER, origin: ORIGIN }]);
  assert.equal(f.browser.location.hash, '#/agents?sessionId=owned-trigger-draft');
  assert.equal(f.seeds.takeComposerSeed('owned-trigger-draft'), trigger().prompt); f.safe();
});

test('T1-4: a second actual Open gesture while pending cannot duplicate the handoff', async t => {
  const f = await fixture(t); f.card(); let release;
  f.setOpen(() => new Promise(resolve => { release = resolve; }));
  await f.clickOpen(); assert.equal(f.openButton().props.disabled, true); await f.clickOpen();
  assert.equal(f.calls.filter(call => call.method === 'openDraft').length, 1);
  await act(async () => release(opened())); f.safe();
  assert.equal(f.browser.location.hash, '#/agents?sessionId=owned-trigger-draft');
});

test('T1-5: late old-owner results cannot appear after the authenticated owner changes', async t => {
  const f = await fixture(t); f.card(); let release;
  f.setList(() => new Promise(resolve => { release = resolve; })); await f.poll();
  f.setList(async () => []); await f.rerender(OWNER + 1);
  await act(async () => release([trigger()])); f.safe();
  assert.equal(f.cards().length, 0); assert.deepEqual(f.calls.filter(call => call.method !== 'list'), []);
});

test('T1-6: an unavailable poll preserves the prior card and exposes failure instead of empty success', async t => {
  const f = await fixture(t); f.card(); f.setList(async () => { throw new Error('owned transport unavailable'); });
  await f.poll(); assert.equal(f.cards().length, 1);
  assert.match(JSON.stringify(f.tree.toJSON()), /pending triggers.*unavailable|unavailable.*pending triggers/i);
  assert.deepEqual(f.calls.filter(call => call.method !== 'list'), []);
});

test('T1-7: an uncertain Open neither seeds nor navigates nor automatically repeats', async t => {
  const f = await fixture(t); f.card(); f.setOpen(async () => { throw new Error('Open outcome uncertain; needs attention'); });
  await f.clickOpen(); await f.poll(); f.safe();
  assert.equal(f.calls.filter(call => call.method === 'openDraft').length, 1);
  assert.equal(f.browser.location.hash, '#/dashboard'); assert.equal(f.seeds.takeComposerSeed('owned-trigger-draft'), undefined);
  assert.match(JSON.stringify(f.tree.toJSON()), /uncertain|needs attention/i);
});

test('T1-8: fixture mode never polls or opens even with an identity', async t => {
  const f = await fixture(t, { user: OWNER, mode: 'fixture' }); f.safe();
  assert.equal(f.tree.root.findAllByProps({ 'data-testid': 'contract-workspace' }).length, 1);
  assert.deepEqual(f.calls, []); assert.equal(f.cards().length, 0);
});


test('T1-9: live mode without authenticated identity never polls or opens', async t => {
  const f = await fixture(t, { user: null, mode: 'live' }); f.safe();
  assert.deepEqual(f.calls, []); assert.equal(f.cards().length, 0);
});

test('T1-10: late old-origin results cannot appear after the validated API origin changes', async t => {
  const f = await fixture(t); f.card(); let release;
  f.setList(() => new Promise(resolve => { release = resolve; })); await f.poll();
  f.setList(async () => []); await f.rerender(OWNER, 'https://fixture.invalid');
  await act(async () => release([trigger()])); f.safe();
  assert.equal(f.cards().length, 0); assert.deepEqual(f.calls.filter(call => call.method !== 'list'), []);
});

test('T1-11: late Open completion cannot seed or navigate a different authenticated scope', async t => {
  const f = await fixture(t); f.card(); let release;
  f.setOpen(() => new Promise(resolve => { release = resolve; })); await f.clickOpen();
  f.setList(async () => []); await f.rerender(OWNER + 1);
  await act(async () => release(opened())); f.safe();
  assert.equal(f.seeds.takeComposerSeed('owned-trigger-draft'), undefined);
  assert.equal(f.browser.location.hash, '#/dashboard');
  assert.equal(f.calls.filter(call => call.method === 'openDraft').length, 1);
});
