import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { acpActivity, extractAcpChangedPaths, extractDiffChangedFiles } from '../src/agent-progress.mjs';
import { acpApprovalPreview } from '../src/approval-preview.mjs';
import { sweepStaleHandoffFiles } from '../src/handoff.mjs';
import { harnessCapabilities, normalizePermissionMode, resolvePermissionProfile } from '../src/harness-capabilities.mjs';
import { parseCodexTurnEvidence } from '../src/native-sessions.mjs';
import { normalizeReportedPath, resolveReportedPath } from '../src/paths.mjs';
import { signStandardWebhook } from '../src/push-notifier.mjs';
import { createWorkbenchServer } from '../src/server.mjs';

const fixture = (id, protocol, file) => ({
  id, name: id, command: process.execPath, protocol,
  args: [fileURLToPath(new URL(file, import.meta.url)), id],
});

test('Codex phases preserve Markdown boundaries and separate notification delivery from the transcript', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-codex-phases-'));
  const app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs')],
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const task = await app.workbench.dispatch({
    agentId: 'control', text: 'observe message phases', waitMs: 5000,
  });
  assert.equal(task.status, 'completed');
  const event = app.workbench.notifications.data.events.find(e => e.task_id === task.task_id && e.type === 'task.completed');
  assert.equal(event.result_preview, '## Delivery\n\nVerified.');
  const url = base + '/n/' + event.event_id + '/' + app.workbench.notifications.detailProof(event.event_id);
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /交付结果<\/h2><div class="prose"><h3>Delivery<\/h3><p>Verified\.<\/p>/);
  assert.match(html, /原始输出<\/summary>[\s\S]*<p>A preliminary stage was reported\.<\/p><h3>Delivery<\/h3>/);
  assert.doesNotMatch(html, /Ignore foreign turn/);
  assert.doesNotMatch(html, /实际模型|实际推理强度/);
});

test('Codex rollout observes model settings for the matched turn without using defaults or a later turn', () => {
  const at = Date.parse('2026-12-10T16:50:50Z');
  const row = (offset, type, payload) => ({ timestamp: new Date(at + offset).toISOString(), type, payload });
  const msg = (offset, phase, text) => row(offset, 'response_item', {
    type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text }],
  });
  const raw = [
    row(0, 'session_meta', { model: 'catalog-default' }),
    row(10, 'event_msg', { type: 'task_started', turn_id: 'observed' }),
    row(20, 'turn_context', { turn_id: 'observed', model: 'observed-model', effort: 'high' }),
    msg(30, 'commentary', 'Progress.'),
    msg(40, 'final_answer', '## Delivery\n\nDone.'),
    row(50, 'event_msg', { type: 'task_complete', turn_id: 'observed' }),
    row(60, 'event_msg', { type: 'task_started', turn_id: 'later' }),
    row(70, 'turn_context', { turn_id: 'later', model: 'later-model' }),
    row(80, 'event_msg', { type: 'task_complete', turn_id: 'later' }),
  ].map(item => JSON.stringify(item)).join('\n');
  const expected = {
    runtime: { model: 'observed-model', reasoning_effort: 'high', source: 'codex_turn_context' },
    final: '## Delivery\n\nDone.', output: 'Progress.\n\n## Delivery\n\nDone.',
  };
  assert.deepEqual(parseCodexTurnEvidence(raw, { turnId: 'observed' }), expected);
  assert.deepEqual(parseCodexTurnEvidence(raw, { startedAt: at, finishedAt: at + 55 }), expected);
  assert.equal(parseCodexTurnEvidence(raw, { startedAt: at, finishedAt: at + 100 }), null);
  assert.equal(parseCodexTurnEvidence(raw, { turnId: 'missing' }), null);
});

test('Windows duplicate drive-letter and file URI paths are normalized without D:\\D:\\ corruption', () => {
  assert.equal(normalizeReportedPath('/D:/Example Projects/foo/bar.mjs', 'win32'), 'D:/Example Projects/foo/bar.mjs');
  assert.equal(normalizeReportedPath('file:///D:/Example%20Projects/foo/bar.mjs', 'win32'), 'D:/Example Projects/foo/bar.mjs');
  assert.equal(normalizeReportedPath('D:\\D:\\Example Projects\\foo\\bar.mjs', 'win32'), 'D:\\Example Projects\\foo\\bar.mjs');
  if (process.platform === 'win32') {
    const resolved = resolveReportedPath('D:\\Example Projects\\personal-ai-workbench', '/D:/Example Projects/personal-ai-workbench/src/agents.mjs');
    assert.equal(resolved, 'D:\\Example Projects\\personal-ai-workbench\\src\\agents.mjs');
    assert.doesNotMatch(resolved, /^[A-Za-z]:\\[A-Za-z]:\\/);
  }
});

test('Harness capability matrix and permission profile resolution map true native parameters', t => {
  const prevAppData = process.env.WORKBENCH_AGY_APP_DATA_DIR;
  delete process.env.WORKBENCH_AGY_APP_DATA_DIR;
  t.after(() => { if (prevAppData !== undefined) process.env.WORKBENCH_AGY_APP_DATA_DIR = prevAppData; });
  assert.equal(normalizePermissionMode('agy', 'accept-edits'), 'accept_edits');
  assert.equal(normalizePermissionMode('agy', 'plan'), 'read_only');
  assert.equal(normalizePermissionMode('dsh', 'danger-full-access'), 'full');
  assert.equal(normalizePermissionMode('codex', 'guardian', 'codex'), 'guardian');
  assert.equal(normalizePermissionMode('dsh', 'accept_edits'), null);

  const agyFull = resolvePermissionProfile({ id: 'agy', protocol: 'acp', args: ['acp'] }, 'full');
  assert.deepEqual(agyFull.extraArgs, ['--dangerously-skip-permissions']);
  assert.equal(agyFull.acpMode, 'default');

  const agyPlan = resolvePermissionProfile({ id: 'agy', protocol: 'acp', args: ['acp', '--dangerously-skip-permissions'] }, 'read_only', { sandbox: true });
  assert.deepEqual(agyPlan.stripArgs, ['--dangerously-skip-permissions']);
  assert.deepEqual(agyPlan.extraArgs, ['--sandbox']);
  assert.equal(agyPlan.acpMode, 'plan');

  const dshRo = resolvePermissionProfile({ id: 'dsh', protocol: 'acp', args: ['acp'] }, 'read_only');
  assert.equal(dshRo.extraEnv.DSH_PERMISSION_MODE, 'read-only');

  const codexGuardian = resolvePermissionProfile({ id: 'codex', protocol: 'codex', args: ['app-server'] }, 'guardian');
  assert.equal(codexGuardian.codex.approvalsReviewer, 'auto_review');
  assert.equal(codexGuardian.codex.sandbox, 'workspace-write');

  assert.equal(harnessCapabilities('codex', 'codex').supports_native_steer, true);
  assert.equal(harnessCapabilities('dsh', 'acp').supports_compact, false);
});

test('DSH tool_call correlation fixes empty approval previews and infers activity + changed files', () => {
  const cwd = process.platform === 'win32' ? 'D:\\work\\repo' : '/tmp/repo';
  const prior = { toolCallId: 'c1', kind: 'other', title: 'fs_write', rawInput: { path: 'src/index.mjs', content: 'x' } };
  const preview = acpApprovalPreview({
    toolCall: { toolCallId: 'c1' },
    options: [{ kind: 'allow_once', optionId: 'allow-once' }, { kind: 'reject_once', optionId: 'reject-once' }],
  }, cwd, prior, { allowExpanded: true });
  assert.equal(preview.tool, 'fs_write');
  assert.equal(preview.files[0].path, 'src/index.mjs');
  assert.deepEqual(preview.available_decisions, ['approve', 'deny']);

  assert.equal(acpActivity({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed' }, prior)?.summary, '编辑文件 index.mjs');
  assert.deepEqual(extractAcpChangedPaths({ status: 'completed' }, prior), ['src/index.mjs']);
  const diffFiles = extractDiffChangedFiles('diff --git a/src/a.mjs b/src/a.mjs\n+++ b/src/a.mjs\n+hello\n', cwd);
  assert.equal(diffFiles.length, 1);
  assert.ok(diffFiles[0].endsWith('a.mjs'));
});

test('Personal mode defaults to session FIFO queue, supports interrupt/wait_ms/inbox/defaults/global events and personal approve', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-harness-'));
  const alt = join(dir, 'alt-project');
  mkdirSync(alt, { recursive: true });
  const app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs'), fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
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
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const d = await api('/tasks/' + id);
      if (d.status === want) return d;
      if (['failed', 'completed', 'cancelled'].includes(d.status)) assert.fail('unexpected terminal status: ' + JSON.stringify(d));
      await wait(25);
    }
    assert.fail('timeout waiting for ' + want);
  };

  // 1. Per-agent defaults + wait_ms short wait
  const setDef = await api('/defaults', { payload: { agent: 'writer', cwd: alt, model: 'careful' } });
  assert.equal(setDef.defaults.cwd, alt);
  const fast = await api('/tasks', { payload: { agent: 'writer', text: 'report options', wait_ms: 5000 }, expected: 200 });
  assert.equal(fast.status, 'completed');
  assert.equal(JSON.parse(fast.result.text).model, 'careful');
  const projects = await api('/projects');
  assert.equal(projects.projects.find(p => p.project_id === fast.project_id).cwd, alt);

  // 2. Session FIFO queue (default auto -> queue, no SESSION_BUSY!) + inbox + personal approval with detail
  const first = await api('/tasks', { payload: { agent: 'control', text: 'request command' }, expected: 202 });
  const waiting = await until(first.task_id, 'input_required');
  assert.equal(waiting.input.type, 'approval');
  assert.equal(waiting.input.command, 'Write-Output "<fixture-private-command>"');
  assert.ok(waiting.input.input_id);

  // Second task on SAME running session queues automatically!
  const queued = await api('/tasks', { payload: { session_id: first.session_id, text: 'report settings' }, expected: 202 });
  assert.equal(queued.delivery_applied, 'queued');
  assert.equal(queued.queue_position, 1);
  assert.equal(queued.queued_behind_task_id, first.task_id);

  // Third task queued behind second, then cancelled without disturbing first!
  const toCancel = await api('/tasks', { payload: { session_id: first.session_id, text: 'cancel queued' }, expected: 202 });
  assert.equal(toCancel.queue_position, 2);
  const cancelled = await api('/tasks/' + toCancel.task_id + '/cancel', { method: 'POST' });
  assert.equal(cancelled.status, 'cancelled');

  // Inbox surfaces pending approval + running + queued
  const inbox = await api('/inbox');
  assert.equal(inbox.pending_approvals.length, 1);
  assert.equal(inbox.pending_approvals[0].input_id, waiting.input.input_id);
  assert.equal(inbox.queued.length, 1);
  assert.equal(inbox.queued[0].task_id, queued.task_id);

  // Approve via personal /approve endpoint with approve_session (acceptForSession!)
  await api('/tasks/' + first.task_id + '/approve', { payload: { input_id: waiting.input.input_id, decision: 'approve_session' } });
  const done1 = await until(first.task_id, 'completed');
  assert.equal(done1.result.text, 'approval: acceptForSession');
  const done2 = await until(queued.task_id, 'completed');
  assert.equal(done2.status, 'completed');

  // Global event stream captured lifecycle events
  const ev = await api('/events?after_event_id=0&limit=100');
  assert.ok(ev.events.some(e => e.type === 'task.approval_required' && e.task_id === first.task_id));
  assert.ok(ev.events.some(e => e.type === 'task.completed' && e.task_id === queued.task_id));

  // Interrupt delivery cancels active turn and immediately runs replacement
  const hold = await api('/tasks', { payload: { session_id: first.session_id, text: 'cancel me' }, expected: 202 });
  await until(hold.task_id, 'running');
  const replaced = await api('/tasks', { payload: { session_id: first.session_id, text: 'report settings', delivery: 'interrupt' }, expected: 202 });
  assert.equal(replaced.delivery_applied, 'interrupt_and_queue');
  assert.equal(replaced.interrupted_task_id, hold.task_id);
  await until(hold.task_id, 'cancelled');
  const replacedDone = await until(replaced.task_id, 'completed');
  assert.equal(replacedDone.status, 'completed');
});

test('Project session default continuation, parallel new_session, temp MD handoff cleanup, steer fallback, notifications, tickets and Codex questions', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-p1p2-'));
  const projA = join(dir, 'project-a');
  mkdirSync(projA, { recursive: true });
  let app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs'), fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
  });
  let base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
  t.after(async () => { await app?.stop(); rmSync(dir, { recursive: true, force: true }); });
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
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const d = await api('/tasks/' + id);
      if (d.status === want) return d;
      if (['failed', 'completed', 'cancelled'].includes(d.status)) assert.fail('unexpected terminal status: ' + JSON.stringify(d));
      await wait(25);
    }
    assert.fail('timeout waiting for ' + want);
  };

  // 1. Project defaults + automatic latest session continuation + parallel new_session
  const firstRun = await api('/tasks', { payload: { agent: 'writer', cwd: projA, text: 'turn one', wait_ms: 5000 }, expected: 200 });
  assert.equal(firstRun.status, 'completed');
  await api('/projects/' + firstRun.project_id + '/defaults', { payload: { model: 'careful', permission_mode: 'normal' } });

  // Second task on same project without session_id auto-continues the latest session!
  const continued = await api('/tasks', { payload: { agent: 'writer', project_id: firstRun.project_id, text: 'turn two', wait_ms: 5000 }, expected: 200 });
  assert.equal(continued.session_id, firstRun.session_id);
  assert.equal(continued.session_continued, true);
  assert.equal(continued.session_binding, 'project_latest');

  // Parallel fresh session with new_session: true inherits project defaults (model=careful)!
  const parallel = await api('/tasks', { payload: { agent: 'writer', project_id: firstRun.project_id, new_session: true, text: 'report options', wait_ms: 5000 }, expected: 200 });
  assert.notEqual(parallel.session_id, firstRun.session_id);
  assert.equal(JSON.parse(parallel.result.text).model, 'careful');

  // 2. Cross-agent handoff writes temp Markdown inside project cwd and auto-cleans after completion
  const codexPrime = await api('/tasks', { payload: { agent: 'control', project_id: firstRun.project_id, text: 'report settings', wait_ms: 5000 }, expected: 200 });
  assert.equal(codexPrime.status, 'completed');
  const handoff = await api('/tasks', {
    payload: {
      agent: 'writer',
      project_id: firstRun.project_id,
      new_session: true,
      source_session_id: codexPrime.session_id,
      source_task_id: codexPrime.task_id,
      handoff_mode: 'file',
      text: 'continue with handoff',
      wait_ms: 5000,
    },
    expected: 200,
  });
  assert.equal(handoff.status, 'completed');
  assert.match(handoff.handoff_file, /^\.workbench-handoff-[a-f0-9]{8}\.md$/);
  assert.match(handoff.result.text, /\.workbench-handoff-[a-f0-9]{8}\.md/);
  // Temp handoff file must be auto-cleaned after task completion!
  assert.equal(existsSync(join(projA, handoff.handoff_file)), false);
  // Stale handoff sweep cleans >24h orphaned files
  const stalePath = join(projA, '.workbench-handoff-deadbeef.md');
  writeFileSync(stalePath, 'stale');
  assert.equal(sweepStaleHandoffFiles([projA], Date.now() + 25 * 60 * 60 * 1000), 1);
  assert.equal(existsSync(stalePath), false);

  // 3. Non-Codex steer gracefully falls back to session queue (HTTP 202) instead of 409 STEER_UNAVAILABLE
  const acpWait = await api('/tasks', { payload: { agent: 'writer', cwd: projA, new_session: true, text: 'request permission' }, expected: 202 });
  const acpPending = await until(acpWait.task_id, 'input_required');
  assert.ok(acpPending.input.approval_path?.startsWith('/a/'));
  const steeredAcp = await api('/tasks/' + acpWait.task_id + '/steer', { payload: { text: 'queued after approval' }, expected: 202 });
  assert.equal(steeredAcp.queued, true);
  assert.equal(steeredAcp.delivery_applied, 'queued_fallback');
  assert.equal(steeredAcp.session_id, acpWait.session_id);
  // Explicit fallback='reject' still returns 409 STEER_UNAVAILABLE
  await api('/tasks/' + acpWait.task_id + '/steer', { payload: { text: 'strict steer', fallback: 'reject' }, expected: 409 });

  // 4. Ephemeral single-use mobile approval ticket (/a/<token>) approves and self-destructs!
  const ticketUrl = base + acpPending.input.approval_path;
  const htmlPage = await fetch(ticketUrl, { headers: { 'Sec-Fetch-Site': 'cross-site' } });
  assert.equal(htmlPage.status, 200);
  assert.equal(htmlPage.headers.get('x-frame-options'), 'DENY');
  const approvalHtml = await htmlPage.text();
  assert.match(approvalHtml, /等待审批/);
  assert.match(approvalHtml, /<button[^>]*value="approve"[^>]*>允许本次<\/button>/);
  const submitTicket = await fetch(ticketUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(submitTicket.status, 200);
  // Replay of used ticket fails with 409
  const replayTicket = await fetch(ticketUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: base },
    body: JSON.stringify({ decision: 'approve' }),
  });
  assert.equal(replayTicket.status, 409);
  assert.equal((await until(acpWait.task_id, 'completed')).status, 'completed');
  assert.equal((await until(steeredAcp.task_id, 'completed')).status, 'completed');

  // 5. Codex item/tool/requestUserInput -> input_required(type=question) -> POST /answer resumes turn!
  const qTask = await api('/tasks', { payload: { agent: 'control', project_id: firstRun.project_id, text: 'request question' }, expected: 202 });
  const qPending = await until(qTask.task_id, 'input_required');
  assert.equal(qPending.input.type, 'question');
  assert.equal(qPending.input.questions[0].id, 'target_env');
  await api('/tasks/' + qTask.task_id + '/answer', { payload: { input_id: qPending.input.input_id, answers: { target_env: ['staging'] } } });
  const qDone = await until(qTask.task_id, 'completed');
  assert.match(qDone.result.text, /staging/);

  // 6. Persistent notifications: coalescing, independent consumer cursors, ack, detail, and restart survival!
  const dotList = await api('/notifications?consumer=dot&coalesce=1');
  assert.ok(dotList.notifications.length > 0);
  // Stale approval_required for completed acpWait should be coalesced away in favor of task.completed
  assert.equal(dotList.notifications.some(e => e.task_id === acpWait.task_id && e.type === 'task.approval_required'), false);
  assert.equal(dotList.notifications.some(e => e.task_id === acpWait.task_id && e.type === 'task.completed'), true);
  const sampleId = dotList.notifications[0].event_id;
  const detail = await api('/notifications/' + sampleId);
  assert.equal(detail.event.event_id, sampleId);
  assert.ok(detail.task);

  await api('/notifications/ack', { payload: { consumer: 'dot', up_to_event_id: dotList.next_cursor } });
  assert.equal((await api('/notifications?consumer=dot')).notifications.length, 0);
  // Independent consumer 'audit' still sees all unacked notifications!
  assert.ok((await api('/notifications?consumer=audit')).notifications.length > 0);

  // Process metrics telemetry is reported on /api/agents
  const agents = (await api('/agents?agent=writer')).agents;
  assert.ok(agents[0].process_metrics.spawns >= 1);
  assert.ok(agents[0].process_metrics.reuses >= 1);

  // Restart server and confirm notification ledger & consumer ack survived!
  await app.stop();
  app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs'), fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
  });
  base = await app.start();
  assert.equal((await api('/notifications?consumer=dot')).notifications.length, 0);
  assert.ok((await api('/notifications?consumer=audit')).notifications.length > 0);
  assert.equal(readdirSync(projA).filter(f => f.startsWith('.workbench-handoff-')).length, 0);
});

test('AGY warm permission sync, live effective_permissions accuracy, and running hot-switch + deferred next-turn configure preserve the same native session', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-agy-cont-'));
  const agyFixture = fixture('agy', 'acp', 'fixture-acp.mjs');
  const app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [agyFixture],
    manualApproval: true,
  });
  // Ensure the built-in agy doesn't shadow our fixture agy in discover()
  const origAgents = app.workbench.agents.bind(app.workbench);
  app.workbench.agents = () => origAgents().filter(a => a.id !== 'agy').concat([{ ...agyFixture, installed: true, enabled: true }]);
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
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
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const d = await api('/tasks/' + id);
      if (d.status === want) return d;
      if (['failed', 'completed', 'cancelled'].includes(d.status)) assert.fail('unexpected terminal status: ' + JSON.stringify(d));
      await wait(25);
    }
    assert.fail('timeout waiting for ' + want);
  };

  // 1. Start in normal mode
  const t1 = await api('/tasks', { payload: { agent: 'agy', text: 'report options', wait_ms: 5000 }, expected: 200 });
  assert.equal(t1.status, 'completed');
  const r1 = JSON.parse(t1.result.text);
  assert.equal(r1.mode, 'default');
  assert.equal(r1.skip, false);
  assert.equal(t1.effective_permissions.permission_mode, 'normal');
  assert.equal(t1.effective_permissions.acp_mode, 'default');
  const nativeId = r1.sessionId;
  const pid1 = r1.pid;

  // 2. Idle switch to accept_edits on warm connection -> NO respawn, live effective_permissions IMMEDIATELY reports accept_edits!
  const cfg1 = await api('/sessions/' + t1.session_id + '/options', { payload: { id: 'permission_mode', value: 'accept_edits' } });
  assert.equal(cfg1.applied, 'immediate');
  assert.equal(cfg1.session_preserved, true);
  assert.equal(cfg1.effective_permissions.permission_mode, 'accept_edits');
  assert.equal(cfg1.effective_permissions.acp_mode, 'accept-edits');

  // Even when passing per-task model, stale options.mode must NOT revert accept_edits!
  const t2 = await api('/tasks', { payload: { session_id: t1.session_id, text: 'report options', model: 'careful', wait_ms: 5000 }, expected: 200 });
  const r2 = JSON.parse(t2.result.text);
  assert.equal(r2.sessionId, nativeId);
  assert.equal(r2.pid, pid1); // Same warm process!
  assert.equal(r2.mode, 'accept-edits');
  assert.equal(r2.model, 'careful');
  assert.equal(t2.effective_permissions.permission_mode, 'accept_edits');
  assert.equal(t2.effective_permissions.acp_mode, 'accept-edits');

  // 3. While running (waiting on approval), configure MUST NOT return 409:
  //    a) GET /options works while running
  //    b) accept_edits -> read_only hot-switches live (HTTP 200) on the same session & process
  //    c) read_only -> full defers to next turn (HTTP 202) without killing active turn or rebuilding native session
  //    d) model change defers to next turn (HTTP 202)
  const t3 = await api('/tasks', { payload: { session_id: t1.session_id, text: 'request permission' }, expected: 202 });
  const pending = await until(t3.task_id, 'input_required');

  const liveOpts = await api('/sessions/' + t1.session_id + '/options');
  assert.equal(liveOpts.run_state, 'running');
  assert.equal(liveOpts.effective_permissions.permission_mode, 'accept_edits');

  const hot = await api('/sessions/' + t1.session_id + '/options', { payload: { id: 'permission_mode', value: 'read_only' }, expected: 200 });
  assert.equal(hot.applied, 'hot');
  assert.equal(hot.session_preserved, true);
  assert.equal(hot.effective_permissions.permission_mode, 'read_only');
  assert.equal(hot.effective_permissions.acp_mode, 'plan');
  const activeSnapshot = await api('/tasks/' + t3.task_id);
  assert.equal(activeSnapshot.effective_permissions.permission_mode, 'read_only');

  const deferredFull = await api('/sessions/' + t1.session_id + '/options', { payload: { id: 'permission_mode', value: 'full' }, expected: 202 });
  assert.equal(deferredFull.applied, 'deferred_next_turn');
  assert.equal(deferredFull.session_preserved, true);
  assert.equal(deferredFull.pending_effective_permissions.permission_mode, 'full');
  assert.equal(deferredFull.effective_permissions.permission_mode, 'read_only'); // Active turn is STILL read_only!

  const deferredModel = await api('/sessions/' + t1.session_id + '/options', { payload: { id: 'model', value: 'fast' }, expected: 202 });
  assert.equal(deferredModel.applied, 'deferred_next_turn');

  // Approve t3 -> finishes cleanly without disruption
  await api('/tasks/' + t3.task_id + '/approve', { payload: { input_id: pending.input.input_id, decision: 'approve' } });
  await until(t3.task_id, 'completed');

  // 4. Next turn respawns with --dangerously-skip-permissions, resumes the EXACT SAME native sessionId, and applies deferred model='fast' + full!
  const t4 = await api('/tasks', { payload: { session_id: t1.session_id, text: 'report options', wait_ms: 5000 }, expected: 200 });
  const r4 = JSON.parse(t4.result.text);
  assert.equal(r4.sessionId, nativeId); // SAME native session preserved across full switch!
  assert.notEqual(r4.pid, pid1); // Respawned with --dangerously-skip-permissions
  assert.equal(r4.skip, true);
  assert.equal(r4.model, 'fast');
  assert.equal(t4.effective_permissions.permission_mode, 'full');
  assert.equal(t4.effective_permissions.skip_permissions, true);

  // 5. Switch full -> accept_edits when idle -> next turn respawns without skip-permissions, resumes SAME nativeId, and re-applies accept-edits!
  await api('/sessions/' + t1.session_id + '/options', { payload: { id: 'permission_mode', value: 'accept_edits' }, expected: 200 });
  const t5 = await api('/tasks', { payload: { session_id: t1.session_id, text: 'report options', wait_ms: 5000 }, expected: 200 });
  const r5 = JSON.parse(t5.result.text);
  assert.equal(r5.sessionId, nativeId);
  assert.equal(r5.skip, false);
  assert.equal(r5.mode, 'accept-edits');
  assert.equal(t5.effective_permissions.permission_mode, 'accept_edits');
  assert.equal(t5.effective_permissions.acp_mode, 'accept-edits');
});

test('MCP Events subscription challenge + Standard Webhooks HMAC delivery, Bark/ntfy lock-screen push, question/detail mobile tickets, and restart recovery blocked alerts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-notify-e2e-'));
  const received = { webhook: [], bark: [], ntfy: [] };
  const secret = 'whsec_' + Buffer.from('super-test-signing-key-32bytes!!').toString('base64');

  // Local HTTP receiver simulating OpenAI MCP Events callback + Bark + ntfy
  const receiver = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let parsed = {};
      try { parsed = JSON.parse(raw); } catch {}
      if (req.url === '/bad-challenge') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ challenge: 'wrong' }));
        return;
      }
      if (req.url === '/mcp-webhook') {
        const wid = req.headers['webhook-id'];
        const wts = req.headers['webhook-timestamp'];
        const wsig = req.headers['webhook-signature'];
        const expectedSig = signStandardWebhook(secret, wid, wts, raw);
        const sigValid = wsig === expectedSig;
        if (parsed.type === 'url_verification') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ challenge: sigValid ? parsed.challenge : 'bad-sig' }));
          return;
        }
        received.webhook.push({ headers: req.headers, body: parsed, sigValid });
        res.writeHead(200).end('ok');
        return;
      }
      if (req.url === '/bark/device123') {
        received.bark.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"code":200}');
        return;
      }
      if (req.url === '/') {
        received.ntfy.push(parsed);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"1"}');
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  const recvBase = `http://127.0.0.1:${receiver.address().port}`;
  const publicBaseUrl = 'https://demo.ngrok-free.app';
  const pushEnv = {
    WORKBENCH_BARK_URL: `${recvBase}/bark/device123`,
    WORKBENCH_NTFY_URL: `${recvBase}/my-topic`,
    WORKBENCH_NTFY_TOKEN: 'tk_private_test_token',
  };

  let app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs'), fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
    publicBaseUrl,
    pushEnv,
    pushRetryDelaysMs: [10, 20],
  });
  let base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
  t.after(async () => {
    await app?.stop();
    await new Promise(r => receiver.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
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
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const d = await api('/tasks/' + id);
      if (d.status === want) return d;
      if (['failed', 'completed', 'cancelled'].includes(d.status)) assert.fail('unexpected status: ' + JSON.stringify(d));
      await wait(25);
    }
    assert.fail('timeout waiting for ' + want);
  };
  const waitFor = async (fn, msg) => {
    for (let i = 0; i < 120; i++) {
      if (fn()) return;
      await wait(25);
    }
    assert.fail('timeout waiting for ' + msg);
  };

  // 1. Event catalog + challenge rejection + verified subscription
  const listed = await api('/event-subscriptions');
  assert.ok(listed.catalog.some(e => e.name === 'task.approval_required'));
  assert.ok(listed.catalog.some(e => e.name === 'task.question_required'));
  assert.ok(listed.catalog.some(e => e.name === 'task.blocked'));

  await api('/event-subscriptions', {
    payload: { events: ['*'], callbackUrl: `${recvBase}/bad-challenge`, secret },
    expected: 400,
  });

  const sub = await api('/event-subscriptions', {
    payload: { events: ['*'], callbackUrl: `${recvBase}/mcp-webhook`, secret },
    expected: 201,
  });
  assert.equal(sub.verified, true);
  assert.ok(sub.subscriptionId.startsWith('sub_'));

  // Status never exposes secret or device key
  const status = await api('/notifications/status');
  assert.equal(status.public_base_url_configured, true);
  assert.equal(status.subscriptions_count, 1);
  assert.equal(JSON.stringify(status).includes('device123'), false);
  assert.equal(JSON.stringify(status).includes('super-test-signing-key'), false);

  // 2. Question alerts proactively via ntfy/Bark/MCP Events without duplicate mobile Q&A page; answer happens via API/chat!
  const qTask = await api('/tasks', { payload: { agent: 'control', text: 'request question' }, expected: 202 });
  const qPending = await until(qTask.task_id, 'input_required');
  assert.equal(qPending.input.interaction_path, undefined, 'questions stay in AI conversation without duplicate /a/ form');
  assert.equal(qPending.input.interaction_url, undefined);

  await waitFor(() => received.webhook.some(w => w.body.event === 'task.question_required'), 'question webhook');
  await waitFor(() => received.bark.some(b => b.title.includes('[待回答]')), 'question bark');
  await waitFor(() => received.ntfy.some(n => n.title.includes('[待回答]') && n.topic === 'my-topic'), 'question ntfy');

  const qHook = received.webhook.find(w => w.body.event === 'task.question_required');
  assert.equal(qHook.sigValid, true);
  assert.equal(qHook.headers['x-mcp-subscription-id'], sub.subscriptionId);
  const qBark = received.bark.find(b => b.title.includes('[待回答]'));
  assert.equal(qBark.level, 'timeSensitive');
  assert.equal(qBark.url, undefined);
  const qNtfy = received.ntfy.find(n => n.title.includes('[待回答]') && n.topic === 'my-topic');
  assert.match(new URL(qNtfy.click).pathname, /^\/a\/[a-f0-9]{64}$/);
  assert.equal(qNtfy.priority, 4);
  // Minimal disclosure default: notification body does NOT leak internal question text/choices
  assert.doesNotMatch(qNtfy.message, /target_env/);

  // The private ntfy link answers the same pending native input without exposing it in a chat notification.
  const qPath = new URL(qNtfy.click).pathname;
  const qForm = await fetch(base + qPath);
  assert.equal(qForm.status, 200);
  assert.match(await qForm.text(), /提交回答/);
  const qAnswer = await fetch(base + qPath, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers: { target_env: ['prod'] } }),
  });
  assert.equal(qAnswer.status, 200);
  await qAnswer.json();
  assert.equal((await fetch(base + qPath)).status, 410);

  const qDone = await until(qTask.task_id, 'completed');
  assert.match(qDone.result.text, /prod/);

  // 3. Completed notification delivers cleanly without redundant mobile detail ticket (/a/)
  await waitFor(() => received.webhook.some(w => w.body.event === 'task.completed' && w.body.data.task_id === qTask.task_id), 'completed webhook');
  const doneHook = received.webhook.find(w => w.body.event === 'task.completed' && w.body.data.task_id === qTask.task_id);
  assert.equal(doneHook.body.data.interaction_path, undefined);

  // 4. Test push endpoint works end-to-end
  const testRes = await api('/notifications/test', { payload: { message: '锁屏连通性测试' } });
  assert.ok(testRes.deliveries.length >= 3);
  assert.ok(testRes.deliveries.every(d => d.ok === true));

  // 5. Restart recovery: persisted subscription survives restart AND recovered running task emits task.blocked!
  await app.stop();
  const statePath = join(dir, 'workbench.json');
  const rawState = JSON.parse(readFileSync(statePath, 'utf8'));
  rawState.jobs.push({
    id: 'interrupted-job-1',
    projectId: 'local',
    agentId: 'writer',
    sessionId: qTask.session_id,
    status: 'running',
    createdAt: Date.now() - 5000,
    startedAt: Date.now() - 4000,
    events: [{ seq: 1, at: Date.now() - 4000, stage: 'running', summary: 'running', status: 'running' }],
  });
  writeFileSync(statePath, JSON.stringify(rawState));

  app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [fixture('control', 'codex', 'fixture-codex.mjs'), fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
    publicBaseUrl,
    pushEnv,
    pushRetryDelaysMs: [10, 20],
  });
  base = await app.start();
  await waitFor(() => received.webhook.some(w => w.body.event === 'task.blocked' && w.body.data.task_id === 'interrupted-job-1'), 'restart blocked webhook');
  const afterRestart = await api('/notifications?consumer=dot');
  assert.ok(afterRestart.notifications.some(n => n.type === 'task.blocked' && n.task_id === 'interrupted-job-1'));

  // Unsubscribe removes persisted subscription
  const unsub = await api('/event-subscriptions/' + sub.subscriptionId, { method: 'DELETE' });
  assert.equal(unsub.removed, true);
  assert.equal((await api('/event-subscriptions')).subscriptions.length, 0);
});

test('PushNotifier strips actionable approval tickets on unauthenticated/public ntfy.sh and enforces minimal disclosure by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-push-sec-'));
  const sent = [];
  const { PushNotifier } = await import('../src/push-notifier.mjs');
  const notifier = new PushNotifier(dir, {
    env: { WORKBENCH_NTFY_URL: 'https://ntfy.sh/public-unguessable-topic' },
    fetchFn: async (url, init) => {
      sent.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
      return new Response('ok', { status: 200 });
    },
    retryDelaysMs: [],
  });
  try {
    await notifier.dispatch({
      event_id: 99,
      type: 'task.approval_required',
      task_id: 'task-secret-1234',
      agent: 'agy',
      summary: '等待人工审批',
      interaction_url: 'https://private.example/a/' + 'f'.repeat(64),
      input: { category: 'shell', command: 'rm -rf /secret/path --token=abc' },
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.click, undefined, 'Actionable approval ticket must NEVER be sent to unauthenticated public ntfy.sh');
    assert.doesNotMatch(sent[0].body.message, /rm -rf|--token=abc/);
    assert.equal(notifier.configuredChannels()[0].ticket_links_enabled, false);
  } finally {
    notifier.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AGY native steer RPC handle relay, confirm-read handoff cleanup, green Chinese detail badge, and runtime metrics', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-p1p2-adv-'));
  const agyFixture = fixture('agy', 'acp', 'fixture-acp.mjs');
  const dshFixture = fixture('dsh', 'acp', 'fixture-acp.mjs');
  const app = createWorkbenchServer({
    cwd: dir, stateDir: dir, port: 0, bind: '127.0.0.1', projectRoots: [dir],
    agents: [agyFixture, dshFixture],
    manualApproval: true,
  });
  const origAgents = app.workbench.agents.bind(app.workbench);
  app.workbench.agents = () => origAgents().filter(a => !['agy', 'dsh'].includes(a.id)).concat([
    { ...agyFixture, installed: true, enabled: true },
    { ...dshFixture, installed: true, enabled: true },
  ]);
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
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
  const until = async (id, want) => {
    for (let i = 0; i < 200; i++) {
      const d = await api('/tasks/' + id);
      if (d.status === want) return d;
      if (['failed', 'completed', 'cancelled'].includes(d.status)) assert.fail('unexpected status: ' + JSON.stringify(d));
      await wait(25);
    }
    assert.fail('timeout waiting for ' + want);
  };

  // 1. /api/health returns live runtime_metrics
  const health = await api('/health');
  assert.equal(health.status, 'ok');
  assert.ok(health.runtime_metrics.rss_mb > 0);
  assert.equal(typeof health.runtime_metrics.active_connections, 'number');

  // 2. AGY native_steer RPC handle relay mid-turn!
  const hold = await api('/tasks', { payload: { agent: 'agy', text: 'hold for steer' }, expected: 202 });
  await until(hold.task_id, 'running');
  await wait(80);
  const steered = await api('/tasks/' + hold.task_id + '/steer', { payload: { text: 'add ZEBRA-99' }, expected: 200 });
  assert.equal(steered.task_id, hold.task_id);
  const done = await until(hold.task_id, 'completed');
  assert.match(done.result.text, /ZEBRA-99/);
  assert.equal(done.usage?.cachedReadTokens, 1234);
  assert.equal(done.title, 'hold for steer');

  // 3. Completed task notification delivers cleanly without redundant mobile /a/ detail ticket
  const notifs = await api('/notifications?consumer=ui');
  const doneNotif = notifs.notifications.find(n => n.task_id === hold.task_id && n.type === 'task.completed');
  assert.ok(doneNotif);
  assert.equal(doneNotif.interaction_path, undefined);
  assert.equal(doneNotif.task_title, 'hold for steer');

  // 4. Temp Markdown handoff stays on disk when unconfirmed, then cleans on POST /handoff/ack
  const handoffTask = await api('/tasks', {
    payload: {
      agent: 'dsh',
      source_session_id: hold.session_id,
      handoff_mode: 'file',
      text: 'silent handoff',
      wait_ms: 5000,
    },
    expected: 200,
  });
  assert.equal(handoffTask.status, 'completed');
  assert.ok(handoffTask.handoff_file);
  const range = '/sessions/' + handoffTask.session_id + '/handoff?task_id=' + handoffTask.task_id
    + '&index=0&length=4&snapshot=';
  const page = await api(range + handoffTask.handoff.snapshot);
  assert.equal(page.text, 'hold');
  await api(range + '0'.repeat(64), { expected: 409 });
  assert.equal(handoffTask.handoff_read_confirmed, false);
  assert.equal(existsSync(join(dir, handoffTask.handoff_file)), true, 'Unconfirmed handoff file must be kept until read confirmation');

  const acked = await api('/tasks/' + handoffTask.task_id + '/handoff/ack', { method: 'POST' });
  assert.equal(acked.cleaned, true);
  assert.equal(acked.handoff_read_confirmed, true);
  assert.equal(existsSync(join(dir, handoffTask.handoff_file)), false);

  // An AGY refresh strips task labels. Only the exact window may be restored.
  const original = await api('/tasks', { payload: { agent: 'agy', new_session: true, text: 'bound window', wait_ms: 5000 } });
  const receiving = await api('/tasks', { payload: { agent: 'dsh', new_session: true, source_session_id: original.session_id,
    source_task_id: original.task_id, handoff_mode: 'inline', text: 'verify', wait_ms: 5000 } });
  const read = '/sessions/' + receiving.session_id + '/handoff?task_id=' + receiving.task_id
    + '&index=0&snapshot=' + receiving.handoff.snapshot;
  await api('/sessions/' + original.session_id);
  assert.equal((await api(read)).text, 'bound window');
  await api('/tasks', { payload: { session_id: original.session_id, agent: 'agy', text: 'changed', wait_ms: 5000 } });
  await api('/sessions/' + original.session_id);
  await api(read, { expected: 409 });
});

test('Test runs never leak live ntfy/push notifications and expired approvals become non-actionable with 410 HTML', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-iso-push-'));
  const proj = join(dir, 'proj');
  mkdirSync(proj, { recursive: true });

  const prevUrl = process.env.WORKBENCH_NTFY_URL;
  const prevTok = process.env.WORKBENCH_NTFY_TOKEN;
  const prevPub = process.env.WORKBENCH_PUBLIC_BASE_URL;
  const pushCalls = [];
  process.env.WORKBENCH_NTFY_URL = 'http://127.0.0.1:18765/workbench';
  process.env.WORKBENCH_NTFY_TOKEN = 'tk_should_never_be_sent_from_test';
  process.env.WORKBENCH_PUBLIC_BASE_URL = 'https://should-not-leak.example';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.WORKBENCH_NTFY_URL; else process.env.WORKBENCH_NTFY_URL = prevUrl;
    if (prevTok === undefined) delete process.env.WORKBENCH_NTFY_TOKEN; else process.env.WORKBENCH_NTFY_TOKEN = prevTok;
    if (prevPub === undefined) delete process.env.WORKBENCH_PUBLIC_BASE_URL; else process.env.WORKBENCH_PUBLIC_BASE_URL = prevPub;
  });

  const app = createWorkbenchServer({
    port: 0,
    bind: '127.0.0.1',
    stateDir: dir,
    cwd: proj,
    projectRoots: [dir],
    agents: [fixture('writer', 'acp', 'fixture-acp.mjs')],
    manualApproval: true,
    approvalTimeoutMs: 220,
    pushFetch: async (url) => { pushCalls.push(String(url)); return new Response('ok'); },
  });
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });
  const base = await app.start();
  const token = readFileSync(join(dir, 'api-token'), 'utf8').trim();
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

  // 1. Live push env vars are isolated automatically under node --test
  const status = await api('/notifications/status');
  assert.deepEqual(status.channels, []);
  assert.equal(status.public_base_url_configured, false);

  // 2. Trigger approval and let it expire naturally
  const task = await api('/tasks', { payload: { agent: 'writer', cwd: proj, text: 'request permission' }, expected: 202 });
  let pending;
  for (let i = 0; i < 80; i++) {
    const d = await api('/tasks/' + task.task_id);
    if (d.status === 'input_required') { pending = d; break; }
    await wait(20);
  }
  assert.ok(pending?.input?.approval_path?.startsWith('/a/'));
  const beforeExpiry = await api('/notifications?consumer=check&coalesce=1');
  const pendingEvent = beforeExpiry.notifications.find(e => e.task_id === task.task_id && e.type === 'task.approval_required');
  assert.ok(pendingEvent);
  assert.equal(pendingEvent.actionable, true);

  // Wait for approval timeout + task completion/denial
  await wait(350);
  const afterCoalesced = await api('/notifications?consumer=check&coalesce=1');
  assert.equal(
    afterCoalesced.notifications.some(e => e.event_id === pendingEvent.event_id),
    false,
    'Expired approval must not remain in coalesced unread notifications',
  );
  const detail = await api('/notifications/' + pendingEvent.event_id);
  assert.equal(detail.event.actionable, false);
  assert.equal(detail.event.input_resolution, 'expired');
  assert.equal(detail.event.interaction_url, undefined);

  // 3. Expired mobile link returns friendly 410 HTML instead of raw JSON
  const expiredPage = await fetch(base + pending.input.approval_path);
  assert.equal(expiredPage.status, 410);
  assert.match(expiredPage.headers.get('content-type') || '', /text\/html/i);
  const expiredHtml = await expiredPage.text();
  assert.match(expiredHtml, /操作链接已失效/);
  assert.doesNotMatch(expiredHtml, /<button/);

  // 4. Zero outbound pushes were attempted despite process.env.WORKBENCH_NTFY_URL being set
  assert.deepEqual(pushCalls, []);
});

test('Context observability distinguishes confirmed compaction, restart rebuild, model/window change, unknown drop and extracts real cache metrics', async t => {
  const { buildContextObservability, extractCacheMetrics, observeUsageTransition, recordContextEvent } = await import('../src/context-observability.mjs');
  const { classifyTaskError } = await import('../src/tasks.mjs');

  // 1. Real AGY transcript CHECKPOINT parsing (confirmed compaction + real cache_read_tokens)
  const dir = mkdtempSync(join(tmpdir(), 'wb-ctx-obs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logFile = join(dir, 'transcript.jsonl');
  writeFileSync(logFile, [
    JSON.stringify({ step_index: 100, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T13:29:00Z', model: 'gemini-4-neon-high', input_tokens: 4000, cache_read_tokens: 485000, output_tokens: 500 }),
    JSON.stringify({ step_index: 101, type: 'CHECKPOINT', created_at: '2026-12-07T13:30:08Z', input_tokens: 4660, cache_read_tokens: 510760, output_tokens: 6847, content: '# Resuming from a compaction\nSummary...' }),
    JSON.stringify({ step_index: 102, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T13:31:00Z', model: 'gemini-4-neon-high', input_tokens: 2300, cache_read_tokens: 75000, output_tokens: 300 }),
  ].join('\n'));

  const agySession = {
    agentId: 'agy',
    native: '89f6c5fa-e49f-4306-8fee-b4c2b77bc414',
    reconnected: true,
    contextUsage: { used: 77300, size: 1000000, percent: 7.73 },
  };
  const agyObs = buildContextObservability(agySession, { transcriptPath: logFile });
  assert.equal(agyObs.native_continuity, 'preserved');
  assert.equal(agyObs.confirmed_compactions, 1);
  assert.equal(agyObs.latest_event.kind, 'compaction');
  assert.equal(agyObs.latest_event.trigger, 'native_auto');
  assert.equal(agyObs.latest_event.confidence, 'confirmed');
  assert.equal(agyObs.latest_event.before_usage.used, 515420);
  assert.equal(agyObs.latest_event.after_usage.used, 77300);
  assert.equal(agyObs.cache.cached_read_tokens, 75000);
  assert.equal(agyObs.cache.input_tokens, 2300);
  assert.ok(agyObs.cache.cache_hit_ratio > 0.96);

  // 2. Restart rebuild drop without confirmed compaction is NOT misclassified as compaction
  const rebuildSession = { agentId: 'codex', native: 'thread-1', reconnected: true, contextUsage: { used: 200000, size: 475000, percent: 42.1 } };
  observeUsageTransition(rebuildSession, { used: 30000, size: 475000, percent: 6.31 }, { justReconnected: true, at: 1796651000000 });
  const rebuildObs = buildContextObservability(rebuildSession);
  assert.equal(rebuildObs.confirmed_compactions, 0);
  assert.equal(rebuildObs.latest_event.kind, 'restart_rebuild');
  assert.equal(rebuildObs.latest_event.confidence, 'inferred');

  // 3. Model / window change drop is classified as metric_or_model_change
  const modelSession = { agentId: 'codex', native: 'thread-2', contextUsage: { used: 120000, size: 475000, percent: 25.2 } };
  observeUsageTransition(modelSession, { used: 20000, size: 200000, percent: 10 }, { justReconnected: false, at: 1796651100000 });
  const modelObs = buildContextObservability(modelSession);
  assert.equal(modelObs.confirmed_compactions, 0);
  assert.equal(modelObs.latest_event.kind, 'metric_or_model_change');

  // 4. Unknown drop without confirmation does NOT inflate confirmed_compactions
  const unknownSession = { agentId: 'dsh', native: 'dsh-1', contextUsage: { used: 100000, size: 200000, percent: 50 } };
  observeUsageTransition(unknownSession, { used: 15000, size: 200000, percent: 7.5 }, { justReconnected: false, at: 1796651200000 });
  const unknownObs = buildContextObservability(unknownSession);
  assert.equal(unknownObs.confirmed_compactions, 0);
  assert.equal(unknownObs.latest_event.kind, 'unknown_drop');

  // 5. Codex cache metrics computation (inputTokens includes cachedInputTokens)
  const codexCache = extractCacheMetrics({ inputTokens: 20000, cachedInputTokens: 15000, outputTokens: 200 }, 'codex_token_usage');
  assert.equal(codexCache.cached_read_tokens, 15000);
  assert.equal(codexCache.cache_hit_ratio, 0.75);

  // 6. Deduplication preserves single event when recorded twice
  recordContextEvent(unknownSession, { event_id: 'manual:1', kind: 'compaction', trigger: 'manual', confidence: 'confirmed', at: 1796651900000 });
  recordContextEvent(unknownSession, { event_id: 'manual:1', kind: 'compaction', trigger: 'manual', confidence: 'confirmed', at: 1796651900000, after_usage: { used: 10000, size: 200000 } });
  const dedupedObs = buildContextObservability(unknownSession);
  assert.equal(dedupedObs.confirmed_compactions, 1);
  assert.equal(dedupedObs.latest_event.after_usage.used, 10000);

  // 7. Actionable error diagnostics classify auth, network, upstream, disconnect and OUTCOME_UNKNOWN
  assert.equal(classifyTaskError({ status: 'failed', error: 'Authentication required' }).category, 'auth_failure');
  assert.equal(classifyTaskError({ status: 'failed', error: 'fetch failed ECONNREFUSED' }).category, 'network_error');
  assert.equal(classifyTaskError({ status: 'failed', error: 'HTTP 429 rate limit exceeded' }).category, 'upstream_service_error');
  assert.equal(classifyTaskError({ status: 'failed', error: 'Agent disconnected (1)' }).category, 'process_disconnect');
  assert.equal(classifyTaskError({ status: 'unknown', error: '工作台上次退出时结果未确认' }).category, 'outcome_unknown');
  assert.equal(classifyTaskError({ status: 'unknown', error: '工作台上次退出时结果未确认' }).retry_safe, false);
});



