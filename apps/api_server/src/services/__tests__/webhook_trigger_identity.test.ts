import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';
import { createHumanApplierFixture } from '../../__tests__/helpers/org_proposal_human_applier_fixture';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
vi.mock('../opencode_engine',()=>({opencodeClient:{isReady:false,hasOwnedEngine:false,reloadConfig:vi.fn(async()=> true)}}));
import { runMigrations } from '../../database/migrations';
import { setDb } from '../../database/db';
import { AgentCookbookRepository } from '../../repositories/agent_cookbook_repository';
import { AgentWebhookEndpointsRepository } from '../../repositories/agent_webhook_endpoints_repository';
import { AgentOrgProposalsRepository } from '../../repositories/agent_org_proposals_repository';
import { applyWebhookWiring } from '../generators/webhook_wiring_generator';

describe('webhook proposal trigger identity', () => {
  it('creates the exact reviewed trigger even when the human review title differs', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const previous = setDb(db);
    const humanFixture = await createHumanApplierFixture();
    const roles=join(humanFixture.root,'roles');mkdirSync(roles,{mode:0o700});vi.stubEnv('MCP_ROLES_DIR',roles);
    await humanFixture.registerAll();
    try {
      const recipe = await new AgentCookbookRepository().createAsync({ title: 'Owned target',
        stepsJson: '["Reply ROUTED_OK"]' });
      const proposal = await new AgentOrgProposalsRepository().createAsync({
        kind: 'webhook-wiring', risk: 'high', status: 'proposed',
        title: 'Add an inbound review hook for repeated work',
        provenanceJson: JSON.stringify({securityNote:'Exact reviewed inbound webhook target'}),
        targetRef: 'webhook:Owned endpoint',
        changeJson: JSON.stringify({ triggerSource: 'Owned endpoint', targetRecipeId: recipe.id,
          eventTypes: ['evaluation.probe'] }),
      });
      await humanFixture.apply(proposal);
      const rows = await new AgentWebhookEndpointsRepository().listAsync();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'Owned endpoint', targetRecipeId: recipe.id });
    } finally {
      humanFixture.dispose();vi.unstubAllEnvs();
      setDb(previous);
      db.close();
    }
  });

  it('rejects a trigger source that does not match the reviewed target before creating an endpoint', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const previous = setDb(db);
    const humanFixture = await createHumanApplierFixture();
    const roles=join(humanFixture.root,'roles');mkdirSync(roles,{mode:0o700});vi.stubEnv('MCP_ROLES_DIR',roles);
    await humanFixture.registerAll();
    try {
      const recipe = await new AgentCookbookRepository().createAsync({ title: 'Owned target',
        stepsJson: '["Reply ROUTED_OK"]' });
      const proposal = await new AgentOrgProposalsRepository().createAsync({
        kind: 'webhook-wiring', risk: 'high', status: 'proposed', title: 'Readable review title',
        provenanceJson: JSON.stringify({securityNote:'Exact reviewed inbound webhook target'}),
        targetRef: 'webhook:Expected endpoint',
        changeJson: JSON.stringify({ triggerSource: 'Different endpoint', targetRecipeId: recipe.id }),
      });
      await expect(humanFixture.apply(proposal)).rejects.toThrow(/trigger source differs/);
      expect(await new AgentWebhookEndpointsRepository().listAsync()).toHaveLength(0);
    } finally {
      humanFixture.dispose();vi.unstubAllEnvs();
      setDb(previous);
      db.close();
    }
  });
});
