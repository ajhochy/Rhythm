import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer } from 'vite';

const source = await readFile(new URL('../src/components/tools/AgentSettingsTool.tsx', import.meta.url), 'utf8');
const runMcpAction = source.slice(source.indexOf('const runMcpAction'), source.indexOf('const removeMcp'));

async function loadOutcome() {
  // Middleware mode with no HMR/websocket: nothing listens on a port.
  const vite = await createServer({ envFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
  try {
    return (await vite.ssrLoadModule('/src/components/tools/AgentSettingsTool.tsx')).mcpConnectOutcome;
  } finally {
    await vite.close();
  }
}

test('MCP Reconnect answered ok:false reports an error, never "<name> connected."', async () => {
  const outcome = await loadOutcome();
  assert.equal(typeof outcome, 'function', 'AgentSettingsTool must export the connect outcome decision');
  // Bug caught: a failed server's Reconnect (POST /opencode/mcp/:name/connect → {ok:false}) announced success.
  const failed = outcome('w2fail', { ok: false, authorizationUrl: null });
  assert.equal('notice' in failed, false);
  assert.match(failed.error, /^w2fail did not connect\./);
  // Bug caught (packaged a0fe4c64b3): POST /connect answered {ok:true} while GET /opencode/mcp still
  // reported the server failed ("MCP error -32000: Connection closed"), and the UI said "connected.".
  const acknowledgedButFailed = outcome('w2fail', { ok: true, authorizationUrl: null }, 'failed');
  assert.equal('notice' in acknowledgedButFailed, false);
  assert.match(acknowledgedButFailed.error, /^w2fail did not connect \(failed\)\./);
  assert.equal('notice' in outcome('w2gone', { ok: true, authorizationUrl: null }, null), false);
  assert.deepEqual(outcome('w2live', { ok: true, authorizationUrl: null }, 'connected'), { notice: 'w2live connected.' });
  assert.deepEqual(outcome('canva', { ok: false, authorizationUrl: 'https://example.invalid/auth' }),
    { notice: 'canva requires browser authorization.' });
});

test('MCP connect handler routes through the outcome decision', () => {
  // Regression caught: the helper exists but the handler still hard-codes the success notice.
  assert.match(runMcpAction, /\(await mcp\.list\(\)\)\.find\(\(entry\) => entry\.name === server\.name\)\?\.status \?\? null/);
  assert.match(runMcpAction, /const outcome = mcpConnectOutcome\(server\.name, result, observed\);/);
  assert.match(runMcpAction, /if \('error' in outcome\) setMcpActionError\(outcome\.error\); else setActionNotice\('mcp', outcome\.notice\);/);
  assert.equal(runMcpAction.includes('`${server.name} connected.`'), false);
});
