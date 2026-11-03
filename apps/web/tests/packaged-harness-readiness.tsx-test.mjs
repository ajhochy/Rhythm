import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';

import { waitForApiEngineReadiness } from './packaged/feature-test.ts';
import { packagedLaunchEnvironment } from './packaged/packaged-app.ts';

async function healthServer(status) {
  const server = createServer((request, response) => {
    if (request.url !== '/opencode/health') {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(status.current));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test('FH readiness: wait for the API health payload, not merely the engine listener', async (t) => {
  // Regression caught: session setup raced an API whose engine listener answered 200 before its readiness payload was ready.
  const status = { current: { status: 'unavailable', bridgeLive: false } };
  const server = await healthServer(status);
  t.after(server.close);
  setTimeout(() => { status.current = { status: 'ready', bridgeLive: true }; }, 25);

  await waitForApiEngineReadiness(server.origin, { timeoutMs: 1500, intervalMs: 5 });
  assert.deepEqual(status.current, { status: 'ready', bridgeLive: true });
});

test('FH readiness: an engine-ready health payload does not wait for an unavailable event bridge', async (t) => {
  // Regression caught: packaged session setup timed out despite the API reporting an engine-ready bridge outage.
  const status = {
    current: {
      status: 'unavailable',
      bridgeLive: false,
      message: 'Opencode engine ready, event bridge unavailable',
    },
  };
  const server = await healthServer(status);
  t.after(server.close);

  await waitForApiEngineReadiness(server.origin, { timeoutMs: 1500, intervalMs: 5 });
  assert.deepEqual(status.current, {
    status: 'unavailable',
    bridgeLive: false,
    message: 'Opencode engine ready, event bridge unavailable',
  });
});

test('FH readiness: timeout identifies the last unavailable API state', async (t) => {
  // Regression caught: a dead API readiness poll left session setup hanging without a diagnosable readiness failure.
  const server = await healthServer({ current: { status: 'unavailable', bridgeLive: false } });
  t.after(server.close);

  await assert.rejects(
    waitForApiEngineReadiness(server.origin, { timeoutMs: 1500, intervalMs: 5 }),
    /API engine readiness did not report ready within 1500ms at .*\/opencode\/health \(last: HTTP 200 status=unavailable bridgeLive=false\)/,
  );
});

test('FH isolation: a qualification fixture overrides HOME without changing the normal profile behavior', () => {
  // Regression caught: a disposable fixture inherited operator HOME and loaded an installed Dayflow candidate.
  const ordinary = packagedLaunchEnvironment(
    { HOME: '/operator/home', PATH: '/usr/bin', RHYTHM_SHELL_USER_DATA: '/operator/profile' },
    '/candidate/profile',
  );
  assert.equal(ordinary.HOME, '/operator/home');
  assert.equal(ordinary.RHYTHM_SHELL_USER_DATA, '/candidate/profile');

  const fixture = packagedLaunchEnvironment(
    { HOME: '/operator/home', PATH: '/usr/bin', RHYTHM_SHELL_USER_DATA: '/operator/profile' },
    '/fixture/profile',
    '/fixture/root',
  );
  assert.equal(fixture.HOME, '/fixture/root/home');
  assert.equal(fixture.RHYTHM_SHELL_USER_DATA, '/fixture/profile');
});

for (const key of ['RHYTHM_HERMES_DESKTOP_ARTIFACT_DIR', 'RHYTHM_HERMES_DESKTOP_ALLOW_DIRTY_ARTIFACT']) {
  test(`FH isolation: fixture launch removes inherited ${key}`, () => {
    // Regression: an inherited development artifact bypasses the signed Hermes host before fixture options are passed.
    const environment = { [key]: '/operator-override-unused', HOME: '/operator/home' };
    const fixture = packagedLaunchEnvironment(environment, '/fixture/profile', '/fixture/root');
    assert.equal(fixture[key], undefined);
    assert.equal(environment[key], '/operator-override-unused', 'caller environment is not mutated');
    assert.equal(packagedLaunchEnvironment(environment, '/ordinary/profile')[key], environment[key]);
  });
}

for (const [key, suffix] of Object.entries({
  XDG_CONFIG_HOME: 'xdg-config', XDG_DATA_HOME: 'xdg-data', XDG_CACHE_HOME: 'xdg-cache',
  XDG_STATE_HOME: 'xdg-state', OPENCODE_TEST_HOME: 'engine-home', TMPDIR: 'tmp', TMP: 'tmp', TEMP: 'tmp',
})) {
  test(`FH isolation: engine probes and app children keep ${key} inside the fixture`, () => {
    // Bug: --version initializes engine global paths before the packaged app applies its fixture environment.
    const inherited = { HOME: '/operator/home', [key]: '/operator/shared' };
    const isolated = packagedLaunchEnvironment(inherited, '/fixture/profile', '/fixture/root');
    assert.equal(isolated[key], `/fixture/root/${suffix}`);
    assert.equal(inherited[key], '/operator/shared');
    assert.equal(packagedLaunchEnvironment(inherited, '/ordinary/profile')[key], '/operator/shared');
  });
}
