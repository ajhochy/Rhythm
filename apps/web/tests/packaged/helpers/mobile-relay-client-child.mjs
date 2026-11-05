import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { ftruncateSync, lstatSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import path from 'node:path';
import relayBoundary from './mobile-relay-client-boundary.cjs';
import mobileStatic from './mobile-static-export.cjs';
const { createClientRouteAdmission, createOwnedUplinkFreeze } = relayBoundary;
const { readMobileStaticExport, mobileStaticDocumentRoutes } = mobileStatic;

async function runMobileRelayClientChild() {
  assert.equal(typeof process.send, 'function');
  assert.equal(process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  assert.equal(process.env.DB_PATH, ':memory:');
  assert.equal(process.env.RHYTHM_ROLE, 'relay');
  let nonce, input, db, setDb, uplink, unusedDefaultUplink, server;
  let held = false, blockedUpgrades = 0, closedUplinks = 0, generation = 0, lastGeneration;
  let stopping, listening, freeze, staticExport, failed = false;
  const sockets = new Map();
  const uplinkSockets = new Set();
  const failure = { errorCode: 'UNKNOWN', permissionDenied: false };
  const reportRelayFailure = async error => {
    // Inspect failure classification only. Never serialize exception messages, stacks, paths or payloads.
    const queue = [error], seen = new Set();
    const codes = new Set(['EACCES', 'EPERM', 'EADDRINUSE', 'ENOENT', 'EPIPE', 'ECONNRESET', 'ERR_ASSERTION']);
    let errorCode = failure.errorCode, permissionDenied = failure.permissionDenied;
    while (queue.length && seen.size < 16) {
      const item = queue.shift();
      if (!item || typeof item !== 'object' || seen.has(item)) continue;
      seen.add(item);
      if (codes.has(item.code)) errorCode = item.code;
      if (item.code === 'EACCES' || item.code === 'EPERM'
          || /Permission denied|Operation not permitted|\bEACCES\b|\bEPERM\b/.test(String(item.message ?? '')))
        permissionDenied = true;
      if (item.cause) queue.push(item.cause);
      if (Array.isArray(item.errors)) queue.push(...item.errors.slice(0, 16));
    }
    Object.assign(failure, { errorCode, permissionDenied });
    // FD4 is one parent-created 0600 regular file, retained even if IPC is already broken.
    // Write only this bounded schema at offset zero; permission denial is sticky across failures.
    const bytes = Buffer.from(JSON.stringify(failure) + '\n');
    try {
      assert.equal(writeSync(4, bytes, 0, bytes.length, 0), bytes.length);
      ftruncateSync(4, bytes.length);
    } catch (writeError) {
      if (writeError?.code === 'EACCES' || writeError?.code === 'EPERM') {
        failure.permissionDenied = true; failure.errorCode = writeError.code;
      }
    }
    // Best-effort private diagnostics are supplementary; FD4 and the exact IPC notification
    // carry classification to the parent. No exception message, stack, path or payload is sent.
    try { process.stderr.write(JSON.stringify(failure) + '\n'); } catch { /* closure still required */ }
    await new Promise(resolve => {
      if (!process.connected) { resolve(); return; }
      try { process.send({ nonce, type: 'fixture-failure', value: { ...failure } }, () => resolve()); }
      catch { resolve(); }
    });
    return { ...failure };
  };
  const reply = (message, ok, value) => new Promise(resolve => {
    if (!process.connected) { resolve(); return; }
    process.send({ nonce, id: message.id, ok, value }, () => resolve());
  });
  const status = () => {
    const origin = uplink.currentOrigin();
    if (origin && origin.generation !== lastGeneration) { generation++; lastGeneration = origin.generation; }
    return { macOnline: uplink.isMacOnline(), lastUplinkAt: uplink.getLastUplinkAt(),
      originMatches: !!origin && origin.hostId === input.seed.hostId && origin.userId === input.seed.userId,
      generation, held, blockedUpgrades, closedUplinks, heartbeat: freeze.status(),
      staticExport: { manifestSha256: staticExport.manifestSha256, fileCount: staticExport.fileCount } };
  };
  const stop = () => stopping ??= (async () => {
    const errors = [];
    try { freeze?.release(); } catch (error) { errors.push(error); }
    held = true;
    // A stop received while listen is pending must not acknowledge closure before a late bind.
    if (listening) { try { await listening; } catch (error) { errors.push(error); } }
    try { uplink?.stop(); unusedDefaultUplink?.stop(); } catch (error) { errors.push(error); }
    const serverClosed = server ? new Promise(resolve => {
      server.close(error => { if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') errors.push(error); resolve(); });
    }) : Promise.resolve();
    // Every socket was admitted by this exact HTTP server. No port/PID search, and no foreign socket.
    const socketClosures = [...sockets.values()];
    for (const socket of sockets.keys()) socket.destroy();
    await Promise.all([serverClosed, ...socketClosures]);
    assert.equal(sockets.size, 0);
    assert.equal(uplinkSockets.size, 0);
    try { setDb?.(null); db?.close(); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Real relay cleanup incomplete');
  })();
  const finishWithoutReply = error => {
    failed = true;
    void (async () => {
      try { if (error) await reportRelayFailure(error); }
      finally {
        try { await stop(); } catch (cleanup) { await reportRelayFailure(cleanup); }
        // Do not manufacture a closed acknowledgement; the parent retains a pending receipt.
        process.exitCode = 1;
        process.off('disconnect', finishWithoutReply);
        if (process.connected) process.disconnect();
      }
    })();
  };
  process.once('SIGINT', finishWithoutReply);
  process.once('SIGTERM', finishWithoutReply);
  process.once('SIGHUP', finishWithoutReply);
  process.once('disconnect', finishWithoutReply);
  process.once('uncaughtException', finishWithoutReply);
  process.once('unhandledRejection', finishWithoutReply);
  process.on('message', message => { void (async () => {
    if (!message || typeof message !== 'object' || typeof message.id !== 'string') return;
    if (nonce && message.nonce !== nonce) return;
    if (message.operation === 'start') {
      assert.equal(input, undefined);
      assert.equal(stopping, undefined);
      nonce = message.nonce; input = message;
      assert.match(nonce, /^[a-f0-9-]{36}$/);
      assert.equal(message.port, 4100);
      assert.equal(process.cwd(), message.root);
      const st = lstatSync(message.root);
      assert.equal(st.isDirectory() && !st.isSymbolicLink(), true);
      assert.equal(realpathSync(message.root), message.root);
      assert.equal(st.uid, process.getuid()); assert.equal(st.mode & 0o777, 0o700);
      for (const key of ['dev', 'ino', 'uid']) assert.equal(st[key], message.rootIdentity[key]);
      assert.equal(process.env.HOME, path.join(message.root, 'home'));
      assert.equal(realpathSync(message.apiRoot), message.apiRoot);
      const identity = JSON.parse(readFileSync(path.join(message.apiRoot, 'build-identity.json'), 'utf8'));
      assert.equal(identity.schemaVersion, 1); assert.equal(identity.sourceRevision, message.sourceRevision);
      assert.match(message.bearer, /^[a-f0-9]{64}$/);
      assert.match(message.seed.tokenVerifier, /^[a-f0-9]{64}$/);
      assert.equal(message.seed.revokedAt, null);
      assert.equal(Number.isSafeInteger(message.seed.userId) && message.seed.userId > 0, true);
      staticExport = readMobileStaticExport(message.staticExport, message.sourceRevision);
      const admit = createClientRouteAdmission(message.scope);
      // Import the signed, compiled modules, never dist/server.js, createApp, initDb or a dev fallback.
      const api = createRequire(path.join(message.apiRoot, 'package.json'));
      const Database = api('better-sqlite3');
      db = new Database(':memory:');
      ({ setDb } = api('./dist/database/db.js'));
      assert.equal(setDb(db), null);
      api('./dist/database/migrations.js').runMigrations(db);
      const pairing = api('./dist/repositories/mobile_devices_repository.js');
      pairing.initializeMobilePairingSchema(db);
      new pairing.MobileDevicesRepository(db).upsertBootstrapDevice(message.seed);
      const relayModule = api('./dist/services/relay_uplink_server.js');
      unusedDefaultUplink = relayModule.relayUplinkServer;
      uplink = new relayModule.RelayUplinkServer({ requireEnrollment: true,
        bearerValidator: async token => token === message.bearer ? { userId: message.seed.userId } : null });
      const express = api('express');
      const app = express();
      freeze = createOwnedUplinkFreeze({ uplink, sockets: uplinkSockets,
        owner: { userId: message.seed.userId, hostId: message.seed.hostId },
        setHeld: value => { held = value; } });
      const browserRoutes = mobileStaticDocumentRoutes(message.scope.sdkSessionId);
      for (const documentPath of browserRoutes.values()) assert.equal(staticExport.files.has(documentPath), true);
      app.use((req, res, next) => {
        if (!req.path.startsWith('/relay')) {
          // Every served byte was prevalidated against the separately admitted
          // public export. No filesystem access or arbitrary proxy is performed here.
          if (req.method !== 'GET' && req.method !== 'HEAD') { res.status(404).end(); return; }
          const asset = staticExport.files.get(browserRoutes.get(req.path) ?? req.path);
          if (!asset) { res.status(404).end(); return; }
          res.setHeader('Content-Type', asset.type);
          res.setHeader('Cache-Control', 'no-store');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.status(200).end(req.method === 'HEAD' ? undefined : asset.bytes); return;
        }
        if (!admit(req.method, req.originalUrl)) { res.status(404).end(); return; }
        freeze.observeRequest(req.originalUrl, res);
        next();
      });
      // Retain raw JSON bytes through the real relay tunnel. This fixture has
      // no attachment claim and a bounded request body; no response is replaced.
      app.use(express.raw({ type: 'application/json', limit: '1mb' }));
      app.use('/relay', api('./dist/routes/relay_gateway_routes.js').createRelayGatewayRouter({ uplink }));
      app.use(api('./dist/middleware/error_handler.js').errorHandler);
      server = http.createServer(app);
      server.on('connection', socket => {
        sockets.set(socket, new Promise(resolve => socket.once('close', () => { sockets.delete(socket); resolve(); })));
      });
      server.on('upgrade', (request, socket, head) => {
        if (held || stopping || request.url !== '/relay/uplink') {
          blockedUpgrades++;
          socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          return;
        }
        uplinkSockets.add(socket);
        socket.once('close', () => { uplinkSockets.delete(socket); closedUplinks++; });
        if (!uplink.handleUpgrade(request, socket, head)) socket.destroy();
      });
      listening = new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(message.port, '127.0.0.1', resolve);
      });
      await listening;
      assert.equal(server.address().port, 4100);
      await reply(message, true, { ready: true });
    } else if (message.operation === 'stop') {
      await stop();
      await reply(message, !failed, { closed: true });
      process.exitCode = failed ? 1 : 0;
      process.off('disconnect', finishWithoutReply);
      if (process.connected) process.disconnect();
    } else {
      assert.equal(!!uplink && !stopping, true);
      if (message.operation === 'freeze') freeze.freeze();
      else if (message.operation === 'release') freeze.release();
      else assert.equal(message.operation, 'status');
      await reply(message, true, status());
    }
  })().catch(async error => {
    failed = true;
    const classification = await reportRelayFailure(error);
    try { await reply(message, false, classification); }
    finally { finishWithoutReply(); }
  }); });
}

await runMobileRelayClientChild();
