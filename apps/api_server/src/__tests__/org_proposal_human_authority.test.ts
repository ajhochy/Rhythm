import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startTestServer } from './helpers/real_server';
import { createOrgProposalRouteHuman, type OrgProposalRouteHuman } from './helpers/org_proposal_route_human';

// Regression: an engine/reviewer with the ordinary account bearer must not
// approve its own recommendation through AGENT_LOCAL's loopback bypass.
describe('Org proposal human approval authority', () => {
  let db: Database.Database;
  let baseUrl: string;
  let close: (() => Promise<void>) | undefined;
  let ownerId: number;
  let ownerToken: string;
  let otherToken: string;
  let capabilityHeader: Record<string, string>;
  let humanProof: OrgProposalRouteHuman;
  let proposals: import('../repositories/agent_org_proposals_repository').AgentOrgProposalsRepository;

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('AGENT_LOCAL', 'true');
    const { runMigrations } = await import('../database/migrations');
    const { setDb } = await import('../database/db');
    const { UsersRepository } = await import('../repositories/users_repository');
    const { SessionsRepository } = await import('../repositories/sessions_repository');
    const { AgentOrgProposalsRepository } = await import('../repositories/agent_org_proposals_repository');
    db = new Database(':memory:');
    runMigrations(db);
    setDb(db);
    const users = new UsersRepository();
    const owner = users.create({ name: 'Proposal owner', email: 'proposal-owner@example.invalid' });
    const other = users.create({ name: 'Other human', email: 'proposal-other@example.invalid' });
    ownerId = owner.id;
    ownerToken = (await new SessionsRepository().createAsync(owner.id)).token;
    otherToken = (await new SessionsRepository().createAsync(other.id)).token;
    humanProof = await createOrgProposalRouteHuman();
    capabilityHeader = humanProof.capabilityHeader;
    proposals = new AgentOrgProposalsRepository(db);
    const { createApp } = await import('../app');
    ({ baseUrl, close } = await startTestServer(createApp()));
  });

  afterEach(async () => {
    await close?.();
    close = undefined;
    humanProof?.restore();
    const { setDb } = await import('../database/db');
    setDb(null);
    db?.close();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function propose(ownerUserId: number | null = ownerId) {
    return proposals.createAsync({
      kind: 'create-agent', risk: 'high', title: 'Human-only proposed repair',
      ownerUserId, changeJson: JSON.stringify({ agentSlug: 'human-authority-contract' }),
    });
  }

  function approve(id: string, headers: Record<string, string> = {}, body: Record<string, unknown> = {}) {
    return fetch(`${baseUrl}/agent-org-proposals/${id}/approve`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ decidedByUserId: ownerId, ...body }),
    });
  }

  it('refuses a plain loopback request, even with a claimed human actor', async () => {
    const proposal = await propose();
    expect((await approve(proposal.id)).status).toBe(401);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('refuses the reviewer bearer without the separate desktop capability', async () => {
    const proposal = await propose();
    expect((await approve(proposal.id, { Authorization: `Bearer ${ownerToken}` })).status).toBe(403);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('refuses a forged desktop capability and a Device token', async () => {
    const proposal = await propose();
    expect((await approve(proposal.id, {
      Authorization: `Bearer ${ownerToken}`, 'X-Rhythm-Human-Approval': 'forged-capability',
    })).status).toBe(403);
    expect((await approve(proposal.id, {
      Authorization: 'Device test-device-without-desktop-authority', ...capabilityHeader,
    })).status).toBe(401);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('refuses another signed-in human account without exposing or applying its proposal', async () => {
    const proposal = await propose();
    expect((await approve(proposal.id, {
      Authorization: `Bearer ${otherToken}`, ...capabilityHeader,
    })).status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('records the authenticated owner for a desktop approval and refuses a replay', async () => {
    const proposal = await propose();
    const headers = { Authorization: `Bearer ${ownerToken}`, ...capabilityHeader };
    const decision = await humanProof.displayedDecision(baseUrl, headers, proposal.id);
    expect((await approve(proposal.id, headers, decision)).status).toBe(200);
    const applied = await proposals.findByIdAsync(proposal.id);
    expect(applied?.status).toBe('applied');
    expect(applied?.decidedByUserId).toBe(ownerId);
    expect((await approve(proposal.id, headers, decision)).status).toBe(409);
  });

  it('requires the human signature even when account and desktop capability are valid', async () => {
    const proposal = await propose();
    const headers = { Authorization: `Bearer ${ownerToken}`, ...capabilityHeader };
    expect((await approve(proposal.id, headers)).status).toBe(409);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('refuses a signed displayed decision after the proposal body changes', async () => {
    const proposal = await propose();
    const headers = { Authorization: `Bearer ${ownerToken}`, ...capabilityHeader };
    const decision = await humanProof.displayedDecision(baseUrl, headers, proposal.id);
    db.prepare('UPDATE agent_org_proposals SET title = ? WHERE id = ?').run('Replacement proposal', proposal.id);
    expect((await approve(proposal.id, headers, decision)).status).toBe(409);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not let a signature authorize a different proposal in the same queue', async () => {
    const first = await propose();
    const second = await propose();
    const headers = { Authorization: `Bearer ${ownerToken}`, ...capabilityHeader };
    const decision = await humanProof.displayedDecision(baseUrl, headers, first.id);
    expect((await approve(second.id, headers, decision)).status).toBe(409);
    expect((await proposals.findByIdAsync(second.id))?.status).toBe('proposed');
  });

  it('does not turn an ordinary account into the approver of a system-global proposal', async () => {
    const proposal = await propose(null);
    expect((await approve(proposal.id, {
      Authorization: `Bearer ${ownerToken}`, ...capabilityHeader,
    })).status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not disclose private proposal bodies to an unidentified local reader', async () => {
    await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=proposed`);
    expect(response.status).toBe(401);
  });

  it('does not infer permission to read the human queue from one local signed-in account', async () => {
    await propose();
    db.prepare('DELETE FROM sessions WHERE user_id != ?').run(ownerId);
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=proposed`);
    expect(response.status).toBe(401);
  });

  it('does not disclose another account proposal through the list projection', async () => {
    await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=proposed`, {
      headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it('lists only the authenticated owner queue before enriching its review evidence', async () => {
    const own = await propose();
    await propose(ownerId + 1);
    await propose(null);
    const response = await fetch(`${baseUrl}/agent-org-proposals?status=proposed`, {
      headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(response.status).toBe(200);
    const rows = await response.json() as Array<{ id: string; ownerUserId: number }>;
    expect(rows.map(row => row.id)).toEqual([own.id]);
    expect(rows[0].ownerUserId).toBe(ownerId);
  });

  it('does not expose or reject a private proposal through an anonymous mutation', async () => {
    const proposal = await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/reject`, { method: 'POST' });
    expect(response.status).toBe(401);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not let another account reject or inspect the returned private proposal', async () => {
    const proposal = await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/reject`, {
      method: 'POST', headers: { Authorization: `Bearer ${otherToken}` },
    });
    expect(response.status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not let an ordinary account reject a system-global proposal', async () => {
    const proposal = await propose(null);
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/reject`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(response.status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('lets the authenticated owner reject and records that actual account', async () => {
    const proposal = await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/reject`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` },
    });
    expect(response.status).toBe(200);
    expect(await proposals.findByIdAsync(proposal.id)).toMatchObject({ status: 'rejected', decidedByUserId: ownerId });
  });

  it('requires an account and desktop capability before the manual revert entry point', async () => {
    const proposal = await propose();
    expect((await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/revert`, { method: 'POST' })).status).toBe(401);
    expect((await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/revert`, {
      method: 'POST', headers: { Authorization: `Bearer ${ownerToken}` },
    })).status).toBe(403);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not disclose another account proposal through a revert refusal', async () => {
    const proposal = await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/revert`, {
      method: 'POST', headers: { Authorization: `Bearer ${otherToken}`, ...capabilityHeader },
    });
    expect(response.status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not permit another account to declare an experiment for a private proposal', async () => {
    const proposal = await propose();
    const response = await fetch(`${baseUrl}/agent-org-proposals/${proposal.id}/experiment`, {
      method: 'POST', headers: { Authorization: `Bearer ${otherToken}`, ...capabilityHeader, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(response.status).toBe(404);
    expect((await proposals.findByIdAsync(proposal.id))?.status).toBe('proposed');
  });

  it('does not admit anonymous tool-install creation or evaluation reads through the old local bypass', async () => {
    expect((await fetch(`${baseUrl}/agent-org-proposals/tool-install`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    })).status).toBe(401);
    expect((await fetch(`${baseUrl}/agent-org-proposals/evaluations`)).status).toBe(401);
  });
});
