import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createServer } from 'vite';

const source = await readFile(new URL('../src/components/ToolWorkspace.tsx', import.meta.url), 'utf8');
const liveCookbook = source.slice(source.indexOf('function LiveCookbookTool'), source.indexOf('type Proposal'));

async function loadRunOnce() {
  // Middleware mode with no HMR/websocket: nothing listens on a port.
  const vite = await createServer({ envFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom', logLevel: 'error' });
  try {
    return (await vite.ssrLoadModule('/src/components/ToolWorkspace.tsx')).runOnce;
  } finally {
    await vite.close();
  }
}

test('cookbook Run: a second call while the first dispatch is pending is dropped, then Run works again', async () => {
  const runOnce = await loadRunOnce();
  assert.equal(typeof runOnce, 'function', 'ToolWorkspace must export the Run single-flight guard');
  const inFlight = { current: false };
  let dispatches = 0;
  let finish;
  const task = () => { dispatches += 1; return new Promise((resolve) => { finish = resolve; }); };

  // Bug caught: a double click on Run sent two POST /agent-cookbook/:id/run (two paid agent turns).
  const first = runOnce(inFlight, task);
  const second = runOnce(inFlight, task);
  assert.equal(await second, false);
  assert.equal(dispatches, 1);
  finish();
  assert.equal(await first, true);

  // A failed dispatch releases the guard, so the user can retry.
  await assert.rejects(runOnce(inFlight, async () => { throw new Error('run failed'); }));
  assert.equal(inFlight.current, false);
  assert.equal(await runOnce(inFlight, async () => { dispatches += 1; }), true);
  assert.equal(dispatches, 2);
});

test('cookbook Run: the live Run button goes through the guard and is disabled while a dispatch is pending', () => {
  // Regression caught: the guard exists but the button calls the gateway directly, or stays clickable.
  assert.match(liveCookbook, /const run = \(recipe: CookbookRecipe\) => runOnce\(runInFlight, async \(\) => \{/);
  assert.match(liveCookbook, /onClick=\{\(\) => void run\(selected\)\} disabled=\{runningId !== null\}/);
  assert.equal((liveCookbook.match(/cookbook!\.run\(/g) ?? []).length, 1, 'only the guarded path may dispatch');
});
