import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

type MemoryStorage = {
  getItem(key: string): string | null;
  removeItem(key: string): void;
  setItem(key: string, value: string): void;
};

function input(markup: string, id: string) {
  const match = markup.match(new RegExp(`<input[^>]*data-testid="agent-tool-pin-${id}"[^>]*>`));
  assert.ok(match, `expected ${id} pin input to render`);
  return match[0];
}

function installWindow(initialPins: string[]) {
  const values = new Map<string, string>([
    ['rhythm.agent-tools.pins.fixture', JSON.stringify(initialPins)],
  ]);
  const storage: MemoryStorage = {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
  const previous = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    addEventListener() {},
    dispatchEvent() { return true; },
    innerHeight: 900,
    innerWidth: 1440,
    localStorage: storage,
    matchMedia: () => ({ matches: false }),
    removeEventListener() {},
    rhythmShell: {
      dayflowDesktop: {
        getDayflowDesktopStatus: async () => ({ status: 'ready', version: 'test', build: 'test', identifier: 'test' }),
        openDayflowDesktop: async () => ({ status: 'ready', version: 'test', build: 'test', identifier: 'test' }),
      },
    },
  };
  return {
    restore: () => { (globalThis as { window?: unknown }).window = previous; },
    storage,
  };
}

test('an unavailable host renders its persisted pin disabled while an available host can be pinned', async () => {
  const fixture = installWindow(['hermes']);
  const vite = await createServer({ envFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom' });
  try {
    const { AgentToolsCatalog } = await vite.ssrLoadModule('/src/components/tools/AgentToolsCatalog.tsx');
    const { toggleAgentToolPin } = await vite.ssrLoadModule('/src/agentTools/pins.ts');
    const { Shell } = await vite.ssrLoadModule('/src/components/Shell.tsx');
    const { FixtureProvider } = await vite.ssrLoadModule('/src/store.tsx');
    const { GatewayProvider } = await vite.ssrLoadModule('/src/gateway/context.tsx');
    const { composeGateway } = await vite.ssrLoadModule('/src/gateway/index.ts');
    const renderCatalog = () => renderToStaticMarkup(createElement(AgentToolsCatalog, { availableIds: ['dayflow'], scope: 'fixture' }));

    const before = renderCatalog();
    // Bug caught: an unavailable host could retain an interactive pin and create a dead shortcut.
    assert.match(input(before, 'hermes'), /disabled=""/, 'an unavailable persisted pin must be disabled');
    assert.match(input(before, 'hermes'), /checked=""/, 'the stored unavailable pin remains visibly unavailable');
    assert.doesNotMatch(input(before, 'dayflow'), /disabled=""/, 'a wired host remains pinnable');

    assert.deepEqual(toggleAgentToolPin('fixture', 'dayflow', fixture.storage), {
      scope: 'fixture', ids: ['hermes', 'dayflow'], error: false,
    });
    assert.match(input(renderCatalog(), 'dayflow'), /checked=""/, 'a wired host persists as pinned');

    const shell = renderToStaticMarkup(createElement(GatewayProvider, { gateway: composeGateway({ mode: 'fixture' }) },
      createElement(FixtureProvider, null, createElement(Shell, { route: '/tools/agent-tools' }, createElement('div')))));
    assert.doesNotMatch(shell, /data-testid="nav-hermes(?:-overflow)?"/, 'an unavailable persisted pin must not render a working shortcut');
    assert.match(shell, /data-testid="nav-dayflow"/, 'a pinned wired host renders its shortcut');
  } finally {
    await vite.close();
    fixture.restore();
  }
});
