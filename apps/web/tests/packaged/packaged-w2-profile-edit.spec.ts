import { randomUUID } from 'node:crypto';
import { test as unverified, type Page } from '@playwright/test';
import { test, expect, responseFor, assertResponse, reloadJsonFor, localRows } from './feature-test';
import { W2Profiles, w2AssertOwner, w2EnsureRhythmMcp, w2Fixture, w2SettingsGroup, w2SettingsList,
  type W2Json } from './helpers/w2-memory-shared';

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const editTitle = '[AI GAP:profile-edit-and-capabilities] a three-field edit PATCHes only those fields, keeps unrelated rules, and "All skills" inheritance survives reload @tier:no-model';
const mcpTitle = '[AI GAP:mcp-profile-scope] an existing profile moves selected → all → none → selected MCP scope through saves and reloads @tier:no-model';

async function openProfile(page: Page, id: string) {
  await page.goto('rhythm://app/index.html#/profiles');
  await expect(page.getByTestId('profile-create')).toBeVisible();
  const { response, body } = await reloadJsonFor<W2Json[]>(page, '/agent-configs');
  await assertResponse(response, 'GET', '/agent-configs', 200);
  expect(body.some(row => row.id === id), 'the owned profile must be in the real rail').toBe(true);
  const row = page.getByTestId(`profile-${id}`);
  await row.click();
  await expect(row).toHaveAttribute('aria-selected', 'true');
}

async function save(page: Page, id: string) {
  const pending = responseFor(page, 'PATCH', `/agent-configs/${encodeURIComponent(id)}`);
  await page.getByTestId('profile-save').click();
  const response = await pending;
  await assertResponse(response, 'PATCH', `/agent-configs/${encodeURIComponent(id)}`, 200);
  return response.request().postDataJSON() as W2Json;
}

const skillRadio = (page: Page, name: 'All skills' | 'Selected skills' | 'No skills') =>
  page.getByRole('radio', { name: new RegExp(`^${name}`) });

if (!manifestPath) {
  for (const title of [editTitle, mcpTitle])
    unverified(title, () => { throw new Error('UNVERIFIED: exact disposable synthetic actor manifest required'); });
} else {
  test(editTitle, async ({ page }) => {
    // Bug caught: the changed-field editor re-sends untouched fields (clobbering newer values), a
    // single permission edit rewrites sibling rules, or "All skills" is saved/reloaded as a list.
    const { manifest, api } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    const nonce = randomUUID().slice(0, 8);
    const profiles = new W2Profiles(api, `[smoke] w2 profile edit ${nonce} `);
    const errors: string[] = [];
    const prompt = `w2 untouched prompt ${nonce}`;
    try {
      const created = await profiles.create('original', { systemPrompt: prompt,
        corePermissionsJson: JSON.stringify({ edit: 'deny', bash: 'ask' }), allowedMcpsJson: '[]', allowedSkillsJson: '[]' });
      const id = String(created.id);
      const renamed = `${profiles.prefix}renamed`;
      await openProfile(page, id);

      await w2SettingsGroup(page, 'Identity & instructions');
      await expect(page.getByTestId('profile-system-prompt')).toHaveValue(prompt);
      await page.getByTestId('profile-label').fill(renamed);
      await w2SettingsGroup(page, 'Permissions');
      await expect(page.getByTestId('permission-edit')).toHaveValue('deny');
      await expect(page.getByTestId('permission-bash')).toHaveValue('ask');
      await page.getByTestId('permission-bash').selectOption('deny');
      await w2SettingsGroup(page, 'Allowed skills');
      await expect(skillRadio(page, 'No skills')).toBeChecked();
      await skillRadio(page, 'All skills').check();

      const body = await save(page, id);
      profiles.relabel(id, renamed);
      expect(Object.keys(body).sort(), 'only the three edited fields (plus the CAS revision) may be sent')
        .toEqual(['allowedSkillsJson', 'corePermissionsJson', 'expectedRevision', 'label']);
      expect(body).toMatchObject({ label: renamed, allowedSkillsJson: null, expectedRevision: created.revision });
      expect(JSON.parse(String(body.corePermissionsJson))).toEqual({ edit: 'deny', bash: 'deny' });

      const persisted = await api.json<W2Json>(`/agent-configs/${encodeURIComponent(id)}`);
      expect(persisted).toMatchObject({ id, label: renamed, systemPrompt: prompt, allowedMcpsJson: '[]', allowedSkillsJson: null,
        modelProvider: created.modelProvider ?? null, modelId: created.modelId ?? null, enabled: true, sessionSelectable: true });
      expect(JSON.parse(String(persisted.corePermissionsJson))).toEqual({ edit: 'deny', bash: 'deny' });
      expect(localRows('SELECT label,system_prompt,allowed_mcps_json,allowed_skills_json,core_permissions_json FROM agent_configs WHERE id=?', id))
        .toEqual([{ label: renamed, system_prompt: prompt, allowed_mcps_json: '[]', allowed_skills_json: null,
          core_permissions_json: persisted.corePermissionsJson }]);

      await openProfile(page, id);
      await w2SettingsGroup(page, 'Identity & instructions');
      await expect(page.getByTestId('profile-label')).toHaveValue(renamed);
      await expect(page.getByTestId('profile-system-prompt')).toHaveValue(prompt);
      await w2SettingsGroup(page, 'Permissions');
      await expect(page.getByTestId('permission-bash')).toHaveValue('deny');
      await expect(page.getByTestId('permission-edit')).toHaveValue('deny');
      await w2SettingsGroup(page, 'Allowed skills');
      await expect(skillRadio(page, 'All skills'), 'inherited skill scope must reload as inherited').toBeChecked();
      await expect(page.getByTestId('profile-save')).toBeVisible();
    } finally {
      await profiles.cleanup(errors);
      expect(errors).toEqual([]);
    }
  });

  test(mcpTitle, async ({ page }) => {
    // Bug caught: a later scope change resurrects an earlier tool list, "All" is saved as an
    // explicit list, or "None" collapses to inherited (null) and silently grants every tool.
    const { manifest, api, token } = w2Fixture(manifestPath);
    await w2AssertOwner(api, manifest);
    await w2EnsureRhythmMcp(page, token);
    const servers = await api.json<W2Json[]>('/opencode/mcp');
    expect(servers.find(item => item.name === 'rhythm')).toMatchObject({ status: 'connected',
      tools: expect.arrayContaining(['rhythm_ping', 'rhythm_list_tasks']) });
    const nonce = randomUUID().slice(0, 8);
    const profiles = new W2Profiles(api, `[smoke] w2 mcp lifecycle ${nonce} `);
    const errors: string[] = [];
    try {
      const created = await profiles.create('scope', { allowedMcpsJson: JSON.stringify({ rhythm: ['rhythm_ping'] }),
        corePermissionsJson: null, allowedSkillsJson: '[]' });
      const id = String(created.id);
      const stored = () => {
        const [row] = localRows('SELECT allowed_mcps_json FROM agent_configs WHERE id=?', id);
        return row.allowed_mcps_json === null ? null : JSON.parse(String(row.allowed_mcps_json));
      };
      const openMcps = async () => {
        await openProfile(page, id);
        await w2SettingsGroup(page, 'MCPs');
      };
      const pick = async (tool: string) => {
        await w2SettingsList(page);
        await page.getByTestId('profile-mcp-filter').fill(tool);
        return page.getByTestId('profile-capability-catalog').getByTestId(`mcp-rhythm-${tool}`);
      };
      const steps: Array<{ mode: 'all' | 'none' | 'selected'; expected: unknown; tool?: string }> = [
        { mode: 'all', expected: null },
        { mode: 'none', expected: [] },
        { mode: 'selected', expected: { rhythm: ['rhythm_list_tasks'] }, tool: 'rhythm_list_tasks' },
      ];

      await openMcps();
      await expect(page.getByTestId('profile-mcp-mode-selected')).toBeChecked();
      await expect(await pick('rhythm_ping')).toBeChecked();
      for (const step of steps) {
        await page.getByTestId(`profile-mcp-mode-${step.mode}`).check();
        if (step.tool) await (await pick(step.tool)).check();
        const body = await save(page, id);
        expect(Object.keys(body).sort(), `${step.mode}: only the MCP scope may be sent`).toEqual(['allowedMcpsJson', 'expectedRevision']);
        expect(body.allowedMcpsJson === null ? null : JSON.parse(String(body.allowedMcpsJson))).toEqual(step.expected);
        const detail = await api.json<W2Json>(`/agent-configs/${encodeURIComponent(id)}`);
        expect(detail.allowedMcpsJson === null ? null : JSON.parse(String(detail.allowedMcpsJson))).toEqual(step.expected);
        expect(stored()).toEqual(step.expected);
        await openMcps();
        await expect(page.getByTestId(`profile-mcp-mode-${step.mode}`), `${step.mode} must survive reload`).toBeChecked();
        if (step.tool) {
          await expect(await pick(step.tool)).toBeChecked();
          await expect(await pick('rhythm_ping'), 'an earlier selection must not be resurrected').not.toBeChecked();
        }
      }
    } finally {
      await profiles.cleanup(errors);
      expect(errors).toEqual([]);
    }
  });
}
