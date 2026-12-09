import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveNotificationLayer, resolveResourceLock, resolveTaskConfig } from '../src/config-inheritance.mjs';
import { detectAgyNativeAppDataDir } from '../src/native-sessions.mjs';
import { createWorkbenchServer } from '../src/server.mjs';
import { Rpc } from '../src/rpc.mjs';
import { WorkspaceLockManager } from '../src/worktree.mjs';

const execFileAsync = promisify(execFile);
const fixtureAcp = fileURLToPath(new URL('./fixture-acp.mjs', import.meta.url));
const windowsControl = fileURLToPath(new URL('../scripts/windows-control.mjs', import.meta.url));

test('resolveResourceLock decouples unrelated tasks while preserving real write conflict protection', async () => {
  const wsKey = 'ws:d:/repo';
  const defaultWrite = resolveResourceLock({ workspaceKey: wsKey, projectCwd: 'D:\\repo', sessionId: 's1', permissionMode: 'full' });
  const readOverride = resolveResourceLock({ workspaceKey: wsKey, projectCwd: 'D:\\repo', sessionId: 's2', permissionMode: 'full', resourceScope: 'read' });
  const isolatedA = resolveResourceLock({ workspaceKey: wsKey, projectCwd: 'D:\\repo', sessionId: 's3', permissionMode: 'full', resourceScope: 'isolated' });
  const scopeDocs = resolveResourceLock({ workspaceKey: wsKey, projectCwd: 'D:\\repo', sessionId: 's4', permissionMode: 'normal', resourceScope: 'path:docs' });
  const scopeSrc = resolveResourceLock({ workspaceKey: wsKey, projectCwd: 'D:\\repo', sessionId: 's5', permissionMode: 'normal', resourceScope: 'path:src' });

  assert.equal(defaultWrite.lockMode, 'write');
  assert.equal(readOverride.lockMode, 'read');
  assert.equal(isolatedA.lockKey, 'session:s3');
  assert.notEqual(scopeDocs.lockKey, scopeSrc.lockKey);

  // Verify disjoint scopes run in parallel while same scope & same session strictly serialize
  const locks = new WorkspaceLockManager();
  let concurrent = 0;
  let maxConcurrent = 0;
  const run = (lock, sessionId) => locks.schedule({ workspace: lock.lockKey, sessionId, mode: lock.lockMode }, async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise(r => setTimeout(r, 35));
    concurrent--;
  });
  await Promise.all([run(scopeDocs, 's4'), run(scopeSrc, 's5'), run(isolatedA, 's3')]);
  assert.equal(maxConcurrent, 3, 'disjoint scopes and isolated sessions must execute in parallel');

  // Same session must ALWAYS serialize even under resource_scope=isolated
  let sameSessionOverlap = 0;
  let sameSessionActive = 0;
  const sameRun = () => locks.schedule({ workspace: isolatedA.lockKey, sessionId: 's3', mode: isolatedA.lockMode }, async () => {
    sameSessionActive++;
    sameSessionOverlap = Math.max(sameSessionOverlap, sameSessionActive);
    await new Promise(r => setTimeout(r, 25));
    sameSessionActive--;
  });
  await Promise.all([sameRun(), sameRun()]);
  assert.equal(sameSessionOverlap, 1, 'same session must remain strictly serialized');
});

test('4-layer config inheritance prevents cross-agent model leak and tracks config_sources', () => {
  const defaults = {
    global: { delivery: 'queue', sandbox: true, resource_scope: 'read', agy_app_data_dir: 'antigravity', notifications: { progress_enabled: false } },
    agy: { model: 'gemini-2.5-pro', permission_mode: 'accept_edits' },
    codex: { model: 'gpt-5.4', permission_mode: 'full' },
  };
  const projectDefaults = {
    default_agent: 'codex',
    model: 'gpt-5.4-codex',
    reasoning_effort: 'high',
    agents: {
      agy: { permission_mode: 'normal', resource_scope: 'path:src' },
    },
    notifications: { progress_enabled: true },
  };

  // AGY must NOT inherit project's Codex model; it inherits agent_default model + project_agent permission/scope + global delivery/sandbox/app_data_dir
  const agyRes = resolveTaskConfig({
    defaults,
    projectDefaults,
    spec: { id: 'agy', protocol: 'acp' },
    taskInput: {},
  });
  assert.equal(agyRes.model, 'gemini-2.5-pro');
  assert.equal(agyRes.sources.model, 'agent_default');
  assert.equal(agyRes.permissionMode, 'normal');
  assert.equal(agyRes.sources.permission_mode, 'project_agent');
  assert.equal(agyRes.resourceScope, 'path:src');
  assert.equal(agyRes.sources.resource_scope, 'project_agent');
  assert.equal(agyRes.delivery, 'queue');
  assert.equal(agyRes.sources.delivery, 'global');
  assert.equal(agyRes.sandbox, true);
  assert.equal(agyRes.agyAppDataDir, 'antigravity');

  // Codex matches project.default_agent, so it inherits project model & effort
  const codexRes = resolveTaskConfig({
    defaults,
    projectDefaults,
    spec: { id: 'codex', protocol: 'codex' },
    taskInput: {},
  });
  assert.equal(codexRes.model, 'gpt-5.4-codex');
  assert.equal(codexRes.sources.model, 'project');
  assert.equal(codexRes.effort, 'high');
  assert.equal(codexRes.sources.reasoning_effort, 'project');

  // Task override wins over session & project
  const taskOverride = resolveTaskConfig({
    defaults,
    projectDefaults,
    session: { permissionMode: 'plan', sandbox: false },
    spec: { id: 'agy', protocol: 'acp' },
    taskInput: { explicitPermission: 'full', resourceScope: 'isolated' },
  });
  assert.equal(taskOverride.permissionMode, 'full');
  assert.equal(taskOverride.sources.permission_mode, 'task');
  assert.equal(taskOverride.sandbox, false);
  assert.equal(taskOverride.sources.sandbox, 'session');
  assert.equal(taskOverride.resourceScope, 'isolated');

  // Notification 4-layer merge
  const notif = resolveNotificationLayer({
    defaults,
    projectDefaults,
    taskNotify: 'silent',
  });
  assert.equal(notif.progress_enabled, false);
  assert.deepEqual(notif.enabled_events, []);
});

test('detectAgyNativeAppDataDir selects the newer conversation store when UUID exists in both dirs', t => {
  const fakeHome = mkdtempSync(join(tmpdir(), 'wb-agy-home-'));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const uuid = '11111111-2222-3333-4444-555555555555';
  const cliConv = join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  const ideConv = join(fakeHome, '.gemini', 'antigravity', 'conversations');
  mkdirSync(cliConv, { recursive: true });
  mkdirSync(ideConv, { recursive: true });
  const cliFile = join(cliConv, uuid + '.db');
  const ideFile = join(ideConv, uuid + '.db');
  writeFileSync(cliFile, 'cli');
  writeFileSync(ideFile, 'ide');
  // Make CLI newer -> must choose antigravity-cli
  utimesSync(ideFile, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  utimesSync(cliFile, new Date(1_700_000_060_000), new Date(1_700_000_060_000));
  assert.equal(detectAgyNativeAppDataDir(uuid, { USERPROFILE: fakeHome }), 'antigravity-cli');

  // Make IDE newer -> must choose antigravity
  utimesSync(ideFile, new Date(1_700_000_120_000), new Date(1_700_000_120_000));
  assert.equal(detectAgyNativeAppDataDir(uuid, { USERPROFILE: fakeHome }), 'antigravity');
});

test('server supports single-shot /api/overview, lazy scratch project, resource_scope and 4-layer defaults', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-srv-opt-'));
  const stateDir = join(root, 'state');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const token = 'test-token-for-decoupling-and-overview-123456';
  const app = createWorkbenchServer({
    stateDir,
    cwd: repoDir,
    port: 0,
    token,
    manualApproval: false,
    agents: [{ id: 'mock', name: 'Mock ACP', protocol: 'acp', command: process.execPath, args: [fixtureAcp] }],
  });
  const baseUrl = await app.start();
  t.after(async () => {
    await app.stop();
    rmSync(root, { recursive: true, force: true });
  });
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const req = async (p, init) => {
    const r = await fetch(baseUrl + p, { ...init, headers: { ...headers, ...(init?.headers || {}) } });
    return { status: r.status, body: await r.json() };
  };

  // Single-shot /api/overview
  const ov = await req('/api/overview?quota=0&include_inbox=1');
  assert.equal(ov.status, 200);
  assert.equal(ov.body.status, 'ok');
  assert.ok(Array.isArray(ov.body.agents));
  assert.ok(Array.isArray(ov.body.projects));
  assert.ok(ov.body.inbox && typeof ov.body.inbox.last_event_id === 'number');
  // Lazy scratch project must not pollute initial projects list before use
  assert.equal(ov.body.projects.some(p => p.project_id === 'scratch'), false);

  // Set global default resource_scope & verify lazy scratch dispatch
  const setG = await req('/api/defaults', { method: 'POST', body: JSON.stringify({ delivery: 'queue', resource_scope: 'isolated' }) });
  assert.equal(setG.status, 200);
  assert.equal(setG.body.global.resource_scope, 'isolated');

  const d1 = await req('/api/tasks', {
    method: 'POST',
    body: JSON.stringify({ agent: 'mock', project_id: 'scratch', text: 'hello scratch', wait_ms: 5000 }),
  });
  assert.ok([200, 202].includes(d1.status));
  assert.equal(d1.body.lock_scope, 'isolated');
  assert.equal(d1.body.config_sources.resource_scope, 'global');
});

test('workbench.close() flushes task.blocked push delivery instead of silently dropping it', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-shutdown-push-'));
  const stateDir = join(root, 'state');
  const repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const delivered = [];
  const app = createWorkbenchServer({
    stateDir,
    cwd: repoDir,
    port: 0,
    token: 'test-token-for-shutdown-push-flush-123456',
    manualApproval: false,
    pushEnv: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'dummy-local-tok' },
    pushFetch: async (_url, init) => {
      delivered.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
    },
    pushRetryDelaysMs: [10],
    agents: [{ id: 'mock', name: 'Mock ACP', protocol: 'acp', command: process.execPath, args: [fixtureAcp, 'agy'] }],
  });
  const baseUrl = await app.start();
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const headers = { Authorization: 'Bearer test-token-for-shutdown-push-flush-123456', 'Content-Type': 'application/json' };
  const res = await fetch(baseUrl + '/api/tasks', {
    method: 'POST',
    headers,
    body: JSON.stringify({ agent: 'mock', text: 'hold for steer' }),
  });
  assert.equal(res.status, 202);
  await new Promise(r => setTimeout(r, 250));
  await app.stop();
  assert.ok(delivered.some(d => /异常阻塞|中断/.test(d.title + ' ' + d.message)), 'shutdown must flush task.blocked push before exiting');
});

test('RPC shutdown is bounded when the child exited but the pipe close does not settle', async () => {
  const rpc = new Rpc({ protocol: 'acp', command: process.execPath, args: ['-e', ''] }, process.cwd(), () => {});
  await once(rpc.child, 'exit');
  // Model a descendant retaining stdio after the RPC child exited.
  rpc.exited = new Promise(() => {});
  const keepAlive = setTimeout(() => {}, 6000);
  const started = Date.now();
  try {
    await rpc.close();
    assert.ok(Date.now() - started < 4600, 'shutdown waited for a descendant holding the pipe');
  } finally { clearTimeout(keepAlive); }
});

test('windows-control restart-when-idle drains cleanly, rotates PID, writes receipt and preserves health', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-rwi-'));
  const stateDir = join(root, 'state');
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true });
  let rejectNtfy = true;
  const notices = [];
  const ntfy = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.headers.authorization, 'Bearer isolated-deploy-notification-key');
    if (rejectNtfy) { res.writeHead(503).end(); return; }
    const msg = JSON.parse(Buffer.concat(chunks));
    const id = 'test-' + (notices.length + 1);
    notices.push({ id, title: msg.title });
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, event: 'message' }));
  });
  ntfy.listen(0, '127.0.0.1');
  await once(ntfy, 'listening');
  const env = {
    ...process.env,
    WORKBENCH_DATA: stateDir,
    WORKBENCH_STATE_DIR: stateDir,
    WORKBENCH_CWD: workDir,
    WORKBENCH_PORT: '0',
    WORKBENCH_NO_TASK: '1',
    WORKBENCH_DISABLE_PUSH: '1',
    WORKBENCH_NTFY_URL: 'http://127.0.0.1:' + ntfy.address().port + '/workbench',
    WORKBENCH_NTFY_TOKEN: 'isolated-deploy-notification-key',
  };
  t.after(async () => {
    ntfy.close();
    try { await execFileAsync(process.execPath, [windowsControl, 'stop'], { env, timeout: 15000 }); } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  // Start isolated server
  const started = await execFileAsync(process.execPath, [windowsControl, 'start'], { env, timeout: 20000 });
  assert.match(started.stdout.trim(), /^http:\/\/127\.0\.0\.1:\d+$/);
  const ctrlBefore = JSON.parse(readFileSync(join(stateDir, 'windows-control.json'), 'utf8'));
  assert.ok(ctrlBefore.pid > 0);
  const restart = () => execFileAsync(process.execPath,
    [windowsControl, 'restart-when-idle', '--timeout-sec=30', '--settle-ms=400'], { env, timeout: 30000 });
  await assert.rejects(restart(), err => JSON.parse(err.stdout.trim()).reason === 'NTFY_PRENOTICE_FAILED');
  assert.equal(JSON.parse(readFileSync(join(stateDir, 'windows-control.json'), 'utf8')).pid, ctrlBefore.pid);
  rejectNtfy = false;

  // An incomplete HTTP body can keep the old listener in an unbounded close() wait.
  const port = Number(new URL(ctrlBefore.url).port);
  const socket = createConnection({ host: '127.0.0.1', port });
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  const oldToken = readFileSync(join(stateDir, 'api-token'), 'utf8').trim();
  socket.write('POST /api/tasks HTTP/1.1\r\nHost: 127.0.0.1:' + port + '\r\nAuthorization: Bearer ' + oldToken +
    '\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{');
  const rwi = await restart();
  const out = JSON.parse(rwi.stdout.trim());
  assert.equal(out.restarted, true);
  assert.equal(out.old_pid, ctrlBefore.pid);
  assert.notEqual(out.new_pid, ctrlBefore.pid);
  assert.equal(out.pid_changed, true);
  assert.equal(out.health_ok, true);
  assert.deepEqual(notices.map(n => n.id), [out.pre_ntfy_id, out.recovery_ntfy_id]);
  assert.match(notices[0].title, /即将重启/);
  assert.match(notices[1].title, /已恢复/);

  // Receipt persisted & visible via /api/health
  const receiptPath = join(stateDir, 'last-restart.json');
  assert.equal(existsSync(receiptPath), true);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.new_pid, out.new_pid);

  const token = readFileSync(join(stateDir, 'api-token'), 'utf8').trim();
  const health = await (await fetch(out.url + '/api/health', { headers: { Authorization: 'Bearer ' + token } })).json();
  assert.equal(health.status, 'ok');
  assert.equal(health.runtime_metrics.pid, out.new_pid);
  assert.equal(health.runtime_metrics.last_restart.new_pid, out.new_pid);
});
