// Synthetic, network-inert provider accounts for the disposable qualification fixture.
// The packaged API reads openai-accounts.json / anthropic-accounts.json from the fixture root on
// every request (RHYTHM_OPENAI_ACCOUNTS_FILE / RHYTHM_ACCOUNTS_FILE), so seeding them is exactly the
// state an OAuth login would leave behind. Every seeded account is either needs_relogin, has no
// ChatGPT workspace id, or has no Anthropic access token: the usage-budget probe then answers
// "unavailable" without ever sending a synthetic bearer to a real provider.
// ponytail: refresh loops are disabled for a qualification authority, and every expiry is far in
// the future, so no refresh exchange can be attempted with these synthetic tokens either.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, expectedRevision } from '../feature-test';
import { readQualificationFixture } from '../../../../../tools/testing/qualification_fixture.mjs';

export type StoredAccount = { id: string; label: string; access: string; refresh: string; expires: number; status: 'ok' | 'needs_relogin'; chatgptAccountId?: string; email?: string };
export type AccountsFile = { version: 1; accounts: StoredAccount[]; defaultAccountId: string | null; routing: Record<string, string>; pinned?: Record<string, true> };

const FAR_FUTURE = Date.UTC(2099, 0, 1);

/** Owns the two account files for one test; refuses any fixture that already holds a model loan or real accounts. */
export class SyntheticProviderAccounts {
  readonly nonce = randomUUID().slice(0, 8);
  readonly openaiPath: string;
  readonly anthropicPath: string;
  readonly fixtureRoot: string;
  /** Synthetic bearer strings: they must never be rendered or returned by any API. */
  readonly secrets: string[] = [];
  readonly a: StoredAccount;
  readonly b: StoredAccount;
  readonly sibling: StoredAccount;
  private seeded = false;

  constructor() {
    const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
    expect(manifestPath, 'synthetic provider accounts require the disposable qualification fixture').toBeTruthy();
    const { manifest } = readQualificationFixture(manifestPath!, expectedRevision);
    expect(manifest.syntheticActor, 'synthetic provider accounts require the private synthetic actor').toBeDefined();
    // A loan's single real account would be replaced (and the loan invalidated) by a second account.
    expect(manifest.syntheticActor.modelLoan, 'UNVERIFIED: synthetic accounts are refused while a real model loan owns the account files').toBeUndefined();
    this.fixtureRoot = manifest.fixtureRoot;
    this.openaiPath = path.join(manifest.fixtureRoot, 'openai-accounts.json');
    this.anthropicPath = path.join(manifest.fixtureRoot, 'anthropic-accounts.json');
    const secret = (label: string) => { const value = `smoke-synthetic-${label}-${randomUUID()}`; this.secrets.push(value); return value; };
    const n = this.nonce;
    this.a = { id: `smoke-a-${n}`, label: `[smoke] OA ${n}`, access: secret('oa'), refresh: secret('oa-refresh'), expires: FAR_FUTURE, status: 'needs_relogin' };
    this.b = { id: `smoke-b-${n}`, label: `[smoke] OB ${n}`, access: secret('ob'), refresh: secret('ob-refresh'), expires: FAR_FUTURE, status: 'ok' };
    this.sibling = { id: `smoke-c-${n}`, label: `[smoke] AC ${n}`, access: '', refresh: secret('ac-refresh'), expires: FAR_FUTURE, status: 'ok' };
  }

  /** Both files must be absent (a fresh no-loan fixture), so cleanup can remove exactly what this test wrote. */
  seed({ defaultStatus = 'needs_relogin' }: { defaultStatus?: StoredAccount['status'] } = {}) {
    for (const file of [this.openaiPath, this.anthropicPath])
      expect(existsSync(file), `refusing to replace an existing account store ${path.basename(file)}`).toBe(false);
    this.seeded = true;
    this.a.status = defaultStatus;
    write(this.openaiPath, { version: 1, accounts: [this.a, this.b], defaultAccountId: this.a.id, routing: {}, pinned: {} });
    write(this.anthropicPath, { version: 1, accounts: [this.sibling], defaultAccountId: this.sibling.id, routing: {}, pinned: {} });
  }

  openai(): AccountsFile { return read(this.openaiPath); }
  anthropic(): AccountsFile { return read(this.anthropicPath); }

  /** Simulate another process (a completed OAuth exchange) writing fresh credentials for one account after launch. */
  replaceOpenai(account: StoredAccount) {
    const file = this.openai();
    const index = file.accounts.findIndex(row => row.id === account.id);
    expect(index, 'only a seeded account may be replaced').toBeGreaterThanOrEqual(0);
    this.assertOwned(file);
    file.accounts[index] = account;
    write(this.openaiPath, file);
  }

  freshSecret(label: string) { const value = `smoke-synthetic-${label}-${randomUUID()}`; this.secrets.push(value); return value; }

  /** Every remaining account must be one this test seeded; never delete a store holding a foreign account. */
  assertOwned(file: AccountsFile) {
    for (const account of file.accounts) expect(account.id, 'foreign account in a synthetic store').toMatch(new RegExp(`^smoke-[abc]-${this.nonce}$`));
  }

  cleanup() {
    if (!this.seeded) return;
    for (const file of [this.openaiPath, this.anthropicPath]) {
      if (!existsSync(file)) continue;
      this.assertOwned(read(file));
      unlinkSync(file);
      expect(existsSync(file)).toBe(false);
    }
  }
}

function read(file: string): AccountsFile {
  return JSON.parse(readFileSync(file, 'utf8')) as AccountsFile;
}

function write(file: string, value: AccountsFile) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  expect(statSync(file).mode & 0o777).toBe(0o600);
}
