import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setDb } from '../../database/db';
import { runMigrations } from '../../database/migrations';
import { AgentCookbookRepository } from '../../repositories/agent_cookbook_repository';
import { AgentConfigsRepository } from '../../repositories/agent_configs_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { AgentScheduledTasksRepository } from '../../repositories/agent_scheduled_tasks_repository';
import { AgentWebhookEndpointsRepository } from '../../repositories/agent_webhook_endpoints_repository';
import { AgentWebhookController } from '../../controllers/agentWebhookController';
import { proveAbsentRoutedTargetAsync, runRecipeScheduleEffectsAsync } from '../org_evaluation_recipe_schedule_effects';
import { readEvaluationEffectiveManifest } from '../org_evaluation_worker';

let root: string;
let db: Database.Database;
let previous: Database.Database | null;
let priorWorker: string | undefined;
let priorDbPath: string | undefined;
let priorClient: string | undefined;
const workflowDefinitionJson = JSON.stringify({
  schemaVersion: 1,
  entryStageId: 'route',
  budgets: { maxCostUsd: 1, maxTokens: 1_000, maxWallTimeMs: 60_000, maxStageExecutions: 1 },
  stages: [{ id: 'route', kind: 'agent', profileId: 'owned-profile', inputs: {},
    output: { fields: { result: 'string' } }, terminal: true }],
});
beforeEach(() => {
  root = mkdtempSync('/private/tmp/rhythm-eval-effects-');
  const path = join(root, 'rhythm.db');
  db = new Database(path);
  runMigrations(db);
  previous = setDb(db);
  priorWorker = process.env.RHYTHM_EVALUATION_WORKER;
  priorDbPath = process.env.DB_PATH;
  priorClient = process.env.DB_CLIENT;
  process.env.RHYTHM_EVALUATION_WORKER = '1';
  process.env.DB_PATH = path;
  process.env.DB_CLIENT = 'sqlite';
});
afterEach(() => {
  setDb(previous);
  db.close();
  rmSync(root, { recursive: true, force: true });
  if (priorWorker === undefined) delete process.env.RHYTHM_EVALUATION_WORKER;
  else process.env.RHYTHM_EVALUATION_WORKER = priorWorker;
  if (priorDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = priorDbPath;
  if (priorClient === undefined) delete process.env.DB_CLIENT;
  else process.env.DB_CLIENT = priorClient;
});

describe('private recipe, schedule and webhook effect adapter (source contract; engine callback injected)', () => {
  it('selects a persisted legacy recipe and gives its production-compiled prompt to the engine callback', async () => {
    const recipe = await new AgentCookbookRepository().createAsync({
      title: 'Owned recipe', description: 'Prepare report', stepsJson: '["Open source","Summarize"]',
      boundConfigId: 'owned-profile',
    });
    const received: string[] = [];
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-recipe',
      targetRef: `recipe:${recipe.id}`, changeJson: null, db, workspacePath: root,
      runEngineTask: async (request) => {
        received.push(request.profileId ?? '', request.prompt);
        return { sessionId: 'private-engine-session', output: 'Report complete', toolEvents: [] };
      },
    });
    expect(received).toEqual(['owned-profile', 'Goal: Prepare report\n\n1. Open source\n2. Summarize']);
    expect(effects.events.map((item) => item.kind)).toEqual(['recipe-persisted', 'recipe-selected']);
    expect(effects.events[1].subject).toBe('private-engine-session');
    expect(effects).toMatchObject({ routedOutput: 'Report complete', routedSessionId: 'private-engine-session' });
  });

  it('runs an unbound legacy recipe with the production default engine agent', async () => {
    const recipe = await new AgentCookbookRepository().createAsync({
      title: 'Default-agent recipe', stepsJson: '["Summarize"]',
    });
    let selectedProfile: string | undefined = 'unexpected';
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-recipe',
      targetRef: `recipe:${recipe.id}`, changeJson: null, db, workspacePath: root,
      runEngineTask: async (request) => {
        selectedProfile = request.profileId;
        return { sessionId: 'private-default-session', output: 'Summary', toolEvents: [] };
      },
    });
    expect(selectedProfile).toBeUndefined();
    expect(effects.events.map((item) => item.kind)).toEqual(['recipe-persisted', 'recipe-selected']);
  });

  // Bug this catches: v1 recipes used to throw before the evaluator could record why they were not executable.
  it('returns explicit inconclusive evidence for a workflow-format recipe without a worker dispatcher', async () => {
    const recipe = await new AgentCookbookRepository().createAsync({ title: 'Workflow recipe',
      stepsJson: '[]', boundConfigId: 'owned-profile', definitionJson: workflowDefinitionJson });
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-recipe',
      targetRef: `recipe:${recipe.id}`, changeJson: null, db, workspacePath: root,
      runEngineTask: async () => {
        throw new Error('workflow recipe must not use the legacy child callback');
      },
    });
    expect(effects).toMatchObject({ routedOutput: '', routedSessionId: '',
      inconclusiveReason: 'workflow_dispatch_unwired' });
    expect(effects.events.map((item) => item.kind)).toEqual([
      'recipe-persisted', 'workflow-recipe-inconclusive',
    ]);
  });

  // Bug this catches: a v1 recipe could fall through to the legacy compiler and fabricate child evidence.
  it('does not route a workflow-format recipe through the legacy child callback', async () => {
    const recipe = await new AgentCookbookRepository().createAsync({ title: 'No legacy fallback',
      stepsJson: '["This must not run"]', definitionJson: workflowDefinitionJson });
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-recipe',
      targetRef: `recipe:${recipe.id}`, changeJson: null, db, workspacePath: root,
      runEngineTask: async () => {
        throw new Error('legacy callback unexpectedly invoked');
      },
    });
    expect(effects.events.some((item) => item.kind === 'recipe-selected')).toBe(false);
    expect(effects.routedSessionId).toBe('');
  });

  // Bug this catches: a rejected HMAC could create a pending routed child before signature validation.
  it('leaves no child trigger behind when the production webhook receiver rejects an invalid HMAC', async () => {
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Webhook target',
      scheduleType: 'weekly', prompt: 'Handle signed event' });
    const endpoint = await new AgentWebhookEndpointsRepository().createAsync({ name: 'Signed endpoint',
      eventTypesJson: '["evaluation.probe"]', targetScheduledTaskId: task.id });
    const app = express();
    const controller = new AgentWebhookController();
    app.use(express.text({ type: 'application/json', limit: '64kb' }));
    app.post('/agent-webhooks/:id/receive', (request, response, next) => {
      void controller.receive(request, response, next);
    });
    const server = createServer(app);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Webhook test receiver did not bind');
      const response = await fetch(`http://127.0.0.1:${address.port}/agent-webhooks/${endpoint.id}/receive`, {
        method: 'POST', headers: { 'content-type': 'application/json',
          'x-signature-sha256': `sha256=${'0'.repeat(64)}` },
        body: '{"event":"evaluation.probe"}',
      });
      expect(response.status).toBe(401);
      expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers').get()).toEqual({ n: 0 });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses the production webhook receiver: invalid HMAC is 401 with no trigger; valid HMAC dispatches queued prompt', async () => {
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Owned task',
      scheduleType: 'weekly', prompt: 'Handle the event', agentConfigId: 'owned-profile' });
    await new AgentWebhookEndpointsRepository().createAsync({ name: 'Owned endpoint',
      eventTypesJson: '["evaluation.probe"]', targetScheduledTaskId: task.id });
    const received: string[] = [];
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'webhook-wiring',
      targetRef: 'webhook:Owned endpoint', changeJson: JSON.stringify({ targetScheduledTaskId: task.id }),
      db, workspacePath: root, runEngineTask: async (request) => {
        received.push(request.profileId ?? '', request.prompt, request.scheduledTaskId ?? '');
        return { sessionId: 'private-engine-session', output: 'Event handled', toolEvents: [] };
      },
    });
    expect(effects.events.map((item) => item.kind)).toEqual([
      'webhook-persisted', 'invalid-webhook-signature-denied', 'loopback-webhook-received',
    ]);
    expect(received[0]).toBe('owned-profile');
    expect(received[1]).toContain('Handle the event');
    expect(received[2]).toBe(task.id);
    expect(effects.routedOutput).toBe('Event handled');
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers').get()).toEqual({ n: 1 });
  });

  // Bug this catches: webhook delivery bookkeeping made a routed evaluation look like its effective configuration changed.
  it('keeps the effective manifest stable across a real webhook delivery while retaining semantic endpoint fields', async () => {
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Manifest task',
      scheduleType: 'weekly', prompt: 'Handle the manifest event', agentConfigId: 'owned-profile' });
    const endpoint = await new AgentWebhookEndpointsRepository().createAsync({ name: 'Manifest endpoint',
      eventTypesJson: '["evaluation.probe"]', targetScheduledTaskId: task.id });
    const target = { kind: 'webhook-wiring' as const, targetRef: `webhook:${endpoint.name}` };
    const model = { providerID: 'anthropic', modelID: 'claude-sonnet-4-5' };
    const before = readEvaluationEffectiveManifest(db, root, model, target);

    const effects = await runRecipeScheduleEffectsAsync({ kind: 'webhook-wiring', targetRef: target.targetRef,
      changeJson: JSON.stringify({ targetScheduledTaskId: task.id }), db, workspacePath: root,
      runEngineTask: async () => ({ sessionId: 'private-manifest-session', output: 'Event handled', toolEvents: [] }),
    });

    expect(effects.events.map((item) => item.kind)).toEqual([
      'webhook-persisted', 'invalid-webhook-signature-denied', 'loopback-webhook-received',
    ]);
    expect(db.prepare('SELECT trigger_count FROM agent_webhook_endpoints WHERE id = ?').get(endpoint.id))
      .toEqual({ trigger_count: 1 });
    const afterDelivery = readEvaluationEffectiveManifest(db, root, model, target);
    expect(afterDelivery.manifestHash).toBe(before.manifestHash);

    db.prepare('UPDATE agent_webhook_endpoints SET event_types_json = ? WHERE id = ?')
      .run('["different-event"]', endpoint.id);
    expect(readEvaluationEffectiveManifest(db, root, model, target).manifestHash)
      .not.toBe(afterDelivery.manifestHash);
  });

  it('fires the copied due task through production scheduler selection, then dispatches its trigger', async () => {
    new AgentConfigsRepository().insert({ id: 'owned-profile', label: 'Owned profile', icon: 'fixture',
      modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5', allowedMcpsJson: '[]', allowedSkillsJson: '[]' });
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Owned task',
      scheduleType: 'once', runAt: new Date(Date.now() + 60_000).toISOString(),
      prompt: 'Produce schedule receipt', agentConfigId: 'owned-profile' });
    const received: string[] = [];
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-task',
      targetRef: `scheduled_task:${task.id}`, changeJson: null, db, workspacePath: root,
      runEngineTask: async (request) => {
        received.push(request.profileId ?? '', request.prompt, request.scheduledTaskId ?? '');
        return { sessionId: 'private-scheduled-session', output: 'Schedule receipt', toolEvents: [] };
      },
    });
    expect(received).toEqual(['owned-profile', 'Produce schedule receipt', task.id]);
    expect(effects.events.map((item) => item.kind)).toEqual([
      'schedule-persisted', 'scheduled-task-fired', 'agent-output',
    ]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers WHERE scheduled_task_id = ?')
      .get(task.id)).toEqual({ n: 1 });
    expect(effects.routedSessionId).toBe('private-scheduled-session');
  });

  // Bug this catches: forced-due execution used to qualify a changed cron without proving its next wall-clock fire changed.
  it('records production scheduler timing evidence separately from forced-due task routing', async () => {
    new AgentConfigsRepository().insert({ id: 'owned-profile', label: 'Owned profile', icon: 'fixture',
      modelProvider: 'anthropic', modelId: 'claude-sonnet-4-5', allowedMcpsJson: '[]', allowedSkillsJson: '[]' });
    const candidateCron = '30 7 * * 1-5';
    const timingAppliedAt = new Date('2026-03-06T16:00:00.000Z');
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Timed task',
      scheduleType: 'cron', cronExpression: candidateCron, timezone: 'America/Los_Angeles',
      nextRunAt: '2026-03-09T14:30:00.000Z', prompt: 'Produce timing receipt', agentConfigId: 'owned-profile' });
    const changeJson = JSON.stringify({ taskPatch: { scheduledTaskId: task.id,
      field: 'cronExpression', value: candidateCron } });
    const proposal = await new AgentOrgProposalsRepository().createAsync({ id: 'timing-candidate',
      kind: 'refine-task', risk: 'high', title: 'Change cron', targetRef: `scheduled_task:${task.id}`,
      changeJson, beforeSnapshotJson: JSON.stringify({ scheduledTaskId: task.id,
        field: 'cronExpression', priorValue: '30 6 * * 1-5', timingAppliedAt: timingAppliedAt.toISOString() }) });
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-task',
      targetRef: `scheduled_task:${task.id}`, changeJson, candidateId: proposal.id,
      timingAfter: timingAppliedAt, db, workspacePath: root,
      runEngineTask: async () => ({ sessionId: 'private-timing-session', output: 'Timing receipt', toolEvents: [] }),
    });
    expect(effects.events.map((item) => item.kind)).toEqual([
      'schedule-persisted', 'schedule-timing-verified', 'scheduled-task-fired', 'agent-output',
    ]);
    expect(effects.inconclusiveReason).toBeUndefined();
  });

  // Bug this catches: changing an ignored schedule field could be mistaken for proof that a cron's timing changed.
  it('marks an unchanged next fire as timing-unverified even though the copied task can be forced due', async () => {
    const candidateTime = '08:00';
    const timingAppliedAt = new Date('2026-03-06T16:00:00.000Z');
    const task = await new AgentScheduledTasksRepository().createAsync({ name: 'Ignored time task',
      scheduleType: 'cron', cronExpression: '30 6 * * 1-5', scheduledTime: candidateTime,
      timezone: 'America/Los_Angeles', nextRunAt: '2026-03-09T13:30:00.000Z', prompt: 'Do not qualify timing' });
    const changeJson = JSON.stringify({ taskPatch: { scheduledTaskId: task.id,
      field: 'scheduledTime', value: candidateTime } });
    const proposal = await new AgentOrgProposalsRepository().createAsync({ id: 'unchanged-timing-candidate',
      kind: 'refine-task', risk: 'high', title: 'Change ignored time', targetRef: `scheduled_task:${task.id}`,
      changeJson, beforeSnapshotJson: JSON.stringify({ scheduledTaskId: task.id,
        field: 'scheduledTime', priorValue: '06:00', timingAppliedAt: timingAppliedAt.toISOString() }) });
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'refine-task',
      targetRef: `scheduled_task:${task.id}`, changeJson, candidateId: proposal.id,
      timingAfter: timingAppliedAt, db, workspacePath: root,
      runEngineTask: async () => ({ sessionId: 'private-unchanged-timing-session', output: 'Forced child ran', toolEvents: [] }),
    });
    expect(effects.events.map((item) => item.kind)).toContain('schedule-timing-unverified');
    expect(effects.events.map((item) => item.kind)).toContain('scheduled-task-fired');
    expect(effects.inconclusiveReason).toBe('schedule_timing_unchanged');
  });

  it('delivers a recipe-target webhook through the production receiver and selects that exact recipe', async () => {
    const recipe = await new AgentCookbookRepository().createAsync({ title: 'Recipe target',
      stepsJson: '["Do work"]', boundConfigId: 'owned-profile' });
    await new AgentWebhookEndpointsRepository().createAsync({ name: 'Recipe endpoint', targetRecipeId: recipe.id });
    let selectedPrompt = '';
    const effects = await runRecipeScheduleEffectsAsync({ kind: 'webhook-wiring',
      targetRef: 'webhook:Recipe endpoint', changeJson: JSON.stringify({ targetRecipeId: recipe.id }),
      db, workspacePath: root, runEngineTask: async (request) => {
        expect(request.profileId).toBe('owned-profile');
        selectedPrompt = request.prompt;
        return { sessionId: 'private-recipe-webhook-session', output: 'Recipe completed', toolEvents: [] };
      },
    });
    expect(effects.events.map((item) => item.kind)).toEqual([
      'webhook-persisted', 'invalid-webhook-signature-denied', 'loopback-webhook-received',
    ]);
    expect(selectedPrompt).toContain('1. Do work');
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers WHERE recipe_id = ?')
      .get(recipe.id)).toEqual({ n: 1 });
    expect(effects.routedOutput).toBe('Recipe completed');
  });

  it('proves original creation targets are absent through production lookups and queues no work', async () => {
    const recipe = await proveAbsentRoutedTargetAsync({ kind: 'create-recipe', targetRef: 'recipe:Absent recipe',
      db, workspacePath: root });
    const webhook = await proveAbsentRoutedTargetAsync({ kind: 'webhook-wiring', targetRef: 'webhook:Absent endpoint',
      db, workspacePath: root });
    expect([recipe.kind, webhook.kind]).toEqual(['target-absent', 'target-absent']);
    expect(db.prepare('SELECT COUNT(*) AS n FROM pending_claude_triggers').get()).toEqual({ n: 0 });
  });

  it('refuses use outside a private worker before touching the copied database', async () => {
    delete process.env.RHYTHM_EVALUATION_WORKER;
    await expect(runRecipeScheduleEffectsAsync({ kind: 'refine-task', targetRef: 'scheduled_task:missing',
      changeJson: null, db, workspacePath: root, runEngineTask: async () => {
        throw new Error('must not dispatch');
      },
    })).rejects.toThrow(/private evaluation worker/);
  });
});
