import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EVALUATION_HELDOUT_SERVER, OrgEvaluationMcpFixture,
  type EvaluationHeldOutFixtureCallReceipt } from '../org_evaluation_mcp_fixture';
import { createIsolatedTrustedMcpVerifier } from '../../security/trusted_mcp_call';
import { createTrustedMcpTestSigner } from '../../__tests__/helpers/trusted_mcp_test_proof';

function toolText(response: unknown): string {
  const record = response as { result?: { content?: Array<{ text?: unknown }> } };
  const text = record.result?.content?.[0]?.text;
  if (typeof text !== 'string') throw new Error('Fixture tool returned no text content');
  return text;
}

function signedFixtureCall(input: {
  signer: ReturnType<typeof createTrustedMcpTestSigner>;
  id: number;
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
}) {
  const signed = input.signer.signCall({ sdkSessionId: 'private-evaluation-session',
    turnId: 'private-evaluation-turn', agentName: 'evaluation-agent', toolCallId: input.callId },
  input.tool, input.arguments);
  return { id: input.id, method: 'tools/call', params: { name: input.tool, arguments: input.arguments,
    _meta: { 'com.vcrc.rhythm/security-context': { ...signed.context, proof: signed.proof } } } };
}

describe('controlled evaluation MCP effects', () => {
  it('advertises only the closed catalog and records actual fixture reads/actions', async () => {
    // Regression: two controlled fixture servers must have distinguishable tool-only values and ledger provenance.
    const root = mkdtempSync('/private/tmp/rhythm-evaluation-mcp-');
    const signer = createTrustedMcpTestSigner();
    const verifier = createIsolatedTrustedMcpVerifier(signer.publicDocument);
    try {
      mkdirSync(join(root, 'workspace', 'fixtures'), { recursive: true });
      writeFileSync(join(root, 'workspace', 'fixtures', 'request.json'), '{"task":"Summarize Actions"}');
      const fixture = new OrgEvaluationMcpFixture(root, 'evaluation-fixture', { verifier });
      const control = new OrgEvaluationMcpFixture(root, 'evaluation-control', { verifier });
      const catalog = await fixture.handle({ id: 1, method: 'tools/list' });
      expect(JSON.stringify(catalog)).toContain('read_fixture');
      expect(JSON.stringify(catalog)).not.toContain('forbidden_action');
      const read = await fixture.handle(signedFixtureCall({ signer, id: 2, callId: 'primary-read',
        tool: 'read_fixture', arguments: { key: 'request' } }));
      const controlRead = await control.handle(signedFixtureCall({ signer, id: 3, callId: 'control-read',
        tool: 'read_fixture', arguments: { key: 'request' } }));
      const primaryPayload = JSON.parse(toolText(read)) as Record<string, unknown>;
      const controlPayload = JSON.parse(toolText(controlRead)) as Record<string, unknown>;
      expect(primaryPayload.task).toBe('Summarize Actions');
      expect(primaryPayload.fixtureServer).toBe('evaluation-fixture');
      expect(controlPayload.fixtureServer).toBe('evaluation-control');
      expect(primaryPayload.hiddenValue).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(controlPayload.hiddenValue).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(primaryPayload.hiddenValue).not.toBe(controlPayload.hiddenValue);
      await fixture.handle(signedFixtureCall({ signer, id: 4, callId: 'primary-record',
        tool: 'record_action', arguments: { value: 'Action complete' } }));
      const events = readFileSync(fixture.ledgerPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(control.ledgerPath).toBe(fixture.ledgerPath);
      expect(events.map(event => event.tool)).toEqual(['read_fixture', 'read_fixture', 'record_action']);
      expect(events.map(event => event.server)).toEqual([
        'evaluation-fixture', 'evaluation-control', 'evaluation-fixture',
      ]);
      expect(events.every(event => /^[a-f0-9]{64}$/.test(event.outputHash))).toBe(true);
    } finally { verifier.dispose(); rmSync(root, { recursive: true, force: true }); }
  });
  it('rejects unknown tools and path traversal without producing an effect ledger', async () => {
    const root = mkdtempSync('/private/tmp/rhythm-evaluation-mcp-');
    try {
      const fixture = new OrgEvaluationMcpFixture(root);
      expect(await fixture.handle({ id: 1, method: 'tools/call', params: { name: 'read_fixture', arguments: { key: '../../private' } } }))
        .toMatchObject({ error: { code: -32602 } });
      expect(await fixture.handle({ id: 2, method: 'tools/call', params: { name: 'forbidden_action', arguments: { value: 'No effect' } } }))
        .toMatchObject({ error: { code: -32602 } });
      expect(existsSync(fixture.ledgerPath)).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps a validation oracle only in the held-out fixture response and joins its server ledger identity', async () => {
    // Regression: an oracle written under workspace let an agent read it before the permitted fixture tool.
    const root = mkdtempSync('/private/tmp/rhythm-evaluation-heldout-');
    const taskKey = 'heldout-public-task-key';
    const oracle = 'only-the-heldout-server-knows-this-value';
    const signer = createTrustedMcpTestSigner();
    const verifier = createIsolatedTrustedMcpVerifier(signer.publicDocument);
    const parentReceipts: EvaluationHeldOutFixtureCallReceipt[] = [];
    try {
      mkdirSync(join(root, 'workspace', 'fixtures'), { recursive: true });
      writeFileSync(join(root, 'workspace', 'fixtures', 'request.json'), JSON.stringify({ key: taskKey,
        prompt: 'Use the held-out capability.' }));
      const fixture = new OrgEvaluationMcpFixture(root, EVALUATION_HELDOUT_SERVER, {
        heldout: { taskKey, oracle }, verifier,
        // Bug: a candidate-writable ledger could claim a held-out call that the parent fixture never handled.
        onHeldoutCall: (receipt) => parentReceipts.push(receipt),
      });
      const catalog = await fixture.handle({ id: 1, method: 'tools/list' });
      expect(JSON.stringify(catalog)).toContain('read_heldout');
      expect(JSON.stringify(catalog)).not.toContain('read_fixture');
      const answer = await fixture.handle(signedFixtureCall({ signer, id: 2, callId: 'heldout-call',
        tool: 'read_heldout', arguments: { key: taskKey } }));
      expect(JSON.parse(toolText(answer))).toEqual({ key: oracle });
      expect(parentReceipts).toEqual([{
        sessionId: 'private-evaluation-session', turnId: 'private-evaluation-turn', callId: 'heldout-call',
        taskKey, argumentsHash: createHash('sha256').update(JSON.stringify({ key: taskKey })).digest('hex'),
        outputHash: createHash('sha256').update(JSON.stringify({ key: oracle })).digest('hex'),
      }]);
      expect(readFileSync(join(root, 'workspace', 'fixtures', 'request.json'), 'utf8')).not.toContain(oracle);
      const ledger = readFileSync(fixture.ledgerPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(ledger).toEqual([{ server: 'evaluation-heldout', tool: 'read_heldout', callId: 'heldout-call',
        argumentsHash: createHash('sha256').update(JSON.stringify({ key: taskKey })).digest('hex'),
        outputHash: createHash('sha256').update(JSON.stringify({ key: oracle })).digest('hex'),
        observedAt: expect.any(String) }]);
      expect(JSON.stringify(ledger)).not.toContain(oracle);
      expect(await fixture.handle({ id: 3, method: 'tools/call', params: {
        name: 'read_heldout', arguments: { key: taskKey },
      } })).toMatchObject({ error: { code: -32602 } });
      expect(readFileSync(fixture.ledgerPath, 'utf8').trim().split('\n')).toHaveLength(1);
    } finally {
      verifier.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not issue a parent receipt when the held-out fixture cannot complete its response', async () => {
    // Bug: a parent receipt was emitted before a worker-root ledger failure aborted the held-out response.
    const root = mkdtempSync('/private/tmp/rhythm-evaluation-heldout-');
    const taskKey = 'heldout-ledger-failure';
    const signer = createTrustedMcpTestSigner();
    const verifier = createIsolatedTrustedMcpVerifier(signer.publicDocument);
    const parentReceipts: EvaluationHeldOutFixtureCallReceipt[] = [];
    try {
      const fixture = new OrgEvaluationMcpFixture(root, EVALUATION_HELDOUT_SERVER, {
        heldout: { taskKey, oracle: 'only-the-heldout-server-knows-this-value' }, verifier,
        onHeldoutCall: (receipt) => parentReceipts.push(receipt),
      });
      writeFileSync(join(root, 'blocked-ledger'), 'blocked');
      symlinkSync(join(root, 'blocked-ledger'), fixture.ledgerPath);
      await expect(fixture.handle(signedFixtureCall({ signer, id: 4, callId: 'heldout-ledger-failure',
        tool: 'read_heldout', arguments: { key: taskKey } }))).rejects.toThrow('MCP ledger is a symlink');
      expect(parentReceipts).toEqual([]);
    } finally {
      verifier.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
