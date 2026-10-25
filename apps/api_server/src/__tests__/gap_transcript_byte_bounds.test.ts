import { createHash, randomUUID } from 'node:crypto';

import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { errorHandler } from '../middleware/error_handler';
import { AgentSessionMessagesRepository } from '../repositories/agent_session_messages_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import {
  initializeMobilePairingSchema,
  MobileDevicesRepository,
} from '../repositories/mobile_devices_repository';
import { ProjectsRepository } from '../repositories/projects_repository';
import { UsersRepository } from '../repositories/users_repository';
import { createRelayGatewayRouter } from '../routes/relay_gateway_routes';
import { resetMobileGatewayRuntimeForTest } from '../services/mobile_gateway_runtime';
import { MOBILE_OPENCODE_RESPONSE_BODY_LIMIT_BYTES } from '../services/mobile_opencode_proxy';
import { RelayUplinkServer } from '../services/relay_uplink_server';
import { startTestServer } from './helpers/real_server';

const PAGE_MESSAGE_COUNT = 20;
const HISTORICAL_ATTACHMENT_BYTES = 512 * 1024;

interface RelayTranscriptMessage {
  info: { id: string };
  parts: Array<{
    id: string;
    state?: { attachments?: Array<{ id: string; url: string }> };
    metadata?: { truncated?: Array<{ field: string; keptLength: number }> };
  }>;
}

describe('coverage gap: relay transcript byte bounds over real HTTP + SQLite', () => {
  let db: Database.Database;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let uplink: RelayUplinkServer;
  let deviceToken: string;
  let projectId: string;
  let ownerId: number;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    initializeMobilePairingSchema(db);
    setDb(db);
    resetMobileGatewayRuntimeForTest();

    const owner = new UsersRepository().create({
      name: 'Transcript byte-bound relay owner',
      email: `gap-transcript-${randomUUID()}@example.test`,
    });
    ownerId = owner.id;
    projectId = new ProjectsRepository().insert({
      cwd: '/private/tmp/gap-transcript-byte-bounds',
      icon: null,
      name: 'Transcript byte-bound relay project',
      vcs: {
        vcsRoot: null,
        vcsBranch: null,
        vcsDirty: false,
        vcsCheckedAt: null,
      },
    }).id;
    deviceToken = `gap-transcript-device-${randomUUID()}`;
    new MobileDevicesRepository(db).upsertBootstrapDevice({
      id: randomUUID(),
      hostId: 'gap-transcript-relay-host',
      userId: ownerId,
      name: 'Transcript byte-bound test phone',
      tokenVerifier: createHash('sha256').update(deviceToken).digest('hex'),
      revokedAt: null,
      createdAt: new Date().toISOString(),
    });

    uplink = new RelayUplinkServer({
      bearerValidator: async () => ({ userId: ownerId }),
    });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use('/relay', createRelayGatewayRouter({ uplink }));
    app.use(errorHandler);
    ({ baseUrl, close: closeServer } = await startTestServer(app));
  });

  afterEach(async () => {
    await closeServer?.();
    uplink?.stop();
    db?.close();
    resetMobileGatewayRuntimeForTest();
  });

  function historicalAttachmentParts(
    sessionId: string,
    messageId: string,
    index: number,
  ): Array<Record<string, unknown>> {
    return [
      {
        id: `gap-transcript-marker-${index}`,
        messageID: messageId,
        sessionID: sessionId,
        type: 'text',
        text: `historical attachment marker ${index}`,
      },
      {
        id: `gap-transcript-tool-${index}`,
        messageID: messageId,
        sessionID: sessionId,
        type: 'tool',
        callID: `gap-transcript-call-${index}`,
        tool: 'read',
        state: {
          status: 'completed',
          input: {},
          output: 'historical attachment result',
          title: 'read',
          metadata: {},
          attachments: [{
            id: `gap-transcript-attachment-${index}`,
            mime: 'image/png',
            url: `data:image/png;base64,${'A'.repeat(HISTORICAL_ATTACHMENT_BYTES)}`,
          }],
        },
      },
    ];
  }

  function seedHistoricalMirrorTranscript(): { sdkSessionId: string; messageIds: string[] } {
    const session = new AgentSessionsRepository().insert({
      agentKind: 'claude-code',
      cwd: '/private/tmp/gap-transcript-byte-bounds',
      name: 'Historical inline attachment transcript',
      ownerUserId: ownerId,
      projectId,
      taskId: null,
      taskTitle: null,
    });
    const sdkSessionId = `ses_${randomUUID().replace(/-/g, '')}`;
    new AgentSessionsRepository().setSdkSessionId(session.id, sdkSessionId);
    const messages = new AgentSessionMessagesRepository();
    const messageIds: string[] = [];
    const persistedPage: Array<{ info: { id: string }; parts: Array<Record<string, unknown>> }> = [];

    for (let index = 0; index < PAGE_MESSAGE_COUNT; index += 1) {
      const messageId = `msg_gap_transcript_${index}`;
      const parts = historicalAttachmentParts(sdkSessionId, messageId, index);
      messages.upsertStructured(
        session.id,
        messageId,
        'output',
        JSON.stringify(parts),
        null,
        null,
      );
      messages.upsertMessageInfo(
        session.id,
        messageId,
        'output',
        null,
        null,
        JSON.stringify({
          id: messageId,
          sessionID: sdkSessionId,
          role: 'assistant',
          time: { created: 1_754_000_000_000 + index, completed: 1_754_000_000_000 + index },
        }),
      );
      messageIds.push(messageId);
      persistedPage.push({ info: { id: messageId }, parts });
    }

    expect(Buffer.byteLength(JSON.stringify(persistedPage), 'utf8')).toBeGreaterThan(
      MOBILE_OPENCODE_RESPONSE_BODY_LIMIT_BYTES,
    );
    return { sdkSessionId, messageIds };
  }

  it('keeps an offline relay mirror transcript under the mobile gateway ceiling', async () => {
    // Regression caught: relay mirror pages bypassed boundMirrorTranscript and returned UPSTREAM_RESPONSE_TOO_LARGE for historical inline attachments.
    const { sdkSessionId, messageIds } = seedHistoricalMirrorTranscript();
    const response = await fetch(
      `${baseUrl}/relay/mobile-gateway/opencode/session/${encodeURIComponent(sdkSessionId)}/message`,
      {
        headers: {
          Authorization: `Device ${deviceToken}`,
          'X-Rhythm-Project-ID': projectId,
        },
      },
    );
    const raw = await response.text();

    expect(
      response.status,
      `offline relay transcript seed must stay deliverable instead of failing the 8 MiB gateway ceiling; received ${response.status}: ${raw}`,
    ).toBe(200);
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(
      MOBILE_OPENCODE_RESPONSE_BODY_LIMIT_BYTES,
    );

    const page = JSON.parse(raw) as RelayTranscriptMessage[];
    expect(page.map((message) => message.info.id)).toEqual(messageIds);
    const lastTool = page.at(-1)?.parts[1];
    expect(lastTool?.state?.attachments?.[0]).toMatchObject({
      id: 'gap-transcript-attachment-19',
      url: '',
    });
    expect(lastTool?.metadata?.truncated).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'attachments.gap-transcript-attachment-19.url',
        keptLength: 0,
      }),
    ]));
  });
});
