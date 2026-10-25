import { expect, test } from './feature-test';

test('[AI tools] an unavailable real host cannot create a pinned dead shortcut @tier:no-model', async ({ page }) => {
  test.skip(
    process.env.RHYTHM_HERMES_ENABLED !== '0',
    'Run this real packaged-host case with RHYTHM_HERMES_ENABLED=0.',
  );

  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  await expect(page.getByTestId('agent-tools-catalog')).toBeVisible();

  const hermes = page.getByTestId('agent-tool-hermes');
  await expect(hermes.getByText('Not available in this version of Rhythm.')).toBeVisible();
  await expect(hermes.getByRole('button', { name: 'Open' })).toBeDisabled();
  // Bug caught: a genuinely disabled Hermes host still left a pin control able to create a dead shortcut.
  await expect(
    hermes.getByTestId('agent-tool-pin-hermes'),
    'Only wired hosts are pinnable; an unavailable host must not create a dead shortcut.',
  ).toBeDisabled();
});
