import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentConnection } from '../src/agents.mjs';

test('web ACP persists and loads conversations across processes', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'wb-web-test-'));
  const mock = join(cwd, 'mock-webask.mjs');
  const previous = [process.env.WEBASK_SCRIPT, process.env.WEBASK_LOCK];
  process.env.WEBASK_SCRIPT = mock;
  process.env.WEBASK_LOCK = join(cwd, 'bridge.lock');
  t.after(() => {
    for (const [index, name] of ['WEBASK_SCRIPT', 'WEBASK_LOCK'].entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(mock, [
    "const args = process.argv.slice(2);",
    "const provider = args[args.indexOf('--provider') + 1];",
    "if (provider === 'gemini') console.log(JSON.stringify({ reply: 'Sorry, something went wrong.' }));",
    "else if (args[0] === 'ask') console.log(JSON.stringify({ conversationId: 'abc', reply: 'fresh' }));",
    "else if (args[0] === 'continue' && args[1] === 'abc') console.log(JSON.stringify({ conversationId: 'abc', reply: 'continued' }));",
    "else process.exit(2);",
  ].join('\n'));
  const adapter = fileURLToPath(new URL('../adapters/web-acp.mjs', import.meta.url));
  const connect = async provider => {
    const connection = new AgentConnection({ command: process.execPath, protocol: 'acp', args: [adapter, provider, cwd] }, cwd);
    await connection.init();
    return connection;
  };
  let session;
  let connection = await connect('chatgpt');
  try {
    session = (await connection.attach()).native;
    assert.equal((await connection.prompt(session, '--plain prompt', () => {})).answer, 'fresh');
  } finally { await connection.close(); }
  connection = await connect('chatgpt');
  try {
    await connection.attach(session);
    assert.equal((await connection.prompt(session, 'continue', () => {})).answer, 'continued');
    const result = await connection.attach(session, { read: true });
    assert.deepEqual(result.messages.map(item => item.text), ['--plain prompt', 'fresh', 'continue', 'continued']);
  } finally { await connection.close(); }
  connection = await connect('gemini');
  try {
    const { native } = await connection.attach();
    await assert.rejects(connection.prompt(native, 'test', () => {}), /未返回有效回复/);
    assert.deepEqual((await connection.attach(native, { read: true })).messages, []);
  } finally { await connection.close(); }
});
