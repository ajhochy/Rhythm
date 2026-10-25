import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentScheduledTasksRepository } from '../repositories/agent_scheduled_tasks_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { startTestServer } from './helpers/real_server';

type Endpoint = {
  id: string;
  name: string;
  secret: string;
  url: string;
  targetScheduledTaskId: string;
  triggerCount: number;
  lastTriggeredAt: string | null;
};

describe('coverage gap — webhook management and inbound trigger delivery', () => {
  let db: Database.Database;
  let baseUrl: string;
  let close: () => Promise<void>;
  let authHeader: Record<string, string>;
  let targetTaskId: string;

  beforeEach(async () => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    setDb(db);
    runMigrations(db);

    const owner = new UsersRepository().create({
      name: 'Gap webhook owner',
      email: 'gap-webhook-owner@example.test',
    });
    const session = await new SessionsRepository().createAsync(owner.id);
    authHeader = { Authorization: `Bearer ${session.token}` };
    const target = await new AgentScheduledTasksRepository().createAsync({
      name: 'Gap webhook target',
      scheduleType: 'manual',
      prompt: 'Review the bounded webhook event.',
      agentConfigId: 'gap-webhook-profile',
      createdByUserId: owner.id,
    });
    targetTaskId = target.id;
    ({ baseUrl, close } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await close();
    db.close();
  });

  async function createEndpoint(name = 'Gap webhook endpoint'): Promise<Endpoint> {
    const response = await fetch(`${baseUrl}/agent-webhooks`, {
      method: 'POST',
      headers: { ...authHeader, 'content-type': 'application/json' },
      body: JSON.stringify({
        name,
        eventTypes: ['plan.updated'],
        targetScheduledTaskId: targetTaskId,
        targetPrompt: 'Summarize the owned plan update.',
      }),
    });
    expect(response.status).toBe(201);
    const endpoint = await response.json() as Endpoint;
    expect(endpoint).toMatchObject({
      name,
      targetScheduledTaskId: targetTaskId,
      triggerCount: 0,
      lastTriggeredAt: null,
      url: `${baseUrl}/agent-webhooks/${endpoint.id}/receive`,
    });
    expect(endpoint.secret).not.toBe('[redacted]');
    return endpoint;
  }

  async function receive(
    endpoint: Endpoint,
    body: string,
    extraHeaders: Record<string, string> = {},
  ) {
    const signature = crypto.createHmac('sha256', endpoint.secret).update(body).digest('hex');
    return fetch(`${baseUrl}/agent-webhooks/${endpoint.id}/receive`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-sha256': `sha256=${signature}`,
        ...extraHeaders,
      },
      body,
    });
  }

  it('inspects a managed endpoint after an authenticated event reaches its intended durable trigger', async () => {
    // Bug this catches: a saved endpoint can appear usable while its signed event loses the selected target before handoff.
    const endpoint = await createEndpoint();

    const listedResponse = await fetch(`${baseUrl}/agent-webhooks`, { headers: authHeader });
    expect(listedResponse.status).toBe(200);
    const listed = await listedResponse.json() as Endpoint[];
    expect(listed).toEqual([
      expect.objectContaining({
        id: endpoint.id,
        name: endpoint.name,
        secret: '[redacted]',
        url: endpoint.url,
        targetScheduledTaskId: targetTaskId,
        triggerCount: 0,
        lastTriggeredAt: null,
      }),
    ]);

    const body = JSON.stringify({
      event: 'plan.updated',
      summary: 'Owned Sunday plan changed',
      notePath: 'Plans/Sunday.md',
    });
    const received = await receive(endpoint, body);
    expect(received.status).toBe(200);
    expect(await received.json()).toEqual({ status: 'queued' });

    const inspectedResponse = await fetch(`${baseUrl}/agent-webhooks/${endpoint.id}`, {
      headers: authHeader,
    });
    expect(inspectedResponse.status).toBe(200);
    expect(await inspectedResponse.json()).toEqual(expect.objectContaining({
      id: endpoint.id,
      secret: '[redacted]',
      triggerCount: 1,
      lastTriggeredAt: expect.any(String),
    }));

    const triggersResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeader });
    expect(triggersResponse.status).toBe(200);
    const triggers = await triggersResponse.json() as Array<Record<string, unknown>>;
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({
      scheduledTaskId: targetTaskId,
      webhookEndpointId: endpoint.id,
      webhookEndpointName: endpoint.name,
      taskTitle: 'Gap webhook target',
      profileId: 'gap-webhook-profile',
    });
    expect(triggers[0]?.prompt).toContain('Summarize the owned plan update.');
    expect(triggers[0]?.prompt).toContain('Owned Sunday plan changed');
  });

  it('deduplicates a retried signed delivery before it can create a second agent trigger', async () => {
    // Bug this catches: a provider retry of one signed delivery queues duplicate agent work.
    const endpoint = await createEndpoint('Retry-safe webhook endpoint');
    const body = JSON.stringify({
      event: 'plan.updated',
      summary: 'Same provider delivery retried',
      notePath: 'Plans/Retry.md',
    });

    for (const response of [await receive(endpoint, body), await receive(endpoint, body)]) {
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'queued' });
    }

    const triggerResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeader });
    expect(triggerResponse.status).toBe(200);
    const triggers = await triggerResponse.json() as Array<Record<string, unknown>>;
    expect(
      triggers,
      'A repeated signed inbound delivery must leave one durable trigger so it cannot start duplicate agent work.',
    ).toHaveLength(1);

    const inspectedResponse = await fetch(`${baseUrl}/agent-webhooks/${endpoint.id}`, {
      headers: authHeader,
    });
    expect(inspectedResponse.status).toBe(200);
    expect(await inspectedResponse.json()).toMatchObject({ triggerCount: 1 });
  });

  it('keeps a sender-identified retry consumed instead of requeuing it as new work', async () => {
    // Bug this catches: expiring a provider's delivery ID requeues it after the original trigger is consumed.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-25T16:00:00.000Z'));
      const endpoint = await createEndpoint('Durable delivery receipt endpoint');
      const deliveryHeaders = { 'x-github-delivery': 'gap-webhook-delivery-001' };
      const originalBody = JSON.stringify({
        event: 'plan.updated',
        summary: 'The original provider delivery',
        notePath: 'Plans/Original.md',
      });
      const retryBody = JSON.stringify({
        event: 'plan.updated',
        summary: 'A retry must reuse the original delivery identity',
        notePath: 'Plans/Retry.md',
      });

      const first = await receive(endpoint, originalBody, deliveryHeaders);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ status: 'queued' });

      const immediateRetry = await receive(endpoint, retryBody, deliveryHeaders);
      expect(immediateRetry.status).toBe(200);
      expect(await immediateRetry.json()).toEqual({ status: 'queued' });

      const initialTriggersResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeader });
      expect(initialTriggersResponse.status).toBe(200);
      const initialTriggers = await initialTriggersResponse.json() as Array<{ id: number; prompt: string }>;
      expect(initialTriggers).toHaveLength(1);
      const [initialTrigger] = initialTriggers;
      expect(initialTrigger).toBeDefined();
      expect(initialTrigger!.prompt).toContain('The original provider delivery');
      expect(initialTrigger!.prompt).not.toContain('A retry must reuse the original delivery identity');
      const consumed = await fetch(`${baseUrl}/claude-triggers/${initialTrigger!.id}`, {
        method: 'DELETE',
        headers: authHeader,
      });
      expect(consumed.status).toBe(204);

      vi.setSystemTime(new Date('2026-10-25T16:05:00.001Z'));
      const retry = await receive(endpoint, retryBody, deliveryHeaders);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ status: 'queued' });

      const retriedTriggersResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeader });
      expect(retriedTriggersResponse.status).toBe(200);
      expect(await retriedTriggersResponse.json()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates a headerless retry across a replay-window boundary', async () => {
    // Bug this catches: a retry seconds apart can cross a fixed time bucket and queue duplicate work.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const endpoint = await createEndpoint('Rolling replay-window endpoint');
      const body = JSON.stringify({
        event: 'plan.updated',
        summary: 'A headerless signed delivery at the replay boundary',
        notePath: 'Plans/Boundary.md',
      });

      vi.setSystemTime(new Date('2026-10-25T16:49:59.999Z'));
      const first = await receive(endpoint, body);
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ status: 'queued' });

      vi.setSystemTime(new Date('2026-10-25T16:50:00.001Z'));
      const retry = await receive(endpoint, body);
      expect(retry.status).toBe(200);
      expect(await retry.json()).toEqual({ status: 'queued' });

      const triggerResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeader });
      expect(triggerResponse.status).toBe(200);
      expect(await triggerResponse.json()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

});
