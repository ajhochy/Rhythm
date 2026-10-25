import { env } from '../config/env';
import { RecipeWorkflowRepository } from '../repositories/recipe_workflow_repository';
import { logger } from '../utils/logger';
import {
  createAgentRunnerDispatcher,
  RecipeWorkflowRunner,
  type StageDispatcher,
} from './recipe_workflow_runner';

// New runs are enqueued immediately; the interval only resumes durable work, so it need not be hot.
const HEARTBEAT_MS = 5_000;

export interface RecipeWorkflowHeartbeat {
  boot: Promise<void>;
  enqueue: (runId: string) => void;
  stop: () => void;
}

export interface RecipeWorkflowHeartbeatDeps {
  runner?: Pick<RecipeWorkflowRunner, 'reconcileAfterRestart' | 'tick'>;
  repository?: Pick<RecipeWorkflowRepository, 'listNonTerminalRunIds'>;
  dispatcher?: StageDispatcher;
  intervalMs?: number;
}

let activeHeartbeat: RecipeWorkflowHeartbeat | null = null;

/** Queue a newly persisted run for the server-owned heartbeat without delaying its HTTP response. */
export function enqueueRecipeWorkflowRun(runId: string): void {
  activeHeartbeat?.enqueue(runId);
}

/**
 * Drives durable recipe-workflow runs from the local agent server. The runner's
 * atomic stage claim remains the final duplicate-dispatch guard; this service
 * additionally keeps one in-flight tick per run so an interval cannot pile up.
 */
export function startRecipeWorkflowHeartbeat(
  deps: RecipeWorkflowHeartbeatDeps = {},
): RecipeWorkflowHeartbeat | null {
  if (process.env.RHYTHM_LOCAL_SMOKE === '1') {
    logger.info('[RecipeWorkflowHeartbeat] RHYTHM_LOCAL_SMOKE=1 — heartbeat disabled');
    return null;
  }
  if (env.dbClient === 'postgres') {
    logger.info('[RecipeWorkflowHeartbeat] Postgres-backed process does not own workflow execution');
    return null;
  }
  if (activeHeartbeat) return activeHeartbeat;

  const runner = deps.runner ?? new RecipeWorkflowRunner();
  const repository = deps.repository ?? new RecipeWorkflowRepository();
  const dispatcher = deps.dispatcher ?? createAgentRunnerDispatcher();
  const intervalMs = Math.max(1, deps.intervalMs ?? HEARTBEAT_MS);
  const queuedRunIds = new Set<string>();
  const tickingRunIds = new Set<string>();
  let engineReadiness: Promise<boolean> | null = null;
  let stopped = false;
  let sweepQueued = false;

  // server.ts begins this heartbeat before its non-blocking engine initialize()
  // chain. Match the scheduler's bounded readiness gate so that first agent
  // stages remain pending instead of being permanently failed by a cold engine.
  const waitForEngineReady = async (): Promise<boolean> => {
    if (!env.agentLocal) return true;
    if (!engineReadiness) {
      engineReadiness = import('./agentSchedulerService')
        .then(({ waitForScheduledEngineReady }) => waitForScheduledEngineReady())
        .catch((error) => {
          logger.warn(`[RecipeWorkflowHeartbeat] engine readiness check failed: ${String(error)}`);
          return false;
        })
        .finally(() => {
          engineReadiness = null;
        });
    }
    return engineReadiness;
  };

  const guardedDispatcher: StageDispatcher = async (ctx) => {
    if (ctx.stage.kind === 'agent' && (!(await waitForEngineReady()) || stopped)) {
      logger.warn('[RecipeWorkflowHeartbeat] agent stage deferred while the engine is not ready');
      // `capacity` makes the runner atomically unclaim the stage, retaining it
      // for the next bounded heartbeat without recording a failed attempt.
      return { status: 'failed', errorCode: 'capacity' };
    }
    return dispatcher(ctx);
  };

  const sweep = async (): Promise<void> => {
    if (stopped) return;
    let runIds: string[];
    try {
      runIds = [...new Set([...queuedRunIds, ...repository.listNonTerminalRunIds()])];
      queuedRunIds.clear();
    } catch (error) {
      logger.warn(`[RecipeWorkflowHeartbeat] unable to list durable runs: ${String(error)}`);
      return;
    }

    await Promise.all(runIds.map(async (runId) => {
      if (tickingRunIds.has(runId)) return;
      tickingRunIds.add(runId);
      try {
        await runner.tick(runId, guardedDispatcher);
      } catch (error) {
        logger.warn(`[RecipeWorkflowHeartbeat] tick failed for ${runId}: ${String(error)}`);
      } finally {
        tickingRunIds.delete(runId);
      }
    }));
  };

  const scheduleSweep = () => {
    if (stopped || sweepQueued) return;
    sweepQueued = true;
    queueMicrotask(() => {
      sweepQueued = false;
      void sweep();
    });
  };

  const interval = setInterval(scheduleSweep, intervalMs);
  const heartbeat: RecipeWorkflowHeartbeat = {
    boot: Promise.resolve().then(async () => {
      if (stopped) return;
      try {
        runner.reconcileAfterRestart();
      } catch (error) {
        logger.warn(`[RecipeWorkflowHeartbeat] restart reconciliation failed: ${String(error)}`);
      }
      await sweep();
    }),
    enqueue: (runId) => {
      if (stopped) return;
      queuedRunIds.add(runId);
      scheduleSweep();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      queuedRunIds.clear();
      if (activeHeartbeat === heartbeat) activeHeartbeat = null;
    },
  };
  activeHeartbeat = heartbeat;
  return heartbeat;
}
