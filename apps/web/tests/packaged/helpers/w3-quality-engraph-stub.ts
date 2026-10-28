// A fixture-owned stand-in for the `engraph` CLI, chosen through the product's own "choose binary" path.
// It speaks only the contract EngraphManager uses: `--version`, `index <vault> [--rebuild]` and
// `serve --http --read-only --port N --host 127.0.0.1` with a bearer-checked POST /api/search over the
// vault named in $HOME/.engraph/config.toml. Every invocation is appended to calls.jsonl beside it, and a
// `mode` file beside it (ok | index-fail | deny) lets the test drive the failure edges.
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect } from '../feature-test';

export type StubCall = { cmd: string; args?: string[]; pid: number; home: string; configured?: boolean; url?: string; auth?: boolean; query?: string; files?: string[] };

const source = (node: string) => `#!${node}
'use strict';
const fs = require('fs'), path = require('path'), http = require('http');
const dir = __dirname;
const log = (entry) => fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ ...entry, pid: process.pid, home: process.env.HOME || '' }) + '\\n');
const mode = () => { try { return fs.readFileSync(path.join(dir, 'mode'), 'utf8').trim(); } catch { return 'ok'; } };
const [cmd, ...args] = process.argv.slice(2);
if (cmd === '--version') { process.stdout.write('engraph 1.7.2\\n'); process.exit(0); }
if (cmd === 'index') { log({ cmd, args }); process.exit(mode() === 'index-fail' ? 3 : 0); }
if (cmd !== 'serve') process.exit(2);
let config = '';
try { config = fs.readFileSync(path.join(process.env.HOME || '/nonexistent', '.engraph', 'config.toml'), 'utf8'); } catch {}
const value = (key) => { const match = config.match(new RegExp('^' + key + ' = (".*")$', 'm')); return match ? JSON.parse(match[1]) : null; };
const key = value('key'), vault = value('vault_path');
log({ cmd, args, configured: Boolean(key && vault) });
// Unconfigured (a foreign process outside Rhythm's managed home): look like a backend, never listen.
if (!key || !vault) { setInterval(() => {}, 1 << 30); return; }
const notes = (root) => fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => entry.name.startsWith('.') ? []
  : entry.isDirectory() ? notes(path.join(root, entry.name)) : entry.name.endsWith('.md') ? [path.join(root, entry.name)] : []);
http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const auth = req.headers.authorization === 'Bearer ' + key;
    let query = '';
    try { query = String(JSON.parse(body).query || ''); } catch {}
    const route = req.method === 'POST' && req.url === '/api/search';
    const allowed = route && auth && mode() !== 'deny';
    const results = [];
    // Native order is the vault walk order; navigation notes (index.md) that mention the query are real hits too.
    if (allowed) for (const file of notes(vault)) {
      const text = fs.readFileSync(file, 'utf8').replace(/^---\\n[\\s\\S]*?\\n---\\n/, '');
      const line = text.split('\\n').find((candidate) => query && candidate.toLowerCase().includes(query.toLowerCase()));
      if (line) results.push({ file_path: path.relative(vault, file), snippet: line.trim(), heading: null, score: 0.5, docid: 'stub-' + results.length });
    }
    log({ cmd: 'search', url: req.url, auth, query, files: results.map((result) => result.file_path) });
    if (!route) { res.writeHead(404); res.end(); return; }
    if (!allowed) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ results }));
  });
}).listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
`;

/** Write the stub kit into a fresh private directory under the disposable fixture root. */
export function writeEngraphStub(fixtureRoot: string) {
  const root = realpathSync(fixtureRoot);
  expect(root.startsWith('/private/tmp/') && (lstatSync(root).mode & 0o777) === 0o700, 'stub must live in the private fixture').toBe(true);
  const dir = realpathSync(mkdtempSync(path.join(root, 'w3-engraph-stub-')));
  const binary = path.join(dir, 'engraph');
  writeFileSync(binary, source(process.execPath), { mode: 0o755 });
  const notExecutable = path.join(dir, 'engraph-not-executable');
  writeFileSync(notExecutable, source(process.execPath), { mode: 0o644 });
  const wrongVersion = path.join(dir, 'engraph-wrong-version');
  writeFileSync(wrongVersion, `#!${process.execPath}\nprocess.stdout.write('graphene 1.0.0\\n');\n`, { mode: 0o755 });
  chmodSync(binary, 0o755);
  return {
    dir, binary, notExecutable, wrongVersion,
    setMode: (mode: 'ok' | 'index-fail' | 'deny') => writeFileSync(path.join(dir, 'mode'), mode),
    calls: (): StubCall[] => existsSync(path.join(dir, 'calls.jsonl'))
      ? readFileSync(path.join(dir, 'calls.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as StubCall) : [],
  };
}

export function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}
