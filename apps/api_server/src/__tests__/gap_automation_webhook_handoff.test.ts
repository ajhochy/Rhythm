import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AutomationSignalsRepository } from '../repositories/automation_signals_repository';
import { SessionsRepository } from '../repositories/sessions_repository';
import { UsersRepository } from '../repositories/users_repository';
import { AutomationEngineService } from '../services/automation_engine_service';
import { startTestServer } from './helpers/real_server';

type ScheduledTaskResponse = { id: string; name: string };
type WebhookEndpointResponse = { id: string; name: string; secret: string };
type PendingTriggerResponse = {
  id: number;
  taskTitle: string | null;
  scheduledTaskId: string | null;
  webhookEndpointId: string | null;
  webhookEndpointName: string | null;
  profileId: string | null;
  prompt: string | null;
};
type AutomationRuleResponse = { id: string; actionType: string };
type TaskResponse = {
  title: string;
  dueDate: string | null;
  scheduledDate: string | null;
  sourceType: string | null;
  sourceId: string | null;
};

function makeDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('coverage gap — automation rules and webhook handoff', () => {
  let db: Database.Database;
  let baseUrl: string;
  let closeServer: () => Promise<void>;
  let authHeaders: Record<string, string>;

  beforeEach(async () => {
    db = makeDb();
    setDb(db);
    const user = new UsersRepository().create({
      name: 'Automation coverage user',
      email: 'automation-coverage@example.test',
    });
    const session = await new SessionsRepository().createAsync(user.id);
    authHeaders = {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json',
    };
    const server = await startTestServer(createApp());
    baseUrl = server.baseUrl;
    closeServer = server.close;
  });

  afterEach(async () => {
    await closeServer();
    db.close();
  });

  it('carries a signed webhook target, selected profile, and payload through the real desktop poll API', async () => {
    const nonce = crypto.randomUUID();
    const taskName = `[smoke] automation handoff ${nonce}`;
    const scheduleResponse = await fetch(`${baseUrl}/agent-schedules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: taskName,
        scheduleType: 'daily',
        scheduledTime: '08:00',
        prompt: 'Summarize the accepted automation event.',
        agentConfigId: 'automation-coverage-profile',
        enabled: false,
      }),
    });
    expect(scheduleResponse.status).toBe(201);
    const task = await scheduleResponse.json() as ScheduledTaskResponse;

    const endpointName = `[smoke] automation endpoint ${nonce}`;
    const endpointResponse = await fetch(`${baseUrl}/agent-webhooks`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: endpointName,
        eventTypes: ['automation.rule.matched'],
        targetScheduledTaskId: task.id,
        targetPrompt: 'Review this automation event: {{payload}}',
      }),
    });
    expect(endpointResponse.status).toBe(201);
    const endpoint = await endpointResponse.json() as WebhookEndpointResponse;

    const eventMarker = `automation-payload-${nonce}`;
    const body = JSON.stringify({
      event: 'automation.rule.matched',
      summary: eventMarker,
      payload: { rule: 'follow-up', marker: eventMarker },
    });
    const signature = crypto.createHmac('sha256', endpoint.secret).update(body).digest('hex');
    const receiveResponse = await fetch(`${baseUrl}/agent-webhooks/${endpoint.id}/receive`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Signature-SHA256': `sha256=${signature}`,
      },
      body,
    });
    expect(receiveResponse.status).toBe(200);
    expect(await receiveResponse.json()).toEqual({ status: 'queued' });

    const pollResponse = await fetch(`${baseUrl}/claude-triggers`, { headers: authHeaders });
    expect(pollResponse.status).toBe(200);
    const triggers = await pollResponse.json() as PendingTriggerResponse[];
    expect(triggers).toHaveLength(1);
    const [trigger] = triggers;

    // Bug this catches: a valid HMAC could queue a trigger but lose its configured profile or external payload before desktop polling.
    expect(trigger).toMatchObject({
      taskTitle: taskName,
      scheduledTaskId: task.id,
      webhookEndpointId: endpoint.id,
      webhookEndpointName: endpointName,
      profileId: 'automation-coverage-profile',
    });
    expect(trigger.prompt).toContain('Review this automation event:');
    expect(trigger.prompt).toContain(eventMarker);

    const consumeResponse = await fetch(`${baseUrl}/claude-triggers/${trigger.id}`, {
      method: 'DELETE',
      headers: authHeaders,
    });
    expect(consumeResponse.status).toBe(204);
    expect(await (await fetch(`${baseUrl}/claude-triggers`, { headers: authHeaders })).json()).toEqual([]);
  });

  it('persists a catalog-selected auto-schedule action after a durable signal reaches the real engine', async () => {
    const actionsResponse = await fetch(`${baseUrl}/automation-catalog/actions`, { headers: authHeaders });
    expect(actionsResponse.status).toBe(200);
    const actions = await actionsResponse.json() as Array<{
      key: string;
      label: string;
      configSchema: { fields?: string[] };
    }>;

    // Bug this catches: a stale action literal can leave the user-visible Auto-schedule task choice unable to create a scheduled task.
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        key: 'auto_schedule',
        label: 'Auto-schedule task',
        configSchema: expect.objectContaining({
          fields: expect.arrayContaining(['titleTemplate', 'targetDay', 'dueDaysOffset']),
        }),
      }),
    ]));

    const marker = `automation-action-${crypto.randomUUID()}`;
    const createRuleResponse = await fetch(`${baseUrl}/automation-rules`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        name: `[smoke] auto schedule ${marker}`,
        source: 'rhythm',
        triggerKey: 'rhythm.plan_assembly',
        triggerConfig: {},
        actionType: 'auto_schedule',
        actionConfig: {
          titleTemplate: `Prepare ${marker}`,
          targetDay: 5,
          dueDaysOffset: 2,
        },
        enabled: true,
      }),
    });
    expect(createRuleResponse.status).toBe(201);
    const rule = await createRuleResponse.json() as AutomationRuleResponse;
    expect(rule.actionType).toBe('auto_schedule');

    const { changedSignals } = await new AutomationSignalsRepository().upsertManyDetailedAsync([{
      provider: 'rhythm',
      signalType: 'plan_assembly',
      externalId: marker,
      dedupeKey: `rhythm:plan-assembly:${marker}`,
      occurredAt: '2026-10-20T09:00:00.000Z',
      syncedAt: '2026-10-20T09:01:00.000Z',
      sourceLabel: 'Rhythm',
      payload: { title: marker, planDate: '2026-10-20' },
    }]);
    const result = await new AutomationEngineService().evaluateSignals('rhythm', changedSignals);
    expect(result).toMatchObject({ matchedRules: 1, executedActions: 1, matchesByRuleId: { [rule.id]: 1 } });

    const tasksResponse = await fetch(`${baseUrl}/tasks?status=all`, { headers: authHeaders });
    expect(tasksResponse.status).toBe(200);
    const tasks = await tasksResponse.json() as TaskResponse[];
    expect(tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: `Prepare ${marker}`,
        dueDate: '2026-10-22',
        scheduledDate: '2026-10-23',
        sourceType: 'automation_rule',
        sourceId: `${rule.id}:rhythm:plan-assembly:${marker}`,
      }),
    ]));

    const previewResponse = await fetch(`${baseUrl}/automation-rules/${rule.id}/preview`, { headers: authHeaders });
    expect(previewResponse.status).toBe(200);
    expect(await previewResponse.json()).toMatchObject({
      ruleId: rule.id,
      matchCountLastRun: 1,
      previewSample: { title: marker },
    });
  });
});
