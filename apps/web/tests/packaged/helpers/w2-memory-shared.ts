// Shared wave-2 helpers for the memory / profile / MCP gap specs. Everything here
// acts only on records whose label/name carries the caller's nonce, inside the
// validated disposable qualification fixture.
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Frame, Page, Request } from '@playwright/test';
import { test, expect, API, ENGINE, ObservedApi, expectedRevision, localRows } from '../feature-test';
import { OwnedMemoryFixture } from '../private-memory-fixture';
import { readQualificationFixture, type QualificationManifest } from '../../../../../tools/testing/qualification_fixture.mjs';

export type W2Json = Record<string, any>;
export type W2Part = { type: string; text?: string; tool?: string;
  state?: { status?: string; input?: W2Json; output?: unknown; error?: unknown; metadata?: W2Json } };
export type W2Message = { info: { id: string; role: string; parentID?: string; finish?: string; providerID?: string;
  modelID?: string; system?: string; agent?: string; time?: { completed?: number } }; parts: W2Part[] };
export type W2Rule = { permission: string; pattern: string; action: string };

export const W2_LUNA = { providerID: 'openai', modelID: 'gpt-6-luna' } as const;
/** Same last-match no-tools boundary the natural-once paid case proved safe for the shipped cwd. */
export const W2_NO_TOOLS = { '*': 'deny', task: 'deny', rhythm_delegate_async: 'deny', image_generation: 'deny' } as const;

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The exact disposable actor, its bearer, and its canonical private fixture root. */
export function w2Fixture(manifestPath: string) {
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  expect(manifest.syntheticActor, 'UNVERIFIED: disposable synthetic actor required').toBeDefined();
  expect(manifest.publicUserSeed.email).toMatch(/@qualification\.invalid$/);
  const root = realpathSync(manifest.fixtureRoot);
  const stat = lstatSync(root);
  expect(root.startsWith('/private/tmp/') && !stat.isSymbolicLink() && stat.uid === process.getuid?.()
    && (stat.mode & 0o777) === 0o700, 'fixture root must be canonical, private and caller-owned').toBe(true);
  const token = readFileSync(manifest.syntheticActor.tokenPath, 'utf8');
  return { manifest, root, token, api: new ObservedApi(API, { authorization: `Bearer ${token}` }) };
}

export async function w2AssertOwner(api: ObservedApi, manifest: QualificationManifest) {
  expect(await api.json<{ user: { id: number; email: string } }>('/auth/me')).toMatchObject({
    user: { id: manifest.ownerUserId, email: manifest.publicUserSeed.email } });
}

/** Paid cases only: the live exact-fixture loan must cover `needMs`; returns the hard stop. */
export function w2Loan(manifest: QualificationManifest, needMs: number) {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: explicit bounded model opt-in required').toBe('1');
  const loan = manifest.syntheticActor.modelLoan as { issuedAt?: number; stopAt?: number; expires?: number } | undefined;
  const now = Date.now();
  expect(loan && Number.isSafeInteger(loan.issuedAt) && Number.isSafeInteger(loan.stopAt) && Number.isSafeInteger(loan.expires)
    && loan.issuedAt! <= now && loan.stopAt! > now + needMs && loan.stopAt! <= loan.issuedAt! + 600_000
    && loan.stopAt! <= loan.expires! - 1_200_000,
  `UNVERIFIED: this case needs the live exact-fixture loan with ${Math.round(needMs / 1000)}s remaining`).toBe(true);
  return loan!.stopAt! - 30_000;
}

async function w2LunaCatalogRow(api: ObservedApi) {
  const catalog = await api.json<W2Json[]>('/agents/models/catalog/full');
  return catalog.find(row => row.provider === W2_LUNA.providerID && row.modelId === W2_LUNA.modelID);
}

export const w2LunaTest = test.extend<{}, { authorizedLunaReady: void }>({
  authorizedLunaReady: [async ({ engineColdStart }, use) => {
    void engineColdStart;
    const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
    if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1')
      throw new Error('UNVERIFIED: exact disposable synthetic actor and bounded model loan required');
    const { api } = w2Fixture(manifestPath);
    // The catalog can still be cold after the engine and bridge are ready.
    // Resolve its read-only authorization before the case audit and model turns.
    await expect.poll(async () => (await w2LunaCatalogRow(api))?.authorized === true, {
      timeout: 15_000, intervals: [250, 500, 1_000],
      message: 'The exact loaned Luna model must be authorized before the case starts',
    }).toBe(true);
    await use();
  }, { scope: 'worker', auto: true, timeout: 30_000 }],
});

/** Luna must be authorized, visible and live in the decision catalog before any fixed-model turn. */
export async function w2EnsureLuna(api: ObservedApi) {
  const luna = await w2LunaCatalogRow(api);
  if (!luna) throw new Error('UNVERIFIED: live authorized Luna catalog entry is missing');
  expect(luna.authorized).toBe(true);
  if (!luna.visible) {
    const visible = await api.fetch('/agent-models/visibility', { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ updates: [{ provider: W2_LUNA.providerID, modelId: W2_LUNA.modelID, visible: true }] }) });
    expect(visible.status).toBe(200);
  }
  const decision = await api.json<W2Json>('/agent-decisions/config');
  expect(decision.catalog?.source).toBe('live');
  expect(decision.catalog?.models).toEqual(expect.arrayContaining([expect.objectContaining({ ...W2_LUNA, enabled: true })]));
}

/** First boot can attach before auth restore; observe the renderer's own Rhythm MCP registration. */
export async function w2EnsureRhythmMcp(page: Page, token: string) {
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  // A previous document's in-flight registration can answer during reload.
  // Match the new main document's own request, then consume its body immediately.
  const currentDocumentRequests = new Set<Request>();
  let documentCommits = 0;
  const markDocument = (frame: Frame) => {
    if (frame === page.mainFrame()) { documentCommits += 1; currentDocumentRequests.clear(); }
  };
  const captureRequest = (request: Request) => {
    if (documentCommits !== 1 || request.method() !== 'POST') return;
    // Service-worker requests may have no frame; none can establish this document's registration.
    try { if (request.frame() !== page.mainFrame()) return; } catch { return; }
    const url = new URL(request.url());
    if (url.origin === API && url.pathname === '/opencode/mcp/rhythm/ensure') currentDocumentRequests.add(request);
  };
  page.on('framenavigated', markDocument);
  page.on('request', captureRequest);
  try {
    const captured = page.waitForResponse(response => documentCommits === 1
      && currentDocumentRequests.has(response.request()), { timeout: 20_000 })
      .then(async response => ({ response, body: await response.json() }));
    void captured.catch(() => {});
    await page.reload();
    const { response: ensure, body } = await captured;
    expect(documentCommits, 'registration must belong to the single owned reload').toBe(1);
    expect(ensure.status()).toBe(200);
    expect(ensure.request().headers().authorization === `Bearer ${token}`, 'registration authorization must match the fixture').toBe(true);
    expect(body).toMatchObject({ registered: true });
    return ObservedApi.from(ensure);
  } finally {
    page.off('framenavigated', markDocument);
    page.off('request', captureRequest);
  }
}

export async function w2EngineJson<T>(route: string): Promise<T> {
  const response = await fetch(`${ENGINE}${route}`, { signal: AbortSignal.timeout(15_000) });
  expect(response.status, `engine GET ${route}`).toBe(200);
  return await response.json() as T;
}

export function w2EngineSession(sdkId: string, cwd: string) {
  return w2EngineJson<W2Json>(`/session/${encodeURIComponent(sdkId)}?directory=${encodeURIComponent(cwd)}`);
}

/** A fresh 0700 directory under the fixture root; removal re-proves canonical ownership. */
export class W2Dir {
  readonly path: string;
  constructor(readonly root: string, name: string) {
    this.path = path.join(root, name);
    mkdirSync(this.path, { mode: 0o700 });
    expect(realpathSync(this.path)).toBe(this.path);
  }
  remove() {
    expect(realpathSync(this.path)).toBe(this.path);
    expect(lstatSync(this.path).isSymbolicLink()).toBe(false);
    expect(path.relative(this.root, this.path).startsWith('..')).toBe(false);
    rmSync(this.path, { recursive: true });
  }
}

/** Profiles this test created; deletion re-reads each exact label first. */
export class W2Profiles {
  private owned = new Map<string, string>();
  constructor(private readonly api: ObservedApi, readonly prefix: string) {
    expect(prefix).toMatch(/^\[smoke\] .+ $/);
  }
  async create(suffix: string, body: W2Json): Promise<W2Json> {
    const label = `${this.prefix}${suffix}`;
    const response = await this.api.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true, sessionSelectable: true, ...body, label }) });
    const row = await response.json().catch(() => null) as W2Json | null;
    if (row && typeof row.id === 'string' && row.label === label) this.owned.set(row.id, label);
    expect(response.status, `POST /agent-configs ${suffix}`).toBe(201);
    expect(row).toMatchObject({ id: expect.any(String), label });
    return row!;
  }
  relabel(id: string, label: string) {
    expect(this.owned.has(id) && label.startsWith(this.prefix)).toBe(true);
    this.owned.set(id, label);
  }
  async patch(id: string, body: W2Json) {
    expect(this.owned.has(id)).toBe(true);
    const current = await this.api.json<W2Json>(`/agent-configs/${encodeURIComponent(id)}`);
    const response = await this.api.fetch(`/agent-configs/${encodeURIComponent(id)}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ expectedRevision: current.revision, ...body }) });
    expect(response.status).toBe(200);
    return await response.json() as W2Json;
  }
  async cleanup(errors: string[]) {
    try {
      for (const [id, label] of this.owned) {
        const detail = await this.api.fetch(`/agent-configs/${encodeURIComponent(id)}`);
        if (detail.status === 404) continue;
        expect(detail.status).toBe(200);
        expect((await detail.json() as W2Json).label, 'refuse to delete a profile without this exact nonce label').toBe(label);
        expect((await this.api.fetch(`/agent-configs/${encodeURIComponent(id)}`, { method: 'DELETE' })).status).toBe(204);
        expect(localRows('SELECT id FROM agent_configs WHERE id=?', id)).toEqual([]);
      }
      expect(localRows('SELECT id FROM agent_configs WHERE label LIKE ?', `${this.prefix}%`), 'nonce profiles leaked').toEqual([]);
    } catch (error) { errors.push(`profiles: ${String(error)}`); }
  }
}

/** Managed SKILL.md entries created through the normal API; deletion re-reads the nonce content. */
export class W2ManagedSkills {
  private owned = new Set<string>();
  constructor(private readonly api: ObservedApi, readonly nonce: string) {}
  async create(name: string, description: string, content: string) {
    expect(name).toContain(this.nonce);
    const response = await this.api.fetch('/opencode/skills', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, description, content }) });
    if (response.status === 200) this.owned.add(name);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ name, managed: true });
  }
  async cleanup(errors: string[]) {
    try {
      for (const name of this.owned) {
        const catalog = await this.api.json<W2Json[]>('/opencode/skills?withMetadata=true');
        if (!catalog.some(item => item.name === name)) continue;
        const body = await this.api.json<{ name: string; content: string }>(`/opencode/skills/${name}/content`);
        expect(body.content, 'refuse to delete a skill without this nonce').toContain(this.nonce);
        expect((await this.api.fetch(`/opencode/skills/${name}`, { method: 'DELETE' })).status).toBe(204);
      }
    } catch (error) { errors.push(`skills: ${String(error)}`); }
  }
}

/** A normal-API memory note with caller-supplied synthetic content (cleanup is the shared fixture's). */
export function w2MemoryNote(api: ObservedApi, content: (nonce: string) => string) {
  const note = new OwnedMemoryFixture(api);
  Object.defineProperty(note, 'content', { value: content(note.nonce) });
  return note;
}

/**
 * Wait until the live fork has projected this profile AND the profile routes turns to that
 * projected agent (oc_agent = id, the #858 backfill). ws_gateway sends `agent` only from
 * oc_agent; with it null a turn runs as the engine default agent and the profile's core
 * permissions would not apply, so no paid turn may start before this holds.
 */
export async function w2ProjectedRules(api: ObservedApi, profileId: string, cwd: string, ready: (rules: W2Rule[]) => boolean) {
  const deadline = Date.now() + 20_000;
  let rules: W2Rule[] = [];
  let listed = false;
  let routed = false;
  while (Date.now() < deadline) {
    const agents = await api.json<{ agents: Array<{ name: string; permission?: W2Rule[] }> }>(
      `/agent-sessions/agents?full=1&cwd=${encodeURIComponent(cwd)}`);
    const agent = agents.agents.find(item => item.name === profileId);
    listed = agent !== undefined;
    rules = agent?.permission ?? [];
    // Regression caught: POST /agent-configs must set oc_agent = id itself (no sync pass runs).
    routed = (await api.json<W2Json>(`/agent-configs/${encodeURIComponent(profileId)}`)).ocAgent === profileId;
    if (routed && ready(rules)) return rules;
    await pause(500);
  }
  throw new Error(`UNVERIFIED: live fork did not project ${profileId} with the expected rules `
    + `(engine listed=${listed}, rules=${JSON.stringify(rules)}, oc_agent routed=${routed})`);
}

/**
 * Last-match semantics: the final `*` rule must deny; later rules may only deny, allow an
 * expected tool, or allow the fixture's own truncated-output directory.
 */
export function w2NoToolsBoundary(rules: W2Rule[], fixtureRoot: string, allowed: string[] = []) {
  let last = -1;
  for (let index = rules.length - 1; index >= 0 && last < 0; index -= 1) if (rules[index].permission === '*') last = index;
  if (last < 0 || rules[last].pattern !== '*' || rules[last].action !== 'deny') return false;
  const truncate = path.join(fixtureRoot, 'xdg-data', 'opencode', 'tool-output', '*');
  return rules.slice(last + 1).every(rule => rule.action === 'deny' || allowed.includes(rule.permission)
    || (rule.permission === 'external_directory' && rule.pattern === truncate && rule.action === 'allow'));
}

/** Create an owned local session through the normal API and pin it to fixed Luna. */
export async function w2PinnedSession(api: ObservedApi, input: { name: string; profileId: string; cwd: string }) {
  const created = await api.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: input.name, profileId: input.profileId, cwd: input.cwd, isolateWorktree: false }) });
  const row = await created.json() as W2Json;
  expect(created.status, 'POST /agent-sessions').toBe(201);
  expect(row).toMatchObject({ id: expect.any(String), name: input.name, profileId: input.profileId, sdkSessionId: expect.stringMatching(/^ses_/) });
  const pinned = await api.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, { method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelMode: 'fixed', providerId: W2_LUNA.providerID, modelId: W2_LUNA.modelID }) });
  expect(pinned.status, 'pin session to fixed Luna').toBe(200);
  expect(localRows('SELECT id,profile_id,cwd,model_mode,provider_id,model_id,sdk_session_id FROM agent_sessions WHERE id=?', row.id))
    .toEqual([{ id: row.id, profile_id: input.profileId, cwd: input.cwd, model_mode: 'fixed',
      provider_id: W2_LUNA.providerID, model_id: W2_LUNA.modelID, sdk_session_id: row.sdkSessionId }]);
  return { id: String(row.id), name: String(row.name), profileId: input.profileId, sdkSessionId: String(row.sdkSessionId) };
}

/** One SDK user message whose text is exactly `prompt`, its finished parent-linked replies, and idle. */
export async function w2WaitTurn(sdkId: string, cwd: string, prompt: string, deadline: number) {
  let messages: W2Message[] = [];
  let user: W2Message | undefined;
  let assistants: W2Message[] = [];
  let idle = false;
  while (Date.now() < deadline) {
    messages = await w2EngineJson<W2Message[]>(`/session/${encodeURIComponent(sdkId)}/message?directory=${encodeURIComponent(cwd)}&limit=100`);
    const users = messages.filter(item => item.info.role === 'user' && item.parts.some(part => part.type === 'text' && part.text === prompt));
    user = users.length === 1 ? users[0] : undefined;
    assistants = user ? messages.filter(item => item.info.role === 'assistant' && item.info.parentID === user!.info.id)
      .sort((a, b) => a.info.id.localeCompare(b.info.id)) : [];
    const last = assistants.at(-1);
    if (last?.info.time?.completed && last.info.finish && last.info.finish !== 'tool-calls'
      && assistants.every(item => item.info.time?.completed && item.parts.every(part => part.type !== 'tool'
        || ['completed', 'error'].includes(part.state?.status ?? '')))) {
      const states = await w2EngineJson<Record<string, { type?: string }>>(`/session/status?directory=${encodeURIComponent(cwd)}`);
      if ((states[sdkId]?.type ?? 'idle') === 'idle') { idle = true; break; }
    }
    await pause(1250);
  }
  expect(messages.filter(item => item.info.role === 'user' && item.parts.some(part => part.type === 'text' && part.text === prompt)),
    'exactly one SDK user message must carry this prompt').toHaveLength(1);
  expect(idle, 'the engine must return to idle before this turn counts').toBe(true);
  expect(assistants.at(-1)?.info.finish).toBe('stop');
  for (const message of assistants) {
    expect(message.info.time?.completed).toBeTruthy();
    expect({ providerID: message.info.providerID, modelID: message.info.modelID }).toEqual(W2_LUNA);
  }
  const tools = assistants.flatMap(item => item.parts.filter(part => part.type === 'tool'));
  const text = assistants.flatMap(item => item.parts.filter(part => part.type === 'text').map(part => part.text ?? '')).join('\n');
  return { user: user!, assistants, tools, text, messages };
}

export async function w2SettingsGroup(page: Page, name: string) {
  const choice = page.getByTestId('settings-column-groups').getByRole('option', { name, exact: true, includeHidden: true });
  for (let n = 0; n < 4 && !(await choice.isVisible()); n++) {
    const back = page.locator('.column-browser-back:visible').first();
    if (!(await back.count())) break;
    await back.click();
  }
  await choice.click();
  await expect(choice).toHaveAttribute('aria-selected', 'true');
}

export async function w2SettingsList(page: Page) {
  const list = page.getByTestId('settings-column-list');
  if (!await list.isVisible()) await page.locator('.column-browser-forward:visible').first().click();
  await expect(list).toBeVisible();
}
