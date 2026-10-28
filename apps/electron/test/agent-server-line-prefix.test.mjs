import assert from 'node:assert/strict';
import test from 'node:test';
import { linePrefixer } from '../src/agent-server.mjs';

// Bug: the prefix was written once per chunk, so the second line of a chunk lost `[api_server] `.
test('every API output line is prefixed, across shared and split chunks', () => {
  const prefix = linePrefixer('[api_server] ');
  assert.equal(prefix('[ERROR] a\n[ERROR] b\n'), '[api_server] [ERROR] a\n[api_server] [ERROR] b\n');
  assert.equal(prefix('[INFO] par'), '[api_server] [INFO] par');
  assert.equal(prefix('tial\n'), 'tial\n');
  assert.equal(prefix(''), '');
  assert.equal(prefix(Buffer.from('next\n')), '[api_server] next\n');
});
