/** Actual client, inert SDK; no initialize(), HTTP, listener or provider request. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpencodeClientService } from '../services/opencode_client_service';

type Row = { name: string; description?: string; location: string; content: string };
type Snapshot = { generation: number; directory: string; skills: Row[] };
const directory = '/private/tmp/skill-catalog-control';
const row: Row = { name: 'reviewed-skill', location: `${directory}/skills/reviewed-skill/SKILL.md`, content: '\nExact reviewed body.\n' };
function fixture(reload = vi.fn(async (..._args: unknown[]) => ({ data: [row], response: { ok: true } }))) {
  const service = new OpencodeClientService();
  service.__setTestV2Client({ app: { skills2: { reload } } } as never);
  Object.assign(service, { client: {}, server: { url: 'http://127.0.0.1:4097' } });
  return { service, reload };
}
// Before the additive sibling exists, exercise the real compatibility method.
// This makes RED an outcome failure, never a missing method/import exception.
async function snapshot(service: OpencodeClientService, dir = directory): Promise<Snapshot> {
  const strict = (service as unknown as { reloadSkillsSnapshot?: (directory: string) => Promise<Snapshot> }).reloadSkillsSnapshot;
  return (strict ? strict.call(service, dir) : service.reloadSkills(dir)) as Promise<Snapshot>;
}
afterEach(() => vi.useRealTimers());
describe('strict engine skill snapshot', () => {
  it('S01 returns exact body plus generation/directory from one successful reload', async () => {
    const { service, reload } = fixture();
    expect(await snapshot(service)).toEqual({ generation: service.catalogGeneration, directory, skills: [row] });
    expect(reload).toHaveBeenCalledTimes(1);
    expect(reload.mock.calls[0][0]).toEqual({ directory });
    expect(reload.mock.calls[0][1]).toEqual({ signal: expect.any(AbortSignal) });
  });
  it('S02 accepts an explicit successful empty catalog as data', async () => {
    const { service } = fixture(vi.fn(async () => ({ data: [], response: { ok: true } })));
    expect(await snapshot(service)).toEqual({ generation: service.catalogGeneration, directory, skills: [] });
  });
  it.each([
    ['SDK error', { error: { code: 'UNAVAILABLE' }, data: [], response: { ok: true } }],
    ['HTTP failure', { data: [], response: { ok: false } }],
    ['missing response', { data: [] }],
    ['non-array catalog', { data: {}, response: { ok: true } }],
    ['missing exact body', { data: [{ name: row.name, location: row.location }], response: { ok: true } }],
    ['relative location', { data: [{ ...row, location: 'skills/SKILL.md' }], response: { ok: true } }],
  ])('S03 rejects %s rather than converting it to absence', async (_name, response) => {
    const { service } = fixture(vi.fn(async () => response) as never);
    await expect(snapshot(service)).rejects.toThrow();
  });
  it('S04 propagates transport failure as unverified', async () => {
    const { service } = fixture(vi.fn(async () => { throw new Error('synthetic transport unavailable'); }));
    await expect(snapshot(service)).rejects.toThrow();
  });
  it.each(['generation', 'owner', 'url'] as const)('S05 rejects a retired %s after the request', async kind => {
    const { service, reload } = fixture();
    reload.mockImplementation(async () => {
      if (kind === 'generation') Object.assign(service, { lifecycleGeneration: service.catalogGeneration + 1 });
      if (kind === 'owner') Object.assign(service, { client: {} });
      if (kind === 'url') Object.assign(service, { server: { url: 'http://127.0.0.1:4907' } });
      return { data: [row], response: { ok: true } };
    });
    await expect(snapshot(service)).rejects.toThrow();
  });
  it('S06 bounds a stalled SDK and aborts its exact request without accepting late data', async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const { service, reload } = fixture(vi.fn(() => new Promise(resolve => { release = resolve; })) as never);
    const pending = snapshot(service).then(value => ({ kind: 'resolved', value }), () => ({ kind: 'rejected' }));
    await vi.advanceTimersByTimeAsync(5_001);
    const observed = await Promise.race([pending, Promise.resolve({ kind: 'still-pending' })]);
    try {
      expect(observed.kind).toBe('rejected');
      expect((reload.mock.calls[0][1] as { signal: AbortSignal }).signal.aborted).toBe(true);
    } finally { release({ data: [row], response: { ok: true } }); await pending; }
  });
  it('S07 refuses an unowned engine before SDK invocation', async () => {
    const { service, reload } = fixture(); Object.assign(service, { server: null });
    await expect(snapshot(service)).rejects.toThrow(); expect(reload).not.toHaveBeenCalled();
  });
});
