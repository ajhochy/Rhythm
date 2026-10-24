import { randomUUID } from 'node:crypto';
import { getDb, getPostgresPool } from '../database/db';
import { env } from '../config/env';

export interface AgentScheduledTask {
  id: string;
  name: string;
  description: string | null;
  scheduleType: string;
  scheduledTime: string | null;
  scheduledDay: number | null;
  cronExpression: string | null;
  runAt: string | null;
  timezone: string;
  nextRunAt: string | null;
  prompt: string;
  agentKind: string;
  agentConfigId: string | null;
  /** Per-task model override (the model-override change). null = use the bound profile's model. */
  modelProvider: string | null;
  modelId: string | null;
  allowedMcpsJson: string | null;
  allowedSkillsJson: string | null;
  enabled: boolean;
  lastRunAt: string | null;
  lastRunStatus: string | null;
  lastError: string | null;
  createdByUserId: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAgentScheduledTaskInput {
  name: string;
  description?: string;
  scheduleType: string;
  scheduledTime?: string;
  scheduledDay?: number;
  cronExpression?: string;
  runAt?: string;
  timezone?: string;
  nextRunAt?: string;
  prompt: string;
  agentKind?: string;
  agentConfigId?: string | null;
  modelProvider?: string | null;
  modelId?: string | null;
  allowedMcpsJson?: string;
  allowedSkillsJson?: string;
  enabled?: boolean;
  createdByUserId?: number;
}

export type AgentScheduledTaskUpdatePatch = Omit<Partial<CreateAgentScheduledTaskInput>, 'nextRunAt'> & {
  enabled?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastRunStatus?: string | null;
  lastError?: string | null;
};

const SCHEDULED_TASK_UPDATE_COLUMNS: Record<keyof AgentScheduledTaskUpdatePatch, string> = {
  name: 'name',
  description: 'description',
  scheduleType: 'schedule_type',
  scheduledTime: 'scheduled_time',
  scheduledDay: 'scheduled_day',
  cronExpression: 'cron_expression',
  runAt: 'run_at',
  timezone: 'timezone',
  nextRunAt: 'next_run_at',
  prompt: 'prompt',
  agentKind: 'agent_kind',
  agentConfigId: 'agent_config_id',
  modelProvider: 'model_provider',
  modelId: 'model_id',
  allowedMcpsJson: 'allowed_mcps_json',
  allowedSkillsJson: 'allowed_skills_json',
  enabled: 'enabled',
  createdByUserId: 'created_by_user_id',
  lastRunAt: 'last_run_at',
  lastRunStatus: 'last_run_status',
  lastError: 'last_error',
};

const SCHEDULE_FENCE_FIELDS = [
  'scheduleType',
  'scheduledTime',
  'scheduledDay',
  'cronExpression',
  'runAt',
  'timezone',
  'nextRunAt',
] as const;

function scheduledTaskUpdateValue(value: unknown): unknown {
  if (env.dbClient !== 'postgres' && typeof value === 'boolean') return value ? 1 : 0;
  return value ?? null;
}

function rowToModel(row: Record<string, unknown>): AgentScheduledTask {
  return {
    id: row.id as string,
    name: row.name as string,
    description: (row.description as string | null) ?? null,
    scheduleType: row.schedule_type as string,
    scheduledTime: (row.scheduled_time as string | null) ?? null,
    scheduledDay: (row.scheduled_day as number | null) ?? null,
    cronExpression: (row.cron_expression as string | null) ?? null,
    runAt: (row.run_at as string | null) ?? null,
    timezone: (row.timezone as string) ?? 'America/Los_Angeles',
    nextRunAt:
      row.next_run_at == null
        ? null
        : typeof row.next_run_at === 'string'
          ? row.next_run_at
          : (row.next_run_at as Date).toISOString(),
    prompt: row.prompt as string,
    agentKind: (row.agent_kind as string) ?? 'opencode',
    agentConfigId: (row.agent_config_id as string | null) ?? null,
    modelProvider: (row.model_provider as string | null) ?? null,
    modelId: (row.model_id as string | null) ?? null,
    allowedMcpsJson: (row.allowed_mcps_json as string | null) ?? null,
    allowedSkillsJson: (row.allowed_skills_json as string | null) ?? null,
    enabled: typeof row.enabled === 'boolean' ? row.enabled : row.enabled !== 0,
    lastRunAt:
      row.last_run_at == null
        ? null
        : typeof row.last_run_at === 'string'
          ? row.last_run_at
          : (row.last_run_at as Date).toISOString(),
    lastRunStatus: (row.last_run_status as string | null) ?? null,
    lastError: (row.last_error as string | null) ?? null,
    createdByUserId: (row.created_by_user_id as number | null) ?? null,
    createdAt:
      typeof row.created_at === 'string'
        ? row.created_at
        : (row.created_at as Date).toISOString(),
    updatedAt:
      typeof row.updated_at === 'string'
        ? row.updated_at
        : (row.updated_at as Date).toISOString(),
  };
}

export class AgentScheduledTasksRepository {
  async createAsync(input: CreateAgentScheduledTaskInput): Promise<AgentScheduledTask> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const enabled = input.enabled !== false;

    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `INSERT INTO agent_scheduled_tasks
           (id, name, description, schedule_type, scheduled_time, scheduled_day,
            cron_expression, run_at, timezone, next_run_at, prompt, agent_kind,
            agent_config_id, model_provider, model_id,
            allowed_mcps_json, allowed_skills_json, enabled, created_by_user_id, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
         RETURNING *`,
        [
          id, input.name, input.description ?? null,
          input.scheduleType, input.scheduledTime ?? null,
          input.scheduledDay ?? null, input.cronExpression ?? null,
          input.runAt ?? null, input.timezone ?? 'America/Los_Angeles',
          input.nextRunAt ?? null, input.prompt,
          input.agentKind ?? 'opencode',
          input.agentConfigId ?? null,
          input.modelProvider ?? null, input.modelId ?? null,
          input.allowedMcpsJson ?? null, input.allowedSkillsJson ?? null,
          enabled,
          input.createdByUserId ?? null, now, now,
        ],
      );
      return rowToModel(r.rows[0]);
    }

    getDb().prepare(`
      INSERT INTO agent_scheduled_tasks
        (id, name, description, schedule_type, scheduled_time, scheduled_day,
         cron_expression, run_at, timezone, next_run_at, prompt, agent_kind,
         agent_config_id, model_provider, model_id,
         allowed_mcps_json, allowed_skills_json, enabled, created_by_user_id, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, input.name, input.description ?? null,
      input.scheduleType, input.scheduledTime ?? null,
      input.scheduledDay ?? null, input.cronExpression ?? null,
      input.runAt ?? null, input.timezone ?? 'America/Los_Angeles',
      input.nextRunAt ?? null, input.prompt,
      input.agentKind ?? 'opencode',
      input.agentConfigId ?? null,
      input.modelProvider ?? null, input.modelId ?? null,
      input.allowedMcpsJson ?? null, input.allowedSkillsJson ?? null,
      Number(enabled),
      input.createdByUserId ?? null, now, now,
    );

    return this.findByIdAsync(id) as Promise<AgentScheduledTask>;
  }

  async findByIdAsync(id: string): Promise<AgentScheduledTask | null> {
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT * FROM agent_scheduled_tasks WHERE id = $1`, [id],
      );
      return r.rows.length > 0 ? rowToModel(r.rows[0]) : null;
    }
    const row = getDb().prepare(`SELECT * FROM agent_scheduled_tasks WHERE id = ?`).get(id);
    return row ? rowToModel(row as Record<string, unknown>) : null;
  }

  async findByIdForOwnerAsync(
    id: string,
    ownerUserId: number,
  ): Promise<AgentScheduledTask | null> {
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `SELECT * FROM agent_scheduled_tasks
         WHERE id = $1 AND (created_by_user_id IS NULL OR created_by_user_id = $2)`,
        [id, ownerUserId],
      );
      return result.rows[0] ? rowToModel(result.rows[0]) : null;
    }
    const row = getDb()
      .prepare(
        `SELECT * FROM agent_scheduled_tasks
         WHERE id = ? AND (created_by_user_id IS NULL OR created_by_user_id = ?)`,
      )
      .get(id, ownerUserId);
    return row ? rowToModel(row as Record<string, unknown>) : null;
  }

  async listAllAsync(): Promise<AgentScheduledTask[]> {
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT * FROM agent_scheduled_tasks ORDER BY created_at DESC`,
      );
      return r.rows.map(rowToModel);
    }
    const rows = getDb().prepare(`SELECT * FROM agent_scheduled_tasks ORDER BY created_at DESC`).all();
    return (rows as Record<string, unknown>[]).map(rowToModel);
  }

  async listForOwnerAsync(ownerUserId: number): Promise<AgentScheduledTask[]> {
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `SELECT * FROM agent_scheduled_tasks
         WHERE (created_by_user_id IS NULL OR created_by_user_id = $1)
         ORDER BY created_at DESC`,
        [ownerUserId],
      );
      return result.rows.map(rowToModel);
    }
    const rows = getDb()
      .prepare(
        `SELECT * FROM agent_scheduled_tasks
         WHERE (created_by_user_id IS NULL OR created_by_user_id = ?)
         ORDER BY created_at DESC`,
      )
      .all(ownerUserId);
    return (rows as Record<string, unknown>[]).map(rowToModel);
  }

  /** Explicit queues do not enable recurrence; running work is never due again. */
  async findDueAsync(): Promise<AgentScheduledTask[]> {
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `SELECT * FROM agent_scheduled_tasks
         WHERE (enabled = TRUE OR last_run_status = 'queued')
           AND COALESCE(last_run_status, '') <> 'running'
           AND next_run_at IS NOT NULL AND next_run_at <= $1
         ORDER BY next_run_at ASC`,
        [now],
      );
      return r.rows.map(rowToModel);
    }
    const rows = getDb().prepare(
      `SELECT * FROM agent_scheduled_tasks
       WHERE (enabled = 1 OR last_run_status = 'queued')
         AND COALESCE(last_run_status, '') <> 'running'
         AND next_run_at IS NOT NULL AND next_run_at <= ?
       ORDER BY next_run_at ASC`,
    ).all(now);
    return (rows as Record<string, unknown>[]).map(rowToModel);
  }

  /** Free Mode D4: bring a capacity-deferred, still-enabled task forward to now (a fresh full run, never a replay). */
  async advanceDeferredRunAsync(id: string, nowIso: string): Promise<boolean> {
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks SET next_run_at = $1, updated_at = $1
         WHERE id = $2 AND enabled = TRUE AND last_run_status = 'queued' AND (next_run_at IS NULL OR next_run_at > $1)`, [nowIso, id]);
      return (result.rowCount ?? 0) === 1;
    }
    return getDb().prepare(
      `UPDATE agent_scheduled_tasks SET next_run_at = ?, updated_at = ?
       WHERE id = ? AND enabled = 1 AND last_run_status = 'queued' AND (next_run_at IS NULL OR next_run_at > ?)`,
    ).run(nowIso, nowIso, id, nowIso).changes === 1;
  }

  async updateNextRunAsync(id: string, nextRunAt: string | null, lastRunAt: string, lastRunStatus: string, lastError?: string): Promise<void> {
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks
         SET next_run_at = $1, last_run_at = $2, last_run_status = $3,
             last_error = $4, updated_at = $5
         WHERE id = $6`,
        [nextRunAt, lastRunAt, lastRunStatus, lastError ?? null, now, id],
      );
      return;
    }
    getDb().prepare(
      `UPDATE agent_scheduled_tasks
       SET next_run_at = ?, last_run_at = ?, last_run_status = ?,
           last_error = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextRunAt, lastRunAt, lastRunStatus, lastError ?? null, now, id);
  }

  /**
   * Boot-time recovery for tasks orphaned mid-flight by a crash or relaunch.
   *
   * `agent_scheduled_tasks` keeps only a single overwritten status slot, set to
   * `'running'` before the async run starts. If the process dies before the run
   * reports back, that slot stays `'running'` forever and the dashboard asserts
   * a run is in progress indefinitely — observed 2026-08-04 with
   * `ffb-podcast-vibes` pinned at `running` since 2026-08-03T18:30, its `bash`
   * tool part still `running` 20+ hours later.
   *
   * `AgentSessionsRepository.resetStaleRunning` already did this for
   * `agent_sessions`, so the session was correctly recovered to `error` on the
   * next boot while the TASK row was left stale. This closes that half.
   *
   * Boot-only, mirroring the session reaper: nothing is genuinely in flight at
   * that point, so both `running` and the pre-run `queued` state are safe to
   * recover. `next_run_at` is deliberately untouched — the schedule is still
   * valid and the task should fire normally at its next slot.
   */
  async resetStaleRunningAsync(
    message = 'Server restarted — run interrupted',
  ): Promise<number> {
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks
         SET last_run_status = 'error', last_error = $1, updated_at = $2
         WHERE last_run_status IN ('running', 'queued')`,
        [message, now],
      );
      return result.rowCount ?? 0;
    }
    return getDb()
      .prepare(
        `UPDATE agent_scheduled_tasks
         SET last_run_status = 'error', last_error = ?, updated_at = ?
         WHERE last_run_status IN ('running', 'queued')`,
      )
      .run(message, now).changes;
  }

  async queueNowAsync(id: string): Promise<AgentScheduledTask | null> {
    const now = new Date().toISOString();
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks
         SET next_run_at = $1, last_run_status = 'queued',
             last_error = NULL, updated_at = $1
         WHERE id = $2 AND COALESCE(last_run_status, '') NOT IN ('queued', 'running')
         RETURNING *`,
        [now, id],
      );
      return result.rows[0] ? rowToModel(result.rows[0]) : this.findByIdAsync(id);
    }
    getDb()
      .prepare(
        `UPDATE agent_scheduled_tasks
         SET next_run_at = ?, last_run_status = 'queued',
              last_error = NULL, updated_at = ?
         WHERE id = ? AND COALESCE(last_run_status, '') NOT IN ('queued', 'running')`,
      )
      .run(now, now, id);
    return this.findByIdAsync(id);
  }

  async updateAsync(id: string, patch: AgentScheduledTaskUpdatePatch): Promise<AgentScheduledTask | null> {
    const now = new Date().toISOString();
    const fields: string[] = [];
    const values: unknown[] = [];
    let i = 1;

    const map: Record<string, string> = {
      name: 'name', description: 'description', scheduleType: 'schedule_type',
      scheduledTime: 'scheduled_time', scheduledDay: 'scheduled_day',
      cronExpression: 'cron_expression', runAt: 'run_at', timezone: 'timezone',
      nextRunAt: 'next_run_at', prompt: 'prompt', agentKind: 'agent_kind',
      agentConfigId: 'agent_config_id',
      modelProvider: 'model_provider', modelId: 'model_id',
      allowedMcpsJson: 'allowed_mcps_json', allowedSkillsJson: 'allowed_skills_json',
      enabled: 'enabled',
    };

    for (const [k, col] of Object.entries(map)) {
      if (k in patch) {
        fields.push(env.dbClient === 'postgres' ? `${col} = $${i++}` : `${col} = ?`);
        let v = (patch as Record<string, unknown>)[k] ?? null;
        // #1000: better-sqlite3 can't bind JS booleans; coerce to 0/1. Postgres keeps native boolean.
        if (env.dbClient !== 'postgres' && typeof v === 'boolean') v = v ? 1 : 0;
        values.push(v);
      }
    }
    if (fields.length === 0) return this.findByIdAsync(id);

    fields.push(env.dbClient === 'postgres' ? `updated_at = $${i++}` : `updated_at = ?`);
    values.push(now);

    if (env.dbClient === 'postgres') {
      values.push(id);
      await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks SET ${fields.join(', ')} WHERE id = $${i}`,
        values,
      );
    } else {
      values.push(id);
      getDb().prepare(
        `UPDATE agent_scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
      ).run(...values);
    }
    return this.findByIdAsync(id);
  }

  /**
   * Update a task only while the schedule observed by the caller is still
   * current. Schedule edits and a scheduler completion both derive
   * `next_run_at`; accepting a stale writer here would make that derived value
   * disagree with the task a user can see.
   */
  async updateIfScheduleUnchangedAsync(
    id: string,
    expected: AgentScheduledTask,
    patch: AgentScheduledTaskUpdatePatch,
  ): Promise<AgentScheduledTask | null> {
    const patchKeys = (Object.keys(patch) as (keyof AgentScheduledTaskUpdatePatch)[])
      .filter((key) => key in SCHEDULED_TASK_UPDATE_COLUMNS);
    if (patchKeys.length === 0) return this.findByIdAsync(id);

    const now = new Date().toISOString();
    const protectedKeys = new Set<string>(SCHEDULE_FENCE_FIELDS);

    if (env.dbClient === 'postgres') {
      const values: unknown[] = [];
      let index = 1;
      const bind = (value: unknown) => {
        values.push(scheduledTaskUpdateValue(value));
        return `$${index++}`;
      };
      const setters = patchKeys.map((key) =>
        `${SCHEDULED_TASK_UPDATE_COLUMNS[key]} = ${bind((patch as Record<string, unknown>)[key])}`,
      );
      setters.push(`updated_at = ${bind(now)}`);
      const conditions = [`id = ${bind(id)}`];
      const expectedUpdatedAt = bind(expected.updatedAt);
      conditions.push(`updated_at = ${expectedUpdatedAt}::timestamptz`);
      for (const key of SCHEDULE_FENCE_FIELDS) {
        const column = SCHEDULED_TASK_UPDATE_COLUMNS[key];
        conditions.push(`${column} IS NOT DISTINCT FROM ${bind(expected[key])}`);
      }
      for (const key of patchKeys) {
        if (protectedKeys.has(key)) continue;
        const column = SCHEDULED_TASK_UPDATE_COLUMNS[key];
        const expectedKey = key as keyof AgentScheduledTask;
        conditions.push(`${column} IS NOT DISTINCT FROM ${bind(expected[expectedKey])}`);
      }
      const result = await getPostgresPool().query(
        `UPDATE agent_scheduled_tasks
         SET ${setters.join(', ')}
         WHERE ${conditions.join(' AND ')}
         RETURNING *`,
        values,
      );
      return result.rows[0] ? rowToModel(result.rows[0]) : null;
    }

    const values: unknown[] = [];
    const setters = patchKeys.map((key) => {
      values.push(scheduledTaskUpdateValue((patch as Record<string, unknown>)[key]));
      return `${SCHEDULED_TASK_UPDATE_COLUMNS[key]} = ?`;
    });
    setters.push('updated_at = ?');
    values.push(now);
    const conditions = ['id = ?', 'updated_at = ?'];
    values.push(id, expected.updatedAt);
    for (const key of SCHEDULE_FENCE_FIELDS) {
      conditions.push(`${SCHEDULED_TASK_UPDATE_COLUMNS[key]} IS ?`);
      values.push(expected[key]);
    }
    for (const key of patchKeys) {
      if (protectedKeys.has(key)) continue;
      conditions.push(`${SCHEDULED_TASK_UPDATE_COLUMNS[key]} IS ?`);
      values.push(expected[key as keyof AgentScheduledTask]);
    }
    const result = getDb().prepare(
      `UPDATE agent_scheduled_tasks
       SET ${setters.join(', ')}
       WHERE ${conditions.join(' AND ')}`,
    ).run(...values);
    return result.changes === 1 ? this.findByIdAsync(id) : null;
  }

  async deleteAsync(id: string): Promise<boolean> {
    if (env.dbClient === 'postgres') {
      const r = await getPostgresPool().query(
        `DELETE FROM agent_scheduled_tasks WHERE id = $1`, [id],
      );
      return (r.rowCount ?? 0) > 0;
    }
    const r = getDb().prepare(`DELETE FROM agent_scheduled_tasks WHERE id = ?`).run(id);
    return r.changes > 0;
  }

  async updateForOwnerAsync(
    id: string,
    ownerUserId: number,
    patch: AgentScheduledTaskUpdatePatch,
  ): Promise<AgentScheduledTask | null> {
    if (!(await this.findByIdForOwnerAsync(id, ownerUserId))) return null;
    await this.updateAsync(id, patch);
    return this.findByIdForOwnerAsync(id, ownerUserId);
  }

  async deleteForOwnerAsync(
    id: string,
    ownerUserId: number,
  ): Promise<boolean> {
    if (env.dbClient === 'postgres') {
      const result = await getPostgresPool().query(
        `DELETE FROM agent_scheduled_tasks
         WHERE id = $1 AND (created_by_user_id IS NULL OR created_by_user_id = $2)`,
        [id, ownerUserId],
      );
      return (result.rowCount ?? 0) > 0;
    }
    const result = getDb()
      .prepare(
        `DELETE FROM agent_scheduled_tasks
         WHERE id = ? AND (created_by_user_id IS NULL OR created_by_user_id = ?)`,
      )
      .run(id, ownerUserId);
    return result.changes > 0;
  }
}
