import { ENGINE_PORT } from './packaged-app';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { test as unverified } from '@playwright/test';
import { test, expect, ENGINE, OwnedRecords, localRows, expectedRevision, type Row } from './feature-test';
import { listeningPid } from './packaged-app';
import { readQualificationFixture } from '../../../../tools/testing/qualification_fixture.mjs';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:engine-anthropic-plugin-version-compat] the packaged engine routes one minimal turn for a current Anthropic model through the vendored accounts plugin and its claimed Claude Code version without a version rejection @tier:paid-model';
// Models the upstream gates on Claude Code >= 2.1.280 (model-config.js); cheapest first.
const CURRENT = ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1'];

type EngineMessage = { info: { role: string; providerID?: string; modelID?: string; error?: unknown }; parts: Array<{ type: string; text?: string }> };

const semver = (value: string) => value.split('.').map(Number);
const atLeast = (value: string, floor: string) => {
  const [a, b] = [semver(value), semver(floor)];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
};

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: an explicit fixture with a reviewed [anthropic] model loan and RHYTHM_FEATURE_MODEL=1 are required'); });
} else test(title, async ({ page, packaged }) => {
  // Regression caught: a stale vendored ccVersion (2.1.112 got 400 "does not support this model") or a
  // plugin routing change that sends current Claude models anywhere but the Rhythm account resolver.
  test.setTimeout(240_000);
  const { manifest } = readQualificationFixture(manifestPath, expectedRevision);
  const loan = manifest.syntheticActor?.modelLoan as { provider?: string; issuedAt: number; stopAt: number } | undefined;
  expect(loan?.provider, 'UNVERIFIED: this case needs the reviewed [anthropic] loan, not an OpenAI one').toBe('anthropic');
  expect(loan!.stopAt - Date.now(), 'UNVERIFIED: the Anthropic loan must have at least two minutes left').toBeGreaterThan(120_000);

  // The shipped plugin claims a version current models accept, and nothing overrides it at runtime.
  const modelConfig = readFileSync(path.join(packaged.appPath, 'Contents/Resources/api_server/opencode_plugins/rhythm-anthropic-accounts/dist/model-config.js'), 'utf8');
  const claimed = modelConfig.match(/ccVersion:\s*"(\d+\.\d+\.\d+)"/)?.[1];
  expect(claimed, 'the bundled plugin must declare ccVersion').toEqual(expect.any(String));
  expect(atLeast(claimed!, '2.1.280'), `bundled ccVersion ${claimed} is older than current models require`).toBe(true);
  const engineEnv = execFileSync('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', listeningPid(ENGINE_PORT).split('\n')[0]], { encoding: 'utf8', timeout: 10_000 });
  expect(engineEnv.includes(' XDG_DATA_HOME='), 'UNVERIFIED unless ps exposes the engine environment').toBe(true);
  expect(/\sANTHROPIC_CLI_VERSION=/.test(engineEnv), 'a runtime override would bypass the vendored claim under test').toBe(false);

  const sessions = new OwnedRecords(page, 'sessions', 'w2-providers-anthropic');
  const profileId = `smoke-anthropic-${sessions.prefix.split(' ').at(-1)}`;
  const label = `${sessions.prefix} anthropic`;
  let profileCreated = false;
  const errors: unknown[] = [];
  try {
    await sessions.open();
    const catalog = await sessions.api!.json<Array<{ provider: string; modelId: string; authorized: boolean }>>('/agents/models/catalog/full');
    const modelId = CURRENT.find(id => catalog.some(row => row.provider === 'anthropic' && row.modelId === id && row.authorized));
    expect(modelId, `UNVERIFIED: no current Anthropic model is authorized; catalog: ${JSON.stringify(catalog.filter(row => row.provider === 'anthropic').map(({ modelId, authorized }) => ({ modelId, authorized })))}`).toBeDefined();
    const created = await sessions.api!.fetch('/agent-configs', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: profileId, label, isAgent: true, enabled: true, sessionSelectable: true, ocAgent: profileId,
        modelProvider: 'anthropic', modelId, corePermissionsJson: JSON.stringify({ '*': 'deny' }), allowedMcpsJson: '[]', allowedSkillsJson: '[]',
        systemPrompt: 'Answer in one line. Never use tools.' }) });
    expect(created.status, 'POST /agent-configs').toBe(201);
    profileCreated = true;
    expect((await sessions.api!.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);

    sessions.directory = await mkdtemp('/private/tmp/rhythm-w2-providers-anthropic-');
    const response = await sessions.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${sessions.prefix} turn`, profileId, cwd: sessions.directory, isolateWorktree: false }) });
    const row = await response.json() as Row;
    if (row.id && sessions.owns(row.name)) sessions.remember(row);
    expect(response.status, 'POST /agent-sessions').toBe(201);
    const pinned = await sessions.api!.fetch(`/agent-sessions/${encodeURIComponent(row.id)}`, { method: 'PATCH',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ modelMode: 'fixed', providerId: 'anthropic', modelId }) });
    expect(pinned.status, 'pin the current Anthropic model').toBe(200);

    await page.reload();
    await page.getByTestId(`session-${row.id}`).click();
    const answer = `ANTH-${profileId.slice(-8).toUpperCase()}`;
    const prompt = `Reply with exactly ${answer} and nothing else.`;
    await page.getByTestId('composer-input').fill(prompt);
    await page.getByTestId('composer-send').click();
    await expect(page.getByTestId('transcript').getByText(answer, { exact: true }), 'the reply, not the echoed prompt').toBeVisible({ timeout: 120_000 });
    const messages = async () => {
      const result = await fetch(`${ENGINE}/session/${row.sdkSessionId}/message?directory=${encodeURIComponent(sessions.directory!)}&limit=20`, { signal: AbortSignal.timeout(20_000) });
      expect(result.status).toBe(200);
      return await result.json() as EngineMessage[];
    };
    await expect.poll(async () => (await messages()).some(message => message.info.role === 'assistant'
      && message.parts.some(part => part.type === 'text' && (part.text ?? '').includes(answer))), { timeout: 30_000 }).toBe(true);
    const assistants = (await messages()).filter(message => message.info.role === 'assistant');
    expect(assistants.map(message => message.info.error), 'no assistant message may carry a provider error').toEqual(assistants.map(() => undefined));
    expect(assistants.at(-1)!.info).toMatchObject({ providerID: 'anthropic', modelID: modelId });
    expect(localRows('SELECT status,anthropic_account_id FROM agent_sessions WHERE id=?', row.id),
      'the turn routed through the loaned Rhythm account').toEqual([{ status: expect.not.stringMatching(/^error$/), anthropic_account_id: 'qualification-model' }]);
  } catch (error) { errors.push(error); } finally {
    try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(error); }
    try { await sessions.cleanup(); } catch (error) { errors.push(error); }
    if (profileCreated) {
      try {
        const detail = await sessions.api!.fetch(`/agent-configs/${encodeURIComponent(profileId)}`);
        if (detail.status === 200) {
          expect((await detail.json() as Row).label, 'refuse to delete a profile without this nonce label').toBe(label);
          expect((await sessions.api!.fetch(`/agent-configs/${encodeURIComponent(profileId)}`, { method: 'DELETE' })).status).toBe(204);
        }
        expect((await sessions.api!.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
      } catch (error) { errors.push(error); }
    }
  }
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, 'Anthropic compatibility qualification failed');
});
