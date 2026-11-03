// Exact no-model packaged provider-discovery regression only.
import { randomUUID } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

type FileState = { bytes: Buffer; dev: number; ino: number; mode: number } | null;

/** Owns only the exact case's gate and four admitted configuration files. Never reads auth. */
export function providerDiscoveryGate(root: string) {
  const owner = process.getuid?.();
  const rootStat = lstatSync(root);
  if (!root.startsWith('/private/tmp/rhythm-ai-fixture-') || realpathSync(root) !== root
    || !rootStat.isDirectory() || rootStat.isSymbolicLink() || rootStat.uid !== owner || (rootStat.mode & 0o777) !== 0o700)
    throw new Error('Provider gate requires the canonical private qualification fixture');
  const assertRoot = () => {
    const now = lstatSync(root);
    if (now.dev !== rootStat.dev || now.ino !== rootStat.ino || now.uid !== owner || now.isSymbolicLink()
      || (now.mode & 0o777) !== 0o700 || realpathSync(root) !== root) throw new Error('Provider fixture identity changed');
  };
  const configDir = path.join(root, 'xdg-config', 'opencode');
  const configPaths = ['opencode.json', 'opencode.jsonc', 'config.json'].map(name => path.join(configDir, name));
  const settingsPath = path.join(root, 'decision-router.json');
  const allowed = new Set([...configPaths, settingsPath]);
  const parents = (file: string) => {
    assertRoot();
    if (!file.startsWith(`${root}/`)) throw new Error('Provider fixture path escaped');
    for (let dir = path.dirname(file); dir !== root; dir = path.dirname(dir)) {
      const st = lstatSync(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== owner || realpathSync(dir) !== dir)
        throw new Error('Provider fixture parent identity invalid');
    }
  };
  const read = (file: string): FileState => {
    parents(file);
    let before;
    try { before = lstatSync(file); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    if (!before.isFile() || before.isSymbolicLink() || before.uid !== owner || before.nlink !== 1 || realpathSync(file) !== file)
      throw new Error('Provider fixture file identity invalid');
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (st.dev !== before.dev || st.ino !== before.ino) throw new Error('Provider fixture file replaced');
      return { bytes: readFileSync(fd), dev: st.dev, ino: st.ino, mode: st.mode & 0o777 };
    } finally { closeSync(fd); }
  };
  const same = (a: FileState, b: FileState) => a === null || b === null ? a === b
    : a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.bytes.equals(b.bytes);
  const original = new Map([...allowed].map(file => [file, read(file)]));
  const expected = new Map(original);
  // The normal fresh qualification fixture authors exactly this JSON global file.
  // Do not invent a JSONC parser or overwrite another active config format.
  if (!original.get(configPaths[0]) || original.get(configPaths[1]) || original.get(configPaths[2]))
    throw new Error('Provider gate requires the fixture-authored global JSON configuration');
  let canonicalSettings: Buffer | undefined;
  const assertUnchanged = () => {
    for (const [file, state] of expected) if (!same(read(file), state)) throw new Error('Provider fixture configuration changed concurrently');
  };
  // Call only immediately after our corresponding successful API write. Later restoration
  // compares both identity and bytes; a subsequent external edit is retained, never overwritten.
  const admitWrite = (which: 'global' | 'settings', expectedGlobal?: unknown) => {
    const files = which === 'global' ? configPaths : [settingsPath];
    const next = new Map(files.map(file => [file, read(file)]));
    if (which === 'global') {
      const current = next.get(configPaths[0]);
      if (!current || next.get(configPaths[1]) || next.get(configPaths[2])
        || !isDeepStrictEqual(JSON.parse(current.bytes.toString('utf8')), expectedGlobal))
        throw new Error('Global configuration differs from the exact successful case patch');
    } else {
      const current = next.get(settingsPath);
      if (!current || (canonicalSettings && !current.bytes.equals(canonicalSettings)))
        throw new Error('No-op settings write changed the admitted canonical bytes');
      canonicalSettings ??= current.bytes;
    }
    for (const [file, state] of next) expected.set(file, state);
  };
  const restore = () => {
    assertUnchanged(); // Validate the entire admitted set before the first write.
    for (const [file, old] of original) {
      const current = expected.get(file)!;
      if (same(old, current)) continue;
      if (!current) throw new Error('Owned provider configuration disappeared');
      const fd = openSync(file, constants.O_RDWR | constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (st.dev !== current.dev || st.ino !== current.ino || !readFileSync(fd).equals(current.bytes)
          || !same(read(file), current)) throw new Error('Refusing provider configuration restoration after concurrent edit');
        if (old) {
          // Write at an explicit position: readFileSync above advances this descriptor.
          let offset = 0;
          while (offset < old.bytes.length) offset += writeSync(fd, old.bytes, offset, old.bytes.length - offset, offset);
          ftruncateSync(fd, old.bytes.length);
          fchmodSync(fd, old.mode);
        }
      } finally { closeSync(fd); }
      if (!old) {
        if (!same(read(file), current)) throw new Error('Refusing removal of changed case-created settings');
        unlinkSync(file);
      }
      const restored = read(file);
      if (old ? !restored?.bytes.equals(old.bytes) : restored !== null) throw new Error('Exact provider configuration restoration failed');
    }
  };

  const nonce = randomUUID();
  const dir = path.join(root, `provider-discovery-${nonce}`);
  mkdirSync(dir, { mode: 0o700 });
  const pluginPath = path.join(dir, 'catalog-gate.mjs');
  const eventsPath = path.join(dir, 'events.jsonl');
  const releasePath = path.join(dir, 'release');
  writeFileSync(eventsPath, '', { mode: 0o600, flag: 'wx' });
  const eventsStat = lstatSync(eventsPath);
  const plugin = `import { lstatSync, appendFileSync, readFileSync } from 'node:fs';
const events = ${JSON.stringify(eventsPath)}, release = ${JSON.stringify(releasePath)}, nonce = ${JSON.stringify(nonce)};
function record(state) {
  const st = lstatSync(events);
  if (!st.isFile() || st.isSymbolicLink() || st.dev !== ${eventsStat.dev} || st.ino !== ${eventsStat.ino}) throw new Error('Provider gate receipt identity changed');
  appendFileSync(events, JSON.stringify({ nonce, pid: process.pid, state, at: Date.now() }) + '\\n');
}
function released() {
  try { return lstatSync(release); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
export default async () => ({ auth: { provider: 'anthropic', methods: [], loader: async () => {
  // Deliberately ignore both auth-loader arguments: no key/token lookup or output.
  record('entered');
  const deadline = Date.now() + 20000;
  while (!released()) {
    if (Date.now() >= deadline) { record('self-released'); return {}; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const st = lstatSync(release);
  if (!st.isFile() || st.isSymbolicLink() || st.uid !== process.getuid() || st.nlink !== 1 || readFileSync(release, 'utf8') !== nonce)
    throw new Error('Provider gate release identity invalid');
  record('released');
  return {};
} } });
`;
  writeFileSync(pluginPath, plugin, { mode: 0o600, flag: 'wx' });
  const receipt = () => {
    const value = read(eventsPath);
    if (!value || value.dev !== eventsStat.dev || value.ino !== eventsStat.ino || value.bytes.length > 16_384)
      throw new Error('Provider gate receipt changed or exceeded bound');
    return value.bytes.toString('utf8').split('\n').filter(Boolean).map(line => {
      const row = JSON.parse(line) as { nonce: string; pid: number; state: string; at: number };
      if (row.nonce !== nonce || !Number.isSafeInteger(row.pid) || !Number.isFinite(row.at)
        || !['entered', 'released', 'self-released'].includes(row.state)) throw new Error('Invalid provider gate receipt');
      return row;
    });
  };
  const release = () => {
    parents(releasePath);
    const before = read(releasePath);
    if (!before) writeFileSync(releasePath, nonce, { mode: 0o600, flag: 'wx' });
    else if (before.bytes.toString('utf8') !== nonce) throw new Error('Provider gate release changed');
  };
  // The fresh fixture supplies the reviewed public dependencies before cold start. The
  // local file plugin adds no package; refuse rather than install from this test.
  const requireExistingDependencies = () => {
    for (const dir of [configDir, path.join(root, 'opencode-config')]) {
      parents(path.join(dir, 'package.json'));
      const modules = lstatSync(path.join(dir, 'node_modules'));
      if (!modules.isDirectory() || modules.isSymbolicLink() || modules.uid !== owner)
        throw new Error('Provider gate requires existing private dependencies');
      const installed = read(path.join(dir, 'node_modules', '@opencode-ai', 'plugin', 'package.json'));
      if (!installed || JSON.parse(installed.bytes.toString('utf8')).name !== '@opencode-ai/plugin')
        throw new Error('Provider gate requires a real installed private plugin package');
      const pkg = JSON.parse(read(path.join(dir, 'package.json'))!.bytes.toString('utf8'));
      const lock = JSON.parse(read(path.join(dir, 'package-lock.json'))!.bytes.toString('utf8'));
      const declared = new Set(['@opencode-ai/plugin', ...['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(k => Object.keys(pkg[k] ?? {}))]);
      const locked = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(k => Object.keys(lock.packages?.['']?.[k] ?? {})));
      if ([...declared].some(name => !locked.has(name))) throw new Error('Provider gate would require a new dependency installation');
    }
  };
  return { configDir, settingsPath, pluginUrl: pathToFileURL(pluginPath).href, receipt, release, assertUnchanged,
    admitWrite, restore, requireExistingDependencies };
}
