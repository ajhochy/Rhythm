// Shared, owned-only helpers for the packaged-w2-sessions-* specs.
import { execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { ENGINE, expect, expectedRevision, type ObservedApi } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';
import type { ScriptedSessionTransport } from './session-transport-provider';

export type DbRow = Record<string, unknown>;
export type WritableDb = {
  prepare(sql: string): {
    run(...args: unknown[]): { changes: number; lastInsertRowid: number | bigint };
    get(...args: unknown[]): DbRow | undefined;
    all(...args: unknown[]): DbRow[];
  };
  transaction<T>(fn: () => T): () => T;
  close(): void;
};
export type EngineMessage = {
  info: { id: string; role: string; sessionID: string; providerID?: string; modelID?: string;
    path?: { cwd?: string; root?: string }; time?: { completed?: number }; error?: unknown };
  parts: Array<{ type: string; text?: string; tool?: string;
    state?: { status?: string; input?: Record<string, unknown>; metadata?: Record<string, unknown> } }>;
};

export function requireDisposableFixture() {
  const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
  expect(manifestPath, 'UNVERIFIED: this packaged case requires a disposable qualification fixture manifest').toBeTruthy();
  const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: this packaged case must run only as the synthetic fixture actor').toBeDefined();
  return manifest;
}

const requireApi = createRequire(new URL('../../../../api_server/package.json', import.meta.url));
/** Writable handle on the manifest-owned fixture DB only; callers must delete exactly what they insert. */
export function openFixtureDb(dbPath: string): WritableDb {
  const Database = requireApi('better-sqlite3') as new (file: string, options: { fileMustExist: true }) => WritableDb;
  return new Database(dbPath, { fileMustExist: true });
}

export function git(directory: string, ...args: string[]): string {
  // trimEnd only: porcelain status starts with a meaningful space (" M" = unstaged change).
  return execFileSync('/usr/bin/git', ['-C', directory, ...args], { encoding: 'utf8' }).trimEnd();
}

export async function createDisposableGitRepository(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join('/private/tmp', `${prefix.replace(/[^a-z0-9]/gi, '-').slice(0, 48)}-repo-`));
  git(directory, 'init', '--initial-branch=main');
  git(directory, 'config', 'user.email', 'smoke@example.invalid');
  git(directory, 'config', 'user.name', 'Rhythm packaged smoke');
  await writeFile(path.join(directory, 'tracked.txt'), 'baseline\n');
  git(directory, 'add', 'tracked.txt');
  git(directory, 'commit', '--no-gpg-sign', '-m', 'disposable baseline');
  return directory;
}

export async function engineMessages(sdkSessionId: string, directory: string): Promise<EngineMessage[]> {
  const response = await fetch(`${ENGINE}/session/${encodeURIComponent(sdkSessionId)}/message?directory=${encodeURIComponent(directory)}&limit=50`,
    { signal: AbortSignal.timeout(20_000) });
  expect(response.status, 'engine transcript readback').toBe(200);
  return await response.json() as EngineMessage[];
}

export const textOf = (message: EngineMessage) => message.parts.filter(part => part.type === 'text').map(part => part.text ?? '').join('');
export const completedAssistants = (messages: EngineMessage[]) => messages.filter(message =>
  message.info.role === 'assistant' && Boolean(message.info.time?.completed) && !message.info.error);

/** A nonce profile created through the real profile API, then projected into the live engine. */
export async function createOwnedProfile(api: ObservedApi, body: Record<string, unknown> & { id: string; label: string }, created?: Set<string>) {
  expect(body.id).toMatch(/^smoke-w2-[a-z0-9-]+$/);
  expect(body.label).toMatch(/^\[smoke\] /);
  const ledger = created;
  const response = await api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ isAgent: true, enabled: true, ocAgent: body.id, ...body }) });
  expect(response.status, `owned profile ${body.id} must be created`).toBe(201);
  expect(await response.json()).toMatchObject({ id: body.id, label: body.label, enabled: true });
  ledger?.add(body.id);
}

export async function refreshEngine(api: ObservedApi) {
  const refreshed = await api.fetch('/system/refresh', { method: 'POST' });
  expect(refreshed.status, 'the packaged engine must reload owned profiles').toBe(200);
}

/** Exact-id/label profile delete; absent only after an earlier successful delete. */
export async function deleteOwnedProfile(api: ObservedApi, id: string, label: string, created?: Set<string>) {
  // A profile whose creation never succeeded is not read back: that GET would log a stray NOT_FOUND.
  if (created && !created.has(id)) return;
  const profile = await api.fetch(`/agent-configs/${encodeURIComponent(id)}`);
  if (profile.status === 404) return;
  expect(profile.status).toBe(200);
  expect(await profile.json(), 'refusing to delete a profile this test does not own').toMatchObject({ id, label });
  const removed = await api.fetch(`/agent-configs/${encodeURIComponent(id)}`, { method: 'DELETE' });
  expect(removed.status, `owned profile ${id} cleanup`).toBe(204);
}

/** Wait until the live fork projects every named agent for `cwd`. */
export async function waitForProjectedAgents(api: ObservedApi, cwd: string, names: string[]) {
  await expect.poll(async () => {
    const agents = await api.json<{ agents: Array<{ name: string }> }>(`/agent-sessions/agents?full=1&cwd=${encodeURIComponent(cwd)}`);
    return names.filter(name => agents.agents.some(agent => agent.name === name));
  }, { timeout: 30_000, message: 'owned profiles must be projected into the live engine' }).toEqual(names);
}

/** Profile fields bound to the in-worker ScriptedSessionTransport; its marker makes the turn a scripted (real) turn. */
export function scriptedProfileFields(transport: ScriptedSessionTransport) {
  return { modelProvider: transport.providerId, modelId: transport.modelId,
    systemPrompt: `${transport.marker}. Use only the disposable scripted session transport.` };
}

type Manifest = ReturnType<typeof requireDisposableFixture>;
type CatalogRow = { provider: string; modelId: string; visible: boolean; authorized: boolean };
/** Paid cases: a bounded private Luna loan, verified visible/authorized through the normal API before any write. */
export async function requirePaidLuna(api: ObservedApi, manifest: Manifest, minimumMs = 240_000) {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNRUN: bounded real model opt-in required').toBe('1');
  expect(manifest.publicUserSeed.email).toMatch(/\.invalid$/);
  const loan = manifest.syntheticActor?.modelLoan as { issuedAt: number; stopAt: number } | undefined;
  expect(loan && Number.isSafeInteger(loan.stopAt) && loan.stopAt - Date.now() >= minimumMs,
    `UNRUN: at least ${Math.round(minimumMs / 1000)}s of model loan needed before any paid write`).toBe(true);
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me'))
    .toMatchObject({ user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email } });
  const catalog = await api.json<CatalogRow[]>('/agents/models/catalog/full');
  expect(catalog.find(row => row.provider === 'openai' && row.modelId === 'gpt-6-luna'), 'UNRUN: Luna must be authorized').toMatchObject({ authorized: true });
  if (!catalog.some(row => row.provider === 'openai' && row.modelId === 'gpt-6-luna' && row.visible)) {
    const visibility = await api.fetch('/agent-models/visibility', { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ updates: [{ provider: 'openai', modelId: 'gpt-6-luna', visible: true }] }) });
    expect(visibility.status).toBe(200);
  }
  expect((await api.json<CatalogRow[]>('/agents/models/catalog/full')).find(row => row.provider === 'openai' && row.modelId === 'gpt-6-luna'))
    .toMatchObject({ visible: true, authorized: true });
}

/** Pin a session to Luna through the chat configuration dialog, so Auto never classifies. */
export async function pinSessionToLuna(page: Page, sessionId: string) {
  await page.getByTestId('session-actions').click();
  await page.getByTestId('composer-model').selectOption('openai/gpt-6-luna');
  const pending = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === `/agent-sessions/${sessionId}`, { timeout: 20_000 });
  await page.getByTestId('model-session-default').click();
  expect((await pending).status(), 'session model pin').toBe(200);
  await page.getByTestId('chat-configuration-dialog-close').click();
}

export async function openSessionInspector(page: Page, sessionId: string, tab: 'context' | 'changes') {
  await page.getByTestId(`session-${sessionId}`).click();
  await expect(page.getByTestId(`session-${sessionId}`)).toHaveAttribute('aria-current', 'true');
  // The Agents inspector starts collapsed (display:none); open it through its real Details control.
  const details = page.getByTestId('session-details');
  if (await details.getAttribute('aria-expanded') !== 'true') await details.click();
  await page.getByTestId(`inspector-${tab}`).click();
}

const RAIL_GROUPS_KEY = 'rhythm-agents-projects-open';
/** Snapshot the rail's persisted project-group collapse state; the returned function restores it exactly. */
export async function preserveRailGroups(page: Page): Promise<() => Promise<void>> {
  const before = await page.evaluate(key => localStorage.getItem(key), RAIL_GROUPS_KEY);
  return async () => {
    await page.evaluate(({ key, value }) => { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); },
      { key: RAIL_GROUPS_KEY, value: before });
  };
}

/** Expand one rail project group ('' is the No-project group); an earlier test may have left it collapsed. */
export async function expandRailGroup(page: Page, projectId: string | null = '') {
  const group = page.getByTestId(`group-project-${projectId ?? ''}`);
  await expect(group).toBeVisible();
  if (await group.getAttribute('aria-expanded') !== 'true') await group.click();
  await expect(group).toHaveAttribute('aria-expanded', 'true');
}
