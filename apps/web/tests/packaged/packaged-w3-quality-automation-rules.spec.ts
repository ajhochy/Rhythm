import { test as unverified, type Request } from '@playwright/test';
import { test, expect, assertResponse, expectOwnedApiErrorLine, localRows, responseFor } from './feature-test';
import { manifestPathOrNull, privateActor, shortNonce, withFixtureDb } from './helpers/w2-schedules-fixture';

// The real Automations page against the real /automation-rules and /automation-catalog routes; nothing is routed.
// Not covered here (product gap, reported): an event receipt reaching agent dispatch. No packaged component drains
// pending_claude_triggers, so a rule/webhook event never becomes a session with the selected profile and payload.
type Rule = { id: string; name: string; source: string; triggerKey: string; triggerConfig: Record<string, unknown> | null;
  actionType: string; actionConfig: Record<string, unknown> | null; conditions: Array<{ field: string; operator: string; value: string }> | null;
  enabled: boolean; ownerId: number | null; matchCountLastRun: number };
type Task = { id: string; title: string; dueDate: string | null; scheduledDate: string | null; sourceType: string | null;
  sourceId: string | null; ownerId: number | null; status: string };

const title = '[AI GAP:automation-rules-schedule-actions] Automations page CRUD keeps nested trigger/action config and the paused flag through name-only, paused and title-clear edits, refuses invalid config with no write, and a Trigger runs the catalog auto_schedule action on the typed target day @tier:no-model';

const dayOffset = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
function nextWeekday(date: string, weekday: number) {
  let current = date;
  while (new Date(`${current}T00:00:00Z`).getUTCDay() !== weekday) current = dayOffset(current, 1);
  return current;
}
/** Everything a name-only edit must leave byte-identical. */
const durable = (rule: Rule) => JSON.stringify({ source: rule.source, triggerKey: rule.triggerKey, triggerConfig: rule.triggerConfig,
  actionType: rule.actionType, actionConfig: rule.actionConfig, conditions: rule.conditions, ownerId: rule.ownerId });

if (!manifestPathOrNull()) {
  unverified(title, () => { throw new Error('UNVERIFIED: explicit disposable synthetic actor manifest required'); });
} else test(title, async ({ page }) => {
  // Bugs caught: a name-only edit that drops config the builder does not expose (nested trigger/action
  // config, numeric offsets) or re-enables a paused rule; clearing the title template silently restoring the
  // old value or wiping sibling inputs; an invalid action config that still PATCHes or partially writes; the
  // catalog's auto_schedule inputs persisting but being ignored at execution (the typed "thursday" scheduled
  // a Monday — fixed in automation_engine_service.ts); and a UI delete that leaves the rule behind.
  test.setTimeout(240_000);
  const { manifest, api } = await privateActor();
  const nonce = shortNonce();
  const name = `[smoke] automation rules ${nonce}`;
  const titleTemplate = `${name} scheduled {{title}}`;
  const seedTitle = `${name} seed`;
  const ruleIds = new Set<string>();
  let seedTaskId: string | null = null;
  const writes: string[] = [];
  const onRequest = (request: Request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/automation-rules')) writes.push(`${request.method()} ${path}`);
  };
  page.on('request', onRequest);
  const readRule = (id: string) => api.json<Rule>(`/automation-rules/${id}`);
  const openPage = async () => {
    const listed = responseFor(page, 'GET', '/automation-rules');
    await page.goto('rhythm://app/index.html#/automations');
    await page.reload();
    await assertResponse(await listed, 'GET', '/automation-rules', 200);
    await expect(page.getByTestId('page-automations')).toBeVisible();
  };
  try {
    // The catalog exposes the schedule action and the inputs the builder offers for it.
    const actions = await api.json<Array<{ key: string; configSchema: { fields: string[] } }>>('/automation-catalog/actions');
    expect(actions.find(action => action.key === 'auto_schedule')?.configSchema.fields).toEqual(['titleTemplate', 'targetDay', 'dueDaysOffset']);

    // Create through the real builder.
    await openPage();
    await page.getByTestId(/^automations-(new|empty-create)$/).click();
    const builder = page.getByTestId('automations-builder-dialog');
    await builder.getByTestId('automation-name').fill(name);
    await builder.getByTestId('automation-source').selectOption('rhythm');
    await builder.getByTestId('automation-trigger').selectOption('rhythm.task_due');
    await builder.getByTestId('automation-add-condition').click();
    await builder.getByTestId('automation-condition-field-0').selectOption('title');
    await builder.getByTestId('automation-condition-operator-0').selectOption('contains');
    await builder.getByTestId('automation-condition-value-0').fill(nonce);
    await builder.getByTestId('automation-action').selectOption('auto_schedule');
    await builder.getByTestId('automation-title-template').fill(titleTemplate);
    await builder.getByTestId('automation-target-day').fill('thursday');
    const creating = responseFor(page, 'POST', '/automation-rules');
    await builder.getByTestId('automation-builder-submit').click();
    const createdResponse = await creating;
    await assertResponse(createdResponse, 'POST', '/automation-rules', 201);
    const created = await createdResponse.json() as Rule;
    ruleIds.add(created.id);
    expect(created).toMatchObject({ name, source: 'rhythm', triggerKey: 'rhythm.task_due', actionType: 'auto_schedule', enabled: true,
      ownerId: manifest.ownerUserId, actionConfig: expect.objectContaining({ titleTemplate, targetDay: 'thursday' }),
      conditions: [{ field: 'title', operator: 'contains', value: nonce }] });
    const id = created.id;

    // Another client (the rhythm MCP automation tools write this route too) stores config the builder never shows.
    const nested = await api.fetch(`/automation-rules/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ triggerConfig: { daysBeforeDue: 7, smoke: { nonce, keep: [1, { deep: true }] } },
        actionConfig: { ...created.actionConfig, dueDaysOffset: 1, smoke: { nonce, nested: ['a', { b: 2 }] } } }) });
    expect(nested.status).toBe(200);
    const baseline = await readRule(id);
    expect(baseline.actionConfig).toMatchObject({ dueDaysOffset: 1, targetDay: 'thursday', titleTemplate });
    writes.length = 0;

    // Name-only edit in the Edit dialog: everything else, including the enabled flag, is byte-identical.
    await openPage();
    await page.getByTestId(`automation-rule-${id}`).click();
    await page.getByTestId(`automation-edit-${id}`).click();
    // The dialog hydrates its draft from the rule after opening; edit only the hydrated draft.
    await expect(builder.getByTestId('automation-name')).toHaveValue(name);
    await builder.getByTestId('automation-name').fill(`${name} renamed`);
    const renaming = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await builder.getByTestId('automation-builder-submit').click();
    await assertResponse(await renaming, 'PATCH', `/automation-rules/${id}`, 200);
    const renamed = await readRule(id);
    expect(renamed).toMatchObject({ name: `${name} renamed`, enabled: true });
    expect(durable(renamed)).toBe(durable(baseline));

    // A paused rule edited inline stays paused, with its config intact, after a fresh document.
    const pausing = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await page.getByTestId(`automation-enabled-${id}`).click(); // controlled by the saved rule: it flips only after the PATCH lands
    await assertResponse(await pausing, 'PATCH', `/automation-rules/${id}`, 200);
    expect((await pausing).request().postDataJSON()).toEqual({ enabled: false });
    // The inline editor re-reads the updated rule; edit only after that render.
    await expect(page.getByTestId(`automation-enabled-${id}`)).not.toBeChecked();
    const inline = page.getByTestId('automation-direct-editor');
    await expect(inline.getByTestId('automation-name')).toHaveValue(`${name} renamed`);
    await inline.getByTestId('automation-name').fill(`${name} paused edit`);
    const pausedEdit = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await inline.getByTestId('automation-builder-submit').click();
    await assertResponse(await pausedEdit, 'PATCH', `/automation-rules/${id}`, 200);
    await openPage();
    const paused = await readRule(id);
    expect(paused).toMatchObject({ name: `${name} paused edit`, enabled: false });
    expect(durable(paused)).toBe(durable(baseline));
    await page.getByTestId(`automation-rule-${id}`).click();
    await expect(page.getByTestId('automation-inspector')).toContainText('Paused');
    await expect(page.getByTestId(`automation-enabled-${id}`)).not.toBeChecked();

    // Explicitly clearing the title template persists the empty value and nothing else.
    await expect(inline.getByTestId('automation-title-template')).toHaveValue(titleTemplate);
    await inline.getByTestId('automation-title-template').fill('');
    const clearing = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await inline.getByTestId('automation-builder-submit').click();
    await assertResponse(await clearing, 'PATCH', `/automation-rules/${id}`, 200);
    const cleared = await readRule(id);
    expect(cleared.actionConfig).toEqual({ ...baseline.actionConfig, titleTemplate: '' });
    expect(cleared).toMatchObject({ enabled: false, triggerConfig: baseline.triggerConfig, conditions: baseline.conditions });

    // Invalid config: the inline editor refuses a notification with no message and sends nothing.
    const beforeInvalid = writes.length;
    await inline.getByTestId('automation-action').selectOption('send_notification');
    await inline.getByTestId('automation-builder-submit').click();
    await expect(inline.getByRole('alert')).toHaveText('Enter a message template.');
    expect(writes.slice(beforeInvalid), 'a refused draft must not PATCH').toEqual([]);
    // The server is authoritative too: an unknown action is a 400 with no partial write.
    expectOwnedApiErrorLine(`[api_server] [ERROR] Handled BAD_REQUEST PATCH /automation-rules/${id} — actionType is invalid { authUserId: ${manifest.ownerUserId} }`);
    const invalid = await api.fetch(`/automation-rules/${id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: `${name} invalid`, actionType: 'teleport', actionConfig: { titleTemplate: 'never' } }) });
    expect(invalid.status).toBe(400);
    expect(durable(await readRule(id))).toBe(durable(cleared));
    expect((await readRule(id)).name).toBe(`${name} paused edit`);

    // Restore the template, re-enable, then run the action through the page's Trigger.
    await openPage();
    await page.getByTestId(`automation-rule-${id}`).click();
    await expect(inline.getByTestId('automation-title-template')).toHaveValue('');
    await inline.getByTestId('automation-title-template').fill(titleTemplate);
    const restoring = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await inline.getByTestId('automation-builder-submit').click();
    await assertResponse(await restoring, 'PATCH', `/automation-rules/${id}`, 200);
    const enabling = responseFor(page, 'PATCH', `/automation-rules/${id}`);
    await page.getByTestId(`automation-enabled-${id}`).click();
    await assertResponse(await enabling, 'PATCH', `/automation-rules/${id}`, 200);
    await expect(page.getByTestId(`automation-enabled-${id}`)).toBeChecked();
    const armed = await readRule(id);
    expect(armed).toMatchObject({ enabled: true, actionConfig: { ...baseline.actionConfig, titleTemplate } });

    const dueDate = dayOffset(new Date().toISOString().slice(0, 10), 2);
    const seeded = await api.fetch('/tasks', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: seedTitle, dueDate }) });
    expect(seeded.status).toBe(201);
    const seed = await seeded.json() as Task;
    seedTaskId = seed.id;
    expect(seed).toMatchObject({ title: seedTitle, dueDate, ownerId: manifest.ownerUserId });
    // Trigger evaluates every enabled Rhythm rule; refuse to execute anyone else's actions.
    expect(localRows("SELECT id FROM automation_rules WHERE enabled=1 AND source='rhythm'"),
      'UNVERIFIED: a foreign enabled Rhythm rule would also execute on Trigger').toEqual([{ id }]);
    const triggering = responseFor(page, 'POST', `/automation-rules/${id}/resync`);
    await page.getByTestId(`automation-resync-${id}`).click();
    const triggered = await triggering;
    await assertResponse(triggered, 'POST', `/automation-rules/${id}/resync`, 200);
    expect(await triggered.json()).toMatchObject({ source: 'rhythm', matchedRuleCount: 1, executedActionCount: 1 });
    await expect(page.getByTestId(`automation-resync-result-${id}`)).toHaveText('1 matched last run');
    const scheduled = (await api.json<Task[]>('/tasks?status=all')).filter(task => task.sourceType === 'automation_rule' && task.sourceId?.startsWith(`${id}:`));
    const expectedDue = dayOffset(dueDate, 1);
    expect(scheduled).toEqual([expect.objectContaining({ title: `${name} scheduled ${seedTitle}`, dueDate: expectedDue,
      scheduledDate: nextWeekday(expectedDue, 4), ownerId: manifest.ownerUserId, status: 'open' })]);
    expect((await readRule(id)).matchCountLastRun).toBe(1);

    // Delete through the confirm dialog: gone from the durable list.
    const deleting = responseFor(page, 'DELETE', `/automation-rules/${id}`);
    await page.getByTestId(`automation-delete-${id}`).click();
    await page.getByTestId('automation-delete-confirm').click();
    await assertResponse(await deleting, 'DELETE', `/automation-rules/${id}`, 204);
    expect((await api.json<Rule[]>('/automation-rules')).map(rule => rule.id)).not.toContain(id);
    expect(localRows('SELECT id FROM automation_rules WHERE id=?', id)).toEqual([]);
    await expect(page.getByTestId(`automation-rule-${id}`)).toHaveCount(0);
  } finally {
    page.off('request', onRequest);
    const errors: string[] = [];
    await page.goto('rhythm://app/index.html#/tasks').catch(() => {});
    for (const row of localRows('SELECT id,owner_id,name FROM automation_rules WHERE substr(name,1,?)=?', name.length, name)) ruleIds.add(String(row.id));
    for (const id of ruleIds) {
      try {
        const rows = localRows('SELECT owner_id,name FROM automation_rules WHERE id=?', id);
        if (!rows.length) continue;
        if (rows[0].owner_id !== manifest.ownerUserId || !String(rows[0].name).startsWith(name)) throw new Error(`foreign rule ${id}`);
        const removed = await api.fetch(`/automation-rules/${id}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`rule delete returned ${removed.status}`);
      } catch (error) { errors.push(`rule: ${String(error)}`); }
    }
    for (const task of localRows('SELECT id,owner_id,title FROM tasks WHERE substr(title,1,?)=?', name.length, name)) {
      try {
        if (task.owner_id !== manifest.ownerUserId) throw new Error(`foreign task ${task.id}`);
        const removed = await api.fetch(`/tasks/${task.id}`, { method: 'DELETE' });
        if (removed.status !== 204) throw new Error(`task delete returned ${removed.status}`);
      } catch (error) { errors.push(`task: ${String(error)}`); }
    }
    try {
      // Only the seed task's own due signal; signals Trigger generated for other fixture tasks are not ours.
      if (seedTaskId) withFixtureDb(manifest, db => {
        for (const row of db.prepare("SELECT id,payload_json FROM automation_signals WHERE provider='rhythm' AND external_id=?").all(seedTaskId)) {
          if (!String(row.payload_json).includes(nonce)) throw new Error('foreign signal');
          db.prepare('DELETE FROM automation_signals WHERE id=?').run(row.id);
        }
      });
    } catch (error) { errors.push(`signals: ${String(error)}`); }
    expect(localRows('SELECT id FROM tasks WHERE substr(title,1,?)=?', name.length, name)).toEqual([]);
    expect(errors, 'strict nonce-owned cleanup').toEqual([]);
  }
});
