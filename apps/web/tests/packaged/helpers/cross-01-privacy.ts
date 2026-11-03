import { createHash } from 'node:crypto';
import path from 'node:path';

export const CROSS_PRIVACY_FILE = 'packaged-w5-cross-transcript-logs.spec.ts';
export const CROSS_PRIVACY_TITLE = '[AI GAP:CROSS-01] private transcript text from a real Rhythm turn and the embedded Hermes history never appears in the app, API, engine or Hermes logs or in the test evidence, although it reached durable storage and both companions read it @tier:no-model';
export const CROSS_PRIVACY_CAPTURE = Object.freeze({ trace: 'off', screenshot: 'off', video: 'off' } as const);
export const CROSS_PRIVACY_LABELS = Object.freeze(['user', 'reply', 'hermes-request', 'hermes-response']);
type Info = { file?: string; location?: { file?: string }; title: string; retry?: number;
  project?: { name: string }; parent?: { project(): { name: string } | undefined } };
type Input = { sourceRevision: string; specSha256: string; fixtureIdentitySha256: string; needles: string[] };
const registered = new WeakMap<object, Input>();
export const privacySha256 = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

export function isCrossPrivacyCase(info: Info): boolean {
  return path.basename(info.file ?? info.location?.file ?? '') === CROSS_PRIVACY_FILE
    && info.title === CROSS_PRIVACY_TITLE
    && (info.project?.name ?? info.parent?.project()?.name) === 'no-model';
}

/** Pinned Playwright 1.62.1 internal fixture replacement, for this exact file only.
 * Preserve timeout/context defaults; omit the artifact recorder and API diagnostic instrumentation.
 * Trace/screenshot/video off alone still writes raw errors to error-context.md in this version.
 */
export async function crossPrivacyArtifactSetup(
  { playwright, trace, screenshot, video, _combinedContextOptions }: {
    playwright: any; trace: unknown; screenshot: unknown; video: unknown; _combinedContextOptions: Record<string, unknown>;
  },
  use: () => Promise<void>, info: Info & { config: { reporter: Array<[string, unknown?]> };
    project: { name: string; timeout: number }; setTimeout(value: number): void },
) {
  if (!isCrossPrivacyCase(info)) throw new Error('CROSS-01 capture fixture refused a different case');
  const expectedReporter = path.join(path.dirname(info.file!), 'helpers/cross-01-privacy-reporter.ts');
  if (trace !== 'off' || screenshot !== 'off' || video !== 'off' || info.config.reporter.length !== 1
      || info.config.reporter[0][0] !== expectedReporter)
    throw new Error('CROSS-01 reviewed capture and reporter configuration required');
  info.setTimeout(info.project.timeout);
  const mergeOptions = async (options: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(_combinedContextOptions)) if (!(key in options)) options[key] = value;
  };
  const listener = {
    runBeforeCreateBrowserContext: mergeOptions,
    runBeforeCreateRequestContext: mergeOptions,
    // This automated case never calls pause/debug. Refuse rather than disable its timeout.
    onWillPause: () => { throw new Error('CROSS-01 interactive pause is unsupported'); },
  };
  playwright._instrumentation.addListener(listener);
  try { await use(); } finally { playwright._instrumentation.removeListener(listener); }
}
export function registerCrossPrivacy(info: Info, input: Input) {
  if (!isCrossPrivacyCase(info) || info.retry !== 0 || registered.has(info)
      || !/^[a-f0-9]{40}$/.test(input.sourceRevision)
      || !/^[a-f0-9]{64}$/.test(input.specSha256) || !/^[a-f0-9]{64}$/.test(input.fixtureIdentitySha256)
      || input.needles.length !== 4 || input.needles.some(value => typeof value !== 'string' || !value.length))
    throw new Error('CROSS-01 privacy registration refused');
  registered.set(info, { ...input, needles: [...input.needles] });
  return { schemaVersion: 1, caseId: 'CROSS-01', project: 'no-model', retry: 0,
    sourceRevision: input.sourceRevision, specSha256: input.specSha256, fixtureIdentitySha256: input.fixtureIdentitySha256,
    needles: input.needles.map((value, i) => ({ label: CROSS_PRIVACY_LABELS[i], sha256: privacySha256(value) })) };
}
export function crossPrivacyRuntimeAttachment(info: Info, bytes: Buffer) {
  if (!isCrossPrivacyCase(info)) return null;
  const input = registered.get(info);
  // Setup can fail before registration. This is a diagnostic, never a clean privacy receipt.
  const text = bytes.toString('utf8');
  const body = { schemaVersion: 1, caseId: 'CROSS-01', kind: 'runtime-log-counts',
    registered: Boolean(input), bytes: bytes.length, sha256: privacySha256(bytes),
    needles: input?.needles.map((needle, i) => ({ label: CROSS_PRIVACY_LABELS[i], count: text.split(needle).length - 1 })) ?? [] };
  return { body: Buffer.from(JSON.stringify(body)), contentType: 'application/json' };
}

export function crossPrivacyPermissionDenied(value: unknown): boolean {
  const queue: unknown[] = [value], seen = new Set<unknown>();
  for (let i = 0; i < 64 && queue.length; i++) {
    const item = queue.shift();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    if (typeof item === 'string') {
      if (/\b(?:EACCES|EPERM)\b|permission denied|operation not permitted|permission.classifier.*den(?:ied|ial)/i.test(item)) return true;
      continue;
    }
    if (typeof item !== 'object') continue;
    const error = item as { code?: unknown; message?: unknown; value?: unknown; cause?: unknown; errors?: unknown[] };
    queue.push(error.code, error.message, error.value, error.cause);
    if (Array.isArray(error.errors)) queue.push(...error.errors.slice(0, 64));
  }
  return false;
}

/** Do not retain original message, stack, snippet, value or arbitrary property names in reporters. */
export function crossPrivacyError(value: unknown, stage: string, seen = new Set<unknown>(), depth = 0): Record<string, unknown> {
  const allowedStage = ['body', 'audit', 'cleanup', 'timeout', 'step', 'worker', 'reporter'].includes(stage) ? stage : 'reporter';
  if (depth >= 32 || seen.has(value)) return { message: `CROSS-01 ${allowedStage}: bounded/cyclic error detail; diagnostic classification incomplete: STOP`, privacyIncomplete: true };
  seen.add(value);
  const error = value && typeof value === 'object' ? value as Record<string, any> : { message: value };
  const denied = crossPrivacyPermissionDenied(value);
  const kind = /^(?:Error|AssertionError|TypeError|RangeError|SyntaxError|TimeoutError|AggregateError)$/.test(error.name) ? error.name : 'Error';
  const rawStack = typeof error.stack === 'string' ? error.stack : '';
  const match = rawStack.match(/(?:packaged-w5-cross-transcript-logs\.spec\.ts|feature-test\.ts):(\d+):(\d+)/);
  const line = Number(error.location?.line ?? match?.[1]), column = Number(error.location?.column ?? match?.[2]);
  const at = Number.isSafeInteger(line) && line > 0 && Number.isSafeInteger(column) && column > 0 ? ` at source line ${line}:${column}` : '';
  const message = `CROSS-01 ${allowedStage}: ${kind}${denied ? ' Permission denied: STOP' : ''}${at}`;
  // No location/stack field: built-in HTML would read and reproduce a source code frame.
  const result: Record<string, unknown> = { message, permissionDenied: denied };
  if (error.cause !== undefined) result.cause = crossPrivacyError(error.cause, allowedStage, seen, depth + 1);
  if (Array.isArray(error.errors)) result.errors = error.errors.slice(0, 64).map((child: unknown) => crossPrivacyError(child, allowedStage, seen, depth + 1));
  if (Array.isArray(error.errors) && error.errors.length > 64) {
    result.privacyIncomplete = true;
    result.message = String(result.message) + '; diagnostic classification incomplete: STOP';
  }
  return result;
}

/** Only two exact schemas may be attached by the protected case; reconstruct rather than trust extra keys. */
export function crossPrivacyAttachment(attachment: { name: string; contentType: string; body?: Buffer; path?: string }) {
  if (attachment.path || attachment.contentType !== 'application/json' || !Buffer.isBuffer(attachment.body)
      || attachment.body.length > 4096) throw new Error('CROSS-01 attachment boundary refused');
  const value = JSON.parse(attachment.body.toString('utf8'));
  const hash = (x: unknown) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
  let safe: unknown;
  if (attachment.name === 'cross-01-privacy-input.json' && value.schemaVersion === 1 && value.caseId === 'CROSS-01'
      && value.project === 'no-model' && value.retry === 0 && /^[a-f0-9]{40}$/.test(value.sourceRevision)
      && hash(value.specSha256) && hash(value.fixtureIdentitySha256) && Array.isArray(value.needles)
      && value.needles.length === 4 && value.needles.every((n: any, i: number) => n.label === CROSS_PRIVACY_LABELS[i] && hash(n.sha256))) {
    safe = { schemaVersion: 1, caseId: 'CROSS-01', sourceRevision: value.sourceRevision, specSha256: value.specSha256,
      fixtureIdentitySha256: value.fixtureIdentitySha256, project: 'no-model', retry: 0,
      needles: value.needles.map((n: any) => ({ label: n.label, sha256: n.sha256 })) };
  } else if (attachment.name === 'runtime-output' && value.schemaVersion === 1 && value.caseId === 'CROSS-01'
      && value.kind === 'runtime-log-counts' && typeof value.registered === 'boolean' && hash(value.sha256)
      && Number.isSafeInteger(value.bytes) && value.bytes >= 0 && Array.isArray(value.needles)
      && value.needles.length === (value.registered ? 4 : 0)
      && value.needles.every((n: any, i: number) => n.label === CROSS_PRIVACY_LABELS[i] && Number.isSafeInteger(n.count) && n.count >= 0)) {
    safe = { schemaVersion: 1, caseId: 'CROSS-01', kind: 'runtime-log-counts', registered: value.registered,
      bytes: value.bytes, sha256: value.sha256, needles: value.needles.map((n: any) => ({ label: n.label, count: n.count })) };
  } else throw new Error('CROSS-01 attachment schema refused');
  return { name: attachment.name, contentType: 'application/json', body: Buffer.from(JSON.stringify(safe)) };
}
