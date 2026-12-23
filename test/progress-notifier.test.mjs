import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  classifyTaskLiveness,
  cleanReadableTitle,
  DEFAULT_NOTIFICATION_CONFIG,
  extractStageUpdate,
  normalizeNotificationConfig,
  progressIntervalMs,
  TaskProgressTracker,
} from '../src/progress-notifier.mjs';
import { formatPushMessage, PushNotifier } from '../src/push-notifier.mjs';
import { createWorkbenchServer } from '../src/server.mjs';

const fixture = (id, protocol, file) => ({
  id, name: id, command: process.execPath, protocol,
  args: [fileURLToPath(new URL(file, import.meta.url)), id],
});

test('progress fallback stays at five minutes and supports presets, agent overrides, and custom intervals', () => {
  assert.equal(progressIntervalMs(0, DEFAULT_NOTIFICATION_CONFIG), 5 * 60_000);
  assert.equal(progressIntervalMs(30 * 60_000, DEFAULT_NOTIFICATION_CONFIG), 5 * 60_000);
  assert.equal(progressIntervalMs(180 * 60_000, normalizeNotificationConfig('default')), 5 * 60_000);

  const custom = normalizeNotificationConfig({ progress_schedule_minutes: [3, 8, 20] });
  assert.equal(progressIntervalMs(0, custom), 3 * 60_000);
  assert.equal(progressIntervalMs(25 * 60_000, custom), 8 * 60_000);
  assert.equal(progressIntervalMs(75 * 60_000, custom), 20 * 60_000);

  const byInterval = normalizeNotificationConfig({ progress_interval_min: 15 });
  assert.equal(byInterval.progress_enabled, true);
  assert.equal(progressIntervalMs(0, byInterval), 15 * 60_000);

  const onlyResults = normalizeNotificationConfig('completed_and_errors');
  assert.equal(onlyResults.progress_enabled, false);
  assert.ok(onlyResults.enabled_events.includes('task.completed'));
  assert.ok(onlyResults.enabled_events.includes('quota.low'));
  assert.ok(!onlyResults.enabled_events.includes('task.progress'));

  assert.deepEqual(normalizeNotificationConfig('silent').enabled_events, []);
  assert.equal(normalizeNotificationConfig('minimal').progress_enabled, false);
  assert.ok(DEFAULT_NOTIFICATION_CONFIG.enabled_events.includes('task.started'));
  assert.deepEqual(normalizeNotificationConfig({ enabled_events: ['task.queued', 'task.started', 'task.started'] }).enabled_events,
    ['task.queued', 'task.started']);
});

test('cleanReadableTitle and extractStageUpdate extract real readable stages without fabricating percentages', () => {
  const title = cleanReadableTitle('<USER_REQUEST>\n### 继续个人版 Workbench 长任务开发，优先完成通知，随后处理并发。\n第二行内容\n</USER_REQUEST>', 28);
  assert.ok(!title.includes('<USER_REQUEST>'));
  assert.ok(!title.includes('###'));
  assert.ok(title.length <= 28);

  const stage = extractStageUpdate('第一段旧文本。\n\n```js\nconsole.log("ignore code");\n```\n\n已完成通知隔离与 45/45 回归验证。下一步：推进并发锁粒度优化。');
  assert.match(stage.stage_summary, /已完成通知隔离/);
  assert.equal(stage.next_step, '推进并发锁粒度优化');
});

test('mobile notification text prioritizes the newest stage, final result and failure reason', () => {
  const intro = '先读取当前工作区并检查现有配置。'.repeat(18);
  const latest = '最新阶段：已完成重启验证';
  const { stage_summary } = extractStageUpdate(intro + latest + '\n\n```text\n尚未结束的代码块');
  assert.ok(stage_summary.endsWith(latest));
  const long = '本轮安装验证已完成，' + '正常读取配置并核对启动回执，'.repeat(14) + '所有断言均通过。';
  const update = extractStageUpdate(long + '下一步：整理上线清单。');
  assert.equal(update.stage_summary, long);
  assert.equal(update.stage_detail, long + '下一步：整理上线清单。');
  assert.equal(extractStageUpdate('I will check whether the tests completed.').stage_summary, null);
  const running = formatPushMessage({
    type: 'task.progress',
    task_title: '通知回归验证',
    progress: { stage_summary, elapsed_ms: 300_000 },
  });
  assert.ok(running.body.split('\n')[0].endsWith(latest));
  const final = formatPushMessage({
    type: 'task.completed', result_preview: intro + '\n\n最终结果：恢复通知成功。', changed_files_count: 2,
  }, { disclosure: 'detailed' });
  assert.match(final.body, /最终结果：恢复通知成功/);
  const failed = formatPushMessage({
    type: 'task.blocked', result_preview: intro, error: '连接中断，需核对原会话。',
  }, { disclosure: 'detailed' });
  assert.match(failed.body, /^连接中断，需核对原会话。/);
  assert.match(failed.body, /部分成果/);
});

test('liveness classification distinguishes tool_running, thinking, active, waiting_input, disconnected and prolonged_silence without false stuck alarms', () => {
  const cfg = normalizeNotificationConfig({ silence_threshold_min: 10, tool_silence_threshold_min: 15 });
  const t0 = 1_000_000;

  assert.equal(classifyTaskLiveness({}, 'input_required', t0, cfg).state, 'waiting_input');
  assert.equal(classifyTaskLiveness({ disconnected: true }, 'running', t0, cfg).state, 'disconnected');

  // Tool running for 12 minutes -> still tool_running (NOT prolonged_silence because tool threshold is 15m!)
  const tools = new Map([['t1', { name: 'run_command', summary: '执行命令 npm test', started_at: t0 }]]);
  const toolRun = classifyTaskLiveness({ startedAt: t0, lastActivityAt: t0, activeTools: tools }, 'running', t0 + 12 * 60_000, cfg);
  assert.equal(toolRun.state, 'tool_running');
  assert.equal(toolRun.active_tool, '执行命令 npm test');

  // Tool running silent for 16 minutes -> prolonged_silence with tool_running substate
  const toolSilent = classifyTaskLiveness({ startedAt: t0, lastActivityAt: t0, activeTools: tools }, 'running', t0 + 16 * 60_000, cfg);
  assert.equal(toolSilent.state, 'prolonged_silence');
  assert.equal(toolSilent.substate, 'tool_running');

  // Active thinking within 10 minutes without visible text -> thinking (NOT stuck!)
  const thinking = classifyTaskLiveness({ startedAt: t0, lastActivityAt: t0 + 4 * 60_000, lastThoughtAt: t0 + 4 * 60_000, activeTools: new Map() }, 'running', t0 + 8 * 60_000, cfg);
  assert.equal(thinking.state, 'thinking');

  // No events at all for 11 minutes -> prolonged_silence
  const silent = classifyTaskLiveness({ startedAt: t0, lastActivityAt: t0, activeTools: new Map() }, 'running', t0 + 11 * 60_000, cfg);
  assert.equal(silent.state, 'prolonged_silence');
});

test('TaskProgressTracker resets fallback on milestone, defers on user read, pauses on input_required and stops on completion', async () => {
  const emitted = [];
  const job = { id: 'job-1', status: 'running', startedAt: Date.now(), changedFiles: [] };
  const tracker = new TaskProgressTracker(job, {
    progress_enabled: true,
    progress_tiers: [{ until_ms: null, interval_ms: 140 }],
    min_milestone_gap_ms: 80,
    silence_threshold_ms: 600,
    tool_silence_threshold_ms: 900,
  }, payload => emitted.push({ at: Date.now(), ...payload }));

  // First fallback reports observed tool work around 140ms.
  tracker.recordHeartbeat({ kind: 'tool_activity', summary: 'fixture command' });
  await wait(190);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].progress_kind, 'heartbeat');

  // User reads -> defers next fallback by 140ms!
  tracker.markUserRead();
  await wait(90);
  assert.equal(emitted.length, 1, 'user read must defer redundant fallback push');

  // Pause during approval -> no fallback while paused
  tracker.pause();
  await wait(180);
  assert.equal(emitted.length, 1, 'paused tracker must not fire during approval/question');

  // Resume + new real milestone triggers milestone push and resets fallback
  tracker.resume();
  await wait(20);
  job.changedFiles.push('src/progress-notifier.mjs');
  tracker.recordAnswerText('已完成阶段一核心实现与自测。下一步：执行完整集成验证。');
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].progress_kind, 'milestone');
  assert.match(emitted[1].stage_summary, /已完成阶段一/);
  assert.equal(emitted[1].next_step, '执行完整集成验证');

  // Stop on completion -> no further pushes
  tracker.stop();
  const countAtStop = emitted.length;
  await wait(220);
  assert.equal(emitted.length, countAtStop);
});

test('PushNotifier persists delivered dedupe keys across restart and server integrates task.progress + explicit user-read deferral', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-progress-e2e-'));
  const proj = join(dir, 'repo');
  mkdirSync(proj, { recursive: true });
  const pushCalls = [];
  const fakeFetch = async (url, init) => {
    pushCalls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
    return new Response('ok', { status: 200 });
  };

  // 1. Cross-restart dedupe persistence check on PushNotifier directly
  const p1 = new PushNotifier(join(dir, 'dedupe'), {
    env: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'tk_local_test_only' },
    fetchFn: fakeFetch,
  });
  const sampleEvent = { event_id: 1, dedupe_key: 'task-x:task.progress:1', type: 'task.progress', agent: 'agy', project_name: 'repo', progress: { elapsed_ms: 300000, liveness: { state: 'active', label: '执行输出中' }, stage_summary: '阶段测试' } };
  await p1.dispatch(sampleEvent);
  p1.close();
  assert.equal(pushCalls.length, 1);

  const p2 = new PushNotifier(join(dir, 'dedupe'), {
    env: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'tk_local_test_only' },
    fetchFn: fakeFetch,
  });
  await p2.dispatch(sampleEvent);
  p2.close();
  assert.equal(pushCalls.length, 1, 'Reloaded PushNotifier must not re-send persisted dedupe_key');

  let attempts = 0;
  const retrying = new PushNotifier(join(dir, 'retry'), {
    env: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'tk_local_test_only' },
    retryDelaysMs: [0, 0],
    fetchFn: async () => {
      if (++attempts <= 4) throw new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } });
      return new Response('ok', { status: 200 });
    },
  });
  const quota = { event_id: 2, type: 'quota.low', agent: 'agy' };
  assert.equal((await retrying.dispatch(quota))[0].error, 'ntfy:ECONNREFUSED');
  assert.equal(attempts, 3);
  assert.equal(retrying.hasDeliveredDirect(quota), false);
  assert.equal((await retrying.dispatch(quota))[0].status, 200);
  assert.equal(retrying.hasDeliveredDirect(quota), true);
  assert.deepEqual(await retrying.dispatch(quota), []);
  assert.equal(attempts, 5);
  retrying.close();

  // 2. Full Workbench server integration: progress push + /a/<token> detail HTML + plain poll does NOT defer vs /read DOES defer + per-task silent
  pushCalls.length = 0;
  const app = createWorkbenchServer({
    port: 0,
    bind: '127.0.0.1',
    stateDir: join(dir, 'state'),
    cwd: proj,
    projectRoots: [dir],
    manualApproval: false,
    pushEnv: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'tk_local_test_only' },
    pushFetch: fakeFetch,
  });
  const agyFixture = fixture('agy', 'acp', 'fixture-acp.mjs');
  const origAgents = app.workbench.agents.bind(app.workbench);
  app.workbench.agents = () => origAgents().filter(a => a.id !== 'agy').concat([{ ...agyFixture, installed: true, enabled: true }]);
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const token = readFileSync(join(dir, 'state', 'api-token'), 'utf8').trim();
  const api = async (path, { method, payload, expected = 200 } = {}) => {
    const res = await fetch(base + '/api' + path, {
      method: method || (payload === undefined ? 'GET' : 'POST'),
      headers: { Authorization: 'Bearer ' + token, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  };

  // Update global notification defaults via /api/defaults
  const defRes = await api('/defaults', {
    payload: { notifications: { progress_enabled: true, progress_tiers: [{ until_ms: null, interval_ms: 160 }], min_milestone_gap_ms: 80 } },
  });
  assert.equal(defRes.notifications.progress_enabled, true);
  assert.ok(defRes.notifications.enabled_events.includes('task.started'));
  assert.ok(defRes.notifications.enabled_events.includes('task.queued'));
  assert.ok(!defRes.notifications.enabled_events.includes('task.cancelled'));

  // Start a held task, wait until running, then let 160ms progress interval fire!
  const hold = await api('/tasks', { payload: { agent: 'agy', text: 'hold for steer' }, expected: 202 });
  for (let i = 0; i < 80; i++) {
    const d = await api('/tasks/' + hold.task_id);
    if (d.status === 'running') break;
    await wait(25);
  }
  await wait(220);
  // Plain polling GET /api/tasks/:id must NOT set last_user_read_at
  const polled = await api('/tasks/' + hold.task_id);
  assert.equal(polled.progress?.last_user_read_at, null);
  assert.ok(pushCalls.some(c => c.body.title?.startsWith('[进展]')), 'Expected [进展] push');

  // task.progress stays concise without redundant mobile /a/ control page; explicit user_read=1 marks read and steering happens via chat API
  const notifs = await api('/notifications?consumer=mob&coalesce=0');
  const startNotifs = notifs.notifications.filter(n => n.task_id === hold.task_id && n.type === 'task.started');
  assert.equal(startNotifs.length, 1);
  assert.equal(startNotifs[0].status, 'running');
  assert.ok(!notifs.notifications.some(n => n.type === 'task.queued'));
  const progNotif = notifs.notifications.find(n => n.task_id === hold.task_id && n.type === 'task.progress');
  assert.ok(progNotif);
  assert.equal(progNotif.interaction_path, undefined);
  await api('/tasks/' + hold.task_id + '?user_read=1');
  const afterRead = await api('/tasks/' + hold.task_id);
  assert.ok(Number.isFinite(afterRead.progress?.last_user_read_at), 'Explicit user_read=1 must record genuine user read');

  // Native steer directly from conversation API
  const chatSteer = await api('/tasks/' + hold.task_id + '/steer', {
    payload: { text: 'finish via chat', request_id: 'steer-chat-1' },
  });
  assert.equal(chatSteer.steered, true);
  assert.equal(chatSteer.delivery_applied, 'native_steer');
  for (let i = 0; i < 80; i++) {
    const d = await api('/tasks/' + hold.task_id);
    if (d.status === 'completed') break;
    await wait(25);
  }
  const doneHold = await api('/tasks/' + hold.task_id);
  assert.equal(pushCalls.filter(c => c.body.title?.startsWith('[已开始]')).length, 1);
  assert.equal(doneHold.usage_summary?.accuracy, 'real');
  assert.equal(doneHold.usage_summary?.cached_read_tokens, 1234);

  // Project todos CRUD persists cleanly and NEVER auto-dispatches tasks
  const tasksBeforeTodo = (await api('/tasks')).tasks.length;
  const createdTodo = await api('/projects/local/todos', { payload: { title: '验收手机远程追加指令', status: 'confirmed', note: '人工确认' } });
  assert.equal(createdTodo.todo.status, 'confirmed');
  const updatedTodo = await api('/projects/local/todos', { payload: { todo_id: createdTodo.todo.todo_id, status: 'done' } });
  assert.equal(updatedTodo.todo.status, 'done');
  assert.equal((await api('/projects/local/todos?status=done')).todos.length, 1);
  assert.equal((await api('/tasks')).tasks.length, tasksBeforeTodo, 'Todos must never auto-dispatch');
  const delTodo = await api('/projects/local/todos/' + createdTodo.todo.todo_id, { method: 'DELETE' });
  assert.equal(delTodo.deleted, true);

  // Per-task silent notification config suppresses push completely
  const countBeforeSilent = pushCalls.length;
  const silentTask = await api('/tasks', { payload: { agent: 'agy', text: 'quick silent', notify: 'silent', wait_ms: 3000 }, expected: 200 });
  assert.equal(silentTask.status, 'completed');
  await wait(60);
  assert.equal(pushCalls.length, countBeforeSilent, 'notify: silent task must not send direct push');
});

test('normal/recommended presets preserve inherited limits, re-enable over silent parent, and factory_default resets all', () => {
  const base = normalizeNotificationConfig({
    min_milestone_gap_sec: 300,
    progress_interval_min: 10,
    silence_threshold_min: 20,
    tool_silence_threshold_min: 30,
  });
  for (const mode of ['default', 'normal', 'recommended']) {
    assert.deepEqual(normalizeNotificationConfig(mode, base), base);
  }
  const silentParent = normalizeNotificationConfig('silent', base);
  assert.equal(normalizeNotificationConfig('default', silentParent).progress_enabled, false);
  for (const mode of ['normal', 'recommended']) {
    const restored = normalizeNotificationConfig(mode, silentParent);
    assert.equal(restored.progress_enabled, true);
    assert.equal(restored.progress_mode, 'hybrid');
    assert.equal(restored.silence_enabled, true);
    assert.ok(restored.enabled_events.includes('task.completed'));
    assert.equal(restored.min_milestone_gap_sec, 300);
    assert.equal(restored.progress_tiers[0].interval_min, 10);
    assert.equal(restored.silence_threshold_min, 20);
    assert.equal(restored.tool_silence_threshold_min, 30);
  }
  assert.equal(normalizeNotificationConfig('factory_default', base).min_milestone_gap_sec, DEFAULT_NOTIFICATION_CONFIG.min_milestone_gap_sec);
  assert.equal(normalizeNotificationConfig('factory_default', base).progress_tiers[0].interval_min, DEFAULT_NOTIFICATION_CONFIG.progress_tiers[0].interval_min);
});

test('setProjectDefaults preserves inherited global notification limits when applying recommended preset', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-notif-inherit-'));
  const app = createWorkbenchServer({ stateDir: dir, cwd: dir, port: 0, token: 'a'.repeat(64) });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  app.workbench.setDefaults({ notifications: { progress_interval_min: 10, silence_threshold_min: 20, min_milestone_gap_sec: 120 } });
  const saved = app.workbench.setProjectDefaults('local', { notifications: 'recommended' });
  assert.equal(saved.defaults.notifications.progress_tiers[0].interval_min, 10);
  assert.equal(saved.defaults.notifications.silence_threshold_min, 20);
  assert.equal(saved.defaults.notifications.min_milestone_gap_sec, 120);
});
