// Regression: Open accepts a durable editable draft; execution requires explicit Send.
import { createHmac } from 'node:crypto';
import type { Page, Response as UiResponse } from '@playwright/test';
import { test, expect, API, ENGINE, OwnedRecords } from './feature-test';
import { privateActor, shortNonce, sha256, withFixtureDb } from './helpers/w2-schedules-fixture';
import { ScriptedSessionTransport } from './helpers/session-transport-provider';
type Actor = Awaited<ReturnType<typeof privateActor>>;
type Row = Record<string, any>;
type Observation = { status: 'observed' | 'not_observed' | 'blocked'; [key: string]: string | number | boolean | null };
type TriggerContext = {
  page: Page; api: Actor['api']; manifest: Actor['manifest']; records: InstanceType<typeof OwnedRecords>;
  transport?: InstanceType<typeof ScriptedSessionTransport>; targetName: string; endpointName: string;
  targetId?: string; endpointId?: string; triggerId?: number; stages: { trigger: Observation };
};
test.use({ trace: 'off', screenshot: 'off', video: 'off' });

async function observeBehavior(read: () => Promise<boolean> | boolean, milliseconds: number): Promise<boolean> {
  const end = Date.now() + milliseconds;
  do {
    if (await read()) return true;
    if (Date.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(250, end - Date.now())));
  } while (Date.now() <= end);
  return false;
}


function triggerPermissionDenied(input: unknown): boolean {
  const queue: unknown[] = [input], seen = new Set<unknown>();
  for (let count = 0; queue.length && count < 32; count++) {
    const value = queue.shift();
    if (value == null || seen.has(value)) continue;
    seen.add(value);
    const error = typeof value === 'object' ? value as Record<string, unknown> : null;
    const message = typeof value === 'string' ? value : typeof error?.message === 'string' ? error.message : '';
    if (error?.code === 'EACCES' || error?.code === 'EPERM'
      || /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i.test(message)) return true;
    if (error?.cause) queue.push(error.cause);
    if (Array.isArray(error?.errors)) queue.push(...error.errors.slice(0, 32));
  }
  return false;
}


async function driveTriggerDraft(c: TriggerContext) {
  const { page, api, manifest, records } = c, out = c.stages.trigger;
  // Existing helper registers an authenticated loopback-only scripted provider,
  // waits for the owned credential-watcher bounce, and creates a no-tools profile.
  await records.open();
  c.transport = new ScriptedSessionTransport(api);
  const transport = c.transport;
  await transport.start(records.prefix);
  // Registration intentionally restarts the owned engine. Recreate the actual
  // renderer after that completed bounce so its initial catalog is current.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await records.open();
  const profile = await api.json<Row>(`/agent-configs/${encodeURIComponent(transport.profileId)}`);
  expect(profile.id === transport.profileId && profile.modelProvider === transport.providerId
    && profile.modelId === transport.modelId && profile.corePermissionsJson === '{"*":"deny"}',
  'Recon requires its exact loopback no-tools profile').toBe(true);

  const targetResponse = await api.fetch('/agent-schedules', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: c.targetName, scheduleType: 'once', enabled: false,
      prompt: `${c.targetName}: inspect the accepted synthetic event.`, agentConfigId: transport.profileId }) });
  expect(targetResponse.status, 'Recon inert schedule creation').toBe(201);
  const target = await targetResponse.json() as Row;
  c.targetId = String(target.id);
  expect(target.name === c.targetName && target.enabled === false && target.nextRunAt === null
    && target.createdByUserId === manifest.ownerUserId && target.agentConfigId === transport.profileId,
  'Recon schedule must remain disabled and owned').toBe(true);
  const endpointResponse = await api.fetch('/agent-webhooks', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: c.endpointName, eventTypes: ['smoke.push'], targetScheduledTaskId: c.targetId }) });
  expect(endpointResponse.status, 'Recon endpoint creation').toBe(201);
  const endpoint = await endpointResponse.json() as Row;
  c.endpointId = String(endpoint.id);
  expect(endpoint.name === c.endpointName && endpoint.targetScheduledTaskId === c.targetId
    && endpoint.createdByUserId === manifest.ownerUserId && typeof endpoint.secret === 'string'
    && /^[a-f0-9]{32}$/.test(endpoint.secret), 'Recon endpoint ownership and one-time synthetic authority').toBe(true);
  const payload = JSON.stringify({ event: 'smoke.push', summary: c.targetName, data: { marker: shortNonce() } });
  const receive = await fetch(`${API}/agent-webhooks/${encodeURIComponent(c.endpointId)}/receive`, {
    method: 'POST', headers: { 'content-type': 'application/json',
      'x-signature-sha256': `sha256=${createHmac('sha256', endpoint.secret).update(payload).digest('hex')}`,
      'x-webhook-delivery-id': `recon-${shortNonce()}` }, body: payload, signal: AbortSignal.timeout(20_000),
  });
  out.receiveHttpStatus = receive.status;
  if (receive.status !== 200) return;
  const queued = withFixtureDb(manifest, db => db.prepare('SELECT id,scheduled_task_id,triggered_by_user_id FROM pending_claude_triggers WHERE webhook_endpoint_id=?').all(c.endpointId));
  out.queuedCount = queued.length;
  if (queued.length !== 1) return;
  expect(queued[0].scheduled_task_id === c.targetId && queued[0].triggered_by_user_id === manifest.ownerUserId,
    'Recon refuses a foreign queued trigger').toBe(true);
  c.triggerId = Number(queued[0].id);
  const rows = await api.json<Row[]>('/claude-triggers');
  const trigger = rows.find(row => row.id === c.triggerId);
  out.authenticatedBinding = !!trigger && trigger.triggeredByUserId === manifest.ownerUserId
    && trigger.profileId === transport.profileId && trigger.openDraftBinding?.version === 1
    && /^[a-f0-9]{64}$/.test(trigger.openDraftBinding?.digest ?? '');
  if (!out.authenticatedBinding) return;
  const card = page.getByTestId(`pending-trigger-${c.triggerId}`);
  out.cardVisible = await observeBehavior(() => card.isVisible(), 20_000);
  if (!out.cardVisible) return;
  const open = card.getByRole('button', { name: 'Open', exact: true });
  out.openEnabled = await open.isEnabled();
  if (!out.openEnabled) return;
  let observedResponse: UiResponse | undefined, openRequests = 0;
  const onResponse = (response: UiResponse) => {
    if (new URL(response.url()).origin === API && new URL(response.url()).pathname === `/claude-triggers/${c.triggerId}/open-draft`
      && response.request().method() === 'POST') { observedResponse = response; openRequests++; }
  };
  page.on('response', onResponse);
  try {
    await open.click(); // Explicit Open; no direct service call or manufactured receipt.
    out.openResponseObserved = await observeBehavior(() => observedResponse !== undefined, 20_000);
    out.openResponseCount = openRequests;
    if (!observedResponse) return;
    out.openHttpStatus = observedResponse.status();
    if (observedResponse.status() !== 200) return;
    const opened = await observedResponse.json() as Row;
    out.readyBinding = opened.state === 'ready' && opened.triggerId === c.triggerId
      && opened.profileId === transport.profileId && typeof opened.sessionId === 'string'
      && typeof opened.draft === 'string' && opened.openDraftBinding?.digest === trigger!.openDraftBinding.digest;
    if (!out.readyBinding) return;
    const detail = await api.json<Row>(`/agent-sessions/${encodeURIComponent(opened.sessionId)}`);
    const session = detail.session ?? detail;
    const durable = withFixtureDb(manifest, db => db.prepare('SELECT * FROM pending_trigger_drafts WHERE owner_user_id=? AND origin_key=? AND trigger_id=?')
      .get(manifest.ownerUserId, API, c.triggerId));
    out.receiptJoined = !!durable && durable.state === 'ready' && durable.session_id === session.id
      && durable.profile_id === transport.profileId && durable.draft === opened.draft
      && durable.accepted_digest === opened.openDraftBinding.digest;
    expect(session.id === opened.sessionId && session.ownerUserId === manifest.ownerUserId
      && session.profileId === transport.profileId && session.name === c.targetName
      && typeof session.sdkSessionId === 'string' && typeof session.cwd === 'string'
      && (session.cwd === manifest.fixtureRoot || session.cwd.startsWith(`${manifest.fixtureRoot}/`)),
    'Recon may act only on its owned real session').toBe(true);
    records.remember(session);
    if (!out.receiptJoined) return;
    const editor = page.getByTestId('composer-input');
    out.openNavigated = await observeBehavior(() => new URLSearchParams(page.url().split('?')[1] ?? '').get('sessionId') === session.id, 15_000);
    out.composerVisible = await observeBehavior(() => editor.isVisible(), 15_000);
    if (!out.openNavigated || !out.composerVisible) return;
    const actualDraft = await editor.inputValue();
    out.draftMatches = actualDraft === opened.draft;
    out.draftSha256 = sha256(actualDraft);
    const beforeApi = Array.isArray(detail.messages) ? detail.messages : [];
    const beforeEngineResponse = await fetch(`${ENGINE}/session/${encodeURIComponent(session.sdkSessionId)}/message?directory=${encodeURIComponent(session.cwd)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
    expect(beforeEngineResponse.status, 'Recon engine history precondition').toBe(200);
    const beforeEngine = await beforeEngineResponse.json() as Row[];
    out.preSendApiInputs = beforeApi.filter((message: Row) => message.role === 'input').length;
    out.preSendEngineInputs = beforeEngine.filter(message => message.info?.role === 'user').length;
    out.preSendUserRequests = transport.turnLog.length;
    out.preSendAuxiliaryRequests = transport.auxiliaryRequests;
    expect(out.preSendApiInputs === 0 && out.preSendEngineInputs === 0 && transport.turnLog.length === 0
      && transport.auxiliaryRequests === 0 && transport.unexpected.length === 0 && transport.unauthorized === 0,
    'Recon refuses a session that executed before explicit Send').toBe(true);
    if (!out.draftMatches) return;

    // No-model fence: use the shipping picker, then independently read back the
    // persisted fixed model. An unavailable/incorrect selection NEVER sends.
    await page.getByTestId('session-actions').click();
    out.configurationOpened = await observeBehavior(() => page.getByTestId('chat-configuration-dialog').isVisible(), 10_000);
    if (!out.configurationOpened) { out.status = 'blocked'; return; }
    const picker = page.getByTestId('composer-model'), key = `${transport.providerId}/${transport.modelId}`;
    const catalog = await api.json<Row[]>('/agents/models/catalog');
    const scripted = catalog.filter(row => row.provider === transport.providerId && row.modelId === transport.modelId);
    out.scriptedCatalogRows = scripted.length;
    out.scriptedCatalogAvailable = scripted.length === 1 && scripted[0].available === true;
    out.scriptedCatalogAvailability = scripted.length === 1 ? String(scripted[0].available) : 'missing';
    out.scriptedOptionAvailable = await observeBehavior(() => picker.locator('option').evaluateAll((options, value) =>
      options.some(option => (option as HTMLOptionElement).value === value), key), 15_000);
    if (!out.scriptedOptionAvailable) { out.status = 'blocked'; return; }
    await picker.selectOption(key);
    const scope = page.getByTestId('model-session-default');
    out.fixedScopeOffered = await observeBehavior(() => scope.isVisible(), 10_000);
    if (!out.fixedScopeOffered) { out.status = 'blocked'; return; }
    await scope.click();
    out.fixedModelPersisted = await observeBehavior(async () => {
      const response = await api.json<Row>(`/agent-sessions/${encodeURIComponent(session.id)}`);
      const current = response.session ?? response;
      return current.id === session.id && current.ownerUserId === manifest.ownerUserId && current.profileId === transport.profileId
        && current.modelMode === 'fixed' && current.providerId === transport.providerId && current.modelId === transport.modelId;
    }, 15_000);
    if (!out.fixedModelPersisted) { out.status = 'blocked'; return; }
    // Choosing Session default closes/unmounts the model picker. Reopen the
    // actual dialog to read the selected value, then dismiss it before Send.
    await page.getByTestId('session-actions').click();
    out.configurationReadbackOpened = await observeBehavior(() => page.getByTestId('chat-configuration-dialog').isVisible(), 10_000);
    if (!out.configurationReadbackOpened) { out.status = 'blocked'; return; }
    const selectedModel = await picker.inputValue();
    out.scriptedUiModelReadback = selectedModel === key;
    await page.getByTestId('chat-configuration-dialog-close').click();
    await expect(page.getByTestId('chat-configuration-dialog')).toBeHidden();
    const prompt = `[smoke] recon edited draft ${shortNonce()}`, reply = `[smoke] recon scripted reply ${shortNonce()}`;
    await editor.fill(prompt);
    const current = await api.json<Row>(`/agent-sessions/${encodeURIComponent(session.id)}`);
    const last = current.session ?? current;
    expect(last.modelMode === 'fixed' && last.providerId === transport.providerId && last.modelId === transport.modelId
      && last.profileId === transport.profileId && last.ownerUserId === manifest.ownerUserId
      && selectedModel === key && process.env.RHYTHM_FEATURE_MODEL !== '1',
    'Hard no-model fence immediately before the only Send').toBe(true);
    transport.turn(prompt, reply, '', { hold: false });
    await page.getByTestId('composer-send').click();
    out.sendClicks = 1;
    out.scriptedTurnObserved = await observeBehavior(() => transport.turnLog.length > 0 && transport.activeTurns === 0, 45_000);
    out.userRequests = transport.turnLog.length;
    out.auxiliaryRequests = transport.auxiliaryRequests;
    expect(transport.unexpected.length === 0 && transport.unauthorized === 0 && transport.turnLog.length <= 1,
      'Recon refuses unscripted, unauthorized or duplicate model traffic').toBe(true);
    out.renderedReply = await observeBehavior(() => page.getByTestId('transcript').getByText(reply, { exact: true }).count().then(count => count === 1), 20_000);
    out.apiTranscriptJoined = await observeBehavior(async () => {
      const body = await api.json<Row>(`/agent-sessions/${encodeURIComponent(session.id)}`);
      return Array.isArray(body.messages) && body.messages.filter((message: Row) => message.role === 'input' && message.rawText === prompt).length === 1
        && body.messages.filter((message: Row) => message.role === 'output' && typeof message.rawText === 'string' && message.rawText.trim() === reply).length === 1;
    }, 20_000);
    const engineResponse = await fetch(`${ENGINE}/session/${encodeURIComponent(session.sdkSessionId)}/message?directory=${encodeURIComponent(session.cwd)}&limit=50`, { signal: AbortSignal.timeout(20_000) });
    expect(engineResponse.status, 'Recon engine transcript readback').toBe(200);
    const history = await engineResponse.json() as Row[];
    out.engineTranscriptJoined = history.some(message => message.info?.role === 'user' && message.parts?.some((part: Row) => part.type === 'text' && part.text === prompt))
      && history.some(message => message.info?.role === 'assistant' && message.info?.time?.completed
        && !message.info.error && message.parts?.some((part: Row) => part.type === 'text' && part.text?.trim() === reply));
    out.inputSha256 = sha256(prompt); out.replySha256 = sha256(reply);
    out.status = out.scriptedTurnObserved && out.renderedReply && out.apiTranscriptJoined && out.engineTranscriptJoined ? 'observed' : 'not_observed';
  } finally { page.off('response', onResponse); }
}

async function cleanupTriggerDraft(c: TriggerContext) {
  const { page, manifest, api } = c;
  await page.goto('rhythm://app/index.html#/tools/agent-tools');
  // Recover lost setup/Open acknowledgements by exact nonce-owned DB identities.
  // Never remove a durable pending_trigger_drafts receipt, even after success.
  const cleanup = withFixtureDb(manifest, db => {
    const schedules = db.prepare('SELECT id,created_by_user_id,agent_config_id,enabled FROM agent_scheduled_tasks WHERE name=?').all(c.targetName);
    const endpoints = db.prepare('SELECT id,created_by_user_id,target_scheduled_task_id FROM agent_webhook_endpoints WHERE name=?').all(c.endpointName);
    expect(schedules.length <= 1 && endpoints.length <= 1, 'Recon cleanup identities must be unique').toBe(true);
    const target = schedules[0], endpoint = endpoints[0];
    if (target) expect(target.created_by_user_id === manifest.ownerUserId && target.agent_config_id === c.transport?.profileId
      && target.enabled === 0, 'Recon cleanup refuses a changed schedule').toBe(true);
    if (endpoint) expect(endpoint.created_by_user_id === manifest.ownerUserId && endpoint.target_scheduled_task_id === target?.id,
      'Recon cleanup refuses a changed endpoint').toBe(true);
    const triggers = endpoint ? db.prepare('SELECT id,scheduled_task_id,triggered_by_user_id FROM pending_claude_triggers WHERE webhook_endpoint_id=?').all(endpoint.id) : [];
    for (const trigger of triggers) expect(trigger.scheduled_task_id === target?.id && trigger.triggered_by_user_id === manifest.ownerUserId,
      'Recon cleanup refuses a foreign trigger').toBe(true);
    const receipts = triggers.flatMap(trigger => db.prepare('SELECT * FROM pending_trigger_drafts WHERE owner_user_id=? AND origin_key=? AND trigger_id=?')
      .all(manifest.ownerUserId, API, trigger.id));
    if (receipts.some(receipt => receipt.state !== 'ready')) throw new Error('Recon Open remains uncertain; all owned resources retained');
    for (const receipt of receipts) {
      const session = db.prepare('SELECT id,name,owner_user_id,profile_id FROM agent_sessions WHERE id=?').get(receipt.session_id);
      expect(session?.name === c.targetName && session.owner_user_id === manifest.ownerUserId
        && session.profile_id === c.transport?.profileId && receipt.profile_id === c.transport?.profileId,
      'Recon cleanup refuses a changed accepted session').toBe(true);
    }
    const named = db.prepare('SELECT id,name,owner_user_id,profile_id FROM agent_sessions WHERE name=?').all(c.targetName);
    expect(named.length === receipts.length && named.every(row => row.owner_user_id === manifest.ownerUserId
      && row.profile_id === c.transport?.profileId && receipts.some(receipt => receipt.session_id === row.id)),
    'Recon cleanup requires the exact durable session receipt').toBe(true);
    return { target, endpoint, sessions: named };
  });
  for (const row of cleanup.sessions) c.records.remember({ id: String(row.id), name: String(row.name) });
  await c.records.cleanup({ keepDirectory: true });
  if (cleanup.endpoint) expect((await api.fetch(`/agent-webhooks/${encodeURIComponent(String(cleanup.endpoint.id))}`, { method: 'DELETE' })).status,
    'Recon exact endpoint cleanup').toBe(204);
  if (cleanup.target) expect((await api.fetch(`/agent-schedules/${encodeURIComponent(String(cleanup.target.id))}`, { method: 'DELETE' })).status,
    'Recon exact disabled schedule cleanup').toBe(204);
  if (c.transport) await c.transport.cleanup();
}

test('[AI GAP:pending-trigger-open-send] accepted webhook opens an owned editable draft without execution, then one explicit Send joins UI/API/engine @tier:no-model', async ({ page }, info) => {
  test.setTimeout(720_000);
  const { api, manifest } = await privateActor();
  expect(!manifest.syntheticActor?.modelLoan && process.env.RHYTHM_FEATURE_MODEL !== '1'
    && JSON.stringify(manifest.sandboxPorts) === JSON.stringify({ api: 4098, engine: 4097, gateway: 4099, relay: 4100 }),
  'The real fixture must be disposable, isolated and without a model loan').toBe(true);
  const records = new OwnedRecords(page, 'sessions', 'trigger-open-send');
  const nonce = shortNonce();
  const c: TriggerContext = { page, api, manifest, records,
    targetName: `${records.prefix} trigger ${nonce}`, endpointName: `${records.prefix} webhook ${nonce}`,
    stages: { trigger: { status: 'not_observed', sendClicks: 0 } } };
  let primary: unknown, cleanupError: unknown;
  try {
    await driveTriggerDraft(c);
    const out = c.stages.trigger;
    expect({ received: out.receiveHttpStatus, queued: out.queuedCount,
      authenticatedBinding: out.authenticatedBinding, cardVisible: out.cardVisible,
      openEnabled: out.openEnabled, openRequests: out.openResponseCount, openHttp: out.openHttpStatus,
      readyBinding: out.readyBinding, receiptJoined: out.receiptJoined, navigated: out.openNavigated,
      composerVisible: out.composerVisible, draftMatches: out.draftMatches,
      apiInputsBeforeSend: out.preSendApiInputs, engineInputsBeforeSend: out.preSendEngineInputs,
      userRequestsBeforeSend: out.preSendUserRequests, auxiliaryBeforeSend: out.preSendAuxiliaryRequests,
      actualUiModelOffered: out.scriptedOptionAvailable, persistedModel: out.fixedModelPersisted,
      actualUiModelReadback: out.scriptedUiModelReadback, sendClicks: out.sendClicks,
      userRequests: out.userRequests, completedTurn: out.scriptedTurnObserved, renderedReply: out.renderedReply,
      apiTranscript: out.apiTranscriptJoined, engineTranscript: out.engineTranscriptJoined, status: out.status },
    'Actual Open/prefill/no-execution and explicit Send must all succeed on the same owned session').toEqual({
      received: 200, queued: 1, authenticatedBinding: true, cardVisible: true, openEnabled: true,
      openRequests: 1, openHttp: 200, readyBinding: true, receiptJoined: true, navigated: true,
      composerVisible: true, draftMatches: true, apiInputsBeforeSend: 0, engineInputsBeforeSend: 0,
      userRequestsBeforeSend: 0, auxiliaryBeforeSend: 0, actualUiModelOffered: true, persistedModel: true,
      actualUiModelReadback: true, sendClicks: 1, userRequests: 1, completedTurn: true, renderedReply: true,
      apiTranscript: true, engineTranscript: true, status: 'observed',
    });
  } catch (error) { primary = error; }
  finally {
    if (!triggerPermissionDenied(primary)) {
      try { await cleanupTriggerDraft(c); } catch (error) { cleanupError = error; }
    }
    if (!triggerPermissionDenied(new AggregateError([primary, cleanupError]))) await info.attach('trigger-open-send-structure', {
      contentType: 'application/json', body: Buffer.from(JSON.stringify({ schemaVersion: 1, sourceRevision: manifest.sourceRevision,
        realApiAndEngine: true, scriptedModelWire: true, trigger: c.stages.trigger,
        cleanupComplete: cleanupError === undefined && !triggerPermissionDenied(primary) })),
    });
  }
  const errors = [primary, cleanupError].filter(value => value !== undefined);
  if (triggerPermissionDenied(new AggregateError(errors))) throw new Error(['Permission', 'denied: STOP; owned trigger fixture retained'].join(' '));
  if (errors.length) throw new AggregateError(errors, 'Trigger Open/Send behavior or exact owned cleanup failed');
});
