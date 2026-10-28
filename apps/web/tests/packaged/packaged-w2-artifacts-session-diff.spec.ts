import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, expectOwnedEngineRestart, API, ENGINE, localRows, type Row } from './feature-test';
import { agentSocket, assertOwnedPath, engineMessages, privateActor } from './helpers/w2-research-owned';

// No paid model: a loopback synthetic Anthropic-compatible provider (the same technique as
// apps/api_server/src/__tests__/issue_1603_summary_memory_live.test.ts) drives one real engine turn,
// and mutates the owned repository only after the engine persisted its step-start snapshot.
const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:session-summary-and-patch-preview-bounds] real multi-file turn keeps small patches exact and marks oversized previews omitted in the packaged Changes panel @tier:no-model';
type Diff = { file: string; patch?: string; patchOmitted?: string; additions: number; deletions: number };

function stream(model: string, text: string) {
  const events = [
    { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: 20, output_tokens: 10 } },
    { type: 'message_stop' },
  ];
  return events.map(event => `data: ${JSON.stringify(event)}\n\n`);
}

async function json<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000), headers: { 'content-type': 'application/json', ...init.headers } });
  expect(response.ok, `${init.method ?? 'GET'} ${url}: HTTP ${response.status}`).toBe(true);
  return await response.json() as T;
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else test(title, async ({ page, sessions }) => {
  // Bug: an oversized file or aggregate patch hydrated into the renderer stalls the session, while
  // a dropped small patch, a wrong file count or an unexplained empty preview misreports the change.
  test.setTimeout(240_000);
  const { manifest, token, api } = privateActor();
  const nonce = randomUUID().slice(0, 8);
  const providerId = `smoke-diff-${nonce}`;
  const model = 'synthetic-diff';
  const marker = `SMOKE_DIFF_REPLY_${nonce}`;
  const prompt = `[smoke] bounded diff ${nonce}: respond with the synthetic reply.`;
  // The engine's global config must be the fixture's, never the operator's real opencode config.
  const paths = await json<{ config: string }>(`${ENGINE}/path`);
  expect(paths.config.startsWith(`${manifest.fixtureRoot}/`), 'UNVERIFIED: engine global config is outside the disposable fixture').toBe(true);
  const configFiles = ['opencode.jsonc', 'opencode.json', 'config.json'].map(name => join(paths.config, name));
  const originalConfig = new Map(configFiles.map(file => [file, existsSync(file) ? readFileSync(file) : null]));

  sessions.directory = await mkdtemp(join('/private/tmp', `${sessions.prefix} `));
  const project = sessions.directory;
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: project, stdio: 'pipe' });
  git('init', '-q');
  const normal = Array.from({ length: 16 }, (_, i) => `normal-${String(i).padStart(2, '0')}.txt`);
  const content = 'unchanged content row\n'.repeat(4_800);
  for (const name of normal) writeFileSync(join(project, name), `${content}before\n`);
  writeFileSync(join(project, 'oversized.txt'), `${'large unchanged content\n'.repeat(25_000)}before\n`);
  writeFileSync(join(project, '000-small.txt'), 'before\n');
  git('add', '.');
  git('-c', 'user.name=Synthetic Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'synthetic baseline');

  let row: Row | undefined;
  let provider: Server | undefined;
  let socket: Awaited<ReturnType<typeof agentSocket>> | undefined;
  let patched = false;
  let turnRequests = 0;
  const latencies: number[] = [];
  const healthErrors: string[] = [];
  let probing = true;
  const probes = (async () => {
    while (probing) {
      const started = performance.now();
      try { await json(`${API}/health`); await json(`${ENGINE}/global/health`); latencies.push(performance.now() - started); }
      catch (error) { healthErrors.push(String(error)); }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  })();
  try {
    provider = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', chunk => chunks.push(chunk));
      request.on('end', async () => {
        if (request.method !== 'POST' || !request.url?.endsWith('/messages')) {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ data: [] }));
          return;
        }
        const ours = Buffer.concat(chunks).toString('utf8').includes(prompt);
        const [start, ...rest] = stream(model, marker);
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(start);
        try {
          if (ours && row) {
            turnRequests++;
            // Mutate only after the real processor has persisted its baseline snapshot.
            const deadline = Date.now() + 15_000;
            for (;;) {
              const messages = await engineMessages(row.sdkSessionId, project);
              if (messages.some(message => message.parts.some(part => part.type === 'step-start' && (part as { snapshot?: string }).snapshot))) break;
              if (Date.now() > deadline) throw new Error('step-start snapshot never persisted');
              await new Promise(resolve => setTimeout(resolve, 150));
            }
            for (const name of normal) writeFileSync(join(project, name), `${content}after\n`);
            writeFileSync(join(project, 'oversized.txt'), `${'large unchanged content\n'.repeat(25_000)}after\n`);
            writeFileSync(join(project, '000-small.txt'), 'after\n');
          }
          response.end(rest.join(''));
        } catch (error) { response.destroy(error as Error); }
      });
    });
    await new Promise<void>(resolve => provider!.listen(0, '127.0.0.1', resolve));
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Synthetic provider failed to bind');
    patched = true;
    // The global-config rewrite and /system/refresh reload the engine; its transient MCP re-registration lines are owned here.
    expectOwnedEngineRestart();
    await json(`${ENGINE}/global/config`, { method: 'PATCH', body: JSON.stringify({ provider: { [providerId]: {
      npm: '@ai-sdk/anthropic', name: '[smoke] synthetic diff provider',
      options: { apiKey: 'synthetic-only', baseURL: `http://127.0.0.1:${address.port}/v1` },
      models: { [model]: { name: model, limit: { context: 200_000, output: 1_000 } } },
    } } }) });
    expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);

    await sessions.open();
    row = await sessions.create(' bounded diff');
    socket = await agentSocket(token);
    socket.send({ type: 'session.input', id: row.id, data: prompt, modelOverride: { providerId, modelId: model } });

    let diffs: Diff[] = [];
    await expect.poll(async () => {
      diffs = await json<Diff[]>(`${ENGINE}/session/${encodeURIComponent(String(row!.sdkSessionId))}/diff?directory=${encodeURIComponent(project)}`);
      return diffs.length;
    }, { timeout: 90_000, message: 'the real engine turn must record all 18 changed files' }).toBe(18);
    await expect.poll(async () => (await engineMessages(row!.sdkSessionId, project)).some(message => message.info.role === 'assistant'
      && Boolean(message.info.time?.completed) && message.parts.some(part => part.type === 'text' && part.text?.includes(marker))), { timeout: 60_000 }).toBe(true);
    expect(turnRequests, 'the turn must have used only the loopback synthetic provider').toBeGreaterThan(0);
    expect(diffs.every(diff => diff.additions === 1 && diff.deletions === 1)).toBe(true);
    expect(diffs.find(diff => diff.file === 'oversized.txt')).toMatchObject({ patchOmitted: 'file_too_large' });
    const budgetOmitted = diffs.filter(diff => diff.patchOmitted === 'total_budget_exceeded');
    expect(budgetOmitted.length).toBeGreaterThan(0);
    expect(diffs.find(diff => diff.file === '000-small.txt')?.patch).toContain('+after');
    expect(diffs.reduce((sum, diff) => sum + Buffer.byteLength(diff.patch ?? ''), 0)).toBeLessThanOrEqual(1_048_576);
    // The UI's own service path returns the same bounded metadata.
    const mirrored = await api.json<Diff[]>(`/agent-sessions/${row.id}/diff`);
    expect(mirrored.map(diff => [diff.file, diff.patchOmitted ?? null, diff.additions, diff.deletions]).sort())
      .toEqual(diffs.map(diff => [diff.file, diff.patchOmitted ?? null, diff.additions, diff.deletions]).sort());

    const diffRead = page.waitForResponse(response => response.request().method() === 'GET'
      && new URL(response.url()).pathname === `/agent-sessions/${row!.id}/diff`, { timeout: 30_000 });
    void diffRead.catch(() => {});
    await page.reload();
    await page.getByTestId(`session-${row.id}`).click();
    await expect(page.getByTestId(`session-${row.id}`)).toHaveAttribute('aria-current', 'true');
    // The Agents inspector starts collapsed (display:none); open it through its real Details control.
    const details = page.getByTestId('session-details');
    if (await details.getAttribute('aria-expanded') !== 'true') await details.click();
    await page.getByTestId('inspector-changes').click();
    const panel = page.getByTestId('changes-panel');
    await expect(panel).toBeVisible();
    expect((await diffRead).status()).toBe(200);
    await expect(panel.locator('.changes-summary strong')).toHaveText('18');
    await page.getByTestId('change-file-000-small-txt').click();
    await expect(panel.locator('pre.diff-code')).toContainText('+after');
    for (const file of ['oversized.txt', budgetOmitted[0]!.file]) {
      const entry = page.getByTestId(`change-file-${file.replace(/[^a-z0-9]/gi, '-')}`);
      await expect(entry).toContainText('+1 −1');
      await entry.click();
      await expect(entry.locator('xpath=..').getByRole('status')).toHaveText('Patch preview omitted to keep this session responsive; change counts are available.');
    }
    await expect(panel.getByText('No changes.', { exact: true })).toHaveCount(0);
    expect(localRows('SELECT id FROM agent_session_messages WHERE session_id=? AND role=?', row.id, 'output').length).toBeGreaterThan(0);
    probing = false;
    await probes;
    expect(healthErrors).toEqual([]);
    expect(latencies.length).toBeGreaterThan(0);
    expect(Math.max(...latencies), 'API and engine health must stay responsive through the bounded turn').toBeLessThan(5_000);
  } finally {
    probing = false;
    await probes;
    socket?.close();
    if (provider) { provider.closeAllConnections(); await new Promise<void>(resolve => provider!.close(() => resolve())); }
    if (patched) {
      // Restore the fixture's exact global config bytes, then make the engine reload them.
      for (const [file, bytes] of originalConfig) {
        if (bytes) writeFileSync(file, bytes);
        else if (existsSync(file)) { assertOwnedPath(file, manifest.fixtureRoot, 'file'); rmSync(file); }
      }
      expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
      const restored = await json<{ provider?: Record<string, unknown> }>(`${ENGINE}/global/config`);
      expect(restored.provider?.[providerId], 'synthetic provider must not outlive this test').toBeUndefined();
    }
  }
});
