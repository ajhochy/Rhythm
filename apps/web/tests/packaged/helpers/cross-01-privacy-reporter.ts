import { createRequire } from 'node:module';
import { CROSS_PRIVACY_FILE, crossPrivacyAttachment, crossPrivacyError, isCrossPrivacyCase, privacySha256 } from './cross-01-privacy';

const require = createRequire(import.meta.url);
type Value = Record<string, any>;

/** Exact-case adapter owning all three existing sinks; never an order-dependent fourth reporter. */
export default class CrossPrivacyReporter {
  private delegates: Value[] = [];
  private ready: Promise<void>;
  private config: any;
  private beforeReady: Array<() => void> = [];
  private seenProtected = false;
  private protectedWorkers = new Set<number>();
  private failed = false;
  private problems = new Set<string>();
  private suites = new WeakMap<object, Value>();
  private tests = new WeakMap<object, Value>();
  private results = new WeakMap<object, Value>();
  private steps = new WeakMap<object, Value>();
  private attachments = new WeakMap<object, Value>();

  constructor(options: Value) {
    const unsafeOverride = ['PW_TEST_REPORTER', 'PLAYWRIGHT_HTML_OPEN', 'PW_TEST_HTML_REPORT_OPEN',
      'PLAYWRIGHT_HTML_OUTPUT_DIR', 'PLAYWRIGHT_HTML_REPORT', 'PLAYWRIGHT_JSON_OUTPUT_FILE',
      'PLAYWRIGHT_JSON_OUTPUT_DIR', 'PLAYWRIGHT_JSON_OUTPUT_NAME'].some(key => Boolean(process.env[key]));
    if (require('playwright/package.json').version !== '1.62.1' || unsafeOverride)
      throw new Error('CROSS-01 reviewed reporter version/sink configuration required');
    const { runnerReporters } = require('playwright/lib/runner');
    this.ready = runnerReporters.createReporters({ configDir: options.configDir, config: { tags: [] } }, 'test', [
      ['list'], ['json', { outputFile: options.jsonOutputFile }],
      ['html', { open: 'never', title: options.htmlReportTitle, outputFolder: options.htmlOutputFolder }],
    ]).then((reporters: Value[]) => {
      this.delegates = reporters;
      if (this.config) this.emit('onConfigure', this.config);
      for (const callback of this.beforeReady.splice(0)) callback();
    });
  }
  version() { return 'v2'; }
  printsToStdio() { return true; }
  onConfigure(config: Value) { this.config = config; if (this.delegates.length) this.emit('onConfigure', config); }
  async preprocess(_params: Value) { await this.ready; }
  private emit(event: string, ...args: any[]) {
    if (!this.delegates.length) { this.beforeReady.push(() => this.emit(event, ...args)); return; }
    for (const reporter of this.delegates) {
      try { reporter[event]?.(...args); }
      catch (error) { this.failed = true; throw Object.assign(new Error(String(crossPrivacyError(error, 'reporter').message)), { cause: undefined }); }
    }
  }
  private problem(code: 'attachment' | 'unregistered' | 'unexpected-capture') {
    this.failed = true;
    if (this.problems.has(code)) return;
    this.problems.add(code);
    this.emit('onError', { message: `CROSS-01 privacy boundary refused: ${code}` });
  }
  private view(original: Value, cache: WeakMap<object, Value>, fields: Record<string, () => any>) {
    let result = cache.get(original);
    if (!result) {
      result = Object.create(original);
      for (const [key, get] of Object.entries(fields)) Object.defineProperty(result, key, { enumerable: true, get });
      cache.set(original, result!);
    }
    return result!;
  }
  private suite(suite: Value): Value {
    return this.view(suite, this.suites, {
      _entries: () => suite.entries().map((item: Value) => item.type === 'test' ? this.test(item) : this.suite(item)),
    });
  }
  private annotations(values: Value[] = []) {
    return values.map(a => ({ type: ['skip', 'fail', 'fixme', 'slow'].includes(a.type) ? a.type : 'privacy-diagnostic',
      description: `CROSS-01 annotation sha256=${privacySha256(String(a.description ?? ''))}` }));
  }
  private test(test: Value): Value {
    if (!isCrossPrivacyCase(test as any)) return test;
    return this.view(test, this.tests, {
      results: () => test.results.map((r: Value) => this.result(r)),
      annotations: () => this.annotations(test.annotations),
      parent: () => this.suite(test.parent),
    });
  }
  private attachment(attachment: Value): Value {
    let result = this.attachments.get(attachment);
    if (result) return result;
    try { result = crossPrivacyAttachment(attachment as any); }
    catch {
      this.problem('attachment');
      result = { name: 'cross-01-refused-attachment', contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ schemaVersion: 1, refused: true, nameSha256: privacySha256(String(attachment.name)) })) };
    }
    this.attachments.set(attachment, result);
    return result;
  }
  private text(chunk: string | Buffer) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const denied = crossPrivacyError({ message: bytes.toString('utf8') }, 'worker').permissionDenied;
    return `CROSS-01 private diagnostic bytes=${bytes.length} sha256=${privacySha256(bytes)}${denied ? ' Permission denied: STOP' : ''}\n`;
  }
  private mentionsProtectedFile(value: unknown) {
    if (typeof value !== 'string') return false;
    const file = CROSS_PRIVACY_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(String.raw`(?:^|[/\\\s"'(:])${file}(?=$|[:\s"')])`).test(value);
  }
  private result(result: Value): Value {
    return this.view(result, this.results, {
      status: () => result.status, duration: () => result.duration, retry: () => result.retry,
      workerIndex: () => result.workerIndex, parallelIndex: () => result.parallelIndex, startTime: () => result.startTime,
      error: () => result.error ? crossPrivacyError(result.error, result.status === 'timedOut' ? 'timeout' : 'body') : undefined,
      errors: () => result.errors.map((error: unknown) => crossPrivacyError(error, result.status === 'timedOut' ? 'timeout' : 'body')),
      stdout: () => result.stdout.map((chunk: string | Buffer) => this.text(chunk)),
      stderr: () => result.stderr.map((chunk: string | Buffer) => this.text(chunk)),
      steps: () => result.steps.map((step: Value) => this.step(step)),
      annotations: () => this.annotations(result.annotations),
      attachments: () => result.attachments.map((a: Value) => this.attachment(a)),
    });
  }
  private step(step: Value): Value {
    const category = ['test.step', 'expect', 'pw:api', 'hook', 'fixture', 'test.attach'].includes(step.category) ? step.category : 'diagnostic';
    return this.view(step, this.steps, {
      title: () => `CROSS-01 ${category}${Number.isSafeInteger(step.location?.line) ? ` at source line ${step.location.line}` : ''}`,
      location: () => undefined, // HTML must not create code snippets containing fixture text.
      error: () => step.error ? crossPrivacyError(step.error, 'step') : undefined,
      steps: () => step.steps.map((child: Value) => this.step(child)),
      parent: () => step.parent ? this.step(step.parent) : undefined,
      attachments: () => (step.attachments ?? []).map((a: Value) => this.attachment(a)),
      annotations: () => this.annotations(step.annotations),
      titlePath: () => () => [...(step.parent ? this.step(step.parent).titlePath() : []), this.step(step).title],
    });
  }
  onBegin(suite: Value) { this.emit('onBegin', this.suite(suite)); }
  onTestBegin(test: Value, result: Value) {
    if (isCrossPrivacyCase(test as any)) { this.seenProtected = true; this.protectedWorkers.add(result.workerIndex); }
    this.emit('onTestBegin', this.test(test), isCrossPrivacyCase(test as any) ? this.result(result) : result);
  }
  onTestEnd(test: Value, result: Value) {
    if (isCrossPrivacyCase(test as any)) {
      // Force validation now; report serialization must not be the first discovery of an unsafe attachment.
      result.attachments.forEach((a: Value) => this.attachment(a));
      if (result.status === 'passed' && !result.attachments.some((a: Value) => a.name === 'cross-01-privacy-input.json')) this.problem('unregistered');
    }
    this.emit('onTestEnd', this.test(test), isCrossPrivacyCase(test as any) ? this.result(result) : result);
  }
  onStepBegin(test: Value, result: Value, step: Value) {
    const protect = isCrossPrivacyCase(test as any);
    this.emit('onStepBegin', this.test(test), protect ? this.result(result) : result, protect ? this.step(step) : step);
  }
  onStepEnd(test: Value, result: Value, step: Value) {
    const protect = isCrossPrivacyCase(test as any);
    this.emit('onStepEnd', this.test(test), protect ? this.result(result) : result, protect ? this.step(step) : step);
  }
  async onTestPaused(test: Value, result: Value) {
    await this.ready;
    const protect = isCrossPrivacyCase(test as any);
    for (const reporter of this.delegates) {
      try { await reporter.onTestPaused?.(this.test(test), protect ? this.result(result) : result); }
      catch (error) { throw new Error(String(crossPrivacyError(error, 'reporter').message)); }
    }
  }
  onStdOut(chunk: string | Buffer, test?: Value, result?: Value) {
    const protect = test ? isCrossPrivacyCase(test as any) : this.seenProtected;
    this.emit('onStdOut', protect ? this.text(chunk) : chunk, test ? this.test(test) : test, protect && result ? this.result(result) : result);
  }
  onStdErr(chunk: string | Buffer, test?: Value, result?: Value) {
    const protect = test ? isCrossPrivacyCase(test as any) : this.seenProtected || this.mentionsProtectedFile(chunk.toString());
    this.emit('onStdErr', protect ? this.text(chunk) : chunk, test ? this.test(test) : test, protect && result ? this.result(result) : result);
  }
  onError(error: unknown, workerInfo?: Value) {
    // Teardown errors have no testId. Once this worker held the private case, never emit its raw orphan error.
    // A file-load failure can precede onTestBegin; its source frame can contain fixture transcript text.
    const value = error as Value | undefined;
    const protectedFile = [value?.location?.file, value?.stack, value?.message, value?.value].some(text => this.mentionsProtectedFile(text));
    const protect = protectedFile || (this.seenProtected && (workerInfo?.workerIndex === undefined || this.protectedWorkers.has(workerInfo.workerIndex)));
    this.emit('onError', protect ? crossPrivacyError(error, 'worker') : error, workerInfo);
  }
  async onEnd(result: Value) {
    await this.ready;
    for (const reporter of this.delegates) {
      try { await reporter.onEnd?.(result); }
      catch (error) { this.failed = true; throw new Error(String(crossPrivacyError(error, 'reporter').message)); }
    }
    return { status: this.failed && result.status === 'passed' ? 'failed' : result.status };
  }
  async onExit() {
    await this.ready;
    for (const reporter of this.delegates) {
      try { await reporter.onExit?.(); }
      catch (error) { throw new Error(String(crossPrivacyError(error, 'reporter').message)); }
    }
  }
}
