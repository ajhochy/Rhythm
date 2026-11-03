import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, API, expectOwnedEngineRestart, localRows, waitForApiEngineReadiness } from './feature-test';
import { waitForSignedIn } from './packaged-app';
import { manifestPathOrNull, privateActor, shortNonce } from './helpers/w2-schedules-fixture';
import { alive, writeEngraphStub } from './helpers/w3-quality-engraph-stub';

// The packaged API's real /engraph-manager/* lifecycle routes and /agent-memory reference search, driven
// with a fixture-owned stub CLI selected through the product's own choose-binary path. The packaged app runs
// with HOME inside the fixture, so the manager config and the Rhythm-only Engraph home are fixture-owned; the
// test refuses to mutate anything until it has proven that. No real engraph install is touched.
// Not covered (no seam here): the signed Flutter Settings UI (this harness drives only the Electron bundle,
// which has no Engraph UI) and macOS permission (TCC) diagnostics, which are native OS prompts.
type Status = { enabled: boolean; state: string; executablePath: string | null; discoverySource: string | null; version: string | null;
  approvedMemoryRoot: string | null; engraphHomeDir: string; lastHealthyAt: string | null; lastFailureCategory: string | null;
  lastFailureMessage: string | null; backendCount: number; backendOwnership: string;
  backends: Array<{ pid: number; classification: string; state: string; action: string }>;
  freshness: { state: string; requestedRevision: number; appliedRevision: number } };
type References = { status: string; hitCount: number; returned: number; references: Array<{ id: string; sourceId: string; lane: string;
  nativeRank: number; confidence: null; excerpt: string; referenceSourceId?: string }> };

const title = '[AI GAP:engraph-semantic-memory-runtime] Engraph manager: invalid binaries are refused with actionable states, an unmarked foreign backend is reported and never killed, index/health failures recover by Retry, Ready only after an authenticated search, owner-safe references, Rebuild and app restart recover ownership, and Disable stops only the owned backend while FTS still answers @tier:no-model';

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ packaged }) => {
  // Bugs caught: a non-engraph or non-executable path persisted as the backend; a foreign process killed or
  // silently adopted; "ready" published from process existence instead of an authenticated search; failures
  // that cannot be retried; references that leak a non-canonical or unowned note; ownership lost across rebuild
  // or restart (orphaned/duplicate backends); and disable leaving the owned backend alive or breaking FTS.
  test.setTimeout(420_000);
  const { manifest, api } = await privateActor();
  const fixtureRoot = realpathSync(manifest.fixtureRoot);
  const engraphHome = path.join(fixtureRoot, 'home', 'Library', 'Application Support', 'Rhythm', 'engraph-home');
  const nonce = shortNonce();
  const token = `engraphsmoke${nonce}`;
  const content = `[smoke] ${token} canonical semantic memory reference for the w3 engraph lifecycle.`;
  const post = (route: string, body?: unknown) => api.fetch(`/engraph-manager${route}`, { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const status = () => api.json<Status>('/engraph-manager/status');
  const settle = async (predicate: (value: Status) => boolean, message: string, timeout = 60_000) => {
    let last: Status | undefined;
    await expect.poll(async () => predicate(last = await status()), { timeout, intervals: [250, 500, 1_000], message }).toBe(true);
    return last!;
  };
  const references = () => api.json<References>(`/agent-memory/search?q=${token}&view=references`);
  const servePids = () => stub.calls().filter(call => call.cmd === 'serve' && call.configured).map(call => call.pid);

  // Refuse every mutation unless the manager's config and home are provably fixture-owned.
  expect(process.env.RHYTHM_ENGRAPH_MANAGER_CONFIG_FILE, 'UNVERIFIED: an inherited manager config override could point outside the fixture').toBeUndefined();
  expect(process.env.RHYTHM_ENGRAPH_HOME_DIR, 'UNVERIFIED: an inherited Engraph home override could point outside the fixture').toBeUndefined();
  const initial = await status();
  expect(initial.engraphHomeDir, 'UNVERIFIED: the packaged API must resolve its Engraph home inside the fixture HOME').toBe(engraphHome);
  expect(initial.enabled, 'UNVERIFIED: a fresh fixture starts with the manager off').toBe(false);
  if (initial.executablePath) expect(initial.executablePath.startsWith(`${fixtureRoot}/`), 'refusing a foreign configured binary').toBe(true);

  const stub = writeEngraphStub(fixtureRoot);
  let foreign: ChildProcess | null = null;
  let foreignClosed: Promise<void> | null = null;
  const stopOwnedForeign = async () => {
    const child = foreign;
    if (!child) return;
    // A recycled numeric PID is not ownership. Signal only our still-running handle.
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await foreignClosed;
    foreign = null;
  };
  let memoryIndexId: string | null = null;
  let memoryPath: string | null = null;
  let enabled = false;
  try {
    // Owner-scoped canonical note, written before enabling so no refresh races the start.
    const remembered = await api.fetch('/agent-memory', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'fact', source: 'manual', content, tags: ['smoke', nonce] }) });
    expect(remembered.status).toBe(201);
    memoryPath = (await remembered.json() as { path: string }).path;
    const rows = localRows('SELECT id,source_id FROM agent_memory WHERE content=?', content);
    expect(rows).toMatchObject([{ source_id: memoryPath }]);
    memoryIndexId = String(rows[0].id);
    const fts = async () => (await api.json<Array<{ content: string }>>(`/agent-memory/search?q=${token}`)).map(row => row.content);
    expect(await fts()).toEqual([content]);
    // No backend yet: references degrade honestly, never a fabricated hit.
    expect(await references()).toMatchObject({ status: 'backend_unavailable', references: [], returned: 0 });

    // Invalid selections are refused, explained, and never persisted.
    for (const [candidate, reason] of [[path.join(stub.dir, 'absent', 'engraph'), 'not_found'], [stub.notExecutable, 'not_executable'],
      [stub.wrongVersion, 'unexpected_output']] as const) {
      const refused = await post('/choose-binary', { path: candidate });
      expect(refused.status).toBe(200);
      expect(await refused.json()).toEqual({ ok: false, reason });
      expect(await status()).toMatchObject({ enabled: false, state: 'error', executablePath: initial.executablePath,
        lastFailureCategory: 'binary_invalid', lastFailureMessage: `selected executable failed validation (${reason})` });
    }
    const chosen = await post('/choose-binary', { path: stub.binary });
    expect(await chosen.json()).toEqual({ ok: true });
    expect(await status()).toMatchObject({ enabled: false, executablePath: stub.binary, discoverySource: 'user-selected',
      version: '1.7.2', lastFailureCategory: null, backendCount: 0, backendOwnership: 'none' });

    // An unmarked backend of the same binary (not started by Rhythm) is reported, blocks the start, and survives.
    foreign = spawn(stub.binary, ['serve', '--http', '--read-only', '--port', '9', '--host', '127.0.0.1'],
      { env: { HOME: path.join(stub.dir, 'foreign-home'), PATH: process.env.PATH ?? '' }, stdio: 'ignore' });
    foreignClosed = new Promise<void>(resolve => foreign!.once('close', () => resolve()));
    const foreignPid = foreign.pid!;
    await expect.poll(() => stub.calls().some(call => call.cmd === 'serve' && call.pid === foreignPid && call.configured === false)).toBe(true);
    expect((await status()).backends).toEqual([{ pid: foreignPid, classification: 'stray', state: 'unknown', action: 'inspect-manually' }]);
    expect((await status()).backendOwnership).toBe('foreign');
    expect(await (await post('/enable')).json()).toMatchObject({ accepted: true });
    enabled = true;
    await settle(value => value.state === 'error', 'a foreign backend must block the managed start');
    expect(await status()).toMatchObject({ enabled: true, lastFailureCategory: 'spawn_failed',
      lastFailureMessage: 'an unmarked Engraph backend may use this managed home; inspect it manually before retrying' });
    expect(alive(foreignPid), 'the foreign backend must never be signalled').toBe(true);
    expect(stub.calls().filter(call => call.cmd === 'index'), 'nothing indexed while ownership is unproven').toEqual([]);
    await stopOwnedForeign();
    await expect.poll(() => alive(foreignPid)).toBe(false);

    // Index failure, then a health check refused by the backend; each fails visibly and Retry recovers.
    stub.setMode('index-fail');
    expect(await (await post('/retry')).json()).toMatchObject({ accepted: true });
    await settle(value => value.lastFailureCategory === 'index_failed', 'an index failure must surface as index_failed');
    expect((await status()).state).toBe('error');
    stub.setMode('deny');
    expect(await (await post('/retry')).json()).toMatchObject({ accepted: true });
    await settle(value => value.lastFailureCategory === 'permission_denied', 'a 401 health search must surface as permission_denied');
    const deniedServe = servePids();
    expect(deniedServe).toHaveLength(1);
    await expect.poll(() => alive(deniedServe[0]), { message: 'an unhealthy backend is stopped, not left running' }).toBe(false);
    stub.setMode('ok');
    expect(await (await post('/retry')).json()).toMatchObject({ accepted: true });
    const ready = await settle(value => value.state === 'ready', 'Retry must reach Ready');
    const memoryRoot = ready.approvedMemoryRoot!;
    expect(memoryRoot.startsWith(`${fixtureRoot}/`)).toBe(true);
    const [firstServe] = servePids().slice(-1);
    expect(ready).toMatchObject({ enabled: true, lastFailureCategory: null, lastHealthyAt: expect.any(String), backendCount: 1,
      backendOwnership: 'owned', backends: [{ pid: firstServe, classification: 'owned', state: 'healthy', action: 'disable' }] });

    // Ready was earned by an authenticated search; the backend ran sandboxed in the Rhythm-only home.
    const calls = stub.calls();
    expect(calls.some(call => call.cmd === 'search' && call.auth && call.query === 'rhythm-engraph-health-check')).toBe(true);
    for (const call of calls.filter(call => call.cmd === 'index' || (call.cmd === 'serve' && call.configured))) expect(call.home).toBe(engraphHome);
    // Three starts reached indexing (index-fail, deny, ok); each Retry start indexed exactly the approved root with a
    // plain `index <root>` (retry() never passes --rebuild). A `--rebuild` of the same root may also appear here: a
    // canonical note removed earlier in this fixture (e.g. a prior spec's memory cleanup) is retained as a destructive
    // mutation by EngraphMemoryRefreshBridge while the manager is off, and is admitted once a binding exists, so the
    // refresh scheduler purges it with a destructive whole-root reindex (seen at 120ff97d53: a second
    // "managed engraph process exited" after the ok start). Regression caught: Retry escalating to --rebuild, or any
    // index of a root other than the approved one.
    const indexed = calls.filter(call => call.cmd === 'index').map(call => JSON.stringify(call.args));
    expect(indexed.filter(args => args === JSON.stringify([memoryRoot])).length, 'each Retry start runs a plain index').toBeGreaterThanOrEqual(3);
    for (const args of indexed) expect([JSON.stringify([memoryRoot]), JSON.stringify([memoryRoot, '--rebuild'])], 'only the approved root is indexed').toContain(args);
    const configPath = path.join(engraphHome, '.engraph', 'config.toml');
    expect(lstatSync(configPath).mode & 0o777).toBe(0o600);
    const config = readFileSync(configPath, 'utf8');
    expect(config).toContain(`vault_path = ${JSON.stringify(memoryRoot)}`);
    expect(config).toContain('permissions = "read"');
    const port = Number(config.match(/^port = (\d+)$/m)![1]);
    const anonymous = await fetch(`http://127.0.0.1:${port}/api/search`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: token, top_n: 1 }), signal: AbortSignal.timeout(5_000) });
    expect(anonymous.status, 'the managed service must refuse a request without the private key').toBe(401);
    expect(await (await post('/check-health')).json()).toMatchObject({ ok: true, latencyMs: expect.any(Number) });

    // Native-ranked, owner-safe reference to exactly the canonical note. nativeRank is the backend's own ordinal:
    // the vault's navigation notes (index.md) also mention the note and may rank above it; they are dropped as
    // noise without renumbering. Regression caught: ranks renumbered after filtering, or a navigation note released.
    // hitCount is NOT the native hit count here: /agent-memory/search?view=references passes the generic release
    // fence (isGenericMemoryAdmissionAllowed), and searchMemoryReferencesWithReceipts then reports only the released
    // references so withheld native hits cannot leak as a side channel. Regression caught: the raw native count
    // (navigation noise, withheld notes) exposed to a generic caller.
    const found = await references();
    const native = stub.calls().filter(call => call.cmd === 'search' && call.auth && call.query === token).at(-1)?.files ?? [];
    const canonicalRank = native.findIndex(file => file === memoryPath || file.endsWith(`/${memoryPath}`)) + 1;
    expect(canonicalRank, `the backend must return the canonical note: ${JSON.stringify(native)}`).toBeGreaterThan(0);
    for (const file of native.slice(0, canonicalRank - 1)) expect(['index.md', 'log.md'], `only navigation noise may outrank it: ${file}`).toContain(path.basename(file));
    expect(found).toMatchObject({ status: 'used', hitCount: 1, returned: 1, references: [{ id: memoryIndexId, sourceId: memoryPath,
      lane: 'semantic', nativeRank: canonicalRank, confidence: null, excerpt: content, referenceSourceId: `memory:${memoryIndexId}` }] });

    // Rebuild replaces the owned backend through a --rebuild index. The note above was written while the manager was
    // off, so EngraphMemoryRefreshBridge retained its canonical mutation and re-offers it every 5 s; once admitted, the
    // refresh scheduler runs its own whole-root plain `index <root>` and replaces the backend, by design, and that can
    // land after the rebuild. So the rebuild's index is found among the indexes since the request (not assumed last),
    // and the owned backend is read only once the manager is quiescent. Regression caught: Rebuild without --rebuild.
    const sinceRebuild = stub.calls().length;
    expect(await (await post('/rebuild')).json()).toMatchObject({ accepted: true });
    const quiescent = (value: Status) => value.state === 'ready' && value.freshness.state === 'idle'
      && value.freshness.appliedRevision >= value.freshness.requestedRevision;
    // Regression caught (412bb3f493): status published the persisted "ready" with zero backends while Rebuild stopped the old
    // one, and `backends[0]?.pid !== firstServe` accepted that empty list. A Ready needs exactly one new owned backend.
    await settle(value => quiescent(value) && value.backends.length === 1 && value.backends[0].classification === 'owned'
      && value.backends[0].pid !== firstServe, 'Rebuild must return to a quiescent Ready on a new owned backend');
    const rebuildIndexes = stub.calls().slice(sinceRebuild).filter(call => call.cmd === 'index').map(call => call.args);
    expect(rebuildIndexes, 'the rebuild must run a --rebuild index of the approved root').toContainEqual([memoryRoot, '--rebuild']);
    for (const args of rebuildIndexes) expect([[memoryRoot], [memoryRoot, '--rebuild']], 'only the approved root is indexed').toContainEqual(args);
    await expect.poll(() => alive(firstServe)).toBe(false);
    let rebuiltServe = 0;
    await expect.poll(async () => {
      const value = await status();
      [rebuiltServe] = servePids().slice(-1);
      const [only, ...rest] = value.backends;
      return quiescent(value) && !rest.length && only?.pid === rebuiltServe && only.classification === 'owned'
        && only.state === 'healthy' && only.action === 'disable';
    }, { timeout: 30_000, message: 'exactly the latest owned backend serves after the rebuild' }).toBe(true);

    // An app restart stops the owned backend on quit and restarts it under fresh ownership.
    expectOwnedEngineRestart();
    const live = await packaged.restart();
    await waitForSignedIn(live);
    await waitForApiEngineReadiness(API, { timeoutMs: 150_000, requireBridge: true });
    await expect.poll(() => alive(rebuiltServe), { message: 'quit must stop the owned backend' }).toBe(false);
    const restarted = await settle(value => value.state === 'ready' && value.backendOwnership === 'owned', 'restart must recover the enabled backend', 90_000);
    const [restartedServe] = servePids().slice(-1);
    expect(restarted.backends).toEqual([{ pid: restartedServe, classification: 'owned', state: 'healthy', action: 'disable' }]);
    expect(restartedServe).not.toBe(rebuiltServe);
    expect((await references()).references.map(reference => reference.id)).toEqual([memoryIndexId]);

    // Disable stops only the owned backend; references degrade honestly while FTS still answers.
    const disabled = await post('/disable');
    expect(await disabled.json()).toEqual({ ok: true });
    enabled = false;
    expect(await status()).toMatchObject({ enabled: false, state: 'disabled', backendCount: 0, backendOwnership: 'none' });
    await expect.poll(() => alive(restartedServe)).toBe(false);
    expect(await (await post('/check-health')).json()).toEqual({ ok: false, category: 'health_check_failed', message: 'managed service unavailable' });
    expect(await references()).toMatchObject({ status: 'backend_unavailable', references: [], returned: 0 });
    expect(await fts()).toEqual([content]);
  } finally {
    const errors: string[] = [];
    await stopOwnedForeign();
    try {
      if (enabled || (await status()).enabled) {
        const off = await post('/disable');
        if (off.status !== 200) throw new Error(`disable returned ${off.status}`);
      }
      for (const pid of stub.calls().filter(call => call.cmd === 'serve').map(call => call.pid))
        if (alive(pid)) throw new Error(`stub backend ${pid} still running`);
    } catch (error) { errors.push(`engraph: ${String(error)}`); }
    try {
      for (const row of localRows('SELECT id,source_id,owner_user_id FROM agent_memory WHERE content=?', content)) {
        if (row.owner_user_id !== null && row.owner_user_id !== manifest.ownerUserId) throw new Error('foreign memory');
        const removed = await api.fetch(`/agent-memory/${row.id}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`memory delete returned ${removed.status}`);
      }
    } catch (error) { errors.push(`memory: ${String(error)}`); }
    try {
      if (!stub.dir.startsWith(`${fixtureRoot}/w3-engraph-stub-`)) throw new Error('refusing a foreign stub directory');
      rmSync(stub.dir, { recursive: true });
    } catch (error) { errors.push(`stub: ${String(error)}`); }
    expect(localRows('SELECT id FROM agent_memory WHERE content=?', content)).toEqual([]);
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});
