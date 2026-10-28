import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// The renderer source uses bundler-style extensionless imports; resolve them to .ts for this node test.
registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); } catch (error) {
      if (error?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.')) return next(`${specifier}.ts`, context);
      throw error;
    }
  },
});
const { createLiveMobileAccessGateway } = await import('../src/gateway/mobile-access.ts');

const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

test('mobile access: Settings calls carry the native human-approval capability', async () => {
  // Regression: MobileAccessPage never passed a capability, so /access, /pairing-codes, /devices and
  // revoke always answered 403 "Desktop approval is required" in the packaged app.
  const seen = [];
  const fetcher = async (url, init) => { seen.push([new URL(url).pathname, init.headers['X-Rhythm-Human-Approval']]); return json([]); };
  const gateway = createLiveMobileAccessGateway('http://127.0.0.1:4001', 'token', fetcher, async () => 'native-cap');
  await gateway.listDevices();
  await gateway.listDevices('explicit-cap');
  assert.deepEqual(seen, [['/mobile-gateway/devices', 'native-cap'], ['/mobile-gateway/devices', 'explicit-cap']]);
});

test('mobile access: an unavailable native bridge sends no capability instead of throwing', async () => {
  const seen = [];
  const fetcher = async (url, init) => { seen.push(init.headers['X-Rhythm-Human-Approval']); return json([]); };
  const gateway = createLiveMobileAccessGateway('http://127.0.0.1:4001', 'token', fetcher, async () => { throw new Error('no bridge'); });
  await gateway.listDevices();
  assert.deepEqual(seen, [undefined]);
});
