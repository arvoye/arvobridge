import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentConnection } from '../src/agents.mjs';
import { classifyTaskError, taskError } from '../src/tasks.mjs';
import { tools as bridgeTools } from '../src/gateway/bridge-tools.js';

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

test('ACP timeout requests session/cancel, reports structured diagnostics without blind replay, and allows recovery', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'workbench-acp-timeout-'));
  const spec = { id: 'agy', protocol: 'acp', command: process.execPath,
    args: [fileURLToPath(new URL('fixture-acp.mjs', import.meta.url)), 'agy'] };
  const agent = new AgentConnection(spec, cwd);
  t.after(async () => { await agent.close(); rmSync(cwd, { recursive: true, force: true }); });
  await agent.init();
  const { native } = await agent.attach();

  const timedOut = await agent.prompt(native, 'hang after tool', () => {}, { idleTimeoutMs: 180, cancelGraceMs: 400 });
  assert.equal(timedOut.status, 'unknown');
  assert.equal(timedOut.errorCode, 'ACP_PROMPT_TIMEOUT');
  assert.equal(timedOut.answer, 'Started long command...');
  assert.equal(timedOut.timeoutDiagnostics.reason, 'idle_timeout');
  assert.equal(timedOut.timeoutDiagnostics.cancel_requested, true);
  assert.equal(timedOut.timeoutDiagnostics.settled_after_cancel, true);
  assert.equal(timedOut.timeoutDiagnostics.retry_safe, false);
  assert.equal(timedOut.timeoutDiagnostics.session_resumable, true);
  assert.equal(timedOut.timeoutDiagnostics.tool_calls_observed, 1);
  assert.ok(timedOut.timeoutDiagnostics.pending_tools.length >= 1);

  const jobLike = { status: timedOut.status, error: timedOut.error, errorCode: timedOut.errorCode, timeoutDiagnostics: timedOut.timeoutDiagnostics };
  assert.equal(taskError(jobLike).code, 'ACP_PROMPT_TIMEOUT');
  assert.equal(classifyTaskError(jobLike).category, 'acp_timeout');
  assert.equal(classifyTaskError(jobLike).retry_safe, false);

  // workbench_poll(detail: "status") must surface outcome: unknown & retry_safe: false for ACP_PROMPT_TIMEOUT
  const statusRes = await bridgeTools.workbench_poll.run(async () => ({
    session_id: 's1', agent: 'agy', status: 'failed', stage: 'failed',
    error: taskError(jobLike),
  }), { task_id: 't1', detail: 'status', output_offset: 0 });
  assert.equal(statusRes.outcome, 'unknown');
  assert.equal(statusRes.retry_safe, false);
  assert.equal(statusRes.error_code, 'ACP_PROMPT_TIMEOUT');

  // Because cancel settled cleanly, the same session recovers without re-spawning or blind replay
  const resumed = await agent.prompt(native, 'inspect status', () => {});
  assert.equal(resumed.status, 'completed');
  assert.match(resumed.answer, /inspect status/);
});

test('ACP timeout closes stuck RPC connection when session/cancel is ignored', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'workbench-acp-stuck-'));
  const spec = { id: 'agy', protocol: 'acp', command: process.execPath,
    args: [fileURLToPath(new URL('fixture-acp.mjs', import.meta.url)), 'agy'] };
  const agent = new AgentConnection(spec, cwd);
  t.after(async () => { await agent.close(); rmSync(cwd, { recursive: true, force: true }); });
  await agent.init();
  const { native } = await agent.attach();

  const timedOut = await agent.prompt(native, 'hang ignore cancel', () => {}, { idleTimeoutMs: 120, cancelGraceMs: 120 });
  assert.equal(timedOut.status, 'unknown');
  assert.equal(timedOut.errorCode, 'ACP_PROMPT_TIMEOUT');
  assert.equal(timedOut.timeoutDiagnostics.cancel_requested, true);
  assert.equal(timedOut.timeoutDiagnostics.settled_after_cancel, false);
  assert.equal(timedOut.timeoutDiagnostics.retry_safe, false);
});
