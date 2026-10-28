// Paid tier, zero model calls: the reviewed OpenAI loan holds one real ChatGPT account, and the inspector's
// Usage budget reads that account's live rate-limit windows from the read-only usage endpoint the API probes.
// Nothing here sends a prompt; the only provider traffic is the API's own usage probe on refresh.
import { test as unverified } from '@playwright/test';
import { test, expect, API } from './feature-test';
import { openSessionInspector } from './helpers/w2-sessions-fixture';
import { w2AssertOwner, w2Fixture, w2Loan } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI GAP:usage-budget-and-context-gauge] [AI GAP:openai-multi-account] the loaned real OpenAI account\'s live usage windows render in the inspector as remaining percentage, window label and relative reset that match GET /agents/usage-budget, without changing the account default @tier:paid-model';

// qualification-model-loan.mjs: the only account a loan materializes.
const LOAN_ID = 'qualification-model';
const LOAN_LABEL = '[smoke] selected model';
type Item = { label: string; remainingFraction: number | null; resetAt?: string | null; detail?: string | null };
type Provider = { provider: string; label: string; kind: string; reason?: string; accountId?: string; isDefault?: boolean; items: Item[] };
type Budget = { providers: Provider[]; fetchedAt: string };
type Listed = { accounts: Array<{ id: string; label: string; status: string }>; defaultAccountId: string | null };

/** Window length the API derived the label from (usage_budget_service.ts: 18000 → "5h limit", 604800 → "weekly", else "1h 30m"). */
function windowSeconds(label: string): number {
  if (label === '5h limit') return 18_000;
  if (label === 'weekly') return 604_800;
  const part = (unit: string) => Number(label.match(new RegExp(`(\\d+)${unit}\\b`))?.[1] ?? 0);
  const seconds = part('h') * 3600 + part('m') * 60 + part('s');
  expect(seconds, `unrecognized window label "${label}"`).toBeGreaterThan(0);
  return seconds;
}

/** Same rule as apps/web/src/timestamps.ts formatResetIn. */
function resetIn(iso: string, now: number) {
  const ms = Date.parse(iso) - now;
  if (ms <= 0) return 'resets now';
  const minutes = Math.floor(ms / 60_000);
  if (minutes >= 1440) return `resets ${Math.floor(minutes / 1440)}d`;
  if (minutes >= 60) return `resets ${Math.floor(minutes / 60)}h`;
  return minutes > 0 ? `resets ${minutes}m` : 'resets now';
}

if (!manifestPath || process.env.RHYTHM_FEATURE_MODEL !== '1') {
  unverified(title, () => { throw new Error('UNVERIFIED: an explicit disposable fixture with the reviewed OpenAI model loan and RHYTHM_FEATURE_MODEL=1 are required'); });
} else test(title, async ({ page, sessions }) => {
  // Bug caught: the loaned account's windows reported unavailable or merged under a generic "OpenAI" entry, a
  // provider used% rendered as if it were remaining (or a gauge that disagrees with the API fraction), a window
  // label that does not match its length, an absolute/raw ISO reset instead of a relative one (#1565), or a
  // usage refresh that rewrites the account default.
  test.setTimeout(150_000);
  const { manifest, api } = w2Fixture(manifestPath);
  w2Loan(manifest, 60_000);
  const loan = manifest.syntheticActor.modelLoan as { provider?: string };
  // An Anthropic usage probe is itself a one-token model request; only the OpenAI usage read is request-free.
  expect(loan.provider, 'UNVERIFIED: this case needs the reviewed OpenAI loan, not the Anthropic one').toBeUndefined();
  await w2AssertOwner(api, manifest);
  const accountsBefore = await api.json<Listed>('/opencode/auth/openai/accounts');
  expect(accountsBefore).toMatchObject({ defaultAccountId: LOAN_ID, accounts: [{ id: LOAN_ID, label: LOAN_LABEL, status: 'ok' }] });
  expect(accountsBefore.accounts).toHaveLength(1);

  try {
    await sessions.open();
    const row = await sessions.create(' usage budget');
    await openSessionInspector(page, row.id, 'context');
    const panel = page.getByTestId('usage-budget-panel');
    await expect(panel).toBeVisible();

    // The manual refresh must bypass the server cache and probe the loaned account now.
    const refreshing = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === API && url.pathname === '/agents/usage-budget' && url.searchParams.get('force') === 'true';
    }, { timeout: 30_000 });
    const clickedAt = Date.now();
    await panel.getByRole('button', { name: 'Refresh usage budget' }).click();
    const response = await refreshing;
    expect(response.status()).toBe(200);
    const body = await response.json() as Budget;
    expect(JSON.stringify(body), 'no credential field may leave the usage API').not.toMatch(/"(access|refresh|chatgptAccountId)"\s*:/);
    const fetchedAt = Date.parse(body.fetchedAt);
    expect(fetchedAt).toBeGreaterThanOrEqual(clickedAt - 5_000);

    const openai = body.providers.filter(entry => entry.provider === 'openai');
    expect(openai.map(entry => entry.accountId), 'one entry per account: exactly the loaned one').toEqual([LOAN_ID]);
    const loaned = openai[0];
    expect(loaned, `the loaned account's live window must be readable (reason: ${loaned.reason ?? 'none'})`)
      .toMatchObject({ label: `OpenAI — ${LOAN_LABEL}`, accountId: LOAN_ID, isDefault: true, kind: 'window' });
    expect(loaned.items.length, 'a live window response carries at least one rolling window').toBeGreaterThan(0);
    const lengths = loaned.items.map(item => windowSeconds(item.label));
    expect(lengths, 'windows are ordered shortest first').toEqual([...lengths].sort((a, b) => a - b));
    for (const [index, item] of loaned.items.entries()) {
      expect(item.remainingFraction, `${item.label}: remaining is a real fraction, never null for a live window`).toEqual(expect.any(Number));
      expect(item.remainingFraction!).toBeGreaterThanOrEqual(0);
      expect(item.remainingFraction!).toBeLessThanOrEqual(1);
      // A rolling window's reset is in the future and no further away than the window itself.
      if (item.resetAt != null) {
        const reset = Date.parse(item.resetAt);
        expect(Number.isFinite(reset), `${item.label}: reset is an ISO instant`).toBe(true);
        expect(reset).toBeGreaterThan(fetchedAt - 5_000);
        expect(reset, `${item.label}: reset lies within its ${lengths[index]}s window`).toBeLessThanOrEqual(fetchedAt + lengths[index] * 1000 + 60_000);
      }
    }

    // Rendered exactly as the API reported it: remaining percentage, a "remaining" gauge, and a relative reset.
    const section = panel.locator('section.usage-provider').filter({ has: page.getByRole('heading', { name: `OpenAI — ${LOAN_LABEL}`, exact: true }) });
    await expect(section).toHaveCount(1);
    await expect(section).not.toHaveClass(/usage-provider-unavailable/);
    const rendered = section.locator('.usage-budget-item');
    await expect(rendered).toHaveCount(loaned.items.length);
    for (const [index, item] of loaned.items.entries()) {
      const percent = Math.round(item.remainingFraction! * 100);
      const entry = rendered.nth(index);
      await expect(entry.locator('strong')).toHaveText(item.label);
      await expect(entry.locator('div > span')).toHaveText(`${percent}%`);
      const gauge = entry.locator('progress');
      await expect(gauge).toHaveAttribute('aria-label', `${item.label} remaining`);
      await expect(gauge).toHaveJSProperty('value', percent);
      if (item.resetAt == null) { await expect(entry.locator('small')).toHaveCount(0); continue; }
      const shown = (await entry.locator('small').textContent())?.trim() ?? '';
      const now = Date.now();
      const allowed = new Set<string>();
      for (let at = clickedAt; at < now; at += 30_000) allowed.add(resetIn(item.resetAt, at));
      allowed.add(resetIn(item.resetAt, now));
      expect([...allowed], `${item.label}: relative reset, never a raw timestamp (shown "${shown}")`).toContain(shown);
      expect(shown).not.toMatch(/\d{4}-\d{2}-\d{2}|T\d{2}:/);
    }

    // Providers the fixture never connected stay "unavailable", never a 0% gauge (credits included).
    for (const entry of body.providers.filter(item => item.kind === 'unavailable')) {
      const other = panel.locator('section.usage-provider').filter({ has: page.getByRole('heading', { name: entry.label, exact: true }) });
      await expect(other).toHaveCount(1);
      await expect(other).toHaveClass(/usage-provider-unavailable/);
      await expect(other.locator('progress')).toHaveCount(0);
      await expect(other).not.toContainText(/\b0%/);
    }

    expect(await api.json<Listed>('/opencode/auth/openai/accounts'), 'reading usage must not change the account store or default').toEqual(accountsBefore);
  } finally {
    await page.goto('rhythm://app/index.html#/tasks');
  }
});
