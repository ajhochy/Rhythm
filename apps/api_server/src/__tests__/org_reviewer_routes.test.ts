/**
 * Pre-implementation red contract for the new route's authentication boundary.
 * No database fixture, mock authentication, or application process is involved.
 * The required live suite repeats these assertions against the sandbox engine.
 */
import express from 'express';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { startTestServer } from './helpers/real_server';
import { createTrustedMcpTestSigner } from './helpers/trusted_mcp_test_proof';

describe('Org Reviewer authentication route contract', () => {
  let baseUrl = '';
  let close: (() => Promise<void>) | undefined;
  let db: Database.Database;
  let restoreDb: (() => void) | undefined;
  let clearTrustedMcpVerifier: (() => void) | undefined;
  let signer: ReturnType<typeof createTrustedMcpTestSigner>;
  let reviewerSessionId = '';
  let reviewerReadTool = '';
  let sourceSessionId = '';

  beforeAll(async () => {
    vi.stubEnv('AGENT_LOCAL', 'true');
    const { runMigrations } = await import('../database/migrations');
    const { setDb } = await import('../database/db');
    const { AgentConfigsRepository } = await import('../repositories/agent_configs_repository');
    const { AgentSessionMessagesRepository } = await import('../repositories/agent_session_messages_repository');
    const { AgentSessionsRepository } = await import('../repositories/agent_sessions_repository');
    const { clearTrustedMcpVerifier: clearVerifier, pinTrustedMcpPublicKey } = await import('../security/trusted_mcp_call');
    const {
      ORG_REVIEWER_ALLOWED_MCPS_JSON,
      ORG_REVIEWER_ALLOWED_SKILLS_JSON,
      ORG_REVIEWER_CORE_PERMISSIONS_JSON,
      ORG_REVIEWER_PROFILE_ID,
    } = await import('../services/org_reviewer_seed');
    const { ORG_REVIEWER_SESSION_TOOL } = await import('../services/org_reviewer_service');
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    const previousDb = setDb(db);
    restoreDb = () => setDb(previousDb ?? null);
    clearTrustedMcpVerifier = clearVerifier;
    reviewerReadTool = ORG_REVIEWER_SESSION_TOOL;
    new AgentConfigsRepository().insert({
      id: ORG_REVIEWER_PROFILE_ID, label: 'Org Reviewer', icon: 'review',
      enabled: true, isAgent: true, isManager: false, sessionSelectable: false, schedulable: true,
      modelProvider: 'openai', modelId: 'gpt-5.6-sol',
      allowedMcpsJson: ORG_REVIEWER_ALLOWED_MCPS_JSON,
      allowedSkillsJson: ORG_REVIEWER_ALLOWED_SKILLS_JSON,
      corePermissionsJson: ORG_REVIEWER_CORE_PERMISSIONS_JSON,
      allowedDelegatesJson: '[]',
    });
    const sessions = new AgentSessionsRepository();
    const sourceSession = sessions.insert({
      agentKind: 'codex', taskId: null, cwd: '/private/tmp', name: 'Stored reviewer evidence',
    });
    sourceSessionId = sourceSession.id;
    new AgentSessionMessagesRepository().append(
      sourceSession.id,
      'output',
      'Stored stale-bearer regression evidence.',
      'Stored stale-bearer regression evidence.',
    );
    const reviewerSession = sessions.insert({
      agentKind: 'codex', profileId: ORG_REVIEWER_PROFILE_ID as never,
      opencodeAgentId: ORG_REVIEWER_PROFILE_ID as never,
      taskId: null, cwd: '/private/tmp', name: 'Signed reviewer session', permissionMode: 'default',
    });
    reviewerSessionId = 'ses_stale_bearer_reviewer';
    sessions.setSdkSessionId(reviewerSession.id, reviewerSessionId);
    signer = createTrustedMcpTestSigner();
    pinTrustedMcpPublicKey(signer.publicDocument);
    const { default: router } = await import('../routes/org_proposals_routes');
    const { errorHandler } = await import('../middleware/error_handler');
    const app = express();
    app.use(express.json());
    app.use('/agent-org-proposals', router);
    app.use(errorHandler);
    ({ baseUrl, close } = await startTestServer(app));
  });

  afterAll(async () => {
    await close?.();
    clearTrustedMcpVerifier?.();
    restoreDb?.();
    db?.close();
    vi.unstubAllEnvs();
  });

  it('org-reviewer-stale-bearer: accepts a signed reviewer read despite a stale desktop Bearer token', async () => {
    // Bug this catches: optional router Bearer auth rejected a stale desktop token before signed reviewer validation.
    const trustedCall = signer.signCall({
      sdkSessionId: reviewerSessionId, turnId: 'turn-stale-bearer', agentName: 'org-reviewer', toolCallId: 'call-stale-bearer',
    }, reviewerReadTool, { sessionId: sourceSessionId });

    const response = await fetch(`${baseUrl}/agent-org-proposals/reviewer/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer stale-mcp-desktop-token' },
      body: JSON.stringify({ trustedCall }),
    });

    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      sessionId: sourceSessionId,
      messageCount: 1,
      messages: [{ text: 'Stored stale-bearer regression evidence.' }],
    });
  });

  it('org-reviewer-c12: proposal submission requires authenticated reviewer authority', async () => {
    // Regression: carrying the existing router's AGENT_LOCAL bypass into this
    // seam lets any localhost caller manufacture suggestions. A missing route
    // also fails (404 is not successful authentication enforcement).
    const bodies = [
      {},
      { trustedCall: null },
      {
        trustedCall: {
          context: { sdkSessionId: 'forged', agentName: 'org-reviewer', turnId: 'forged', toolCallId: 'forged' },
          proof: { algorithm: 'Ed25519', signature: 'forged', toolName: 'rhythm_submit_org_review_proposal' },
          arguments: { status: 'approved', ownerUserId: 1 },
        },
      },
    ];
    for (const body of bodies) {
      const response = await fetch(`${baseUrl}/agent-org-proposals/reviewer`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer fabricated-reviewer-token' },
        body: JSON.stringify(body),
      });
      expect([401, 403], await response.text()).toContain(response.status);
    }
  });

  it('org-reviewer-c13: review context requires authenticated reviewer authority', async () => {
    // Regression: transcript/config reads using the local operator bypass
    // disclose organizational evidence to an unrelated agent or local caller.
    for (const body of [
      { windowDays: 7, sessionLimit: 40 },
      { targetRef: 'agent_config:target', windowDays: 7, sessionLimit: 40, targetCursor: 'forged-page-cursor' },
    ]) {
      const response = await fetch(`${baseUrl}/agent-org-proposals/reviewer/context`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect([401, 403], await response.text()).toContain(response.status);
    }
  });

  it.each(['session', 'catalog'])('org-reviewer-session-context: reviewer %s pages require authenticated reviewer authority', async (route) => {
    for (const body of [{ sessionId: 'any', kind: 'profiles' }, { trustedCall: { proof: { toolName: 'rhythm_read_org_review_context' } } }]) {
      const response = await fetch(`${baseUrl}/agent-org-proposals/reviewer/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect([401, 403], await response.text()).toContain(response.status);
    }
  });
});
