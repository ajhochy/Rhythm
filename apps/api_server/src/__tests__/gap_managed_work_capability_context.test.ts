/** Real Coordinator status context over migrated SQLite; no engine or network. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';

import type { AuthContext } from '../middleware/auth_middleware';
import { asOpenCodeAgentId, asRhythmProfileId } from '../models/agent_session';
import { setDb } from '../database/db';
import { runMigrations } from '../database/migrations';
import { AgentConfigsRepository } from '../repositories/agent_configs_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { CoordinatorConversationsRepository } from '../repositories/coordinator_conversations_repository';
import { ProjectsRepository } from '../repositories/projects_repository';
import { UsersRepository } from '../repositories/users_repository';
import { computeCodingWorkflowCapability } from '../services/coding_workflow_capability';
import { CoordinatorConversationContextAssembler } from '../services/coordinator_conversation_context';
import { createCoordinatorConversationContextAdapters } from '../services/coordinator_conversation_runtime_adapters';
import { CoordinatorConversationService } from '../services/coordinator_conversation_service';

const NOW = new Date('2026-10-25T19:00:00.000Z');
const ROOT_PROFILE_ID = 'gap-coordinator-root';
const MANAGER_ID = 'workflow-orchestrator';
const REVIEWER_ID = 'verification-gate';

let db: Database.Database;
let previousDb: Database.Database | null;

function countStatusSideEffects() {
  return {
    sessions: (db.prepare('SELECT count(*) AS count FROM agent_sessions').get() as { count: number }).count,
    delegations: (db.prepare('SELECT count(*) AS count FROM agent_async_delegations').get() as { count: number }).count,
  };
}

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  previousDb = setDb(db);
});

afterEach(() => {
  setDb(previousDb);
  db.close();
});

describe('managed-work capability context gap', () => {
  it('recomputes the generated status lane from the current owned project and roster without dispatching work', async () => {
    // Bug caught: a status read could retain stale availability after roster/auth changes or accidentally launch a coding child.
    const configs = new AgentConfigsRepository();
    const projects = new ProjectsRepository();
    const sessions = new AgentSessionsRepository();
    const repository = new CoordinatorConversationsRepository();
    const owner = new UsersRepository().create({
      name: 'Gap managed-work owner',
      email: 'gap-managed-work-owner@example.invalid',
    });
    const actor = { sessionToken: 'gap-managed-work-status', user: { id: owner.id } } as AuthContext;

    configs.insert({
      id: ROOT_PROFILE_ID,
      label: 'Gap Coordinator Root',
      icon: 'fixture',
      enabled: true,
      isAgent: true,
      modelProvider: 'fixture-provider',
      modelId: 'fixture-model',
    });
    configs.insert({
      id: MANAGER_ID,
      label: 'Workflow Orchestrator',
      icon: 'fixture',
      enabled: true,
      isAgent: true,
      allowedDelegatesJson: JSON.stringify([REVIEWER_ID]),
    });
    configs.insert({
      id: REVIEWER_ID,
      label: 'Verification Gate',
      icon: 'fixture',
      enabled: true,
      isAgent: true,
    });

    const project = projects.createCoordinatorOwned({
      ownerUserId: owner.id,
      setupKey: 'gap-managed-work-capability-context',
      cwd: '/private/tmp/rhythm-gap-managed-work-capability-context',
      profileId: ROOT_PROFILE_ID,
      name: 'Gap managed-work capability project',
      workspaceGeneration: 1,
    }).project;
    const root = sessions.insert({
      profileId: asRhythmProfileId(ROOT_PROFILE_ID),
      opencodeAgentId: asOpenCodeAgentId(ROOT_PROFILE_ID),
      agentKind: 'codex',
      taskId: null,
      cwd: project.cwd,
      name: 'Gap Coordinator status root',
      projectId: project.id,
      ownerUserId: owner.id,
      permissionMode: 'plan',
      modelMode: 'auto',
    });
    const request = { sessionId: root.id, projectId: project.id };
    const context = new CoordinatorConversationContextAssembler({
      ...createCoordinatorConversationContextAdapters({}),
      codingWorkflowCapability: {
        read: (scope) => computeCodingWorkflowCapability({
          configs,
          // This is the same C2-owned-project branch of server.ts ownerProjectAccess.
          projectAuthorized: projects.isCoordinatorOwnedBy(scope.ownerUserId, scope.projectId),
        }),
      },
    });
    const service = new CoordinatorConversationService({
      repository,
      context,
      sessions,
      configs,
      projects,
      projectAccess: {
        canAccess: ({ actor: currentActor, projectId }) =>
          projects.isCoordinatorOwnedBy(currentActor.user.id, projectId),
      },
      enabled: () => true,
      now: () => NOW,
    });

    const opened = service.open(actor, request);
    expect(opened.kind).toBe('created');
    if (opened.kind !== 'created') throw new Error(`expected disposable coordinator context, received ${opened.kind}`);
    const beforeStatusReads = countStatusSideEffects();
    const status = async () => {
      const result = await service.status(actor, request);
      if (result.kind !== 'status') throw new Error(`expected Coordinator status, received ${result.kind}`);
      return result;
    };

    expect((await status()).context.codingWorkflow).toEqual({
      lane: 'coding_workflow', available: true, reason: null, crossProject: 'unsupported',
    });

    expect(configs.update(REVIEWER_ID, { enabled: false })).not.toBeNull();
    expect((await status()).context.codingWorkflow).toEqual({
      lane: 'coding_workflow',
      available: false,
      reason: "agent disabled: 'verification-gate'",
      crossProject: 'unsupported',
    });

    expect(configs.update(REVIEWER_ID, { enabled: true })).not.toBeNull();
    expect(configs.update(MANAGER_ID, { allowedDelegatesJson: '[]' })).not.toBeNull();
    expect((await status()).context.codingWorkflow).toEqual({
      lane: 'coding_workflow',
      available: false,
      reason: "manager 'workflow-orchestrator' may not delegate to 'verification-gate'",
      crossProject: 'unsupported',
    });
    expect(countStatusSideEffects()).toEqual(beforeStatusReads);

    projects.updateFields(project.id, { archivedAt: NOW.toISOString() });
    const revokedContext = await context.assemble({ conversation: opened.conversation, now: NOW });
    expect(revokedContext.codingWorkflow).toEqual({
      lane: 'coding_workflow',
      available: false,
      reason: 'current project is not authorized for this owner',
      crossProject: 'unsupported',
    });
    expect(await service.status(actor, request)).toEqual({ kind: 'not_found' });
    expect(countStatusSideEffects()).toEqual(beforeStatusReads);
  });
});
