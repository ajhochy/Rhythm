import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { MobileOpenCodeOwnershipRepository } from '../repositories/mobile_opencode_ownership_repository';
import { MobileOpenCodeProxy } from '../services/mobile_opencode_proxy';

type Upstream = {
  origin: string;
  close(): Promise<void>;
};

type UpstreamHandler = (request: IncomingMessage, response: ServerResponse) => void;

let db: Database.Database;
let previousDb: Database.Database | null;

beforeEach(() => {
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
});

afterEach(() => {
  setDb(previousDb);
  db.close();
});

async function startUpstream(
  handler: UpstreamHandler,
): Promise<Upstream> {
  const server: Server = createServer(handler);
  server.maxRequestsPerSocket = 1;
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
    server.listen(0, '127.0.0.1');
  });
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

function healthInput() {
  return {
    method: 'GET',
    path: '/global/health',
    query: new URLSearchParams(),
    project: { id: 'gap-engine-status', root: '/private/tmp/gap-engine-status' },
    userId: 1,
  } as const;
}

describe('coverage gap: engine status truth at the mobile proxy boundary', () => {
  it('forwards a real failed engine health payload instead of manufacturing a ready status', async () => {
    const requests: string[] = [];
    const upstream = await startUpstream((request, response) => {
      requests.push(request.url ?? '');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ healthy: false, status: 'failed' }));
    });
    try {
      const proxy = new MobileOpenCodeProxy({
        baseUrl: upstream.origin,
        ownershipRepository: new MobileOpenCodeOwnershipRepository(db),
      });

      // Regression caught: a failed engine health response could be collapsed into a false ready indicator.
      const result = await proxy.forward(healthInput());

      expect(result).toMatchObject({ status: 200, contentType: 'application/json' });
      expect(JSON.parse(Buffer.from(result.body).toString('utf8'))).toMatchObject({
        healthy: false,
        status: 'failed',
      });
      expect(requests).toEqual(['/global/health?directory=%2Fprivate%2Ftmp%2Fgap-engine-status']);
    } finally {
      await upstream.close();
    }
  });

  it('reports a real stalled upstream as a timeout rather than leaving mobile status unresolved', async () => {
    const upstream = await startUpstream(() => {
      // Keep the response open so the production AbortController, not a fetch mock, owns the timeout.
    });
    try {
      const proxy = new MobileOpenCodeProxy({
        baseUrl: upstream.origin,
        timeoutMs: 25,
        ownershipRepository: new MobileOpenCodeOwnershipRepository(db),
      });

      // Regression caught: a stalled engine used to leave the client with a misleading healthy connection state.
      await expect(proxy.forward(healthInput())).rejects.toMatchObject({
        statusCode: 504,
        code: 'OPENCODE_TIMEOUT',
        message: 'OpenCode request timed out',
      });
    } finally {
      await upstream.close();
    }
  });
});
