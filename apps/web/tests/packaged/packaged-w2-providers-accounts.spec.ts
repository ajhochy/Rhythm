import { ENGINE_PORT } from './packaged-app';
import { mkdtemp } from 'node:fs/promises';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, responseFor, assertResponse, reloadJsonFor, localRows, OwnedRecords, API, type Row } from './feature-test';
import { listeningPid } from './packaged-app';
import { W2Profiles, w2AssertOwner, w2Fixture, w2SettingsGroup } from './helpers/w2-memory-shared';
import { SyntheticProviderAccounts, type AccountsFile } from './helpers/w2-providers-accounts';
import { openSessionInspector } from './helpers/w2-sessions-fixture';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const crudTitle = '[AI GAP:openai-multi-account] [AI GAP:account-reauthorization] two synthetic OpenAI accounts beside an Anthropic sibling: Settings rename, global default switch and remove, per-profile and per-session pins, with the sibling, secrets and engine untouched @tier:no-model';
const reauthTitle = '[AI GAP:account-reauthorization] [AI GAP:provider-runtime-compat] an expired default OpenAI account starts re-authorization in place, refuses a forged callback, then adopts credentials written after launch while staying default and leaving the sibling untouched @tier:no-model';
const budgetTitle = '[AI GAP:usage-budget-and-context-gauge] [AI GAP:openai-multi-account] the inspector usage budget lists each synthetic account separately, keeps unavailable distinct from zero, force-refreshes past the cache, and an API failure stays section-local @tier:no-model';
const exchangeTitle = '[AI GAP:account-reauthorization] a real OAuth exchange re-authorizes the same account id as connected and default @tier:paid-model';
const failoverTitle = '[AI GAP:openai-multi-account] [AI GAP:usage-budget-and-context-gauge] real per-request account bearer use, 429 failover to the eligible sibling, and live usage windows @tier:paid-model';

type Listed = { accounts: Array<Record<string, unknown> & { id: string; label: string; status: string; isDefault?: boolean }>; defaultAccountId: string | null };
type Budget = { providers: Array<{ provider: string; label: string; kind: string; reason?: string; accountId?: string; isDefault?: boolean; items: unknown[] }> };

const accountsUrl = (item: string) => `rhythm://app/index.html#/tools/agent-settings?settingsSection=accounts&settingsItem=${item}`;
const withoutRouting = ({ routing: _routing, pinned: _pinned, ...rest }: AccountsFile) => rest;

async function openAccounts(page: Page, item: string) {
  await page.goto(accountsUrl(item));
  const { response, body } = await reloadJsonFor<Listed>(page, '/opencode/auth/openai/accounts');
  await assertResponse(response, 'GET', '/opencode/auth/openai/accounts', 200);
  return body;
}

/** Account list responses and the rendered page must never carry a stored bearer or refresh token. */
async function expectNoSecrets(page: Page, accounts: SyntheticProviderAccounts, ...bodies: unknown[]) {
  const rendered = await page.content();
  for (const secret of accounts.secrets) {
    expect(rendered.includes(secret), 'a stored credential reached the DOM').toBe(false);
    for (const body of bodies) expect(JSON.stringify(body).includes(secret), 'a stored credential left the API').toBe(false);
  }
  for (const body of bodies) expect(JSON.stringify(body)).not.toMatch(/"(access|refresh)"\s*:/);
}

if (!manifestPath) {
  for (const title of [crudTitle, reauthTitle, budgetTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: synthetic provider accounts require an explicit disposable qualification fixture manifest'); });
} else {
  test(crudTitle, async ({ page }) => {
    // Bug caught: a rename/default/remove that rewrites the wrong account or the Anthropic sibling, a
    // profile or session choice that is not recorded as a pinned per-session route (so same-provider
    // failover could override an explicit choice), a default switch that needs an engine restart or
    // retargets pinned sessions, removal that leaves dangling routes, or tokens leaking into UI/API.
    test.setTimeout(240_000);
    const { manifest, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const accounts = new SyntheticProviderAccounts();
    const { a, b, sibling } = accounts;
    const records = new OwnedRecords(page, 'sessions', 'w2-providers-accounts');
    const profiles = new W2Profiles(api, `[smoke] w2 providers ${accounts.nonce} `);
    const profileId = `smoke-w2acct-${accounts.nonce}`;
    const errors: string[] = [];
    try {
      await records.open();
      records.directory = await mkdtemp('/private/tmp/rhythm-w2-providers-accounts-');
      const enginePid = listeningPid(ENGINE_PORT);
      expect(enginePid, 'the packaged engine must be listening').not.toBe('');
      accounts.seed({ defaultStatus: 'ok' });
      const siblingBefore = withoutRouting(accounts.anthropic());

      const listed = await openAccounts(page, `openai:${a.id}`);
      expect(listed.defaultAccountId).toBe(a.id);
      expect(listed.accounts.map(row => row.id)).toEqual([a.id, b.id]);
      const anthropicListed = await records.api!.json<Listed>('/opencode/auth/accounts');
      expect(anthropicListed).toMatchObject({ defaultAccountId: sibling.id, accounts: [expect.objectContaining({ id: sibling.id, label: sibling.label })] });
      for (const id of [a.id, b.id]) await expect(page.getByTestId(`agent-settings-openai-row-${id}`)).toBeVisible();
      await expect(page.getByTestId(`agent-settings-account-row-${sibling.id}`)).toBeVisible();
      await expect(page.getByTestId(`agent-settings-openai-account-${a.id}`)).toHaveAttribute('data-account-status', 'ok');
      await expect(page.getByTestId(`agent-settings-openai-default-${a.id}`), 'the default account offers no "Use this account"').toHaveCount(0);

      // Rename the non-default account through Settings; only its label changes.
      await page.getByTestId(`agent-settings-openai-row-${b.id}`).click();
      await expect(page.getByTestId(`agent-settings-openai-account-${b.id}`)).toBeVisible();
      const renamed = `${b.label} renamed`;
      await page.getByTestId(`agent-settings-openai-rename-${b.id}`).fill(renamed);
      const renaming = responseFor(page, 'PATCH', `/opencode/auth/openai/accounts/${b.id}`);
      await page.getByTestId(`agent-settings-openai-rename-save-${b.id}`).click();
      await assertResponse(await renaming, 'PATCH', `/opencode/auth/openai/accounts/${b.id}`, 200);
      await expect(page.getByTestId('agent-settings-accounts-notice')).toContainText(`Renamed to ${renamed}`);
      expect(accounts.openai().accounts.map(row => [row.id, row.label, row.status, row.access])).toEqual([
        [a.id, a.label, 'ok', a.access], [b.id, renamed, 'ok', b.access]]);
      expect(withoutRouting(accounts.anthropic()), 'renaming an OpenAI account must not touch the Anthropic sibling').toEqual(siblingBefore);

      // Per-profile choice, made in the real profile editor.
      await profiles.create('default b', { id: profileId, isAgent: true, ocAgent: profileId, modelProvider: 'openai', modelId: 'gpt-6-luna',
        corePermissionsJson: JSON.stringify({ '*': 'deny' }), allowedMcpsJson: '[]', allowedSkillsJson: '[]' });
      expect((await records.api!.fetch('/system/refresh', { method: 'POST' })).status).toBe(200);
      await page.goto('rhythm://app/index.html#/profiles');
      await reloadJsonFor(page, '/agent-configs');
      await page.getByTestId(`profile-${profileId}`).click();
      // The account pickers live in the profile editor's "Provider, model & account" group, not the default Identity group.
      await w2SettingsGroup(page, 'Provider, model & account');
      await expect(page.getByTestId('profile-openai-account').locator(`option[value="${b.id}"]`), 'the non-default synthetic account is offered').toBeEnabled();
      await page.getByTestId('profile-openai-account').selectOption(b.id);
      const savingProfile = responseFor(page, 'PATCH', `/agent-configs/${profileId}`);
      await page.getByTestId('profile-save').click();
      const profileSaved = await savingProfile;
      await assertResponse(profileSaved, 'PATCH', `/agent-configs/${profileId}`, 200);
      expect(profileSaved.request().postDataJSON()).toMatchObject({ defaultOpenaiAccountId: b.id });
      expect(await records.api!.json<Row>(`/agent-configs/${profileId}`)).toMatchObject({ defaultOpenaiAccountId: b.id });

      const route = (sdk: unknown) => {
        const file = accounts.openai();
        return { account: file.routing[String(sdk)], pinned: file.pinned?.[String(sdk)] === true };
      };
      const stored = (id: string) => localRows('SELECT openai_account_id,openai_account_source FROM agent_sessions WHERE id=?', id)[0];

      // s1: created in the UI with no choice → the store default, recorded as a router (unpinned) route.
      await page.goto('rhythm://app/index.html#/agents');
      const s1 = await records.create(' s1');
      expect(stored(s1.id)).toEqual({ openai_account_id: a.id, openai_account_source: 'router' });
      expect(route(s1.sdkSessionId)).toEqual({ account: a.id, pinned: false });
      expect(accounts.anthropic().routing[String(s1.sdkSessionId)], 'the Anthropic sibling default still routes the session').toBe(sibling.id);
      // s2: the profile default is an explicit choice → pinned to b.
      const created = await records.api!.fetch('/agent-sessions', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: `${records.prefix} s2`, profileId, cwd: records.directory, isolateWorktree: false }) });
      const s2 = await created.json() as Row;
      if (s2.id && records.owns(s2.name)) records.remember(s2);
      expect(created.status, 'POST /agent-sessions with the profile').toBe(201);
      expect(stored(s2.id)).toEqual({ openai_account_id: b.id, openai_account_source: 'pinned' });
      expect(route(s2.sdkSessionId)).toEqual({ account: b.id, pinned: true });

      // Global default switch in Settings applies to new sessions with no engine write or restart.
      await openAccounts(page, `openai:${b.id}`);
      const switching = responseFor(page, 'PATCH', '/opencode/auth/openai/accounts/default');
      await page.getByTestId(`agent-settings-openai-default-${b.id}`).click();
      const switched = await switching;
      await assertResponse(switched, 'PATCH', '/opencode/auth/openai/accounts/default', 200);
      expect(await switched.json()).toMatchObject({ ok: true, defaultAccountId: b.id, engineUpdated: false });
      await expect(page.getByTestId('agent-settings-accounts-notice')).toContainText(`${renamed} is now the default OpenAI account.`);
      await expect(page.getByTestId(`agent-settings-openai-default-${b.id}`)).toHaveCount(0);
      expect(accounts.openai().defaultAccountId).toBe(b.id);
      expect(route(s2.sdkSessionId), 'an explicit profile pin survives a default switch').toEqual({ account: b.id, pinned: true });
      await page.goto('rhythm://app/index.html#/agents');
      const s3 = await records.create(' s3');
      expect(stored(s3.id)).toEqual({ openai_account_id: b.id, openai_account_source: 'router' });
      expect(route(s3.sdkSessionId)).toEqual({ account: b.id, pinned: false });
      // Explicit per-session choice of the non-default account (the route the session dialog saves through).
      const pinned = await records.api!.fetch(`/agent-sessions/${encodeURIComponent(s3.id)}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ openaiAccountId: a.id }) });
      expect(pinned.status, 'PATCH openaiAccountId').toBe(200);
      expect(stored(s3.id)).toEqual({ openai_account_id: a.id, openai_account_source: 'pinned' });
      expect(route(s3.sdkSessionId)).toEqual({ account: a.id, pinned: true });

      // Remove a through Settings: its routes and pins go, b's pinned route and the sibling stay.
      await openAccounts(page, `openai:${a.id}`);
      await page.getByTestId(`agent-settings-openai-remove-${a.id}`).click();
      await expect(page.getByTestId('agent-settings-openai-remove-dialog')).toBeVisible();
      const removing = responseFor(page, 'DELETE', `/opencode/auth/openai/accounts/${a.id}`);
      await page.getByTestId('agent-settings-openai-remove-confirm').click();
      await assertResponse(await removing, 'DELETE', `/opencode/auth/openai/accounts/${a.id}`, 200);
      await expect(page.getByTestId(`agent-settings-openai-row-${a.id}`)).toHaveCount(0);
      const after = accounts.openai();
      expect(after.accounts.map(row => row.id)).toEqual([b.id]);
      expect(after.defaultAccountId).toBe(b.id);
      for (const session of [s1, s3]) expect(route(session.sdkSessionId), 'removed account left a dangling route').toEqual({ account: undefined, pinned: false });
      expect(route(s2.sdkSessionId)).toEqual({ account: b.id, pinned: true });
      expect(withoutRouting(accounts.anthropic()), 'the Anthropic sibling must survive every OpenAI account change').toEqual(siblingBefore);
      expect(listeningPid(ENGINE_PORT), 'account changes must apply without an engine restart').toBe(enginePid);
      const finalList = await openAccounts(page, `openai:${b.id}`);
      expect(finalList).toMatchObject({ defaultAccountId: b.id, accounts: [expect.objectContaining({ id: b.id, label: renamed, status: 'ok' })] });
      await expectNoSecrets(page, accounts, listed, anthropicListed, finalList, await records.api!.json('/opencode/auth/accounts'));
    } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(`navigate: ${String(error)}`); }
      try { await records.cleanup(); } catch (error) { errors.push(`sessions: ${String(error)}`); }
      await profiles.cleanup(errors);
      try { expect((await api.fetch('/system/refresh', { method: 'POST' })).status).toBe(200); } catch (error) { errors.push(`refresh: ${String(error)}`); }
      try { accounts.cleanup(); } catch (error) { errors.push(`accounts: ${String(error)}`); }
      expect(errors, 'owned provider-account cleanup').toEqual([]);
    }
  });

  test(reauthTitle, async ({ page }) => {
    // Bug caught: re-authorizing replaces or re-defaults the wrong account, a forged/mismatched callback is
    // accepted or clears the pending sign-in, a stale needs_relogin badge survives fresh credentials written
    // after launch (or adopting them needs a restart), or the Anthropic sibling is rewritten.
    test.setTimeout(180_000);
    const { manifest, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const accounts = new SyntheticProviderAccounts();
    const { a, b } = accounts;
    const errors: string[] = [];
    try {
      const enginePid = listeningPid(ENGINE_PORT);
      accounts.seed();
      const siblingBefore = accounts.anthropic();
      const openaiBefore = accounts.openai();
      const listed = await openAccounts(page, `openai:${a.id}`);
      expect(listed).toMatchObject({ defaultAccountId: a.id });
      expect(listed.accounts.find(row => row.id === a.id)).toMatchObject({ status: 'needs_relogin' });
      const card = page.getByTestId(`agent-settings-openai-account-${a.id}`);
      await expect(card).toHaveAttribute('data-account-status', 'needs_relogin');
      await expect(page.getByTestId(`agent-settings-openai-attention-${a.id}`)).toHaveText('Needs re-login');

      const starting = responseFor(page, 'POST', '/opencode/auth/openai/accounts/login-start');
      await page.getByTestId(`agent-settings-openai-relogin-${a.id}`).click();
      const started = await starting;
      await assertResponse(started, 'POST', '/opencode/auth/openai/accounts/login-start', 200);
      expect(started.request().postDataJSON()).toMatchObject({ accountId: a.id });
      const { authorizeUrl } = await started.json() as { authorizeUrl: string };
      const authorize = new URL(authorizeUrl);
      expect(`${authorize.origin}${authorize.pathname}`).toBe('https://auth.openai.com/oauth/authorize');
      expect(authorize.searchParams.get('redirect_uri')).toBe('http://localhost:1455/auth/callback');
      expect(authorize.searchParams.get('code_challenge_method')).toBe('S256');
      expect(authorize.searchParams.get('state')).toEqual(expect.any(String));
      await expect(page.getByTestId('agent-settings-openai-authorizing')).toContainText(a.label);
      await expect(page.getByTestId('agent-settings-openai-authorization-link')).toHaveAttribute('href', authorizeUrl);
      expect(accounts.openai(), 'a pending sign-in must not touch the stored account').toEqual(openaiBefore);

      // A callback whose state does not match the pending login is refused before any token exchange.
      const forged = `http://localhost:1455/auth/callback?code=smoke-forged-${accounts.nonce}&state=smoke-forged-${accounts.nonce}`;
      expect(forged).not.toContain(authorize.searchParams.get('state')!);
      await page.getByTestId('agent-settings-openai-code').fill(forged);
      const completing = responseFor(page, 'POST', '/opencode/auth/openai/accounts/login-complete');
      await page.getByTestId('agent-settings-openai-complete').click();
      const rejected = await completing;
      await assertResponse(rejected, 'POST', '/opencode/auth/openai/accounts/login-complete', 400);
      expect(await rejected.json()).toMatchObject({ reason: 'state_mismatch' });
      await expect(page.locator('[role="alert"]').filter({ hasText: /state_mismatch|could not be completed/ })).toBeVisible();
      await expect(page.getByTestId('agent-settings-openai-authorizing'), 'the pending sign-in stays open for a retry').toBeVisible();
      expect(accounts.openai(), 'a refused callback must leave the account store byte-equal').toEqual(openaiBefore);

      // The successful exchange's outcome — fresh tokens for the same id — arrives in the store after launch.
      const fresh = { ...a, access: accounts.freshSecret('oa-new'), refresh: accounts.freshSecret('oa-new-refresh'), status: 'ok' as const };
      accounts.replaceOpenai(fresh);
      const relisted = await openAccounts(page, `openai:${a.id}`);
      expect(relisted).toMatchObject({ defaultAccountId: a.id });
      expect(relisted.accounts.map(row => [row.id, row.status])).toEqual([[a.id, 'ok'], [b.id, 'ok']]);
      await expect(card).toHaveAttribute('data-account-status', 'ok');
      await expect(page.getByTestId(`agent-settings-openai-attention-${a.id}`)).toHaveCount(0);
      await expect(page.getByTestId(`agent-settings-openai-relogin-${a.id}`)).toHaveCount(0);
      await expect(page.getByTestId(`agent-settings-openai-default-${a.id}`), 'the re-authorized account stays default').toHaveCount(0);
      expect(accounts.openai().accounts.find(row => row.id === b.id), 'the sibling OpenAI account is untouched').toEqual(openaiBefore.accounts.find(row => row.id === b.id));
      expect(accounts.anthropic(), 'the Anthropic sibling is untouched').toEqual(siblingBefore);
      expect(listeningPid(ENGINE_PORT), 'adopting fresh account credentials must not restart the engine').toBe(enginePid);
      await expectNoSecrets(page, accounts, listed, relisted, await started.json());
    } finally {
      try { await page.goto('rhythm://app/index.html#/tasks'); } catch (error) { errors.push(`navigate: ${String(error)}`); }
      try { accounts.cleanup(); } catch (error) { errors.push(`accounts: ${String(error)}`); }
      expect(errors, 'owned provider-account cleanup').toEqual([]);
    }
  });

  test(budgetTitle, async ({ page, sessions }) => {
    // Bug caught: accounts of one provider merged into one gauge, an unavailable account rendered as 0% or
    // a bar, the manual refresh served from the 60s cache, or a budget API failure breaking the inspector.
    test.setTimeout(180_000);
    const { manifest, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const accounts = new SyntheticProviderAccounts();
    const { a, b, sibling } = accounts;
    const budgetRoute = (url: URL) => url.origin === API && url.pathname === '/agents/usage-budget';
    let routed = false;
    try {
      await sessions.open();
      accounts.seed();
      const row = await sessions.create(' budget');
      await openSessionInspector(page, row.id, 'context');
      await expect(page.getByTestId('context-panel')).toBeVisible();
      await expect(page.getByTestId('context-usage-empty'), 'no turn yet: context usage is unavailable, not 0%').toContainText('No persisted context usage yet');
      await expect(page.getByTestId('context-usage-percent')).toHaveCount(0);
      const panel = page.getByTestId('usage-budget-panel');
      await expect(panel).toBeVisible();
      const refresh = async () => {
        const pending = page.waitForResponse(response => budgetRoute(new URL(response.url())) && response.request().method() === 'GET', { timeout: 30_000 });
        await panel.getByRole('button', { name: 'Refresh usage budget' }).click();
        return await pending;
      };
      const provider = (label: string) => panel.locator('section.usage-provider').filter({ has: page.getByRole('heading', { name: label, exact: true }) });
      const expectUnavailable = async (label: string, reason: string) => {
        const section = provider(label);
        await expect(section).toHaveCount(1);
        await expect(section).toHaveClass(/usage-provider-unavailable/);
        await expect(section).toContainText(reason);
        await expect(section.locator('progress'), 'unavailable must not draw a gauge').toHaveCount(0);
        await expect(section).not.toContainText(/\b0%/);
      };

      const first = await refresh();
      expect(new URL(first.url()).searchParams.get('force')).toBe('true');
      expect(first.status()).toBe(200);
      const body = await first.json() as Budget;
      const openai = body.providers.filter(entry => entry.provider === 'openai');
      expect(openai).toEqual([
        expect.objectContaining({ label: `OpenAI — ${a.label}`, accountId: a.id, isDefault: true, kind: 'unavailable', reason: 'Account needs re-login', items: [] }),
        expect.objectContaining({ label: `OpenAI — ${b.label}`, accountId: b.id, isDefault: false, kind: 'unavailable', reason: 'OpenAI account unavailable', items: [] }),
      ]);
      expect(body.providers.filter(entry => entry.provider === 'anthropic')).toEqual([
        expect.objectContaining({ label: `Anthropic — ${sibling.label}`, accountId: sibling.id, kind: 'unavailable', reason: 'Account needs re-login' })]);
      await expectUnavailable(`OpenAI — ${a.label}`, 'Account needs re-login');
      await expectUnavailable(`OpenAI — ${b.label}`, 'OpenAI account unavailable');
      await expectUnavailable(`Anthropic — ${sibling.label}`, 'Account needs re-login');

      // A server-side change is visible only if the manual refresh bypasses the 60s snapshot cache.
      const renamed = `${b.label} refreshed`;
      const relabel = await sessions.api!.fetch(`/opencode/auth/openai/accounts/${b.id}`, { method: 'PATCH',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ label: renamed }) });
      expect(relabel.status).toBe(200);
      const second = await refresh();
      expect(second.status()).toBe(200);
      expect((await second.json() as Budget).providers.some(entry => entry.label === `OpenAI — ${renamed}`)).toBe(true);
      await expectUnavailable(`OpenAI — ${renamed}`, 'OpenAI account unavailable');
      await expect(provider(`OpenAI — ${b.label}`)).toHaveCount(0);

      // A failing budget API is reported inside the panel only; the inspector and composer stay usable.
      await page.route(budgetRoute, route => route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"usage budget unavailable"}' }));
      routed = true;
      expect((await refresh()).status()).toBe(503);
      await expect(panel.getByRole('alert')).toContainText('Usage budget unavailable.');
      await expect(page.getByTestId('context-usage-empty')).toBeVisible();
      await expect(page.getByTestId('composer-input')).toBeEnabled();
      await page.unroute(budgetRoute);
      routed = false;
      const recovered = page.waitForResponse(response => budgetRoute(new URL(response.url())), { timeout: 30_000 });
      await panel.getByRole('alert').getByRole('button', { name: 'Retry' }).click();
      expect((await recovered).status()).toBe(200);
      await expect(panel.getByRole('alert')).toHaveCount(0);
      await expectUnavailable(`OpenAI — ${a.label}`, 'Account needs re-login');
      await expectNoSecrets(page, accounts, body);
    } finally {
      if (routed) await page.unroute(budgetRoute);
      await page.goto('rhythm://app/index.html#/tasks');
      accounts.cleanup();
    }
  });
}

unverified(exchangeTitle, () => {
  throw new Error('UNVERIFIED: completing re-authorization needs a human ChatGPT/Claude sign-in that returns a real authorization code; the qualification actor refuses external OAuth, so only the pending/forged/adopted-credential states are automated');
});
unverified(failoverTitle, () => {
  throw new Error('UNVERIFIED: the engine codex/anthropic plugins send account bearers to chatgpt.com/api.anthropic.com and fail over only on a real 429; that needs two real provider accounts (the reviewed loan holds exactly one), and real usage windows come only from those providers');
});
