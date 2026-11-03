// Fixed qualification-only observer. Never imports product services or replaces their verification.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';

export const READ_PATH = '/agent-org-proposals/reviewer/session';
const TOOL = 'rhythm_read_org_review_session';
const API = 'http://127.0.0.1:4098';
const sha = value => createHash('sha256').update(value).digest('hex');

/** Decode only a bounded actual MCP result and its untrusted data fence. */
export function decodeReviewerSessionPage(raw) {
  let value = raw;
  for (let depth = 0; depth < 8; depth++) {
    if (typeof value === 'string') {
      assert.ok(Buffer.byteLength(value) <= 65_536);
      try { value = JSON.parse(value); continue; } catch { /* A plain fenced result is the normal terminal wire. */ }
      const open = '<<<UNTRUSTED_EXTERNAL_CONTENT>>>', close = '<<<END_UNTRUSTED_EXTERNAL_CONTENT>>>';
      const start = value.indexOf(open), end = value.lastIndexOf(close);
      assert.ok(start >= 0 && end > start && value.indexOf(open, start + open.length) < 0);
      const parsed = JSON.parse(value.slice(start + open.length, end).trim());
      assert.ok(parsed && typeof parsed.sessionId === 'string' && Array.isArray(parsed.messages));
      return parsed;
    }
    assert.ok(value && typeof value === 'object');
    if (Array.isArray(value.content)) {
      const texts = value.content.filter(part => part?.type === 'text'); assert.equal(texts.length, 1); value = texts[0].text;
    } else if (value.structuredContent !== undefined) value = value.structuredContent;
    else if (value.data !== undefined && (value.success !== undefined || value.ok !== undefined)) value = value.data;
    else throw new Error('Signed session result lacks its actual untrusted fence');
  }
  throw new Error('Signed session result wrapper exceeds bound');
}

/** Only caller-owned canonical fixture paths; no caller-selected alternate database. */
export function captureFixtureCustody(manifest) {
  assert.equal(manifest.dbPath, path.join(manifest.fixtureRoot, 'rhythm.db'));
  assert.ok(manifest.syntheticActor && manifest.fixtureRoot.startsWith('/private/tmp/rhythm-ai-fixture-'));
  const root = lstatSync(manifest.fixtureRoot), database = lstatSync(manifest.dbPath);
  assert.equal(realpathSync(manifest.fixtureRoot), manifest.fixtureRoot);
  assert.equal(realpathSync(manifest.dbPath), manifest.dbPath);
  assert.ok(root.isDirectory() && !root.isSymbolicLink() && root.uid === process.getuid?.() && (root.mode & 0o777) === 0o700);
  assert.ok(database.isFile() && !database.isSymbolicLink() && database.nlink === 1
    && database.uid === root.uid && (database.mode & 0o077) === 0);
  return { manifest, root: { dev: root.dev, ino: root.ino, uid: root.uid },
    database: { dev: database.dev, ino: database.ino, uid: database.uid } };
}

/** A private-root+descriptor fence, not an atomic SQLite inode-open claim. */
export function withFixtureDatabase(custody, openDatabase, operation) {
  const check = () => {
    const current = captureFixtureCustody(custody.manifest);
    assert.deepEqual(current.root, custody.root); assert.deepEqual(current.database, custody.database);
  };
  check();
  const fd = openSync(custody.manifest.dbPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let db;
  try {
    const held = fstatSync(fd);
    assert.ok(held.isFile() && held.nlink === 1 && (held.mode & 0o077) === 0);
    for (const key of ['dev', 'ino', 'uid']) assert.equal(held[key], custody.database[key]);
    check(); db = openDatabase(custody.manifest.dbPath);
    assert.deepEqual(db.prepare('PRAGMA database_list').all(), [{ seq: 0, name: 'main', file: custody.manifest.dbPath }]);
    check(); const result = operation(db); check(); return result;
  } finally { try { db?.close(); } finally { closeSync(fd); } }
}

/** Own Server only. A failed/partial listen is closed without discovering or signalling anything. */
export async function closeExactServer(server) {
  if (!server) return;
  let socketsError;
  try { server.closeAllConnections(); } catch (error) { socketsError = error; }
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Owned observer Server close unconfirmed')), 5_000);
    try { server.close(error => { clearTimeout(timer); if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve(); }); }
    catch (error) { clearTimeout(timer); reject(error); }
  });
  if (socketsError) throw socketsError;
}

export class SignedReviewerBoundary {
  #server;
  #pending = new Set();
  #closed = false;
  #next = 0;
  #proofs = new Map();
  #failure;
  #receipt = [];
  constructor({ apiOrigin, token, plans, alteredSourceId, impostorSdkSessionId }) {
    assert.equal(apiOrigin, API); assert.equal(typeof token, 'string'); assert.ok(token.length > 0);
    assert.equal(plans.length, 4);
    assert.deepEqual(plans.map(plan => plan.status), [200, 200, 404, 403]);
    assert.equal(new Set(plans.map(plan => plan.callId)).size, 4);
    assert.equal(plans[0].sdkSessionId, plans[1].sdkSessionId);
    assert.equal(plans[1].sdkSessionId, plans[2].sdkSessionId);
    assert.equal(plans[3].sdkSessionId, impostorSdkSessionId);
    assert.notEqual(plans[0].sdkSessionId, impostorSdkSessionId);
    assert.equal(plans[0].agentName, 'org-reviewer'); assert.equal(plans[1].agentName, 'org-reviewer');
    assert.equal(plans[2].agentName, 'org-reviewer'); assert.notEqual(plans[3].agentName, 'org-reviewer');
    assert.notEqual(plans[0].sourceId, plans[1].sourceId); assert.equal(alteredSourceId, plans[1].sourceId);
    this.options = { apiOrigin, token, plans: structuredClone(plans), alteredSourceId, impostorSdkSessionId };
  }
  async listen() {
    assert.ok(!this.#server && !this.#closed);
    this.#server = createServer((request, response) => {
      const work = (async () => {
        assert.ok(['127.0.0.1', '::ffff:127.0.0.1'].includes(request.socket.remoteAddress));
        const chunks = []; let size = 0;
        for await (const chunk of request) { size += chunk.length; assert.ok(size <= 65_536); chunks.push(chunk); }
        const result = await this.handle(request.method, request.url, request.headers.authorization,
          Buffer.concat(chunks).toString('utf8'));
        response.writeHead(result.status, { 'content-type': 'application/json' }); response.end(result.bytes);
      })().catch(error => {
        this.#failure ??= error;
        if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
        response.end('{"error":"qualification observer refused"}');
      });
      this.#pending.add(work); void work.finally(() => this.#pending.delete(work));
    });
    this.#server.requestTimeout = 30_000; this.#server.headersTimeout = 5_000;
    await new Promise((resolve, reject) => { this.#server.once('error', reject); this.#server.listen(0, '127.0.0.1', resolve); });
    const address = this.#server.address(); assert.ok(address && typeof address !== 'string');
    return `http://127.0.0.1:${address.port}`;
  }
  // Public for sealed actual-method controls; production always uses its own fixed global fetch below.
  async handle(method, route, authorization, text) {
    assert.ok(!this.#closed && !this.#failure);
    assert.equal(method, 'POST'); assert.equal(route, READ_PATH);
    assert.ok(Buffer.byteLength(text) <= 65_536);
    const body = JSON.parse(text), call = body.trustedCall;
    assert.ok(call && call.context && call.proof && call.arguments);
    const proofHash = sha(JSON.stringify(call));
    assert.ok(authorization === `Bearer ${this.options.token}`, 'synthetic authority mismatch');
    assert.deepEqual(Object.keys(body), ['trustedCall']);
    const plan = this.options.plans[this.#next]; assert.ok(plan);
    assert.deepEqual(call.arguments, { sessionId: plan.sourceId });
    assert.equal(call.context.sdkSessionId, plan.sdkSessionId); assert.equal(call.context.agentName, plan.agentName);
    assert.equal(call.context.toolCallId, plan.callId); assert.equal(call.proof.toolName, TOOL);
    assert.equal(typeof call.context.turnId, 'string'); assert.ok(call.context.turnId.length > 0 && call.context.turnId.length <= 200);
    assert.equal(call.proof.algorithm, 'Ed25519'); assert.equal(call.proof.version, 1);
    assert.ok(Number.isSafeInteger(call.proof.issuedAt) && Math.abs(Date.now() - call.proof.issuedAt) < 10_000);
    this.#next++;
    const statuses = [];
    const started = Date.now();
    if (this.#next === 1) {
      const variants = [];
      const signature = structuredClone(body); const bytes = Buffer.from(signature.trustedCall.proof.signature, 'base64url');
      assert.equal(bytes.length, 64); bytes[0] ^= 1; signature.trustedCall.proof.signature = bytes.toString('base64url'); variants.push(signature);
      for (const [key, value] of [['sdkSessionId', this.options.impostorSdkSessionId], ['turnId', `${plan.callId}-other-turn`],
        ['agentName', this.options.plans[3].agentName], ['toolCallId', `${plan.callId}-other-call`]]) {
        const altered = structuredClone(body); altered.trustedCall.context[key] = value; variants.push(altered);
      }
      const argumentsOnly = structuredClone(body); argumentsOnly.trustedCall.arguments.sessionId = this.options.alteredSourceId;
      variants.push(argumentsOnly);
      const rehashed = structuredClone(argumentsOnly);
      // Exactly one argument key: sorted canonical JSON equals this JSON serialization.
      rehashed.trustedCall.proof.argumentsHash = createHash('sha256').update(JSON.stringify({ sessionId: this.options.alteredSourceId })).digest('base64url');
      variants.push(rehashed);
      for (const altered of variants) {
        assert.ok(Date.now() - started < 20_000);
        const refused = await this.#send(READ_PATH, altered, 2_000);
        assert.equal(refused.status, 401); assert.equal(JSON.parse(refused.bytes).error?.code, 'UNAUTHORIZED'); statuses.push(refused.status);
      }
    }
    assert.ok(Date.now() - started < 25_000);
    const accepted = await this.#send(READ_PATH, body, 5_000); assert.equal(accepted.status, plan.status);
    if (plan.status !== 200) {
      const refusal = JSON.parse(accepted.bytes);
      assert.deepEqual(Object.keys(refusal), ['error']); assert.deepEqual(Object.keys(refusal.error).sort(), ['code', 'message']);
      assert.equal(refusal.error.code, plan.status === 404 ? 'NOT_FOUND' : 'FORBIDDEN');
      assert.equal(refusal.error.message, plan.status === 404 ? 'Reviewable session not found' : 'Trusted call is not owned by the Org Reviewer');
    } else { assert.ok(!this.#proofs.has(proofHash)); this.#proofs.set(proofHash, true); }
    if (this.#next === 1) {
      const replay = await this.#send(READ_PATH, body, 2_000); assert.equal(replay.status, 401);
      assert.equal(JSON.parse(replay.bytes).error?.code, 'UNAUTHORIZED'); statuses.push(replay.status);
    }
    this.#receipt.push({ ...plan, turnId: call.context.turnId, proofHash, responseSha256: sha(accepted.bytes), statuses });
    return accepted;
  }
  async #send(route, body, timeout) {
    const response = await fetch(API + route, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const chunks = []; let size = 0;
    if (response.body) for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65_536) throw new Error('Observer response exceeds fixed bound');
      chunks.push(chunk);
    }
    return { status: response.status, bytes: Buffer.concat(chunks) };
  }
  receipt() {
    if (this.#failure) throw this.#failure;
    assert.equal(this.#next, 4); assert.equal(this.#receipt.length, 4);
    assert.equal(this.#proofs.size, 2);
    return structuredClone(this.#receipt);
  }
  async close() {
    this.#closed = true;
    let closeError;
    try { await closeExactServer(this.#server); } catch (error) { closeError = error; }
    // Each handler's upstream fetch is bounded; do not let its error become an unhandled rejection.
    await Promise.all([...this.#pending]);
    const errors = [this.#failure, closeError].filter(Boolean);
    if (errors.length) throw new AggregateError(errors, 'Signed-read observer closure failed; retain fixture');
  }
}
