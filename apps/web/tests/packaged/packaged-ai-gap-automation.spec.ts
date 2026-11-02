import { randomUUID } from 'node:crypto';
import { test as unverified, type WebSocket } from '@playwright/test';
import {
  test,
  expect,
  API,
  ENGINE,
  responseFor,
  assertResponse,
  type ObservedApi,
  type Row,
} from './feature-test';

type Command = { name: string; description?: string | null; template?: string; managed?: boolean };
type CommandContent = { name: string; template: string; frontmatter: { description?: string } };
type EngineMessage = {
  info: { role: string; providerID?: string; modelID?: string };
  parts: Array<{ type: string; text?: string }>;
};
type OutgoingFrame = {
  v?: number;
  type?: string;
  id?: string;
  command?: string;
  arguments?: string;
  data?: string;
};

const manifestPath = process.env.RHYTHM_QUALIFICATION_FIXTURE_MANIFEST;
const title = '[AI coverage] commands: saved playbook reloads into the real catalog and selected command executes @tier:paid-model';

function modelOptIn() {
  expect(process.env.RHYTHM_FEATURE_MODEL, 'UNVERIFIED: command execution requires RHYTHM_FEATURE_MODEL=1').toBe('1');
}

function parseOutgoingFrame(payload: string | Buffer): OutgoingFrame | undefined {
  try {
    const parsed: unknown = JSON.parse(String(payload));
    return typeof parsed === 'object' && parsed !== null ? parsed as OutgoingFrame : undefined;
  } catch {
    return undefined;
  }
}

async function engineCommand(name: string): Promise<Command | undefined> {
  const response = await fetch(`${ENGINE}/command`, { signal: AbortSignal.timeout(20_000) });
  expect(response.status, 'real engine command catalog').toBe(200);
  const commands = await response.json() as Command[];
  expect(Array.isArray(commands), 'real engine command catalog body').toBe(true);
  return commands.find((command) => command.name === name);
}

async function engineMessages(row: Row, directory: string): Promise<EngineMessage[]> {
  expect(typeof row.sdkSessionId, 'owned session must have a real engine identity').toBe('string');
  const response = await fetch(
    `${ENGINE}/session/${encodeURIComponent(String(row.sdkSessionId))}/message?directory=${encodeURIComponent(directory)}&limit=50`,
    { signal: AbortSignal.timeout(20_000) },
  );
  expect(response.status, 'real engine command transcript').toBe(200);
  return await response.json() as EngineMessage[];
}

if (!manifestPath) {
  unverified(title, () => {
    throw new Error('UNVERIFIED: an explicit disposable synthetic actor manifest is required for managed command qualification');
  });
} else {
  test(title, async ({ page, sessions }) => {
    // Catches a saved catalog entry that renders but is sent as session.input instead of executing through the engine command path.
    test.setTimeout(240_000);
    modelOptIn();

    const nonce = randomUUID().replaceAll('-', '');
    const name = `smoke-command-${nonce}`;
    const description = `[smoke] durable command ${nonce}`;
    const argument = `argument-${nonce}`;
    const template = `[smoke] command ${nonce}. The caller supplied this opaque marker: $ARGUMENTS.\nReply with only the digits 91. Do not call tools.`;
    const expandedTemplate = template.replace('$ARGUMENTS', argument);
    const sentFrames: OutgoingFrame[] = [];
    // handleCommandFrame reports dispatch failures only as {type:'error'} frames.
    const errorFrames: Array<{ id?: string; message?: string }> = [];
    const observeOutgoing = (socket: WebSocket) => {
      if (socket.url() !== `${API.replace('http:', 'ws:')}/ws/agents`) return;
      socket.on('framesent', (event) => {
        const frame = parseOutgoingFrame(event.payload);
        if (frame?.type === 'session.command' || frame?.type === 'session.input') sentFrames.push(frame);
      });
      socket.on('framereceived', (event) => {
        const frame = parseOutgoingFrame(event.payload) as (OutgoingFrame & { message?: string }) | undefined;
        if (frame?.type === 'error') errorFrames.push({ id: frame.id, message: frame.message?.slice(0, 300) });
      });
    };
    let api: ObservedApi | undefined;
    let createAttempted = false;

    page.on('websocket', observeOutgoing);
    try {
      await sessions.open();
      api = sessions.api;
      expect(api, 'the real session-list UI request must establish authenticated API readback').toBeDefined();
      const row = await sessions.create(' managed command');

      const playbookCatalog = responseFor(page, 'GET', '/opencode/commands');
      await page.goto('rhythm://app/index.html#/tools/playbooks');
      const initialCatalog = await playbookCatalog;
      await assertResponse(initialCatalog, 'GET', '/opencode/commands', 200);
      expect(new URL(initialCatalog.url()).origin).toBe(API);
      expect((await api!.json<Command[]>('/opencode/commands')).some((command) => command.name === name)).toBe(false);
      expect(await engineCommand(name)).toBeUndefined();

      await page.getByTestId('playbooks-new').click();
      const editor = page.getByTestId('playbooks-editor');
      await editor.getByLabel('Name', { exact: true }).fill(name);
      await editor.getByLabel('Description', { exact: true }).fill(description);
      await editor.getByLabel('Command template', { exact: true }).fill(template);
      const createResponse = responseFor(page, 'POST', '/opencode/commands');
      createAttempted = true;
      await editor.getByTestId('playbooks-save').click();
      const created = await createResponse;
      await assertResponse(created, 'POST', '/opencode/commands', 200);
      expect(await created.json() as CommandContent).toMatchObject({ name, template, frontmatter: { description } });
      await expect(page.getByTestId(`playbook-${name}`)).toContainText(description);
      expect((await api!.json<Command[]>('/opencode/commands')).find((command) => command.name === name))
        .toMatchObject({ name, description, managed: true });
      await expect.poll(async () => Boolean(await engineCommand(name)), { timeout: 30_000 }).toBe(true);
      expect(await engineCommand(name)).toMatchObject({ name, description, template });

      const reloadCatalog = responseFor(page, 'GET', '/opencode/commands');
      await page.reload();
      await assertResponse(await reloadCatalog, 'GET', '/opencode/commands', 200);
      await expect(page.getByTestId(`playbook-${name}`)).toContainText(description);
      expect(await engineCommand(name)).toMatchObject({ name, description, template });

      const composerCatalog = responseFor(page, 'GET', '/opencode/commands');
      await page.goto('rhythm://app/index.html#/agents');
      await assertResponse(await composerCatalog, 'GET', '/opencode/commands', 200);
      await page.getByTestId(`session-${row.id}`).click();
      const composer = page.getByTestId('composer-input');
      await composer.fill(`/${name}`);
      const option = page.getByTestId(`command-${name}`);
      await expect(option).toContainText(description);
      await option.click();
      await expect(composer).toHaveValue(`/${name} `);
      await composer.fill(`/${name} ${argument}`);
      await page.getByTestId('composer-send').click();

      await expect.poll(
        () => sentFrames.filter((frame) => frame.type === 'session.command' && frame.id === row.id).length,
        { timeout: 30_000, message: 'the real composer must send one structured command frame' },
      ).toBe(1);
      expect(sentFrames.find((frame) => frame.type === 'session.command' && frame.id === row.id)).toMatchObject({
        v: 1,
        type: 'session.command',
        id: row.id,
        command: name,
        arguments: argument,
      });
      expect(sentFrames.some((frame) => frame.type === 'session.input' && frame.id === row.id && frame.data === `/${name} ${argument}`))
        .toBe(false);

      await expect(page.getByTestId('transcript').getByText('91', { exact: true })).toBeVisible({ timeout: 180_000 })
        .catch((error: unknown) => {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\n`
            + `gateway error frames for ${row.id}: ${JSON.stringify(errorFrames.filter((frame) => frame.id === row.id))}`);
        });
      await expect.poll(
        async () => (await engineMessages(row, sessions.directory!)).some((message) =>
          message.info.role === 'assistant' && message.parts.some((part) => part.type === 'text' && part.text?.trim() === '91')),
        { timeout: 30_000, message: 'the real engine must durably stream the selected command response' },
      ).toBe(true);
      const messages = await engineMessages(row, sessions.directory!);
      expect(messages.filter((message) => message.info.role === 'user' && message.parts.some((part) => part.text === expandedTemplate)))
        .toHaveLength(1);
      expect(messages.some((message) => message.info.role === 'user' && message.parts.some((part) => part.text === `/${name} ${argument}`)))
        .toBe(false);
      expect(messages.find((message) => message.info.role === 'assistant')?.info)
        .toMatchObject({ providerID: expect.any(String), modelID: expect.any(String) });

      await expect.poll(async () => {
        const detail = await api!.json<{ messages: Array<{ rawText: string }> }>(`/agent-sessions/${row.id}`);
        return detail.messages.some((message) => message.rawText.trim() === '91');
      }, { timeout: 30_000, message: 'the API transcript must retain the command output' }).toBe(true);
      await page.reload();
      await page.getByTestId(`session-${row.id}`).click();
      await expect(page.getByTestId('transcript').getByText(expandedTemplate, { exact: true })).toHaveCount(1);
      await expect(page.getByTestId('transcript').getByText('91', { exact: true })).toBeVisible();
    } finally {
      page.off('websocket', observeOutgoing);
      if (api && createAttempted) {
        const owned = (await api.json<Command[]>('/opencode/commands')).find((command) => command.name === name);
        if (owned) {
          expect(owned, 'cleanup refuses to delete a command without this test nonce and managed metadata')
            .toMatchObject({ name, description, managed: true });
          const deleted = await api.fetch(`/opencode/commands/${encodeURIComponent(name)}`, { method: 'DELETE' });
          expect(deleted.status, 'nonce-owned managed command deletion').toBe(204);
        }
        expect((await api.json<Command[]>('/opencode/commands')).some((command) => command.name === name), 'nonce-owned command leaked')
          .toBe(false);
        await expect.poll(async () => await engineCommand(name), { timeout: 30_000, message: 'engine must reload after nonce command cleanup' })
          .toBeUndefined();
      }
    }
  });
}
