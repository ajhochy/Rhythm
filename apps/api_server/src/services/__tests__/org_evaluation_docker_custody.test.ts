import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// No daemon, process, config file, database, listener, or model is used here.
vi.mock('../../config/env', () => ({ resolveManagedToolArtifactRoot: () => { throw Error('Unexpected artifact lookup'); } }));
const daemon = vi.hoisted(() => ({
  calls: [] as { args: string[]; options: Record<string, unknown> }[],
  runArgs: [] as string[], beforeRun: [] as Record<string, any>[], directory: '',
  present: false, unavailable: false, foreignLabel: false, foreignMount: false,
  refuseRemove: false, badCid: false, autoRemoved: false, noCid: false, id: 'a'.repeat(64),
}));
vi.mock('node:child_process', () => ({
  spawn: (_command: string, args: string[]) => {
    daemon.runArgs = args;
    daemon.beforeRun = readdirSync(daemon.directory).map(name => JSON.parse(readFileSync(join(daemon.directory, name), 'utf8')));
    const cid = args[args.indexOf('--cidfile') + 1];
    if (args.includes('--cidfile') && !daemon.noCid) writeFileSync(cid, daemon.badCid ? 'b'.repeat(64) : daemon.id, { mode: 0o600 });
    daemon.present = !daemon.autoRemoved;
    const child = new EventEmitter() as EventEmitter & { kill: () => boolean };
    child.kill = () => true;
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  },
  spawnSync: (_command: string, args: string[], options: Record<string, unknown> = {}) => {
    daemon.calls.push({ args, options });
    if (args[0] === 'info') return { status: 0, stdout: '' };
    if (daemon.unavailable) return { status: 1, stdout: '', stderr: 'daemon unavailable' };
    if (args[0] === 'ps') return { status: 0, stdout: daemon.present ? daemon.id + '\n' : '' };
    if (args[0] === 'inspect') {
      const label = daemon.runArgs[daemon.runArgs.indexOf('--label') + 1] ?? '';
      const [key, value] = label.split('=');
      return { status: 0, stdout: JSON.stringify([{
        Id: daemon.id, Name: '/' + daemon.runArgs[daemon.runArgs.indexOf('--name') + 1],
        Config: { Labels: { [key]: daemon.foreignLabel ? 'foreign' : value } },
        Mounts: [{ Source: daemon.foreignMount ? '/foreign' : daemon.runArgs.find(value => value.endsWith(':/vet:rw'))?.slice(0, -8) }],
      }]) };
    }
    if (args[0] === 'rm' && !daemon.refuseRemove) daemon.present = false;
    return { status: daemon.refuseRemove ? 1 : 0, stdout: '' };
  },
}));

import { DockerSandboxRuntime, vetToolInSandboxAsync } from '../tool_sandbox_vetter';

describe('evaluation Docker custody (mocked daemon)', () => {
  let root: string, workerRoot: string;
  const candidate = { toolName: 'fixture-tool', packageSource: 'exit 0', installMethod: 'local-script' };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'rhythm-docker-custody-')));
    workerRoot = join(root, 'worker'); daemon.directory = join(root, 'lifecycle');
    mkdirSync(workerRoot, { mode: 0o700 }); mkdirSync(daemon.directory, { mode: 0o700 });
    Object.assign(daemon, { calls: [], runArgs: [], beforeRun: [], present: false, unavailable: false,
      foreignLabel: false, foreignMount: false, refuseRemove: false, badCid: false, autoRemoved: false, noCid: false });
  });
  afterEach(() => { chmodSync(workerRoot, 0o700); rmSync(root, { recursive: true, force: true }); });
  function runtime(evaluation = true) {
    return new DockerSandboxRuntime({ scratchRoot: workerRoot,
      ...(evaluation ? { evaluationLifecycle: { directory: daemon.directory, workerRoot } } : {}),
    } as ConstructorParameters<typeof DockerSandboxRuntime>[0]);
  }
  function records() { return readdirSync(daemon.directory).map(name => JSON.parse(readFileSync(join(daemon.directory, name), 'utf8'))); }
  function scratchExists() { return readdirSync(workerRoot).some(name => name.startsWith('rhythm-tool-vet-')); }
  async function run(evaluation = true) { return runtime(evaluation).runAsync(candidate, ['version-check', 'help-check']).catch(error => error); }

  // Regression: a killed parent previously left no durable container identity.
  it('persists pending identity before launch, then confirms absence before complete and scratch removal', async () => {
    await run(); // Mock container intentionally supplies no observation files.
    expect(daemon.beforeRun).toHaveLength(1);
    expect(daemon.beforeRun[0]).toMatchObject({ schemaVersion: 1, workerRoot, status: 'pending', kind: 'docker' });
    expect(daemon.runArgs).toContain('--cidfile'); expect(daemon.runArgs).toContain('--label');
    expect(records()[0]).toMatchObject({ status: 'complete', docker: { containerId: daemon.id } });
    const destructive = daemon.calls.filter(call => ['kill', 'rm'].includes(call.args[0]));
    expect(destructive).toHaveLength(2);
    for (const call of destructive) { expect(call.args.at(-1)).toBe(daemon.id); expect(call.options.timeout).toBe(5000); }
    expect(daemon.present).toBe(false); expect(scratchExists()).toBe(false);
  });
  it.each(['unavailable', 'foreignLabel', 'foreignMount', 'badCid', 'refuseRemove'] as const)(
    'retains pending custody and scratch when %s prevents proven owned-container cleanup', async failure => {
      daemon[failure] = true;
      const error = await run();
      expect(error).toMatchObject({ evaluationCleanupUncertain: true });
      expect(records()).toHaveLength(1); expect(records()[0].status).toBe('pending');
      expect(scratchExists()).toBe(true);
      if (failure !== 'refuseRemove') expect(daemon.calls.filter(call => ['kill', 'rm'].includes(call.args[0]))).toHaveLength(0);
    });
  it('does not classify cleanup uncertainty as an ordinary unknown tool verdict', async () => {
    const failure = Object.assign(Error('retain owned files'), { evaluationCleanupUncertain: true });
    await expect(vetToolInSandboxAsync({ candidate, scenarioIds: ['version-check', 'help-check'] }, {
      runtime: { isAvailableAsync: async () => true, runAsync: async () => { throw failure; } },
    })).rejects.toBe(failure);
  });
  it('accepts --rm completion only after the exact created ID and name are both absent', async () => {
    daemon.autoRemoved = true;
    await run();
    expect(records()[0]).toMatchObject({ status: 'complete', docker: { containerId: daemon.id } });
    const filters = daemon.calls.filter(call => call.args[0] === 'ps').map(call => call.args[call.args.indexOf('--filter') + 1]);
    expect(filters).toContain('id=' + daemon.id);
    expect(filters.some(filter => filter.startsWith('name=^/rhythm-d1-vet-'))).toBe(true);
    expect(daemon.calls.filter(call => ['kill', 'rm'].includes(call.args[0]))).toHaveLength(0);
  });
  it('retains an unacknowledged create even when a daemon query is momentarily empty', async () => {
    daemon.autoRemoved = true; daemon.noCid = true;
    expect(await run()).toMatchObject({ evaluationCleanupUncertain: true });
    expect(records()[0].status).toBe('pending'); expect(scratchExists()).toBe(true);
  });
  it('preserves ordinary runs without custody flags or records and with the existing exact-name teardown', async () => {
    await run(false);
    expect(daemon.runArgs).not.toContain('--cidfile'); expect(daemon.runArgs).not.toContain('--label');
    expect(records()).toEqual([]);
    const name = daemon.runArgs[daemon.runArgs.indexOf('--name') + 1];
    expect(daemon.calls.filter(call => ['kill', 'rm'].includes(call.args[0])).map(call => call.args)).toEqual([
      ['kill', name], ['rm', '-f', name],
    ]);
    expect(scratchExists()).toBe(false);
  });
});
