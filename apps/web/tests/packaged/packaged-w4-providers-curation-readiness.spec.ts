// No model calls: every provider group in Agent Settings → Models must show the readiness the live catalog
// reports. A provider with no authorized row is "Needs login or key": its models cannot be toggled, and it
// offers the right sign-in handoff (Accounts for multi-account providers, the inline connect card otherwise).
// Nothing is clicked that starts an OAuth flow or saves a key.
import { test as unverified, type Locator } from '@playwright/test';
import { test, expect, assertResponse, reloadJsonFor } from './feature-test';
import { w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:agent-settings-provider-model-curation] every Models provider group shows the readiness the live catalog reports; a disconnected provider is "Needs login or key" with locked toggles and its sign-in handoff (Accounts or the inline connect card), and Managed in Accounts opens Accounts @tier:no-model';

type CatalogRow = { provider: string; modelId: string; authorized: boolean };
type Listed = { accounts: Array<{ id: string; status: string }> };
// Mirrors AgentSettingsTool.tsx: ACCOUNT_MANAGED_PROVIDERS and providerCatalog (id → connect kind).
const ACCOUNT_MANAGED = new Set(['anthropic', 'openai']);
const CONNECT_FLOW = new Map<string, 'oauth' | 'key'>([['openai', 'oauth'], ['google', 'oauth'], ['opencode', 'key'], ['openrouter', 'key']]);
const ACCOUNT_ROUTES: Record<string, string> = { openai: '/opencode/auth/openai/accounts', anthropic: '/opencode/auth/accounts' };

function expectedStatus(provider: string, catalog: CatalogRow[]) {
  if (catalog.some(row => row.provider === provider && row.authorized)) return 'Connected';
  return CONNECT_FLOW.has(provider) || ACCOUNT_MANAGED.has(provider) ? 'Needs login or key' : 'Unavailable';
}

async function expectLocked(group: Locator, provider: string) {
  const switches = group.locator(`[data-testid^="model-curation-model-${provider}-"] input[role="switch"]`);
  for (let index = 0; index < await switches.count(); index += 1)
    await expect(switches.nth(index), `${provider}: a disconnected provider's model cannot be toggled`).toBeDisabled();
  const all = group.getByTestId(`model-curation-all-${provider}`);
  if (await all.count()) await expect(all).toBeDisabled();
}

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bug caught: a provider shown "Connected" (or with live toggles) when the catalog has no authorized row, a
  // disconnected account-managed provider offering an inline connect form instead of the Accounts handoff (or
  // none at all), a disconnected key/OAuth provider with no connect control, or a missing provider group.
  test.setTimeout(120_000);
  const { manifest, api } = w2Fixture(manifestPath);
  await w2AssertOwner(api, manifest);
  const panel = page.getByTestId('model-curation-panel');
  try {
    await page.goto('rhythm://app/index.html#/tools/agent-settings?settingsSection=models');
    const { response } = await reloadJsonFor<CatalogRow[]>(page, '/agents/models/catalog/full');
    await assertResponse(response, 'GET', '/agents/models/catalog/full', 200);
    await expect(panel).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByText('Loading model catalog…')).toHaveCount(0, { timeout: 30_000 });
    // Authoritative readback after the panel settled (the panel re-reads once the provider list arrives).
    const catalog = await api.json<CatalogRow[]>('/agents/models/catalog/full');

    const providers = [...new Set([...catalog.map(row => row.provider), ...CONNECT_FLOW.keys(), ...ACCOUNT_MANAGED])].sort();
    const shown = await panel.locator('section.model-curation-group').evaluateAll(elements =>
      elements.map(element => element.getAttribute('data-testid')!.replace(/^model-curation-group-/, '')));
    expect([...shown].sort(), 'one group per catalog, connect-flow and account-managed provider').toEqual(providers);

    const disconnectedAccounts: string[] = [];
    const disconnectedConnect: string[] = [];
    for (const provider of providers) {
      const group = panel.getByTestId(`model-curation-group-${provider}`);
      const status = expectedStatus(provider, catalog);
      await expect(group.locator('.model-curation-group-header .kind-badge'), `${provider} readiness`).toHaveText(status);
      if (status === 'Connected') continue;
      if (status === 'Unavailable') { await expectLocked(group, provider); continue; }
      await expectLocked(group, provider);
      if (ACCOUNT_MANAGED.has(provider)) {
        disconnectedAccounts.push(provider);
        await expect(group.getByTestId(`model-curation-account-managed-${provider}`)).toContainText('Not signed in. Sign in through Accounts to show these models.');
        await expect(group.getByTestId(`model-curation-open-accounts-${provider}`)).toBeVisible();
        await expect(group.getByTestId(`agent-settings-provider-${provider}`), 'multi-account sign-in lives in Accounts, not an inline form').toHaveCount(0);
      } else {
        disconnectedConnect.push(provider);
        const card = group.getByTestId(`agent-settings-provider-${provider}`);
        await expect(card).toBeVisible();
        await expect(card.getByTestId(`agent-settings-provider-status-${provider}`), 'known, not stale, disconnected state').toHaveText('Not connected');
        if (CONNECT_FLOW.get(provider) === 'oauth') {
          await expect(card.getByTestId(`agent-settings-provider-authorize-${provider}`)).toHaveText('Connect');
          await expect(card.getByTestId(`agent-settings-provider-authorize-${provider}`)).toBeEnabled();
        } else {
          await expect(card.getByTestId(`agent-settings-provider-key-${provider}`)).toHaveAttribute('required', '');
          await expect(card.getByTestId(`agent-settings-provider-key-${provider}`)).toHaveValue('');
          await expect(card.getByTestId(`agent-settings-provider-key-save-${provider}`)).toHaveText('Save key');
        }
      }
    }
    expect(disconnectedAccounts, 'UNVERIFIED: this fixture has no disconnected account-managed provider to exercise').not.toEqual([]);
    expect(disconnectedConnect, 'UNVERIFIED: this fixture has no disconnected connect-flow provider to exercise').not.toEqual([]);

    // The handoff for a disconnected multi-account provider opens Accounts, whose readback has no usable account.
    const provider = disconnectedAccounts[0];
    await panel.getByTestId(`model-curation-open-accounts-${provider}`).click();
    await expect(page).toHaveURL(/[?&]settingsSection=accounts(&|$)/);
    await expect(page.getByTestId('settings-column-categories').getByRole('option', { selected: true })).toHaveAttribute('data-item-id', 'accounts');
    const accounts = await api.json<Listed>(ACCOUNT_ROUTES[provider]);
    expect(accounts.accounts.filter(account => account.status === 'ok'), `${provider} "Needs login" must mean no signed-in account`).toEqual([]);
  } finally {
    await page.goto('rhythm://app/index.html#/tasks');
  }
});
