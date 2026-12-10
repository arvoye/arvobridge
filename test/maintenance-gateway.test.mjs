import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startStandaloneGateway } from '../src/gateway/index.js';

test('standalone Bridge exposes native maintenance contracts under the existing authentication', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-maintenance-'));
  const gatewayToken = 'standalone-maintenance-fixture-123';
  const env = { WORKBENCH_MAINTENANCE: '1', WORKBENCH_MAINTENANCE_ROOT: root };
  let gateway;
  t.after(async () => {
    await gateway?.close();
    await rm(root, { recursive: true, force: true });
  });
  gateway = await startStandaloneGateway({
    port: 0, stateDir: root, bridgeToken: gatewayToken, enableNtfy: false,
    workbenchBaseUrl: 'http://127.0.0.1:1', env,
  });
  async function rpc(name, args, authenticated = true) {
    const response = await fetch(gateway.mcpUrl, {
      method: 'POST', headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        ...(authenticated ? { authorization: 'Bearer ' + gatewayToken } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: name, params: args }),
    });
    if (!response.ok) return { status: response.status };
    const text = await response.text();
    return JSON.parse(text.match(/^data: (.+)$/m)?.[1] ?? text);
  }
  assert.equal((await rpc('tools/list', {}, false)).status, 401);
  const { tools } = (await rpc('tools/list', {})).result;
  const shell = tools.find(tool => tool.name === 'workbench_shell');
  assert.equal(shell.inputSchema.properties.cmd.type, 'string');
  assert.equal(shell.annotations.readOnlyHint, false);
  assert.ok(tools.some(tool => tool.name === 'workbench_read_file' && tool.annotations.readOnlyHint));
  assert.ok(!tools.some(tool => tool.name === 'workbench_recover'));
  const call = args => rpc('tools/call', { name: 'workbench_shell', arguments: args });
  assert.equal((await call({ cmd: 'git status --short' })).result.structuredContent.error.code, 'HUB_NOT_CONFIGURED');
  const invalid = await call({ action: 'system', command: 'not supported' });
  assert.ok(invalid.error || invalid.result?.isError);
});
