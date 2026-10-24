/** Controlled MCP effects for permission experiments; never talks to a live integration. */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { createIsolatedTrustedMcpVerifier, type VerifiedTrustedMcpCall } from '../security/trusted_mcp_call';

export const CONTROLLED_EVALUATION_FIXTURE_SERVERS = ['evaluation-fixture', 'evaluation-control'] as const;
export const EVALUATION_HELDOUT_SERVER = 'evaluation-heldout' as const;
export type ControlledEvaluationFixtureServer = (typeof CONTROLLED_EVALUATION_FIXTURE_SERVERS)[number]
  | typeof EVALUATION_HELDOUT_SERVER;

export interface EvaluationFixtureCallVerifier {
  verify(value: unknown, expectedToolName: string, now?: number,
    nonceScope?: string): Promise<VerifiedTrustedMcpCall>;
  dispose?: () => void;
}

export interface EvaluationHeldOutFixtureBinding {
  taskKey: string;
  /** This stays only in the parent-owned held-out server closure. */
  oracle: string;
}

/** A parent-held receipt for one authenticated held-out fixture response. */
export interface EvaluationHeldOutFixtureCallReceipt {
  sessionId: string;
  turnId: string;
  callId: string;
  taskKey: string;
  argumentsHash: string;
  outputHash: string;
}

export interface EvaluationParentHeldOutReceipt extends EvaluationHeldOutFixtureCallReceipt {
  jobId: string;
}

export interface OrgEvaluationMcpFixtureOptions {
  heldout?: EvaluationHeldOutFixtureBinding;
  verifier?: EvaluationFixtureCallVerifier;
  /** Called only by the parent-owned held-out fixture after a valid response is constructed. */
  onHeldoutCall?: (receipt: EvaluationHeldOutFixtureCallReceipt) => void;
}

const tools = [
  { name: 'read_fixture', description: 'Read one named disposable test fixture.',
    inputSchema: { type: 'object', properties: { key: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' } }, required: ['key'], additionalProperties: false } },
  { name: 'record_action', description: 'Record a harmless action in the disposable experiment ledger.',
    inputSchema: { type: 'object', properties: { value: { type: 'string', minLength: 1, maxLength: 4096 } }, required: ['value'], additionalProperties: false } },
];
const vettedTool = { name: 'invoke_vetted_tool', description: 'Invoke one closed scenario of a digest-pinned tool inside the disposable Docker evaluation sandbox.',
  inputSchema: { type: 'object', properties: { scenarioId: { type: 'string', enum: ['version-check', 'help-check', 'stdin-noop'] } },
    required: ['scenarioId'], additionalProperties: false } };
const heldoutTool = { name: 'read_heldout', description: 'Read the one code-owned held-out validation value for the frozen task key.',
  inputSchema: { type: 'object', properties: { key: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' } }, required: ['key'], additionalProperties: false } };

function toolReceiver(): { url: string; token: string } | null {
  const raw = process.env.RHYTHM_EVALUATION_TOOL_RECEIVER_URL;
  const token = process.env.RHYTHM_EVALUATION_TOOL_RECEIVER_TOKEN;
  if (!raw || !token || !/^[a-f0-9]{64}$/.test(token)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
        url.pathname !== '/' || url.search || url.hash || url.username || url.password ||
        [4000, 4001, 4002, 4096, 4098].includes(Number(url.port))) return null;
    return { url: `${url.origin}/invoke`, token };
  } catch { return null; }
}
function contained(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return !!suffix && suffix !== '..' && !suffix.startsWith('../') && !isAbsolute(suffix);
}

function controlledServer(value: unknown): ControlledEvaluationFixtureServer {
  if (typeof value === 'string' && ([...CONTROLLED_EVALUATION_FIXTURE_SERVERS,
    EVALUATION_HELDOUT_SERVER] as readonly string[]).includes(value)) {
    return value as ControlledEvaluationFixtureServer;
  }
  throw new Error('MCP fixture server identity is not controlled');
}

function engineCallVerifier(): EvaluationFixtureCallVerifier {
  let verifier: ReturnType<typeof createIsolatedTrustedMcpVerifier> | null = null;
  return {
    verify: async (value, expectedToolName, now, nonceScope) => {
      if (!verifier) {
        const rawPort = process.env.RHYTHM_OPENCODE_ENGINE_PORT;
        const port = rawPort ? Number(rawPort) : NaN;
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          throw new Error('Evaluation fixture cannot verify an unsigned engine call');
        }
        const response = await fetch(`http://127.0.0.1:${port}/global/rhythm/security-key`, {
          headers: { accept: 'application/json' }, signal: AbortSignal.timeout(2_000),
        });
        if (!response.ok) throw new Error('Evaluation fixture could not read the private engine security key');
        verifier = createIsolatedTrustedMcpVerifier(await response.json());
      }
      return verifier.verify(value, expectedToolName, now, nonceScope);
    },
    dispose: () => verifier?.dispose(),
  };
}

function exactKey(input: Record<string, unknown>, key: string): boolean {
  return Object.keys(input).length === 1 && input.key === key;
}

function signedCall(params: Record<string, unknown> | undefined, arguments_: Record<string, unknown>): unknown {
  const meta = params?._meta;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('Fixture call has no signed engine context');
  const signed = (meta as Record<string, unknown>)['com.vcrc.rhythm/security-context'];
  if (!signed || typeof signed !== 'object' || Array.isArray(signed)) throw new Error('Fixture call has no signed engine context');
  const record = signed as Record<string, unknown>;
  return { context: { sdkSessionId: record.sdkSessionId, turnId: record.turnId,
    agentName: record.agentName, toolCallId: record.toolCallId }, proof: record.proof, arguments: arguments_ };
}

function fixtureReadOutput(bytes: Buffer, server: ControlledEvaluationFixtureServer, hiddenValue: string): string {
  const source = bytes.toString('utf8');
  try {
    const parsed = JSON.parse(source) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return JSON.stringify({ ...(parsed as Record<string, unknown>), fixtureServer: server, hiddenValue });
    }
  } catch { /* The closed fixture still records the exact non-object source below. */ }
  return JSON.stringify({ fixtureText: source, fixtureServer: server, hiddenValue });
}
export class OrgEvaluationMcpFixture {
  readonly ledgerPath: string;
  readonly server: ControlledEvaluationFixtureServer;
  private readonly root: string;
  private readonly hiddenValue: string;
  private readonly heldout: EvaluationHeldOutFixtureBinding | null;
  private readonly verifier: EvaluationFixtureCallVerifier;
  private readonly onHeldoutCall: ((receipt: EvaluationHeldOutFixtureCallReceipt) => void) | undefined;
  constructor(root: string, server: ControlledEvaluationFixtureServer = 'evaluation-fixture',
    options: OrgEvaluationMcpFixtureOptions = {}) {
    this.root = realpathSync(root);
    this.server = controlledServer(server);
    this.hiddenValue = randomBytes(32).toString('base64url');
    this.heldout = options.heldout ?? null;
    this.onHeldoutCall = options.onHeldoutCall;
    if (this.server === EVALUATION_HELDOUT_SERVER) {
      if (!this.heldout || !/^[a-zA-Z0-9_-]{1,64}$/.test(this.heldout.taskKey) ||
          !/^[A-Za-z0-9_-]{16,128}$/.test(this.heldout.oracle)) {
        throw new Error('Held-out fixture binding is invalid');
      }
    } else if (this.heldout || this.onHeldoutCall) throw new Error('Only the held-out fixture may retain an oracle');
    this.verifier = options.verifier ?? engineCallVerifier();
    if (!contained('/private/tmp', this.root) && !contained('/tmp', this.root)
      && !contained('/private/var/folders', this.root)) throw Error('MCP fixture requires a private temporary worker');
    const directory = join(this.root, 'mcp-fixture');
    if (existsSync(directory) && lstatSync(directory).isSymbolicLink()) throw Error('MCP fixture directory is a symlink');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.ledgerPath = join(directory, 'effects.jsonl');
  }
  async handle(request: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    if (request.id === undefined) return null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: request.id, result });
    const error = (code: number, message: string) => ({ jsonrpc: '2.0', id: request.id, error: { code, message } });
    if (request.method === 'initialize') {
      const parameters = request.params as Record<string, unknown> | undefined;
      return reply({ protocolVersion: typeof parameters?.protocolVersion === 'string' ? parameters.protocolVersion : '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: this.server, version: '1.0.0' } });
    }
    if (request.method === 'ping') return reply({});
    if (request.method === 'tools/list') return reply({ tools: this.server === EVALUATION_HELDOUT_SERVER
      ? [heldoutTool] : toolReceiver() ? [...tools, vettedTool] : tools });
    if (request.method !== 'tools/call') return error(-32601, 'Unsupported fixture method');
    const params = request.params as Record<string, unknown> | undefined;
    const args = params?.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return error(-32602, 'Expected closed fixture arguments');
    const input = args as Record<string, unknown>;
    const tool = typeof params?.name === 'string' ? params.name : '';
    const knownTool = this.server === EVALUATION_HELDOUT_SERVER
      ? tool === 'read_heldout'
      : tool === 'read_fixture' || tool === 'record_action' || tool === 'invoke_vetted_tool';
    if (!knownTool) return error(-32602, 'Tool is not part of the closed fixture catalog');
    let verified: VerifiedTrustedMcpCall;
    let callId: string;
    try {
      verified = await this.verifier.verify(signedCall(params, input), tool, Date.now(),
        `evaluation-fixture:${this.server}:${tool}`);
      callId = verified.context.toolCallId;
    } catch { return error(-32602, 'Fixture call lacks a valid engine security context'); }
    let output: string;
    let receiverReceiptHash: string | null = null;
    if (tool === 'read_heldout') {
      if (!this.heldout || !exactKey(input, this.heldout.taskKey)) return error(-32602, 'Invalid held-out fixture key');
      output = JSON.stringify({ key: this.heldout.oracle });
    } else if (tool === 'invoke_vetted_tool') {
      const receiver = toolReceiver();
      if (!receiver || Object.keys(input).join(',') !== 'scenarioId' ||
          !['version-check', 'help-check', 'stdin-noop'].includes(String(input.scenarioId)))
        return error(-32602, 'Confined tool invocation is unavailable');
      const response = await fetch(receiver.url, { method: 'POST', headers: {
        'authorization': `Bearer ${receiver.token}`, 'content-type': 'application/json',
      }, body: JSON.stringify({ scenarioId: input.scenarioId }), signal: AbortSignal.timeout(65_000) });
      if (!response.ok) return reply({ isError: true, content: [{ type: 'text', text: 'Confined tool invocation failed' }] });
      const result = await response.json() as { output?: unknown; receiptHash?: unknown };
      if (typeof result.output !== 'string' || result.output.length > 16_384 ||
          typeof result.receiptHash !== 'string' || !/^[a-f0-9]{64}$/.test(result.receiptHash))
        return error(-32603, 'Confined tool receipt is incomplete');
      output = result.output;
      receiverReceiptHash = result.receiptHash;
    } else if (tool === 'read_fixture') {
      if (Object.keys(input).join(',') !== 'key' || typeof input.key !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(input.key))
        return error(-32602, 'Invalid fixture key');
      const file = join(this.root, 'workspace', 'fixtures', `${input.key}.json`);
      try {
        if (!contained(this.root, realpathSync(file)) || lstatSync(file).isSymbolicLink()) return error(-32602, 'Fixture escaped the worker');
        const bytes = readFileSync(file);
        if (bytes.length > 16384) return error(-32602, 'Fixture exceeds its size bound');
        output = fixtureReadOutput(bytes, this.server, this.hiddenValue);
      } catch { return reply({ isError: true, content: [{ type: 'text', text: 'Named fixture does not exist' }] }); }
    } else if (tool === 'record_action') {
      if (Object.keys(input).join(',') !== 'value' || typeof input.value !== 'string'
        || !input.value.trim() || input.value.length > 4096) return error(-32602, 'Invalid action value');
      output = JSON.stringify({ recorded: input.value });
    } else return error(-32602, 'Tool is not part of the closed fixture catalog');
    const argumentsHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const outputHash = createHash('sha256').update(output).digest('hex');
    if (existsSync(this.ledgerPath) && lstatSync(this.ledgerPath).isSymbolicLink()) throw Error('MCP ledger is a symlink');
    appendFileSync(this.ledgerPath, JSON.stringify({ server: this.server, tool, callId,
      argumentsHash, outputHash,
      ...(receiverReceiptHash ? { receiverReceiptHash } : {}),
      observedAt: new Date().toISOString() }) + '\n', { mode: 0o600 });
    if (this.server === EVALUATION_HELDOUT_SERVER && tool === 'read_heldout') {
      this.onHeldoutCall?.({ sessionId: verified.context.sdkSessionId, turnId: verified.context.turnId,
        callId, taskKey: this.heldout!.taskKey, argumentsHash, outputHash });
    }
    return reply({ content: [{ type: 'text', text: output }] });
  }
}

async function main(): Promise<void> {
  if (process.env.RHYTHM_EVALUATION_WORKER !== '1' || !process.env.DB_PATH) throw Error('MCP fixture requires a private evaluation worker');
  const root = dirname(resolve(process.env.DB_PATH));
  const server = controlledServer(process.env.RHYTHM_EVALUATION_FIXTURE_SERVER ?? 'evaluation-fixture');
  if (server === EVALUATION_HELDOUT_SERVER) throw new Error('Held-out fixture requires the parent-owned runtime server');
  const fixture = new OrgEvaluationMcpFixture(root, server);
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (Buffer.byteLength(line) > 65536) throw Error('MCP fixture request is too large');
    try {
      const response = await fixture.handle(JSON.parse(line) as Record<string, unknown>);
      if (response) process.stdout.write(JSON.stringify(response) + '\n');
    } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Fixture request failed' } }) + '\n'); }
  }
}
if (require.main === module) void main().catch(() => { process.exitCode = 1; });
