/** Private child entry point. The parent invokes this only through sandbox-exec. */
import { readFileSync, writeSync } from 'node:fs';
import {
  executeOrgEvaluationTaskAsync,
  materializeOrgEvaluationCandidateAsync,
  type EvaluationExecuteRequest,
  type EvaluationMaterializeRequest,
} from './org_evaluation_worker';

async function main(): Promise<void> {
  if (process.env.RHYTHM_EVALUATION_WORKER !== '1') {
    throw new Error('Evaluation worker entry requires an isolated environment');
  }
  const abort = new AbortController();
  const interrupt = (): void => { abort.abort(); };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, interrupt);
  let shutdownToken: string | undefined;
  let cleanupCertain = true;
  try {
  const bytes = readFileSync(0);
  if (bytes.length > 256_000) throw new Error('Evaluation worker request is too large');
  const envelope = JSON.parse(bytes.toString('utf8')) as { shutdownToken?: unknown } & (
    (EvaluationMaterializeRequest & { mode?: 'materialize' }) |
    (EvaluationExecuteRequest & { mode: 'execute' }));
  if (typeof envelope.shutdownToken !== 'string' || !/^[a-f0-9]{64}$/.test(envelope.shutdownToken))
    throw new Error('Evaluation worker shutdown capability is missing');
  shutdownToken = envelope.shutdownToken;
  const { shutdownToken: _shutdownToken, ...request } = envelope;
  if (abort.signal.aborted) throw new Error('Evaluation worker interrupted');
  const result = request.mode === 'execute'
    ? await executeOrgEvaluationTaskAsync(request, abort.signal)
    : await materializeOrgEvaluationCandidateAsync(request, abort.signal);
  if (abort.signal.aborted) throw new Error('Evaluation worker interrupted');
  process.stdout.write(`RHYTHM_EVALUATION_RESULT:${JSON.stringify(result)}\n`);
  } catch (error) {
    cleanupCertain = (error as { evaluationCleanupUncertain?: boolean })?.evaluationCleanupUncertain !== true;
    throw error;
  } finally {
    // fd4 is not inherited by the engine. The capability stays in this entry,
    // outside candidate request objects and writable worker files.
    if (cleanupCertain && shutdownToken) writeSync(4, JSON.stringify({ token: shutdownToken, closed: true }) + '\n');
    for (const signal of signals) process.off(signal, interrupt);
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`Evaluation worker failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
