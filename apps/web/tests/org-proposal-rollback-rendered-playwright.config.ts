import { defineConfig } from '@playwright/test';
import existing from './org-evaluation-rendered-playwright.config';

// Reuses the existing controlled live-renderer server/port; parent serializes it.
export default defineConfig(existing, { testMatch: 'org-proposal-rollback-rendered.spec.ts' });
