import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentSessionMessagesRepository } from '../repositories/agent_session_messages_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import {
  PAGE_BUDGET_BYTES,
  PART_BODY_LIMIT_BYTES,
} from '../services/mobile_transcript_bounds';
import { startTestServer } from './helpers/real_server';

interface TranscriptMessage {
  id: number;
  sdkMessageId: string | null;
  rawText: string;
  strippedText: string;
  createdAt: string;
  parts: unknown[];
}

interface TranscriptPage {
  messages: TranscriptMessage[];
  pageInfo: {
    nextCursor: string | null;
    hasMore: boolean;
  };
}

interface TranscriptDetail {
  messages: TranscriptMessage[];
  transcriptPage: TranscriptPage['pageInfo'];
}

const FIELD_BYTES = 24 * 1024;

function regularParts(index: number): unknown[] {
  const messageId = `desktop-message-${index}`;
  return [
    {
      id: `desktop-marker-${index}`,
      messageID: messageId,
      sessionID: 'desktop-transcript-bounds',
      type: 'text',
      text: `desktop-marker-${index}`,
    },
    ...Array.from({ length: 4 }, (_, partIndex) => ({
      id: `desktop-tool-${index}-${partIndex}`,
      messageID: messageId,
      sessionID: 'desktop-transcript-bounds',
      type: 'tool',
      callID: `desktop-call-${index}-${partIndex}`,
      tool: 'read',
      state: partIndex % 2 === 0
        ? {
            status: 'completed',
            input: {},
            output: `output-${index}-${partIndex}:${'x'.repeat(FIELD_BYTES)}`,
            title: 'read',
            metadata: {},
            attachments: [],
          }
        : {
            status: 'completed',
            input: {},
            output: 'ok',
            title: 'read',
            metadata: {},
            attachments: [{
              id: `desktop-attachment-${index}-${partIndex}`,
              mime: 'image/png',
              url: `data:image/png;base64,${'A'.repeat(FIELD_BYTES)}`,
            }],
          },
    })),
  ];
}

describe('desktop transcript byte bounds over real HTTP + SQLite', () => {
  let db: Database.Database;
  let baseUrl: string;
  let close: () => Promise<void>;
  let headers: Record<string, string>;
  let ownerId: number;
  let messages: AgentSessionMessagesRepository;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    setDb(db);
    const owner = new UsersRepository().create({
      name: 'Desktop transcript bounds owner',
      email: 'desktop-transcript-bounds@example.test',
    });
    ownerId = owner.id;
    const auth = await new SessionsRepository().createAsync(owner.id);
    headers = { Authorization: `Bearer ${auth.token}` };
    messages = new AgentSessionMessagesRepository();
    ({ baseUrl, close } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await close?.();
    db?.close();
  });

  async function getJson<T>(route: string): Promise<{ body: T; bytes: number }> {
    const response = await fetch(`${baseUrl}${route}`, { headers });
    const raw = await response.text();
    expect(response.status, raw).toBe(200);
    return {
      body: JSON.parse(raw) as T,
      bytes: Buffer.byteLength(raw, 'utf8'),
    };
  }

  function createSession(name: string): string {
    return new AgentSessionsRepository().insert({
      agentKind: 'claude-code',
      taskId: null,
      cwd: '/private/tmp/desktop-transcript-bounds',
      name,
      ownerUserId: ownerId,
    }).id;
  }

  function assertBoundedPage(page: TranscriptPage, bytes: number): void {
    expect(bytes).toBeLessThanOrEqual(PAGE_BUDGET_BYTES);
    expect(page.messages.length).toBeGreaterThan(0);
    const ids = page.messages.map((message) => message.id);
    expect(ids).toEqual([...ids].sort((left, right) => left - right));
    if (page.pageInfo.hasMore) {
      expect(page.pageInfo.nextCursor).toBe(String(ids[0]));
    } else {
      expect(page.pageInfo.nextCursor).toBeNull();
    }
  }

  it('W8-c1: fits long desktop history pages by bytes without cursor gaps or duplicates', async () => {
    // Regression caught: row-only desktop transcript pages could exceed the transport byte ceiling on historical tool payloads.
    const sessionId = createSession('W8 long transcript');
    const expectedSdkIds: string[] = [];
    for (let index = 1; index <= 58; index += 1) {
      const sdkMessageId = `desktop-message-${index}`;
      messages.upsertStructured(
        sessionId,
        sdkMessageId,
        'output',
        JSON.stringify(regularParts(index)),
        null,
        null,
      );
      expectedSdkIds.push(sdkMessageId);
    }

    const initial = await getJson<TranscriptDetail>(
      `/agent-sessions/${sessionId}?transcriptLimit=50`,
    );
    const pagesNewestToOldest: TranscriptPage[] = [{
      messages: initial.body.messages,
      pageInfo: initial.body.transcriptPage,
    }];
    assertBoundedPage(pagesNewestToOldest[0], initial.bytes);
    expect(pagesNewestToOldest[0].messages.length).toBeLessThan(expectedSdkIds.length);
    expect(pagesNewestToOldest[0].pageInfo.hasMore).toBe(true);

    const receivedIds = new Set<number>();
    while (pagesNewestToOldest.at(-1)?.pageInfo.hasMore) {
      const previous = pagesNewestToOldest.at(-1)!;
      const cursor = previous.pageInfo.nextCursor;
      expect(cursor).not.toBeNull();
      const older = await getJson<TranscriptPage>(
        `/agent-sessions/${sessionId}/messages?limit=50&before=${encodeURIComponent(cursor!)}`,
      );
      assertBoundedPage(older.body, older.bytes);
      expect(older.body.messages.every((message) => message.id < Number(cursor))).toBe(true);
      for (const message of older.body.messages) {
        expect(receivedIds.has(message.id)).toBe(false);
        receivedIds.add(message.id);
      }
      pagesNewestToOldest.push(older.body);
    }

    const firstPageIds = pagesNewestToOldest[0].messages.map((message) => message.id);
    for (const id of firstPageIds) {
      expect(receivedIds.has(id)).toBe(false);
      receivedIds.add(id);
    }
    const actualSdkIds = pagesNewestToOldest
      .reverse()
      .flatMap((page) => page.messages.map((message) => message.sdkMessageId));
    expect(actualSdkIds).toEqual(expectedSdkIds);
    expect(receivedIds.size).toBe(expectedSdkIds.length);
  });

  it('W8-c2: keeps an oversized single desktop message with mirror-style truncation', async () => {
    // Regression caught: a one-row page with a giant tool result bypassed row limits and could not fit its response budget.
    const sessionId = createSession('W8 oversized singleton');
    const oversizedOutput = 'z'.repeat(PAGE_BUDGET_BYTES + 128 * 1024);
    const persisted = messages.upsertStructured(
      sessionId,
      'desktop-oversized-singleton',
      'output',
      JSON.stringify([
        {
          id: 'desktop-oversized-marker',
          messageID: 'desktop-oversized-singleton',
          sessionID: 'desktop-transcript-bounds',
          type: 'text',
          text: 'desktop-oversized-marker',
        },
        {
          id: 'desktop-oversized-tool',
          messageID: 'desktop-oversized-singleton',
          sessionID: 'desktop-transcript-bounds',
          type: 'tool',
          callID: 'desktop-oversized-call',
          tool: 'read',
          state: {
            status: 'completed',
            input: {},
            output: oversizedOutput,
            title: 'read',
            metadata: {},
            attachments: [],
          },
        },
      ]),
      null,
      null,
    );

    const page = await getJson<TranscriptPage>(
      `/agent-sessions/${sessionId}/messages?limit=200`,
    );
    assertBoundedPage(page.body, page.bytes);
    expect(page.body.messages).toHaveLength(1);
    expect(page.body.messages[0]).toMatchObject({
      id: persisted.id,
      sdkMessageId: 'desktop-oversized-singleton',
    });
    const tool = page.body.messages[0].parts[1] as {
      metadata?: { truncated?: Array<{ field: string; originalLength: number; keptLength: number }> };
      state: { output: string };
    };
    expect(Buffer.byteLength(tool.state.output, 'utf8')).toBeLessThanOrEqual(PART_BODY_LIMIT_BYTES);
    expect(tool.metadata?.truncated).toEqual(expect.arrayContaining([
      expect.objectContaining({
        field: 'output',
        originalLength: Buffer.byteLength(oversizedOutput, 'utf8'),
        keptLength: expect.any(Number),
      }),
    ]));
  });

  it('W8-c2a: preserves a long desktop answer when its response page fits the budget', async () => {
    // Regression caught: desktop pages truncated every text part at 32 KiB even when the full response fit.
    const sessionId = createSession('W8 sub-budget research answer');
    const researchAnswer = `research report: ${'r'.repeat(PART_BODY_LIMIT_BYTES + 8 * 1024)}`;
    const persisted = messages.upsertStructured(
      sessionId,
      'desktop-sub-budget-research',
      'output',
      JSON.stringify([
        {
          id: 'desktop-sub-budget-text',
          messageID: 'desktop-sub-budget-research',
          sessionID: 'desktop-transcript-bounds',
          type: 'text',
          text: researchAnswer,
        },
      ]),
      null,
      null,
    );

    const page = await getJson<TranscriptPage>(
      `/agent-sessions/${sessionId}/messages?limit=50`,
    );

    assertBoundedPage(page.body, page.bytes);
    expect(page.body.messages).toHaveLength(1);
    expect(page.body.messages[0]).toMatchObject({
      id: persisted.id,
      rawText: researchAnswer,
      strippedText: researchAnswer,
    });
    expect((page.body.messages[0].parts[0] as { text: string }).text).toBe(researchAnswer);
  });

  it('W8-c3: bounds a forced first message when a tool input and text summaries are oversized', async () => {
    // Regression caught: the first returned row bypassed the page ceiling through unbounded tool input and duplicated text summaries.
    const sessionId = createSession('W8 oversized input singleton');
    const oversizedInput = 'i'.repeat(PAGE_BUDGET_BYTES + 128 * 1024);
    const oversizedText = 't'.repeat(PAGE_BUDGET_BYTES + 128 * 1024);
    const persisted = messages.upsertStructured(
      sessionId,
      'desktop-oversized-input',
      'output',
      JSON.stringify([
        {
          id: 'desktop-oversized-input-text',
          messageID: 'desktop-oversized-input',
          sessionID: 'desktop-transcript-bounds',
          type: 'text',
          text: oversizedText,
        },
        {
          id: 'desktop-oversized-input-tool',
          messageID: 'desktop-oversized-input',
          sessionID: 'desktop-transcript-bounds',
          type: 'tool',
          callID: 'desktop-oversized-input-call',
          tool: 'read',
          state: {
            status: 'completed',
            input: { source: oversizedInput },
            output: 'ok',
            title: 'read',
            metadata: {},
            attachments: [],
          },
        },
      ]),
      null,
      null,
    );

    const page = await getJson<TranscriptPage>(
      `/agent-sessions/${sessionId}/messages?limit=50`,
    );
    assertBoundedPage(page.body, page.bytes);
    expect(page.body.messages).toHaveLength(1);
    expect(page.body.messages[0]).toMatchObject({
      id: persisted.id,
      sdkMessageId: 'desktop-oversized-input',
    });
    expect(Buffer.byteLength(page.body.messages[0].rawText, 'utf8')).toBeLessThanOrEqual(PART_BODY_LIMIT_BYTES);
    expect(Buffer.byteLength(page.body.messages[0].strippedText, 'utf8')).toBeLessThanOrEqual(PART_BODY_LIMIT_BYTES);
    const text = page.body.messages[0].parts[0] as { text: string };
    const tool = page.body.messages[0].parts[1] as { state: { input: { source: string } } };
    expect(Buffer.byteLength(text.text, 'utf8')).toBeLessThanOrEqual(PART_BODY_LIMIT_BYTES);
    expect(Buffer.byteLength(tool.state.input.source, 'utf8')).toBeLessThanOrEqual(PART_BODY_LIMIT_BYTES);
  });

  it('W8-c4: keeps the local cursor anchor when stored identity fields alone exceed the page budget', async () => {
    // Regression caught: an oversized SDK or part identity used an epoch sentinel and reordered the transcript client-side.
    const sessionId = createSession('W8 oversized identity singleton');
    const older = messages.upsertStructured(
      sessionId,
      'desktop-normal-older',
      'output',
      JSON.stringify([
        {
          id: 'desktop-normal-older-text',
          messageID: 'desktop-normal-older',
          sessionID: 'desktop-transcript-bounds',
          type: 'text',
          text: 'desktop-normal-older-marker',
        },
      ]),
      null,
      null,
    );
    const oversizedIdentity = `desktop-identity-${'k'.repeat(PAGE_BUDGET_BYTES + 128 * 1024)}`;
    const persisted = messages.upsertStructured(
      sessionId,
      oversizedIdentity,
      'output',
      JSON.stringify([
        {
          id: oversizedIdentity,
          messageID: oversizedIdentity,
          sessionID: 'desktop-transcript-bounds',
          type: 'text',
          text: 'desktop-oversized-identity-marker',
        },
      ]),
      null,
      null,
    );

    const page = await getJson<TranscriptPage>(
      `/agent-sessions/${sessionId}/messages?limit=50`,
    );
    assertBoundedPage(page.body, page.bytes);
    expect(page.body.messages).toHaveLength(2);
    expect(page.body.messages[1]).toMatchObject({
      id: persisted.id,
      role: 'output',
    });
    expect(Date.parse(page.body.messages[1].createdAt)).not.toBeNaN();
    const flutterOrdered = [...page.body.messages].sort((left, right) => {
      const leftTime = Date.parse(left.createdAt) || 0;
      const rightTime = Date.parse(right.createdAt) || 0;
      return leftTime - rightTime || left.id - right.id;
    });
    expect(flutterOrdered.map((message) => message.id)).toEqual([older.id, persisted.id]);
  });

  it('W8-c4a: gives forced oversized-message sentinels visible text and truncation metadata', async () => {
    // Regression caught: forced sentinels exposed their omission notice only in parts, leaving MCP transcript readers with an empty apparently complete message.
    const sessionId = createSession('W8 forced sentinel projection');
    const oversizedIdentity = `desktop-forced-identity-${'k'.repeat(PAGE_BUDGET_BYTES + 128 * 1024)}`;
    const persisted = messages.upsertStructured(
      sessionId,
      oversizedIdentity,
      'output',
      JSON.stringify([{
        id: oversizedIdentity,
        messageID: oversizedIdentity,
        sessionID: 'desktop-transcript-bounds',
        type: 'text',
        text: 'desktop-forced-sentinel-marker',
      }]),
      null,
      null,
    );

    const page = await getJson<TranscriptPage>(
      `/agent-sessions/${sessionId}/messages?limit=50`,
    );

    assertBoundedPage(page.body, page.bytes);
    expect(page.body.messages).toHaveLength(1);
    expect(page.body.pageInfo).toEqual({ hasMore: false, nextCursor: null });
    expect(page.body.messages[0]).toMatchObject({
      id: persisted.id,
      rawText: 'Transcript content omitted to fit the response byte limit.',
      strippedText: 'Transcript content omitted to fit the response byte limit.',
      parts: [expect.objectContaining({
        text: 'Transcript content omitted to fit the response byte limit.',
        metadata: { contentTruncated: true },
      })],
    });
  });

  it('W8-c5: retains the fixed legacy transcript window without an undiscoverable byte suffix', async () => {
    // Regression caught: no-transcriptLimit clients received a byte-short newest suffix without continuation metadata.
    const sessionId = createSession('W8 legacy transcript compatibility');
    for (let index = 1; index <= 201; index += 1) {
      const body = `legacy-message-${index}:${'l'.repeat(10 * 1024)}`;
      messages.append(sessionId, 'output', body, body);
    }

    const legacy = await getJson<{ messages: TranscriptMessage[] }>(
      `/agent-sessions/${sessionId}`,
    );

    expect(legacy.bytes).toBeGreaterThan(PAGE_BUDGET_BYTES);
    expect(legacy.body.messages).toHaveLength(200);
    expect(legacy.body.messages.map((message) => message.id)).toEqual(
      Array.from({ length: 200 }, (_, index) => index + 2),
    );
    expect(legacy.body.messages[0]?.rawText.startsWith('legacy-message-2:')).toBe(true);
    expect(legacy.body.messages.at(-1)?.rawText.startsWith('legacy-message-201:')).toBe(true);
  });

  it('W8-c6: transcriptLimit=0 returns the session envelope with no transcript rows', async () => {
    // Regression caught: the native notification host looks sessions up with transcriptLimit=0; the
    // route rejected 0 as BAD_REQUEST, so every macOS ask/completion banner was silently withdrawn.
    const empty = createSession('W8 existence lookup empty');
    const populated = createSession('W8 existence lookup');
    messages.append(populated, 'output', 'x'.repeat(70_000), 'x'.repeat(70_000));

    const none = await getJson<TranscriptDetail & { session: { id: string; name: string } }>(`/agent-sessions/${empty}?transcriptLimit=0`);
    expect(none.body).toMatchObject({ session: { id: empty, name: 'W8 existence lookup empty' }, messages: [], transcriptPage: { nextCursor: null, hasMore: false } });
    const some = await getJson<TranscriptDetail & { session: { id: string } }>(`/agent-sessions/${populated}?transcriptLimit=0`);
    expect(some.body).toMatchObject({ session: { id: populated }, messages: [], transcriptPage: { nextCursor: null, hasMore: true } });
    expect(some.bytes).toBeLessThan(65_536);
    const negative = await fetch(`${baseUrl}/agent-sessions/${empty}?transcriptLimit=-1`, { headers });
    expect(negative.status).toBe(400);
  });

});
