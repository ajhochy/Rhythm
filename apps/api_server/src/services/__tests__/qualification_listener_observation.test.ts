import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { createContext, Script } from 'node:vm';
import { describe, expect, it } from 'vitest';

// Read the owning resource as source, never import its child_process binding.
// All command observations below are synthetic; no OS command or listener runs.
const resourceSource = readFileSync(join(__dirname, '../../../resources/qualification-listener-observation.cjs'), 'utf8');
const header = 'Active Internet connections (including servers)\nProto Recv-Q Send-Q Local Address Foreign Address (state) rxbytes txbytes rhiwat shiwat process:pid state options gencnt flags flags1 usecnt rtncnt fltrs\n';
const row = (address = '127.0.0.1.4001', owner = 'node:5082', proto = 'tcp4', state = 'LISTEN', foreign = '*.*') =>
  `${proto} 0 0 ${address} ${foreign} ${state} 0 0 131072 131072 ${owner} 00100 00000006 00000000223c84ee 00000001 00000800 1 0 000000\n`;
const sensitive = 'synthetic-sensitive-output-marker';

type Result = { stdout: string; stderr: string; status: number | null; signal: string | null; error: unknown };
type Call = { binary: string; args: string[]; options: Record<string, unknown> };
type Reader = (ports: readonly number[]) => Record<number, number[]>;
type Failure = Error & { category: string; permissionDenied: boolean; code?: string; status: number | null; signal: string | null };

function loadReader(patch: Partial<Result> = {}, thrown?: unknown) {
  const calls: Call[] = [];
  const exported: { readQualificationListenerPids?: Reader } = {};
  const context = createContext({
    module: { exports: exported }, exports: exported, Buffer, process: { platform: 'darwin' },
    require(name: string) {
      if (name === 'node:net') return { isIP };
      if (name === 'node:child_process') return {
        spawnSync(binary: string, args: string[], options: Record<string, unknown>) {
          calls.push({ binary, args: Array.from(args), options });
          if (thrown !== undefined) throw thrown;
          return { stdout: header + row(), stderr: '', status: 0, signal: null, error: null, ...patch };
        },
      };
      throw new Error('Unadmitted qualification resource import');
    },
  }, { codeGeneration: { strings: false, wasm: false } });
  new Script(resourceSource, { filename: 'actual-qualification-listener-resource' }).runInContext(context, { timeout: 1000 });
  expect(typeof exported.readQualificationListenerPids).toBe('function');
  expect(calls).toHaveLength(0); // Import/evaluation itself cannot observe the OS.
  return { read: exported.readQualificationListenerPids!, calls };
}

function expectFailure(reader: ReturnType<typeof loadReader>, category: string, ports = [4001]) {
  let caught: unknown;
  try { reader.read(ports); } catch (error) { caught = error; }
  expect(caught).toBeDefined();
  const failure = caught as Failure;
  expect(failure.category).toBe(category);
  expect(failure.permissionDenied).toBe(category === 'permission');
  expect(failure.message).not.toContain(sensitive);
  expect(JSON.stringify(failure)).not.toContain(sensitive);
  for (const key of ['cause', 'stdout', 'stderr', 'output', 'path', 'spawnargs']) expect(failure).not.toHaveProperty(key);
  expect(reader.calls).toHaveLength(1); // Every failure is terminal, never a fallback or retry.
  expect(reader.calls[0].binary).toBe('/usr/sbin/netstat');
  expect(reader.calls[0].args).toEqual(['-anv', '-l', '-p', 'tcp']);
  return failure;
}

describe('qualification listener observation resource', () => {
  it('requests full IPv6 output and retains all bind-address owners across tcp4/tcp6/tcp46', () => {
    const reader = loadReader({ stdout: header
      + row() + row('100.95.119.92.4001', 'io.tailscale.ipn:891')
      + row('fd7a:115c:a1e0::.4001', 'io.tailscale.ipn:891', 'tcp6')
      + row('fe80::102f:c529:98c6:1bf3%en0.4001', 'node:5082', 'tcp6')
      + row('*.4097', 'Rhythm Worker:helper:900', 'tcp46') });
    expect(JSON.parse(JSON.stringify(reader.read([4001, 4097])))).toEqual({ 4001: [891, 5082], 4097: [900] });
    expect(reader.calls).toHaveLength(1);
    expect(reader.calls[0]).toMatchObject({ binary: '/usr/sbin/netstat', args: ['-anv', '-l', '-p', 'tcp'],
      options: { encoding: 'utf8', timeout: 5000, maxBuffer: 1048576, stdio: ['ignore', 'pipe', 'pipe'] } });
  });

  it('proves vacancy from a complete table while accepting unrelated PID1 and non-LISTEN PID0', () => {
    const reader = loadReader({ stdout: header + row('*.22', 'launchd:1', 'tcp46')
      + row('127.0.0.1.50000', 'kernel_task:0', 'tcp4', 'TIME_WAIT', '127.0.0.1.50001') });
    expect(JSON.parse(JSON.stringify(reader.read([4001, 4097])))).toEqual({ 4001: [], 4097: [] });
    expect(reader.calls).toHaveLength(1);
    expect(JSON.parse(JSON.stringify(loadReader({ stdout: header }).read([4001])))).toEqual({ 4001: [] });
  });

  it('refuses a truncated target IPv6 endpoint', () => {
    expectFailure(loadReader({ stdout: header + row('fe80::102f:c529:.4001', 'node:5082', 'tcp6') }), 'parse');
  });

  it('refuses a truncated unrelated IPv6 endpoint even with a valid requested listener', () => {
    expectFailure(loadReader({ stdout: header + row() + row('fe80::102f:c529:.50623', 'launchd:1', 'tcp6') }), 'parse');
  });

  it('refuses requested LISTEN PID0 or PID1 rather than claiming ownership or vacancy', () => {
    for (const pid of [0, 1]) expectFailure(loadReader({ stdout: header + row('*.4001', `launchd:${pid}`, 'tcp46') }), 'parse');
  });

  it('refuses changed headers, missing final newline and unsupported global rows', () => {
    for (const stdout of [header.replace('process:pid', 'owner'), (header + row()).trimEnd(), header + row('*.22', 'launchd:1', 'tcp7')]) {
      expectFailure(loadReader({ stdout }), 'parse');
    }
  });

  it('classifies a timed-out observation without retaining its raw subprocess error', () => {
    const failure = expectFailure(loadReader({ status: null, signal: 'SIGTERM', stdout: sensitive,
      error: Object.assign(new Error(sensitive), { code: 'ETIMEDOUT', path: sensitive }) }), 'timeout');
    expect(failure.code).toBe('ETIMEDOUT'); expect(failure.status).toBeNull(); expect(failure.signal).toBe('SIGTERM');
  });

  it('propagates a thrown permission code as a safe STOP classification', () => {
    const failure = expectFailure(loadReader({}, Object.assign(new Error(sensitive), { code: 'EACCES', path: sensitive })), 'permission');
    expect(failure.code).toBe('EACCES'); expect(failure.message).toContain('permission denied');
  });

  it('refuses permission stderr even when the command reports status0', () => {
    const failure = expectFailure(loadReader({ stderr: `EPERM: ${sensitive}` }), 'permission');
    expect(failure.message).toContain('permission denied'); expect(failure.status).toBe(0);
  });

  it('refuses every nonempty non-permission stderr instead of ignoring warnings', () => {
    expectFailure(loadReader({ stderr: `warning: ${sensitive}` }), 'command');
  });

  it('refuses nonzero status and signals even when stdout contains a valid table', () => {
    const status = expectFailure(loadReader({ status: 1 }), 'command'); expect(status.status).toBe(1);
    const signaled = expectFailure(loadReader({ signal: 'SIGTERM' }), 'command'); expect(signaled.signal).toBe('SIGTERM');
  });

  it('rejects invalid requested port sets before any command', () => {
    for (const ports of [[], [0], [65536], [4001, 4001], [1.5]]) {
      const reader = loadReader();
      expect(() => reader.read(ports)).toThrow(); expect(reader.calls).toHaveLength(0);
    }
  });

  it('accepts unknown process names only for non-LISTEN sockets without granting an owner', () => {
    // Regression caught: an exited health client leaves a blank-name socket,
    // which must not invalidate the complete listener table or become an owner.
    for (const [state, pid] of [['TIME_WAIT', '4645'], ['FIN_WAIT_1', '4807'], ['FIN_WAIT_2', '4807']] as const) {
      const reader = loadReader({ stdout: header + row()
        + row('127.0.0.1.4001', `:${pid}`, 'tcp4', state, '127.0.0.1.4098') });
      expect(JSON.parse(JSON.stringify(reader.read([4001, 4097])))).toEqual({ 4001: [5082], 4097: [] });
      expect(reader.calls).toHaveLength(1);
    }
  });

  it('still refuses blank-name listeners at requested or unrelated ports', () => {
    for (const address of ['127.0.0.1.4001', '127.0.0.1.50000']) {
      expectFailure(loadReader({ stdout: header + row() + row(address, ':4645') }), 'parse');
    }
  });

  it('accepts only fully validated unbound CLOSED wildcard pairs without granting ownership', () => {
    // Regression caught: an allocated but never bound TCP socket is a real
    // Darwin CLOSED *.*/*.* row and must not invalidate unrelated listeners.
    const reader = loadReader({ stdout: header + row()
      + row('*.*', 'python3:6000', 'tcp4', 'CLOSED')
      + row('*.*', ':0', 'tcp6', 'CLOSED') });
    expect(JSON.parse(JSON.stringify(reader.read([4001, 4097])))).toEqual({ 4001: [5082], 4097: [] });
    expect(reader.calls).toHaveLength(1);
    for (const [state, foreign] of [['LISTEN', '*.*'], ['TIME_WAIT', '*.*'], ['CLOSED', '127.0.0.1.4001']] as const) {
      expectFailure(loadReader({ stdout: header + row() + row('*.*', 'python3:6000', 'tcp4', state, foreign) }), 'parse');
    }
    expectFailure(loadReader({ stdout: header + row() + row('*.*', 'python3:2147483648', 'tcp4', 'CLOSED') }), 'parse');
  });

  it('reports only a fixed parse stage without disclosing rejected row contents', () => {
    const samples = [
      [header.replace('process:pid', sensitive) + row(), 'header'],
      [header + row(`${sensitive}.4001`), 'local-endpoint'],
      [header + row('127.0.0.1.4001', 'node:5082', 'tcp4', 'LISTEN', `${sensitive}.50000`), 'foreign-endpoint'],
      [header + row('*.*', `${sensitive}:2147483648`, 'tcp4', 'CLOSED'), 'owner'],
    ] as const;
    for (const [stdout, reason] of samples) {
      const failure = expectFailure(loadReader({ stdout }), 'parse') as Failure & { parseReason?: string };
      expect(failure.parseReason).toBe(reason);
      expect(failure.message).toContain(`parseReason=${reason}`);
    }
    const denied = expectFailure(loadReader({ stderr: `EPERM: ${sensitive}` }), 'permission');
    expect(denied).not.toHaveProperty('parseReason');
    expect(denied.message).not.toContain('parseReason=');
  });
});
