import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  AGENT_SERVER_KEYS, AI_ACCOUNTS_KEYS, AUTH_KEYS, BRIDGE_KEYS, COLONY_VIEW_KEYS,
  DAYFLOW_DESKTOP_KEYS, DAYFLOW_VIEW_KEYS, GATEWAY_KEYS, HERMES_KEYS, HERMES_VIEW_KEYS, HUMAN_APPROVAL_KEYS, OPEN_DESIGN_VIEW_KEYS, REMOTE_ENVIRONMENTS_KEYS, UPDATE_KEYS,
  validateSecuritySmokeReceipt,
} from '../src/security-smoke-receipt.mjs';

const validReceipt = {
  bridge: {
    keys: BRIDGE_KEYS,
    frozen: true,
    gateway: {
      keys: GATEWAY_KEYS,
      frozen: true,
    },
    auth: { keys: AUTH_KEYS, frozen: true },
    humanApproval: { keys: HUMAN_APPROVAL_KEYS, frozen: true },
    agentServer: { keys: AGENT_SERVER_KEYS, frozen: true },
    hermes: { keys: HERMES_KEYS, frozen: true },
    hermesView: { keys: HERMES_VIEW_KEYS, frozen: true },
    colonyView: { keys: COLONY_VIEW_KEYS, frozen: true },
    openDesignView: { keys: OPEN_DESIGN_VIEW_KEYS, frozen: true },
    aiAccounts: { keys: AI_ACCOUNTS_KEYS, frozen: true },
    remoteEnvironments: { keys: REMOTE_ENVIRONMENTS_KEYS, frozen: true },
    updates: { keys: UPDATE_KEYS, frozen: true },
    dayflowDesktop: { keys: DAYFLOW_DESKTOP_KEYS, frozen: true },
    dayflowView: { keys: DAYFLOW_VIEW_KEYS, frozen: true },
    nodeExposed: false,
    value: { version: 7 },
  },
  denials: {
    navigation: true,
    popup: true,
    permission: true,
    download: true,
    malformedProtocol: true,
  },
};

// Security smoke is always an ordinary launch (main refuses a qualification actor with --smoke), so main answers the
// qualification probe with null. `qualified` models a fixture launch, whose extra readback the smoke gate must reject.
async function receiptFromRealPreload({ qualified = false } = {}) {
  let bridge;
  runInNewContext(await readFile(new URL('../src/preload.cjs', import.meta.url), 'utf8'), {
    require(name) {
      assert.equal(name, 'electron');
      return {
        contextBridge: { exposeInMainWorld: (key, value) => { assert.equal(key, 'rhythmShell'); bridge = value; } },
        ipcRenderer: { invoke: async () => undefined, on() {}, send() {}, sendSync: (channel) => (channel === 'rhythm:qualification-local-production-api:get' && !qualified ? null : 'https://example.invalid') },
      };
    },
    process: { argv: [], env: {}, platform: 'darwin' },
    window: { addEventListener() {}, dispatchEvent() {} },
  });
  const keys = (value) => ({ keys: Object.keys(value), frozen: Object.isFrozen(value) });
  return {
    bridge: {
      ...keys(bridge),
      gateway: keys(bridge.gateway),
      auth: keys(bridge.auth),
      humanApproval: keys(bridge.humanApproval),
      agentServer: keys(bridge.agentServer),
      hermes: keys(bridge.hermes),
      hermesView: keys(bridge.hermesView),
      colonyView: keys(bridge.colonyView),
      openDesignView: keys(bridge.openDesignView),
      aiAccounts: keys(bridge.aiAccounts),
      remoteEnvironments: keys(bridge.remoteEnvironments),
      updates: keys(bridge.updates),
      dayflowDesktop: keys(bridge.dayflowDesktop),
      dayflowView: keys(bridge.dayflowView),
      nodeExposed: false,
      value: { version: bridge.version },
    },
    denials: structuredClone(validReceipt.denials),
  };
}

test('issue-1542-c12: signed security smoke accepts both exact Hermes bridge receipts', () => {
  assert.deepEqual(validateSecuritySmokeReceipt(validReceipt), { ok: true });
});

test('review:security-smoke-receipt.mjs:5 validates the real preload closed surface', async () => {
  assert.deepEqual(validateSecuritySmokeReceipt(await receiptFromRealPreload()), { ok: true });
});

test('review:security-smoke-receipt.mjs:5 rejects an unexpected real agentServer capability', async () => {
  const receipt = await receiptFromRealPreload();
  receipt.bridge.agentServer.keys.push('unexpected');
  assert.deepEqual(validateSecuritySmokeReceipt(receipt), {
    ok: false,
    reason: 'bridge.agentServer.keys does not match the closed capability surface',
  });
});

test('review:security-smoke-receipt.mjs:5 rejects an unexpected real colonyView capability', async () => {
  const receipt = await receiptFromRealPreload();
  receipt.bridge.colonyView.keys.push('unexpected');
  assert.deepEqual(validateSecuritySmokeReceipt(receipt), {
    ok: false,
    reason: 'bridge.colonyView.keys does not match the closed capability surface',
  });
});

test('Dayflow desktop receipt requires the exact frozen metadata-only bridge', () => {
  assert.deepEqual(validateSecuritySmokeReceipt(validReceipt), { ok: true });
  const mutations = [
    (receipt) => { delete receipt.bridge.dayflowDesktop; },
    (receipt) => { receipt.bridge.dayflowDesktop.keys.push('filesystem'); },
    (receipt) => { receipt.bridge.dayflowDesktop.keys.reverse(); },
  ];
  for (const mutate of mutations) {
    const receipt = structuredClone(validReceipt);
    mutate(receipt);
    assert.deepEqual(validateSecuritySmokeReceipt(receipt), {
      ok: false,
      reason: 'bridge.dayflowDesktop.keys does not match the closed capability surface',
    });
  }
  const unfrozen = structuredClone(validReceipt);
  unfrozen.bridge.dayflowDesktop.frozen = false;
  assert.deepEqual(validateSecuritySmokeReceipt(unfrozen), {
    ok: false,
    reason: 'bridge.dayflowDesktop.frozen must be true',
  });
});

test('native Dayflow receipt requires the exact frozen six-method bridge', async () => {
  assert.deepEqual(DAYFLOW_VIEW_KEYS, ['getStatus', 'attach', 'setBounds', 'setBlocked', 'detach', 'returnFocus']);
  assert.deepEqual(validateSecuritySmokeReceipt(await receiptFromRealPreload()), { ok: true });
  // The qualification-only frame readback never belongs to the closed ordinary-launch surface.
  assert.deepEqual(validateSecuritySmokeReceipt(await receiptFromRealPreload({ qualified: true })), {
    ok: false,
    reason: 'bridge.dayflowView.keys does not match the closed capability surface',
  });
  for (const mutate of [
    (receipt) => { delete receipt.bridge.dayflowView; },
    (receipt) => { receipt.bridge.dayflowView.keys.push('loadAddon'); },
    (receipt) => { receipt.bridge.dayflowView.keys.reverse(); },
  ]) {
    const receipt = structuredClone(validReceipt);
    mutate(receipt);
    assert.deepEqual(validateSecuritySmokeReceipt(receipt), {
      ok: false,
      reason: 'bridge.dayflowView.keys does not match the closed capability surface',
    });
  }
  const unfrozen = structuredClone(validReceipt);
  unfrozen.bridge.dayflowView.frozen = false;
  assert.deepEqual(validateSecuritySmokeReceipt(unfrozen), {
    ok: false,
    reason: 'bridge.dayflowView.frozen must be true',
  });
  const real = await receiptFromRealPreload();
  real.bridge.dayflowView.keys.push('loadAddon');
  assert.deepEqual(validateSecuritySmokeReceipt(real), {
    ok: false,
    reason: 'bridge.dayflowView.keys does not match the closed capability surface',
  });
});

test('OpenDesign receipt requires the exact frozen metadata-only bridge', () => {
  assert.deepEqual(validateSecuritySmokeReceipt(validReceipt), { ok: true });
  const mutations = [
    (receipt) => { delete receipt.bridge.openDesignView; },
    (receipt) => { receipt.bridge.openDesignView.keys.push('filesystem'); },
    (receipt) => { receipt.bridge.openDesignView.keys.reverse(); },
  ];
  for (const mutate of mutations) {
    const receipt = structuredClone(validReceipt);
    mutate(receipt);
    assert.deepEqual(validateSecuritySmokeReceipt(receipt), {
      ok: false,
      reason: 'bridge.openDesignView.keys does not match the closed capability surface',
    });
  }
  const unfrozen = structuredClone(validReceipt);
  unfrozen.bridge.openDesignView.frozen = false;
  assert.deepEqual(validateSecuritySmokeReceipt(unfrozen), {
    ok: false,
    reason: 'bridge.openDesignView.frozen must be true',
  });
});

test('signed security smoke rejects every unsafe bridge and denial invariant', () => {
  const invalidMutations = [
    (receipt) => { receipt.bridge.nodeExposed = true; },
    (receipt) => { receipt.bridge.keys.push('filesystem'); },
    (receipt) => { receipt.bridge.keys = receipt.bridge.keys.filter((key) => key !== 'selectDirectory'); },
    (receipt) => { receipt.bridge.frozen = false; },
    (receipt) => { receipt.bridge.gateway.keys.push('fetch'); },
    (receipt) => { receipt.bridge.gateway.frozen = false; },
    (receipt) => { receipt.bridge.auth.keys.push('token'); },
    (receipt) => { receipt.bridge.auth.frozen = false; },
    (receipt) => { receipt.bridge.humanApproval.keys.push('signBytes'); },
    (receipt) => { receipt.bridge.humanApproval.frozen = false; },
    (receipt) => { receipt.bridge.agentServer.keys.push('spawn'); },
    (receipt) => { receipt.bridge.agentServer.frozen = false; },
    (receipt) => { receipt.bridge.hermes.keys.push('token'); },
    (receipt) => { receipt.bridge.hermes.frozen = false; },
    (receipt) => { receipt.bridge.hermesView.keys.push('token'); },
    (receipt) => { receipt.bridge.hermesView.frozen = false; },
    (receipt) => { receipt.bridge.colonyView.frozen = false; },
    (receipt) => { receipt.bridge.remoteEnvironments.keys.push('deviceToken'); },
    (receipt) => { receipt.bridge.remoteEnvironments.frozen = false; },
    (receipt) => { receipt.bridge.updates.keys.push('install'); },
    (receipt) => { receipt.bridge.updates.frozen = false; },
    (receipt) => { receipt.bridge.value.version = 6; },
    (receipt) => { receipt.denials.navigation = false; },
    (receipt) => { receipt.denials.popup = false; },
    (receipt) => { receipt.denials.permission = false; },
    (receipt) => { receipt.denials.download = false; },
    (receipt) => { receipt.denials.malformedProtocol = false; },
  ];

  for (const mutate of invalidMutations) {
    const receipt = structuredClone(validReceipt);
    mutate(receipt);
    const result = validateSecuritySmokeReceipt(receipt);
    assert.equal(result.ok, false, `unsafe receipt passed: ${JSON.stringify(receipt)}`);
    assert.equal(typeof result.reason, 'string');
  }
  assert.equal(validateSecuritySmokeReceipt(null).ok, false);
});

test('Accounts receipt requires the exact frozen metadata-only bridge', () => {
  for (const accounts of [undefined, { keys: AI_ACCOUNTS_KEYS, frozen: false }, { keys: [...AI_ACCOUNTS_KEYS, 'readKey'], frozen: true }]) {
    const receipt = structuredClone(validReceipt);
    receipt.bridge.aiAccounts = accounts;
    assert.equal(validateSecuritySmokeReceipt(receipt).ok, false);
  }
});

test('main.mjs security-smoke receipt collects every object sub-bridge the validator checks', async () => {
  // The packaged --security-smoke receipt is built in main.mjs, not from preload directly; a bridge the
  // validator checks but main.mjs never collects fails every signed release smoke (regressed once by #1374).
  const main = await readFile(new URL('../src/main.mjs', import.meta.url), 'utf8');
  const objectBridges = ['gateway', 'auth', 'humanApproval', 'agentServer', 'hermes', 'hermesView', 'colonyView', 'openDesignView', 'aiAccounts', 'remoteEnvironments', 'dayflowDesktop', 'dayflowView'];
  for (const bridge of objectBridges) {
    assert.ok(BRIDGE_KEYS.includes(bridge), `${bridge} is a validated bridge`);
    assert.match(main, new RegExp(`Object\\.keys\\(window\\.rhythmShell\\?\\.${bridge}\\b`), `main.mjs receipt must collect ${bridge}`);
  }
});
