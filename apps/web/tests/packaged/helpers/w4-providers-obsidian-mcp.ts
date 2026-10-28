// A fixture-local, Obsidian-compatible stdio MCP for the disposable qualification engine.
// The research profile requires an MCP named `obsidian` (agent_skill_wiring.ts: obsidian and rhythm are the
// non-optional research MCPs), and AgentRunner's readiness preflight fails every research stage before any model
// turn when it is missing. The real server (mcp-obsidian, curated_mcp_servers.ts) needs the operator's running
// Obsidian app and API key, so a fixture must never use it. This one serves the same tool names the product
// grants and prompts with (obsidian_scope_backfill.ts, ministry_recipes_seed.ts) over a private vault directory
// under the fixture root, and refuses any path that leaves that vault.
//
// It is registered through the product's own POST /opencode/mcp (the Settings "add MCP" path), so the entry lands
// in the fixture engine config (<fixture>/opencode-config/opencode.json), and removed with DELETE /opencode/mcp/obsidian.
// ponytail: six tools (list root/dir, get, simple search, put, append); add patch/delete/periodic when a run needs them.
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type ObservedApi } from '../feature-test';

export const FIXTURE_OBSIDIAN_TOOLS = ['obsidian_list_vault_root', 'obsidian_list_vault_directory', 'obsidian_get_file',
  'obsidian_simple_search', 'obsidian_put_file', 'obsidian_post_file'] as const;

/** Dependency-free MCP stdio server (newline-delimited JSON-RPC). Its only filesystem root is RHYTHM_FIXTURE_OBSIDIAN_VAULT. */
export const FIXTURE_OBSIDIAN_SERVER = String.raw`
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

const VAULT = realpathSync(process.env.RHYTHM_FIXTURE_OBSIDIAN_VAULT || '/nonexistent-fixture-vault');
const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] });
const str = { type: 'string' };
const TOOLS = [
  { name: 'obsidian_list_vault_root', description: 'List files and directories at the vault root.', inputSchema: { type: 'object', properties: {} } },
  { name: 'obsidian_list_vault_directory', description: 'List files and directories in a vault directory.', inputSchema: { type: 'object', properties: { path: str }, required: ['path'] } },
  { name: 'obsidian_get_file', description: 'Read a vault file.', inputSchema: { type: 'object', properties: { path: str }, required: ['path'] } },
  { name: 'obsidian_simple_search', description: 'Case-insensitive text search across vault markdown files.', inputSchema: { type: 'object', properties: { query: str }, required: ['query'] } },
  { name: 'obsidian_put_file', description: 'Create or replace a vault file.', inputSchema: { type: 'object', properties: { path: str, content: str }, required: ['path', 'content'] } },
  { name: 'obsidian_post_file', description: 'Append content to a vault file, creating it if absent.', inputSchema: { type: 'object', properties: { path: str, content: str }, required: ['path', 'content'] } },
];

function inside(target) { return target === VAULT || target.startsWith(VAULT + sep); }
/** A vault-relative path whose every existing component is a real directory/file inside the vault. */
function vaultPath(input, { create = false } = {}) {
  if (typeof input !== 'string' || !input || input.startsWith('/') || input.includes('\0') || input.split(/[\\/]/).includes('..'))
    throw new Error('path must be vault-relative');
  const target = resolve(VAULT, input);
  if (!inside(target)) throw new Error('path escapes the vault');
  let probe = target;
  while (!existsSync(probe)) probe = dirname(probe);
  if (!inside(realpathSync(probe))) throw new Error('path escapes the vault');
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('symlinks are refused');
  if (create) mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  return target;
}
function list(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => entry.isDirectory() ? entry.name + '/' : entry.name).sort();
}
function search(query) {
  const needle = String(query || '').toLowerCase();
  if (!needle) throw new Error('query is required');
  const hits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const body = readFileSync(full, 'utf8');
        const at = body.toLowerCase().indexOf(needle);
        if (at >= 0) hits.push({ filename: relative(VAULT, full), matches: [{ context: body.slice(Math.max(0, at - 40), at + needle.length + 40) }] });
      }
    }
  };
  walk(VAULT);
  return hits;
}
function call(name, args) {
  switch (name) {
    case 'obsidian_list_vault_root': return text(list(VAULT));
    case 'obsidian_list_vault_directory': return text(list(vaultPath(args.path)));
    case 'obsidian_get_file': return text(readFileSync(vaultPath(args.path), 'utf8'));
    case 'obsidian_simple_search': return text(search(args.query));
    case 'obsidian_put_file': writeFileSync(vaultPath(args.path, { create: true }), String(args.content ?? ''), { mode: 0o600 }); return text('ok');
    case 'obsidian_post_file': appendFileSync(vaultPath(args.path, { create: true }), String(args.content ?? ''), { mode: 0o600 }); return text('ok');
    default: throw new Error('unknown tool ' + name);
  }
}
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
createInterface({ input: process.stdin }).on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'parse error' } }); return; }
  const { id, method, params = {} } = request;
  if (id === undefined) return; // notifications (initialized, cancelled) need no answer
  try {
    if (method === 'initialize') send({ id, result: { protocolVersion: params.protocolVersion || '2025-06-18',
      capabilities: { tools: {} }, serverInfo: { name: 'rhythm-fixture-obsidian', version: '0.0.0' } } });
    else if (method === 'ping') send({ id, result: {} });
    else if (method === 'tools/list') send({ id, result: { tools: TOOLS } });
    else if (method === 'tools/call') {
      try { send({ id, result: call(params.name, params.arguments || {}) }); }
      catch (error) { send({ id, result: { ...text(String(error && error.message || error)), isError: true } }); }
    } else send({ id, error: { code: -32601, message: 'method not found' } });
  } catch (error) { send({ id, error: { code: -32603, message: String(error && error.message || error) } }); }
});
`;

type Server = { name: string; status: string; tools: string[] };

/** Owns one `obsidian` MCP registration, its server script and its vault, all under the fixture root. */
export class FixtureObsidianMcp {
  readonly directory: string;
  readonly script: string;
  readonly vault: string;
  private added = false;

  constructor(private readonly api: ObservedApi, readonly fixtureRoot: string, readonly nodePath: string) {
    expect(realpathSync(fixtureRoot), 'the fixture root must be canonical').toBe(fixtureRoot);
    expect(fixtureRoot.startsWith('/private/tmp/rhythm-ai-fixture-'), 'only a disposable qualification fixture may host this MCP').toBe(true);
    this.directory = path.join(fixtureRoot, 'obsidian-mcp');
    this.script = path.join(this.directory, 'server.mjs');
    this.vault = path.join(this.directory, 'vault');
    expect(statSync(nodePath).isFile(), 'the packaged node runtime').toBe(true);
    expect(/\s/.test(nodePath + this.script), 'POST /opencode/mcp splits local commands on whitespace').toBe(false);
  }

  /** The exact persisted entry this helper writes; anything else named obsidian is foreign. */
  private persisted() {
    const config = path.join(this.fixtureRoot, 'opencode-config', 'opencode.json');
    const stat = lstatSync(config, { throwIfNoEntry: false });
    if (!stat) return undefined;
    expect(stat.isFile() && !stat.isSymbolicLink() && realpathSync(config) === config, 'engine config must be the fixture-owned file').toBe(true);
    return (JSON.parse(readFileSync(config, 'utf8')) as { mcp?: Record<string, { command?: string[] }> }).mcp?.obsidian;
  }

  async start() {
    expect(this.persisted(), 'refusing to replace an existing obsidian MCP entry').toBeUndefined();
    expect((await this.api.json<Server[]>('/opencode/mcp')).some(server => server.name === 'obsidian'),
      'refusing to shadow a live obsidian MCP').toBe(false);
    mkdirSync(this.directory, { mode: 0o700 });
    mkdirSync(this.vault, { mode: 0o700 });
    writeFileSync(this.script, FIXTURE_OBSIDIAN_SERVER, { mode: 0o600, flag: 'wx' });
    const add = await this.api.fetch('/opencode/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'obsidian', command: `${this.nodePath} ${this.script}`, environment: { RHYTHM_FIXTURE_OBSIDIAN_VAULT: this.vault } }) });
    this.added = add.status === 200 || this.persisted() !== undefined;
    expect(add.status, 'POST /opencode/mcp obsidian').toBe(200);
    expect(this.persisted()).toEqual({ type: 'local', command: [this.nodePath, this.script], environment: { RHYTHM_FIXTURE_OBSIDIAN_VAULT: this.vault } });
    // The research preflight accepts connected or (lazy) configured; the add path connects it, and the API's
    // tool list is the live engine catalog with the server prefix stripped.
    await expect.poll(async () => {
      const server = (await this.api.json<Server[]>('/opencode/mcp')).find(item => item.name === 'obsidian');
      return { status: server?.status, tools: server?.tools };
    }, { timeout: 30_000, message: 'the fixture obsidian MCP must be live in the engine with its tools' })
      .toEqual({ status: 'connected', tools: [...FIXTURE_OBSIDIAN_TOOLS].sort() });
  }

  async cleanup() {
    const entry = this.persisted();
    if (this.added || entry) {
      expect(entry?.command, 'refusing to remove an obsidian MCP this helper did not register').toEqual([this.nodePath, this.script]);
      expect((await this.api.fetch('/opencode/mcp/obsidian', { method: 'DELETE' })).status).toBe(204);
      expect(this.persisted(), 'the obsidian entry must leave the fixture engine config').toBeUndefined();
      expect((await this.api.json<Server[]>('/opencode/mcp')).some(server => server.name === 'obsidian')).toBe(false);
      this.added = false;
    }
    const stat = lstatSync(this.directory, { throwIfNoEntry: false });
    if (stat) {
      expect(stat.isDirectory() && !stat.isSymbolicLink() && realpathSync(this.directory) === this.directory).toBe(true);
      expect(path.dirname(this.directory)).toBe(this.fixtureRoot);
      rmSync(this.directory, { recursive: true });
    }
  }
}
