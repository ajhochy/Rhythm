import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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

  async function receive(endpoint: Endpoint, body: string) {
    const signature = crypto.createHmac('sha256', endpoint.secret).update(body).digest('hex');
    return fetch(`${baseUrl}/agent-webhooks/${endpoint.id}/receive`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature-sha256': `sha256=${signature}`,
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
  });
});
