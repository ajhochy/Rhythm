import { defineConfig } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import packaged from './packaged-playwright.config';

const noModelTag = /@tier:no-model\b/;
const paidModelTag = /@tier:paid-model\b/;
const diagnosticMode = process.env.RHYTHM_PACKAGED_NON_QUALIFYING === '1';
const aiReportRoot = diagnosticMode ? 'playwright-report/diagnostic/ai-behavior' : 'playwright-report/ai-behavior';
const aiReceiptPath = diagnosticMode ? 'test-results/diagnostic/ai-behavior.json' : 'test-results/ai-behavior.json';
const htmlReportTitle = diagnosticMode ? 'NOT A QUALIFICATION RUN' : undefined;
const aiTestMatch = [
  'packaged-ai-*.spec.ts',
  'packaged-zz-ai-coverage-gaps.spec.ts',
  'packaged-sessions.spec.ts',
  'packaged-session-project-scope.spec.ts',
  'packaged-conversation.spec.ts',
  'packaged-rhythm-primary-chat.spec.ts',
  'packaged-coordinator-*.spec.ts',
  'packaged-session-transport-*.spec.ts',
  'packaged-w2-*.spec.ts',
  'packaged-w3-*.spec.ts',
  'packaged-w4-*.spec.ts', 'packaged-w5-*.spec.ts', 'packaged-w6-*.spec.ts', 'packaged-w7-*.spec.ts',
  'packaged-approval-expiry.spec.ts',
  'packaged-model-router.spec.ts',
];
if (diagnosticMode) aiTestMatch.push('packaged-diagnostic-usage-known-input.spec.ts');

// Includes explicit failing coverage gaps. Never report only the runnable subset as full AI qualification.
export default defineConfig({
  ...packaged,
  testMatch: aiTestMatch,
  metadata: {
    rhythmRunClassification: diagnosticMode ? 'diagnostic' : 'qualification',
    rhythmNonQualifying: diagnosticMode ? 'true' : 'false',
    rhythmReportRoot: aiReportRoot,
    rhythmReportReceipt: aiReceiptPath,
  },
  projects: [
    { name: 'no-model', testMatch: aiTestMatch, grep: noModelTag },
    { name: 'paid-model', testMatch: aiTestMatch, grep: paidModelTag },
  ],
  // One adapter owns all sinks, so callback order cannot expose CROSS-01 before redaction.
  reporter: [[fileURLToPath(new URL('./helpers/cross-01-privacy-reporter.ts', import.meta.url)), {
    configDir: fileURLToPath(new URL('.', import.meta.url)),
    jsonOutputFile: fileURLToPath(new URL(`../../${aiReceiptPath}`, import.meta.url)),
    htmlOutputFolder: fileURLToPath(new URL(`../../${aiReportRoot}`, import.meta.url)),
    htmlReportTitle,
  }]],
});
