import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Page, TestInfo } from '@playwright/test';

const run = promisify(execFile);

/** Every pid below `root` in a `ps -A -o pid=,ppid=` listing (root excluded). */
export function descendantPids(psListing: string, root: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of psListing.split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (!pid || ppid === undefined || Number.isNaN(ppid)) continue;
    children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  }
  const found: number[] = [];
  for (const queue = [root]; queue.length;) {
    for (const child of children.get(queue.shift()!) ?? []) { found.push(child); queue.push(child); }
  }
  return found;
}

/** Bound a call that may never settle (a frozen app's CDP never answers). */
function within<T>(promise: Promise<T>, ms: number): Promise<T | string> {
  return Promise.race([promise, new Promise<string>(done => setTimeout(() => done(`timed out after ${ms}ms`), ms).unref())]);
}

/**
 * Attach a `sample` of the app and every descendant (renderers, GPU, utility, api_server,
 * engine, Hermes backend), a ps snapshot, and the Hermes guest's own boot state/logs.
 * Samples first: they are the only evidence that survives a frozen main thread.
 */
export async function captureProcessDiagnostics(rootPid: number, testInfo: TestInfo, hermesGuest?: () => Page | undefined) {
  const notes: string[] = [];
  const pids = [rootPid, ...descendantPids((await run('/bin/ps', ['-A', '-o', 'pid=,ppid='])).stdout, rootPid)];
  const table = await run('/bin/ps', ['-o', 'pid,ppid,pcpu,rss,state,etime,command', '-p', pids.join(',')]).then(r => r.stdout, e => String(e));
  await testInfo.attach('process-tree', { body: table, contentType: 'text/plain' });
  await Promise.all(pids.map(async pid => {
    const file = testInfo.outputPath(`sample-${pid}.txt`);
    try {
      // ponytail: 3s per process, all in parallel; raise only if a hang needs a longer window.
      await run('/usr/bin/sample', [String(pid), '3', '-file', file], { timeout: 45_000 });
      await testInfo.attach(`sample-${pid}`, { path: file, contentType: 'text/plain' });
    } catch (error) { notes.push(`sample ${pid}: ${error instanceof Error ? error.message : String(error)}`); }
  }));
  const guest = hermesGuest?.();
  if (guest && !guest.isClosed()) {
    const state = await within(guest.evaluate(async () => {
      const desktop = (window as any).hermesDesktop;
      const settle = (call: () => Promise<unknown>) => call().catch((error: unknown) => `error: ${String(error)}`);
      return { url: location.href, bootProgress: await settle(() => desktop.getBootProgress()),
        bootstrap: await settle(() => desktop.getBootstrapState()), recentLogs: await settle(() => desktop.getRecentLogs()),
        visibleText: document.body.innerText.slice(0, 4000) };
    }), 10_000);
    await testInfo.attach('hermes-guest-state', { body: JSON.stringify(state, null, 2), contentType: 'application/json' });
  }
  if (notes.length) await testInfo.attach('process-diagnostics-notes', { body: notes.join('\n'), contentType: 'text/plain' });
}

const isHermesGuest = (candidate: Page) => /\/hermes-desktop\/renderer\/index\.html$/.test(new URL(candidate.url()).pathname);

type DiagnosticsFixture = (args: { packaged: { child: { pid?: number } }; page: Page }, use: () => Promise<void>, testInfo: TestInfo) => Promise<void>;
/** Auto fixture for Hermes specs: on a failed or timed-out Hermes test, capture before teardown. */
export const hermesFailureDiagnostics: [DiagnosticsFixture, { auto: true; timeout: number }] = [
  async ({ packaged, page }, use, testInfo) => {
    await use();
    if (testInfo.status === testInfo.expectedStatus || !/Hermes/.test(testInfo.title) || !packaged.child.pid) return;
    await captureProcessDiagnostics(packaged.child.pid, testInfo,
      () => page.context().browser()?.contexts().flatMap(context => context.pages()).find(isHermesGuest));
  },
  { auto: true, timeout: 90_000 },
];
