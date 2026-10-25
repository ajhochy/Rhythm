import { resolve } from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { describe, expect, it } from 'vitest';

const appRoot = resolve(__dirname, '..', '..');
const tsxBin = resolve(appRoot, 'node_modules', '.bin', 'tsx');

describe('coverage gap: MCP stdio catalog', () => {
  it('starts the real source entrypoint and returns a usable, non-fixed tool catalog', async () => {
    // Bug it catches: a source/bundle entrypoint starts but exposes an empty or colliding catalog to the MCP inspector.
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxBin, 'src/index.ts'],
      cwd: appRoot,
      stderr: 'pipe',
      // Listing tools must not inherit an operator token or contact either API.
      env: {
        PATH: process.env.PATH ?? '',
        RHYTHM_API_URL: 'http://127.0.0.1:9',
        RHYTHM_AGENT_URL: 'http://127.0.0.1:9',
        RHYTHM_API_TOKEN: 'gap-safe-token',
      },
    });
    const client = new Client({ name: 'gap-mcp-catalog-client', version: '1.0.0' });
    let connected = false;

    try {
      await client.connect(transport);
      connected = true;

      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);

      // The catalog changes as product tools are added: assert its observable
      // shape and stable entry points, never a historical build-specific count.
      expect(names.length, 'the MCP inspector needs a non-empty tool catalog').toBeGreaterThan(0);
      expect(new Set(names).size, `duplicate MCP tool names: ${names.join(', ')}`).toBe(names.length);
      expect(names).toEqual(expect.arrayContaining([
        'rhythm_ping',
        'rhythm_list_sessions',
        'rhythm_create_agent_profile',
      ]));
      for (const name of ['rhythm_ping', 'rhythm_list_sessions', 'rhythm_create_agent_profile']) {
        const tool = tools.find((candidate) => candidate.name === name);
        expect(tool?.inputSchema, `${name} must remain callable with a JSON-object input schema`).toMatchObject({ type: 'object' });
      }
    } finally {
      if (connected) {
        await client.close();
      } else {
        await transport.close();
      }
    }
  }, 20_000);
});
