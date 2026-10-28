// No model calls. Guards the fixture-local Obsidian MCP that the paid research run (packaged-w2-research-run.spec.ts)
// needs: the research profile scopes `obsidian`, the product registers the fixture server through its own add-MCP
// route as a live engine server with the expected tools, the server confines every read/write to its fixture vault,
// and removal leaves the fixture engine config exactly as before. Runs before any paid research window spends money.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test as unverified } from '@playwright/test';
import { test, expect } from './feature-test';
import { w2AssertOwner, w2Fixture } from './helpers/w2-memory-shared';
import { FIXTURE_OBSIDIAN_TOOLS, FixtureObsidianMcp } from './helpers/w4-providers-obsidian-mcp';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI FIXTURE:research-obsidian-mcp] the research profile\'s required obsidian MCP is served by a fixture-local stdio server registered through the product, live with its tools, confined to its fixture vault, and removed cleanly @tier:no-model';
const requireMcp = createRequire(new URL('../../../mcp_server/package.json', import.meta.url));
type Text = { content: Array<{ type: string; text?: string }>; isError?: boolean };
const textOf = (result: Text) => result.content.map(item => item.text ?? '').join('');

if (!manifestPath) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ packaged }) => {
  // Bug caught: the research profile no longer needs obsidian (helper is dead weight) or the fixture server fails to
  // start in the engine (the paid run would then end as a zero-token preflight failure), a vault path or symlink
  // escaping the fixture vault, or removal leaving an obsidian entry in the fixture engine config.
  test.setTimeout(120_000);
  const { manifest, api, root } = w2Fixture(manifestPath);
  await w2AssertOwner(api, manifest);
  const research = await api.json<{ allowedMcpsJson: string }>('/agent-configs/research');
  expect(JSON.parse(research.allowedMcpsJson), 'the research profile scopes the obsidian MCP').toContain('obsidian');

  const node = path.join(packaged.appPath, 'Contents/Resources/node/bin/node');
  const obsidian = new FixtureObsidianMcp(api, root, node);
  const outside = path.join(root, `obsidian-outside-${Date.now()}`);
  const { Client } = await import(pathToFileURL(requireMcp.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
  const { StdioClientTransport } = await import(pathToFileURL(requireMcp.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href);
  let client: InstanceType<typeof Client> | undefined;
  try {
    await obsidian.start();

    // Same script, same runtime, same vault environment as the engine-launched copy.
    mkdirSync(outside, { mode: 0o700 });
    writeFileSync(path.join(outside, 'secret.md'), 'outside the vault', { mode: 0o600, flag: 'wx' });
    symlinkSync(outside, path.join(obsidian.vault, 'escape'));
    const transport = new StdioClientTransport({ command: node, args: [obsidian.script], cwd: obsidian.directory,
      env: { PATH: '/usr/bin:/bin', RHYTHM_FIXTURE_OBSIDIAN_VAULT: obsidian.vault } });
    client = new Client({ name: 'rhythm-w4-obsidian-fixture', version: '0.0.0' }, { capabilities: {} });
    await client.connect(transport);
    expect((await client.listTools()).tools.map((tool: { name: string }) => tool.name)).toEqual([...FIXTURE_OBSIDIAN_TOOLS]);
    const call = async (name: string, args: Record<string, unknown>) => await client!.callTool({ name, arguments: args }) as Text;

    const note = 'Areas/Research/General/Reports/smoke-fixture.md';
    expect((await call('obsidian_put_file', { path: note, content: 'The smoke lantern is teal.' })).isError).not.toBe(true);
    expect((await call('obsidian_post_file', { path: note, content: '\nAppended.' })).isError).not.toBe(true);
    expect(readFileSync(path.join(obsidian.vault, note), 'utf8'), 'writes land only in the fixture vault').toBe('The smoke lantern is teal.\nAppended.');
    expect(textOf(await call('obsidian_get_file', { path: note }))).toBe('The smoke lantern is teal.\nAppended.');
    expect(JSON.parse(textOf(await call('obsidian_simple_search', { query: 'LANTERN' }))).map((hit: { filename: string }) => hit.filename)).toEqual([note]);
    expect(JSON.parse(textOf(await call('obsidian_list_vault_root', {})))).toEqual(['Areas/', 'escape']);

    for (const [name, args] of [
      ['obsidian_get_file', { path: '../obsidian-mcp/server.mjs' }],
      ['obsidian_get_file', { path: path.join(outside, 'secret.md') }],
      ['obsidian_get_file', { path: 'escape/secret.md' }],
      ['obsidian_put_file', { path: 'escape/planted.md', content: 'x' }],
      ['obsidian_list_vault_directory', { path: 'escape' }],
    ] as const) {
      const result = await call(name, args);
      expect(result.isError, `${name} ${JSON.stringify(args)} must be refused`).toBe(true);
      expect(textOf(result)).toMatch(/vault-relative|escapes the vault/);
    }
    expect(existsSync(path.join(outside, 'planted.md')), 'nothing may be written through a symlink').toBe(false);
  } finally {
    await client?.close().catch(() => {});
    await obsidian.cleanup();
    const { rm } = await import('node:fs/promises');
    if (existsSync(outside)) await rm(outside, { recursive: true });
  }
});
