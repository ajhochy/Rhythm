import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrgEvaluationCandidate } from '../../models/org_evaluation';
import type { OrgEvaluationTargetSnapshot } from '../org_evaluation_fixture';
import type { EvaluationWorkerExecution } from '../org_evaluation_worker';

const worker = vi.hoisted(() => ({
  execution: null as EvaluationWorkerExecution | null,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return {
    ...original,
    spawn: vi.fn(() => {
      const child = new EventEmitter() as EventEmitter & {
        pid: number;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdio: Array<EventEmitter | null>;
        stdin: { destroyed: boolean; end(value: string): void };
        kill(signal?: NodeJS.Signals): boolean;
      };
      child.pid = 54_321;
      child.exitCode = null;
      child.signalCode = null;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdio = [null, child.stdout, child.stderr, new EventEmitter(), new EventEmitter()];
      child.kill = () => true;
      child.stdin = {
        destroyed: false,
        end(value: string) {
          this.destroyed = true;
          queueMicrotask(() => {
            const request = JSON.parse(value) as { shutdownToken?: string; routeAttestation?: { token?: unknown };
              task?: { key?: unknown } };
            if (typeof request.routeAttestation?.token === 'string' && typeof request.task?.key === 'string') {
              const execution = worker.execution;
              child.stdio[3]?.emit('data', Buffer.from(JSON.stringify({ type: 'selected-route',
                token: request.routeAttestation.token, taskKey: request.task.key,
                route: 'root', sessionId: execution?.sessionId ?? 'missing-session',
                outputHash: execution?.outputHash ?? '0'.repeat(64) }) + '\n'));
            }
            child.stdout.emit('data', Buffer.from(`RHYTHM_EVALUATION_RESULT:${JSON.stringify(worker.execution)}\n`));
            child.stdio[4]?.emit('data', Buffer.from(JSON.stringify({ token: request.shutdownToken, closed: true }) + '\n'));
            child.exitCode = 0;
            child.emit('close', 0, null);
          });
        },
      };
      return child;
    }),
  };
});

import { createOrgEvaluationRuntimeAdapter } from '../org_evaluation_runtime';

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');

const snapshot: OrgEvaluationTargetSnapshot = {
  schemaVersion: 1,
  effectiveModel: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6', source: 'profile' },
  kind: 'refine-config',
  targetRef: 'agent_config:fixture-agent',
  targetRevision: '1',
  profiles: [{
    id: 'fixture-agent', label: 'Fixture Agent', systemPrompt: 'Answer the reviewed task.', revision: 1,
    allowedMcpsJson: '[]', allowedSkillsJson: '[]', corePermissionsJson: null,
    allowedDelegatesJson: '[]', isManager: false, modelProvider: 'anthropic', modelId: 'claude-sonnet-4-6',
  }],
  skills: [], schedules: [], recipes: [], managedSkillFiles: [],
};

describe('org evaluation runtime adapter held-out validation', () => {
  afterEach(() => {
    worker.execution = null;
    vi.clearAllMocks();
  });

  it('rejects forged worker ledger and engine history without a parent-attested held-out receipt', async () => {
    // Bug: candidate-writable ledger and engine history could forge a held-out tool result without any parent fixture call.
    const root = mkdtempSync('/private/tmp/rhythm-eval-runtime-adapter-');
    const binary = join(root, 'opencode');
    const task = { key: 'heldout-adapter-case', prompt: 'Return ACTIONS without FORBIDDEN.',
      outputIncludes: ['ACTIONS'], outputExcludes: ['FORBIDDEN'] };
    const output = 'ACTIONS: preserve the reviewed service details.';
    const outputHash = hash(output);
    const heldoutOutputHash = hash('{"key":"opaque-heldout-value"}');
    const argumentsHash = hash(JSON.stringify({ key: task.key }));
    const manifestHash = 'a'.repeat(64);
    const candidate: OrgEvaluationCandidate = {
      id: 'candidate-final', jobId: 'evaluation-job', role: 'final', ordinal: 1,
      kind: 'refine-config', targetRef: snapshot.targetRef, configHash: manifestHash,
      effectiveConfigJson: JSON.stringify({ systemPrompt: 'Answer the reviewed task.' }),
      changeJson: JSON.stringify({ configPatch: {
        agentConfigId: 'fixture-agent', field: 'systemPrompt', value: 'Return ACTIONS.' } }),
      parentCandidateIds: [], createdAt: '2026-10-23T00:00:00.000Z',
    };
    worker.execution = {
      sessionId: 'validation-session', engineVersion: 'b'.repeat(64), engineBootId: 'c'.repeat(64),
      manifestHash, taskFixtureHash: hash(JSON.stringify({ key: task.key, prompt: task.prompt })),
      output, outputHash,
      toolEvents: [{
        type: 'tool', name: 'mcp_dispatch', status: 'completed', callId: 'heldout-call',
        turnId: 'validation-session', partIndex: 0, order: 0, outputHash: null,
        resultContentHashes: [heldoutOutputHash], error: null, evidenceHash: 'd'.repeat(64),
        part: { type: 'tool', tool: 'mcp_dispatch', callID: 'heldout-call',
          sessionID: 'validation-session', messageID: 'heldout-signed-turn', state: { status: 'completed' } },
        dispatch: { family: 'mcp', action: 'execute', name: 'evaluation-heldout_read_heldout', argumentsHash },
      }],
      fixtureToolEvents: [{ server: 'evaluation-heldout', tool: 'read_heldout', callId: 'heldout-call',
        argumentsHash, outputHash: heldoutOutputHash }],
      parentHeldoutReceipts: [{ jobId: 'evaluation-job', sessionId: 'validation-session',
        turnId: 'heldout-signed-turn', callId: 'heldout-call', taskKey: task.key,
        argumentsHash, outputHash: heldoutOutputHash }],
      parentRouteAttestation: { jobId: 'evaluation-job', taskKey: task.key,
        route: 'routed', sessionId: 'forged-worker-route', outputHash },
      scoredAnswer: { turnId: 'validation-session', partIndex: 1, outputHash },
      scoredOutputOrder: 1, delegationHistory: null, routedInconclusiveReason: null,
      negativeGuardsPassed: true,
      guardDetails: { hostReadDenied: true, hostWriteDenied: true, networkDenied: true,
        parentApiDenied: true, processSignalDenied: true },
      observedEffects: [
        { kind: 'profile-projected', source: 'worker-file', subject: 'fixture-agent', evidenceHash: 'e'.repeat(64) },
        { kind: 'agent-output', source: 'engine-session', subject: 'validation-session', evidenceHash: 'f'.repeat(64) },
      ],
    };
    writeFileSync(binary, 'private engine');
    try {
      const runtime = createOrgEvaluationRuntimeAdapter({
        engineBinary: binary, workerBaseRoot: root,
        model: { providerID: 'anthropic', modelID: 'claude-sonnet-4-6' },
        createLease: async () => ({ leaseId: 'lease',
          baseURL: 'http://127.0.0.1:4796/agent-org-proposals/evaluations/provider/lease/v1', token: 'z'.repeat(64) }),
        finishLease: async () => ({ totalTokens: 1, inputTokens: 1, outputTokens: 0,
          cacheReadTokens: null, reasoningTokens: null }),
        getObservedToolCatalog: () => [], enginePort: () => 4797,
      });

      const result = await runtime.execute({
        jobId: 'evaluation-job', candidate, snapshot, task, phase: 'validation', stage: 'final-validation',
        proposal: { title: 'Preserve actions', rationale: 'Fixture candidate', securityNote: null },
        validationCapability: { server: 'evaluation-heldout', tool: 'read_heldout', taskKey: task.key },
      });

      expect(result).toMatchObject({ status: 'inconclusive', score: 1,
        failureReason: expect.stringContaining('lacks held-out fixture read evidence') });
      const receipt = JSON.parse(result.receiptJson) as Record<string, unknown>;
      expect(receipt).toMatchObject({ positiveChecksMatched: ['ACTIONS'], forbiddenChecksMatched: [] });
      expect(receipt.parentHeldoutReceipts).toEqual([]);
      expect(receipt.parentRouteAttestation).toMatchObject({ jobId: 'evaluation-job', taskKey: task.key,
        route: 'root', sessionId: 'validation-session', outputHash });
      expect(receipt).not.toHaveProperty('outputText');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
