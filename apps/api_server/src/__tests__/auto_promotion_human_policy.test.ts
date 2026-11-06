import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrations';
import { setDb } from '../database/db';
import { PromotionTrustStateRepository } from '../repositories/promotion_trust_state_repository';
import { AutoPromotionSettingsService, AUTO_PROMOTION_CONFIRMATION_VALUE } from '../services/auto_promotion_settings_service';

let db: Database.Database;
let previousDb: Database.Database | null;
let repo: PromotionTrustStateRepository;
let service: AutoPromotionSettingsService;

beforeEach(async () => {
  db = new Database(':memory:');
  runMigrations(db);
  previousDb = setDb(db);
  repo = new PromotionTrustStateRepository(db);
  await repo.recordEligibilityAsync({ totalVerified: 20, totalRegressions: 0, autoPromotionEligible: true });
  // A feature flag and strong experiment history still convey no human decision.
  service = new AutoPromotionSettingsService(repo, () => true);
});
afterEach(() => { setDb(previousDb); db.close(); });
const raw = () => db.prepare('SELECT * FROM promotion_trust_state').all();

describe('O9 global settings cannot replace exact human approval', () => {
  it('reports automatic application unavailable without rewriting historic trust or consent', async () => {
    await repo.enableAutoPromotionAsync('2026-11-01T00:00:00.000Z');
    const before = raw();
    const state = await service.getStateAsync();
    expect(state.availability).toBe(false);
    expect(state.state).toMatchObject({ autoPromotionEnabled: true, totalVerified: 20 });
    expect(raw()).toEqual(before);
  });

  it('refuses fresh globally confirmed enable without changing durable consent', async () => {
    const before = raw();
    await expect(service.setEnabledAsync(true, AUTO_PROMOTION_CONFIRMATION_VALUE))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/human approval/i) });
    expect(raw()).toEqual(before);
  });

  it('refuses re-enabling old consent and preserves its original timestamp', async () => {
    await repo.enableAutoPromotionAsync('2026-11-01T00:00:00.000Z');
    const before = raw();
    await expect(service.setEnabledAsync(true, AUTO_PROMOTION_CONFIRMATION_VALUE))
      .rejects.toMatchObject({ statusCode: 409 });
    expect(raw()).toEqual(before);
  });

  it('keeps explicit removal of the historical preference available without granting application', async () => {
    await repo.enableAutoPromotionAsync('2026-11-01T00:00:00.000Z');
    await expect(service.setEnabledAsync(false, undefined)).rejects.toMatchObject({ statusCode: 403 });
    expect((await repo.getSingletonAsync()).autoPromotionEnabled).toBe(true);
    const state = await service.setEnabledAsync(false, AUTO_PROMOTION_CONFIRMATION_VALUE);
    expect(state).toMatchObject({ availability: false, state: { autoPromotionEnabled: false } });
  });
});
