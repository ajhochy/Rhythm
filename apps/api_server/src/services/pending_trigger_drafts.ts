import { createHash } from 'node:crypto';
import { env } from '../config/env';
import { getDb } from '../database/db';
import { AppError } from '../errors/app_error';
import { asOpenCodeAgentId, asRhythmProfileId, type AgentKind } from '../models/agent_session';
import { AgentConfigsRepository, agentConfigExecutionBlockReason } from '../repositories/agent_configs_repository';
import { AgentSessionsRepository } from '../repositories/agent_sessions_repository';
import { ClaudeTriggersRepository, type PendingClaudeTrigger } from '../repositories/claude_triggers_repository';
import { opencodeClient, opencodeSessionMap } from './opencode_engine';
import { taskScopeForSession } from './opencode_client_service';
import { streamBridge } from './opencode_stream_bridge';
import { anthropicAccountsService } from './anthropic_accounts_service';
import { openaiAccountsService } from './openai_accounts_service';
import { autoPickAccountId, markAutoAccountSession } from './decision/capacity_router';

interface Binding { version: 1; digest: string }
interface Receipt {
  owner_user_id: number; origin_key: string; trigger_id: number; session_id: string;
  accepted_digest: string; profile_id: string; draft: string; state: 'uncertain' | 'ready';
}
interface Opened {
  triggerId: number; state: 'ready'; sessionId: string; profileId: string; draft: string; openDraftBinding: Binding;
}
interface SourceRow extends Record<string, unknown> {
  id: number; triggered_by_user_id: number; profile_id: string | null;
  task_id: string | null; title: string | null; notes: string | null; prompt: string | null;
}
// Only coalesce concurrent callers in this process. The database receipt is the
// authority after a restart: an uncertain attempt is never initialized again.
const running = new WeakMap<object, Map<string, Promise<Opened>>>();

export class PendingTriggerDraftsService {
  private origin() { return `http://127.0.0.1:${env.port}`; }

  private canonical(id: number, owner: number) {
    const source = getDb().prepare(`
      SELECT pct.*, COALESCE(st.agent_config_id, ac.bound_config_id) AS profile_id,
        COALESCE(t.title, st.name, ac.title, awe.name, CAST(awe.id AS TEXT)) AS title,
        t.notes AS notes
      FROM pending_claude_triggers pct
      LEFT JOIN tasks t ON t.id = pct.task_id
      LEFT JOIN agent_scheduled_tasks st ON st.id = pct.scheduled_task_id
      LEFT JOIN agent_cookbook ac ON ac.id = pct.recipe_id
      LEFT JOIN agent_webhook_endpoints awe ON awe.id = pct.webhook_endpoint_id
      WHERE pct.id = ? AND pct.triggered_by_user_id = ?`).get(id, owner) as SourceRow | undefined;
    if (!source) throw AppError.notFound('Trigger');
    const profile = source.profile_id ? new AgentConfigsRepository().getById(source.profile_id) : null;
    if (!profile || agentConfigExecutionBlockReason(profile)) return null;
    const draft = source.prompt ?? [source.title, source.notes].filter(value => typeof value === 'string' && value.length).join('\n\n');
    const digest = createHash('sha256').update(JSON.stringify({ version: 1, owner,
      origin: this.origin(), source, profileId: profile.id, profileRevision: profile.revision })).digest('hex');
    return { source, profile, draft, binding: { version: 1 as const, digest } };
  }

  describe(row: PendingClaudeTrigger) {
    if (env.dbClient !== 'sqlite' || !env.agentExecutionEnabled || row.triggeredByUserId === null) return row;
    const current = this.canonical(row.id, row.triggeredByUserId);
    return { ...row, ...(current ? { taskTitle: current.source.title, profileId: current.profile.id, prompt: current.source.prompt } : {}),
      openDraftBinding: current?.binding ?? null };
  }

  async open(owner: number, id: number, body: unknown): Promise<Opened> {
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).sort().join(',') !== 'digest,version'
      || (body as Binding).version !== 1 || typeof (body as Binding).digest !== 'string'
      || !/^[a-f0-9]{64}$/.test((body as Binding).digest)) throw AppError.badRequest('A reviewed trigger binding is required');
    if (env.dbClient !== 'sqlite' || !env.agentExecutionEnabled) {
      throw new AppError(503, 'OPEN_DRAFT_UNAVAILABLE', 'Open draft requires the local agent runtime');
    }
    if (!(await new ClaudeTriggersRepository().findByIdAndUser(id, owner))) throw AppError.notFound('Trigger');
    const db = getDb(), sessions = new AgentSessionsRepository(), origin = this.origin();
    const key = JSON.stringify([owner, origin, id]);
    let work = running.get(db);
    if (!work) { work = new Map(); running.set(db, work); }
    const reservation = db.transaction(() => {
      const canonical = this.canonical(id, owner);
      if (!canonical || canonical.binding.digest !== (body as Binding).digest) throw AppError.conflict('Trigger or target profile changed; review the current card');
      const existing = db.prepare('SELECT * FROM pending_trigger_drafts WHERE owner_user_id=? AND origin_key=? AND trigger_id=?').get(owner, origin, id) as Receipt | undefined;
      if (existing) {
        if (existing.accepted_digest !== canonical.binding.digest || existing.profile_id !== canonical.profile.id || existing.draft !== canonical.draft) {
          throw AppError.conflict('The accepted draft differs from the current trigger');
        }
        return { receipt: existing, session: sessions.findById(existing.session_id), created: false };
      }
      const engineAgent = canonical.profile.ocAgent?.trim() || canonical.profile.id;
      const session = sessions.insert({ ownerUserId: owner, profileId: asRhythmProfileId(canonical.profile.id),
        opencodeAgentId: asOpenCodeAgentId(engineAgent), agentKind: engineAgent as AgentKind,
        taskId: canonical.source.task_id, taskTitle: canonical.source.title,
        cwd: env.defaultSessionRoot, name: canonical.source.title ?? 'Accepted event',
        anthropicAccountId: canonical.profile.defaultAnthropicAccountId ?? null,
        anthropicAccountSource: canonical.profile.defaultAnthropicAccountId ? 'pinned' : null,
        openaiAccountId: canonical.profile.defaultOpenaiAccountId ?? null,
        openaiAccountSource: canonical.profile.defaultOpenaiAccountId ? 'pinned' : null,
        modelMode: 'auto', permissionMode: 'default', category: 'chat' });
      // Reserve BEFORE any engine await. Crash, transport failure and module
      // reload retain this state and cannot duplicate a possibly-created SDK session.
      const receipt: Receipt = { owner_user_id: owner, origin_key: origin, trigger_id: id,
        session_id: session.id, accepted_digest: canonical.binding.digest,
        profile_id: canonical.profile.id, draft: canonical.draft, state: 'uncertain' };
      db.prepare(`INSERT INTO pending_trigger_drafts
        (owner_user_id, origin_key, trigger_id, session_id, accepted_digest, profile_id, draft, state)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(owner, origin, id, session.id, receipt.accepted_digest, receipt.profile_id, receipt.draft, receipt.state);
      return { receipt, session, created: true };
    }).immediate();
    const { receipt, session } = reservation;
    if (!session || session.ownerUserId !== owner || session.profileId !== receipt.profile_id) throw AppError.conflict('The accepted draft session is no longer available');
    const result = (): Opened => ({ triggerId: id, state: 'ready', sessionId: session.id,
      profileId: receipt.profile_id, draft: receipt.draft, openDraftBinding: { version: 1, digest: receipt.accepted_digest } });
    if (!reservation.created) {
      if (receipt.state === 'ready' && session.sdkSessionId) return result();
      const active = work.get(key);
      if (active) return active;
      throw new AppError(503, 'OPEN_DRAFT_UNCERTAIN', 'Open outcome uncertain; needs attention. It will not be retried automatically.');
    }
    const initialize = async (): Promise<Opened> => {
      try {
        // Match ordinary interactive creation: a profile pin wins, otherwise
        // use the existing capacity/default policy. Resolve only after reservation.
        let anthropicAccountId = session.anthropicAccountId;
        if (anthropicAccountId === null) {
          const picked = await autoPickAccountId('anthropic', { sessionAuto: true });
          anthropicAccountId = picked && anthropicAccountsService.getAccount(picked)
            ? picked : anthropicAccountsService.defaultAccount()?.id ?? null;
        }
        let openaiAccountId = session.openaiAccountId;
        if (openaiAccountId === null) {
          const picked = await autoPickAccountId('openai', { sessionAuto: true });
          openaiAccountId = picked && openaiAccountsService.getAccount(picked)
            ? picked : openaiAccountsService.defaultAccount()?.id ?? null;
        }
        if (getDb() !== db) throw new Error('Session database changed');
        const selected = this.canonical(id, owner);
        if (!selected || selected.binding.digest !== receipt.accepted_digest) throw new Error('Accepted target changed during account selection');
        sessions.setAnthropicAccountId(session.id, anthropicAccountId);
        sessions.setAnthropicAccountSource(session.id, anthropicAccountId ? session.anthropicAccountSource ?? 'router' : null);
        sessions.setOpenaiAccountId(session.id, openaiAccountId);
        sessions.setOpenaiAccountSource(session.id, openaiAccountId ? session.openaiAccountSource ?? 'router' : null);
        if (session.anthropicAccountSource !== 'pinned') markAutoAccountSession(session.id, 'anthropic');
        if (session.openaiAccountSource !== 'pinned') markAutoAccountSession(session.id, 'openai');
        if (!opencodeClient.isReady && !(await opencodeClient.ensureReady())) throw new Error('Engine unavailable');
        const sdk = await opencodeClient.createSession(session.name, session.cwd, undefined, undefined, undefined,
          undefined, 'default', taskScopeForSession(session));
        if (!sdk.id) throw new Error(sdk.error || 'Session initialization uncertain');
        if (getDb() !== db) throw new Error('Session database changed');
        const current = this.canonical(id, owner);
        if (!current || current.binding.digest !== receipt.accepted_digest) throw new Error('Accepted target changed during initialization');
        sessions.setSdkSessionId(session.id, sdk.id);
        opencodeSessionMap.set(session.id, sdk.id);
        if (anthropicAccountId) anthropicAccountsService.setRouting(sdk.id, anthropicAccountId, { pinned: session.anthropicAccountSource === 'pinned' });
        if (openaiAccountId) openaiAccountsService.setRouting(sdk.id, openaiAccountId, { pinned: session.openaiAccountSource === 'pinned' });
        await streamBridge.streamSession(session.id, sdk.id, session.cwd);
        if (getDb() !== db) throw new Error('Session database changed');
        db.transaction(() => {
          const final = this.canonical(id, owner);
          if (!final || final.binding.digest !== receipt.accepted_digest) throw new Error('Accepted target changed');
          const updated = db.prepare(`UPDATE pending_trigger_drafts SET state='ready'
            WHERE owner_user_id=? AND origin_key=? AND trigger_id=? AND state='uncertain'`).run(owner, origin, id);
          if (updated.changes !== 1) throw new Error('Accepted receipt changed');
        }).immediate();
        return result();
      } catch (cause) {
        // The durable reservation remains intact; neither queue deletion nor a
        // model turn is part of Open. Do not guess whether the engine committed.
        // AppError's HTTP boundary omits cause. Keep a fixed denial marker while
        // retaining the original cause in memory; never expose its raw text.
        const causes: unknown[] = [cause];
        const seen = new Set<unknown>();
        let permissionDenied = false;
        for (let count = 0; causes.length && count < 32; count++) {
          const value = causes.shift();
          if (!value || seen.has(value)) continue;
          seen.add(value);
          const record = typeof value === 'object' ? value as Record<string, unknown> : null;
          const message = typeof value === 'string' ? value : typeof record?.message === 'string' ? record.message : '';
          permissionDenied ||= record?.code === 'EACCES' || record?.code === 'EPERM'
            || /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i.test(message);
          if (record?.cause) causes.push(record.cause);
          if (Array.isArray(record?.errors)) causes.push(...record.errors.slice(0, 32));
        }
        const failure = new AppError(503, 'OPEN_DRAFT_UNCERTAIN', permissionDenied
          ? 'Permission denied: STOP. Open outcome uncertain; needs attention.'
          : 'Open outcome uncertain; needs attention. It will not be retried automatically.');
        failure.cause = cause;
        throw failure;
      }
    };
    const operation = initialize(); work.set(key, operation);
    try { return await operation; } finally { if (work.get(key) === operation) work.delete(key); }
  }
}
