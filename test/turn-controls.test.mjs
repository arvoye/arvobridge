import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentConnection } from '../src/agents.mjs';

test('Codex selects model and effort, steers the active turn, and interrupts a later turn', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'workbench-turn-test-'));
  const agent = new AgentConnection({ protocol: 'codex', command: process.execPath,
    args: [fileURLToPath(new URL('fixture-codex.mjs', import.meta.url))] }, cwd);
  t.after(async () => { await agent.close(); rmSync(cwd, { recursive: true, force: true }); });
  await agent.init();
  const { native } = await agent.attach();
  assert.deepEqual((await agent.options(native)).map(row => row.current), ['fast', 'medium']);
  const code = '  const raw = true;\n' + '  code\n'.repeat(2100);
  let run = agent.prompt(native, code, () => {}, { model: 'careful', effort: 'high' });
  for (let index = 0; index < 100 && !agent.turn; index++) await wait(10);
  assert.ok(agent.turn);
  await agent.steer(native, 'continue exactly');
  const response = await run;
  assert.equal(response.status, 'completed');
  assert.equal(response.answer, 'careful\nhigh\n' + code + '\ncontinue exactly');
  run = agent.prompt(native, 'stop later', () => {});
  for (let index = 0; index < 100 && !agent.turn; index++) await wait(10);
  await agent.cancel(native);
  assert.equal((await run).status, 'cancelled');
});
