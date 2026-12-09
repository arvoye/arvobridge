import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createConnection, createServer } from 'node:net';
import { appendFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkbenchServer } from '../src/server.mjs';
import { root, stateDirectory } from '../src/paths.mjs';
import { publishMaintenanceNtfy } from '../src/push-notifier.mjs';
import { processIsAlive, readServerLock } from '../src/state-lock.mjs';

if (process.platform !== 'win32') throw new Error('This launcher is for Windows. Use npm start on other platforms.');
const localEnv = join(root, '.env.local');
if (existsSync(localEnv)) process.loadEnvFile(localEnv);
if (process.env.NODE_TEST_CONTEXT && !process.env.WORKBENCH_DATA && !process.env.WORKBENCH_STATE_DIR) {
  throw new Error('Set WORKBENCH_DATA to an isolated directory when testing the launcher');
}
const action = process.argv[2]?.toLowerCase() || 'start';
const stateDir = stateDirectory();
const file = join(stateDir, 'windows-control.json');
const pipe = '\\\\.\\pipe\\PersonalAIWorkbench-' + createHash('sha256').update(stateDir.toLowerCase()).digest('hex').slice(0, 24);

function query(method, token, extra = {}) {
  return new Promise(resolve => {
    const peer = createConnection(pipe);
    let reply = '';
    peer.setEncoding('utf8');
    peer.setTimeout(1500, () => peer.destroy());
    peer.once('connect', () => peer.write(JSON.stringify({ method, token, ...extra }) + '\n'));
    peer.on('data', chunk => { reply += chunk; if (reply.length > 2048) peer.destroy(); });
    peer.once('error', () => resolve(null));
    peer.once('close', () => {
      try { resolve(JSON.parse(reply)); } catch { resolve(null); }
    });
  });
}

function record() {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

async function launch() {
  let error;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve'], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: root,
  });
  child.on('error', e => { error = e; });
  child.unref();
  const end = Date.now() + 12000;
  while (Date.now() < end && !error) {
    const details = record();
    if (details) {
      const status = await query('status', details.token);
      if (status?.ok) return status;
    }
    await sleep(200);
  }
  throw error || new Error('启动未完成。请检查 ' + join(stateDir, 'launcher.log') + '。');
}

async function stop(expected, idleOnly = false) {
  const details = record();
  if (!details) return false;
  if (expected && (expected.pid !== details.pid || expected.token !== details.token)) {
    throw new Error('工作台实例已变化，取消本次重启。');
  }
  const status = await query(idleOnly ? 'stop-if-idle' : 'stop', details.token);
  if (!status?.ok) {
    if (status?.busy) return false;
    if (!processIsAlive(details.pid)) {
      if (record()?.token === details.token) { try { unlinkSync(file); } catch {} }
    }
    throw new Error('原工作台仍存活，控制通道没有确认停止。');
  }
  const end = Date.now() + 12000;
  while (Date.now() < end) {
    if (record()?.token !== details.token && !processIsAlive(status.pid)) return true;
    await sleep(150);
  }
  throw new Error('工作台仍在停止，请稍后检查状态。');
}

async function serve() {
  const app = createWorkbenchServer({ stateDir });
  const token = randomBytes(28).toString('hex');
  let control;
  let stopping;
  try {
    const url = await app.start();
    const state = { pid: process.pid, token, url };
    const shutdown = () => stopping ??= (async () => {
      try { await app.stop(); }
      finally {
        if (record()?.token === token) { try { unlinkSync(file); } catch {} }
        control?.close();
      }
    })();
    const logCrash = (label, err) => {
      const msg = err?.stack || err?.message || String(err);
      try { appendFileSync(join(stateDir, 'launcher.log'), `${new Date().toISOString()} [${label}] ${msg}\n`); } catch {}
    };
    process.on('unhandledRejection', err => logCrash('unhandledRejection', err));
    process.on('uncaughtException', err => {
      logCrash('uncaughtException', err);
      const timer = setTimeout(() => process.exit(1), 1500);
      timer.unref();
      void shutdown().finally(() => process.exit(1));
    });
    control = createServer(socket => {
      let message = '';
      socket.setEncoding('utf8');
      socket.setTimeout(900, () => socket.destroy());
      socket.on('error', () => socket.destroy());
      socket.on('data', chunk => {
        message += chunk;
        if (message.length > 1024) { socket.destroy(); return; }
        if (!message.includes('\n')) return;
        let input;
        try { input = JSON.parse(message.trim()); } catch {}
        if (input?.token !== token || !['status', 'stop', 'stop-if-idle', 'restart-when-idle'].includes(input.method)) {
          socket.end('{"ok":false}'); return;
        }
        if (input.method === 'restart-when-idle') {
          const tSec = Math.max(10, Number(input.timeoutSec) || 1800);
          const sMs = Math.max(200, Number(input.settleMs) || 3000);
          const worker = spawn(
            process.execPath,
            [fileURLToPath(import.meta.url), 'restart-when-idle', `--timeout-sec=${tSec}`, `--settle-ms=${sMs}`],
            { detached: true, windowsHide: true, stdio: 'ignore', cwd: root, env: process.env },
          );
          worker.once('error', error => logCrash('restart-worker', error));
          worker.unref();
          try { appendFileSync(join(stateDir, 'update-restart.log'), `${new Date().toISOString()} serve delegated detached restart worker pid=${worker.pid} timeoutSec=${tSec}\n`); } catch {}
          socket.end(JSON.stringify({ ok: true, scheduled: true, delegated: true, worker_pid: worker.pid }));
          return;
        }
        if (input.method === 'stop-if-idle') {
          const metrics = app.workbench.runtimeMetrics();
          if (metrics.running_tasks || metrics.queued_tasks || app.workbench.pendingApprovals().length || app.workbench.pendingQuestions().length) {
            socket.end('{"ok":false,"busy":true}'); return;
          }
        }
        socket.end(JSON.stringify({ ok: true, url, pid: state.pid, idleStop: true }));
        if (input.method === 'stop' || input.method === 'stop-if-idle') void shutdown().catch(error => logCrash('shutdown', error));
      });
    });
    for (let attempt = 0; ; attempt++) {
      try {
        await new Promise((done, fail) => {
          const onError = err => { control.off('listening', onListening); fail(err); };
          const onListening = () => { control.off('error', onError); done(); };
          control.once('error', onError);
          control.once('listening', onListening);
          control.listen(pipe);
        });
        break;
      } catch (err) {
        if (err.code === 'EADDRINUSE' && attempt < 5) { await sleep(200); continue; }
        throw err;
      }
    }
    const tmp = file + '.tmp';
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void shutdown().catch(error => logCrash('shutdown', error)));
  } catch (error) {
    control?.close();
    await app.stop();
    throw error;
  }
}

async function isWorkbenchIdle(baseUrl) {
  const tokenPath = join(stateDir, 'api-token');
  if (!existsSync(tokenPath)) return { reachable: false, idle: true };
  const apiTok = readFileSync(tokenPath, 'utf8').trim();
  const headers = { Authorization: 'Bearer ' + apiTok };
  try {
    const [hRes, nRes] = await Promise.all([
      fetch(baseUrl + '/api/health', { headers, signal: AbortSignal.timeout(4000) }),
      fetch(baseUrl + '/api/notifications/status', { headers, signal: AbortSignal.timeout(4000) }),
    ]);
    if (!hRes.ok || !nRes.ok) return { reachable: false, idle: false };
    const h = await hRes.json();
    const n = await nRes.json();
    const rm = h.runtime_metrics ?? {};
    const { running_tasks: running, queued_tasks: queued } = rm;
    const { pending_approvals_count: approvals, pending_questions_count: questions } = n;
    if (h.status !== 'ok' || ![rm.pid, running, queued, approvals, questions].every(Number.isSafeInteger)) {
      return { reachable: false, idle: false };
    }
    return {
      reachable: true,
      pid: rm.pid ?? null,
      idle: running === 0 && queued === 0 && approvals === 0 && questions === 0,
      running, queued, approvals, questions,
      last_event_id: n.last_event_id ?? null,
    };
  } catch {
    return { reachable: false, idle: false };
  }
}

async function verifyRestartedInstance(baseUrl) {
  const tokenPath = join(stateDir, 'api-token');
  if (!existsSync(tokenPath)) return { health_ok: false, sessions_count: null, last_event_id: null };
  const apiTok = readFileSync(tokenPath, 'utf8').trim();
  const headers = { Authorization: 'Bearer ' + apiTok };
  try {
    const [hRes, sRes, nRes] = await Promise.all([
      fetch(baseUrl + '/api/health', { headers, signal: AbortSignal.timeout(5000) }),
      fetch(baseUrl + '/api/sessions?include_native=0', { headers, signal: AbortSignal.timeout(5000) }),
      fetch(baseUrl + '/api/notifications/status', { headers, signal: AbortSignal.timeout(5000) }),
    ]);
    const h = hRes.ok ? await hRes.json() : null;
    const s = sRes.ok ? await sRes.json() : null;
    const n = nRes.ok ? await nRes.json() : null;
    return {
      health_ok: Boolean(h?.status === 'ok' && Array.isArray(s?.sessions) && Number.isSafeInteger(n?.last_event_id)),
      verified_pid: h?.runtime_metrics?.pid ?? null,
      sessions_count: Array.isArray(s?.sessions) ? s.sessions.length : null,
      last_event_id: n?.last_event_id ?? null,
    };
  } catch {
    return { health_ok: false, verified_pid: null, sessions_count: null, last_event_id: null };
  }
}

function writeRestartReceipt(receipt) {
  const receiptPath = join(stateDir, 'last-restart.json');
  const tmp = receiptPath + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, receiptPath);
  } catch {}
}

async function restartWhenIdle({ detached = false, timeoutSec = 1800, settleMs = 3000 } = {}) {
  const logFile = join(stateDir, 'update-restart.log');
  const logLine = msg => {
    try { appendFileSync(logFile, `${new Date().toISOString()} ${msg}\n`); } catch {}
  };
  if (detached) {
    // Delegate spawn to the running top-level `serve` daemon when available so Windows tool Job Objects
    // cannot kill the detached restart worker when the calling shell exits.
    const details = record();
    if (details?.token) {
      const delegated = await query('restart-when-idle', details.token, { timeoutSec, settleMs });
      if (delegated?.ok && delegated?.scheduled) {
        return { scheduled: true, delegated: true, worker_pid: delegated.worker_pid, log_file: logFile };
      }
    }
    logLine('restart delegation unavailable; no detached worker started');
    return { scheduled: false, reason: 'INDEPENDENT_RESTART_UNAVAILABLE', log_file: logFile };
  }
  const details = record();
  if (!details?.pid || !details?.url) return { restarted: false, reason: 'NO_MANAGED_INSTANCE' };
  const baseUrl = details.url;
  const oldPid = details.pid;
  const notify = async (title, message, urgent = false, address = baseUrl, type = 'service.maintenance') => {
    const tokenPath = join(stateDir, 'api-token');
    const detail = await (async () => {
      const token = readFileSync(tokenPath, 'utf8').trim();
      const response = await fetch(address + '/api/notifications/service', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, message }), signal: AbortSignal.timeout(1500),
      });
      return response.ok ? response.json() : null;
    })().catch(() => null);
    if (detail?.enabled === false) return null;
    return publishMaintenanceNtfy(title, message, urgent, process.env, detail?.url);
  };
  logLine(`waiting for idle on ${baseUrl} (oldPid=${oldPid}, timeoutSec=${timeoutSec})`);
  const deadline = Date.now() + timeoutSec * 1000;
  let idleSince = 0;
  let lastBusyLogged = '';
  while (Date.now() < deadline) {
    const snap = await isWorkbenchIdle(baseUrl);
    const safeToRestart = snap.reachable && snap.pid === oldPid && snap.idle;
    if (safeToRestart) {
      if (!idleSince) idleSince = Date.now();
      if (Date.now() - idleSince >= settleMs) {
        let preNotice;
        try {
          preNotice = await notify('ArvoBridge 即将重启',
            '已确认没有运行、排队或待人工处理的任务。仅重启本机 Workbench，期间任务 API 与 MCP 调度会短暂不可用。');
          logLine(preNotice ? `pre-restart ntfy accepted id=${preNotice}` : 'pre-restart ntfy disabled by preference');
        } catch (error) {
          logLine(error.message);
          return { restarted: false, reason: 'NTFY_PRENOTICE_FAILED', message: error.message };
        }
        try {
          const recheck = await isWorkbenchIdle(baseUrl);
          if (!recheck.idle || recheck.pid !== oldPid || !await stop(details, true)) {
            throw new Error('通知后发现旧实例不可排空，取消重启。');
          }
          logLine(`idle stop completed oldPid=${oldPid}`);
          const started = await launch();
          const verified = await verifyRestartedInstance(started.url);
          const receipt = {
            restarted_at: new Date().toISOString(), old_pid: oldPid, new_pid: started.pid,
            pid_changed: started.pid !== oldPid,
            health_ok: verified.health_ok && verified.verified_pid === started.pid,
            sessions_count: verified.sessions_count, last_event_id: verified.last_event_id,
            pre_ntfy_id: preNotice,
          };
          writeRestartReceipt(receipt);
          if (!receipt.health_ok || !receipt.pid_changed) throw new Error('新实例未通过健康、会话和通知状态验证。');
          try {
            receipt.recovery_ntfy_id = await notify('ArvoBridge 已恢复',
              `新实例 PID ${started.pid} 健康，会话与通知状态接口已通过验证，MCP 调度可以继续使用。`, false, started.url, 'service.recovered');
          } catch (error) {
            receipt.recovery_notification_error = error.message;
          }
          writeRestartReceipt(receipt);
          logLine(`restarted cleanly newPid=${started.pid} health_ok=true recovery_ntfy=${receipt.recovery_ntfy_id ?? (receipt.recovery_notification_error ? 'unconfirmed' : 'disabled')}`);
          return { restarted: true, ...receipt, url: started.url };
        } catch (error) {
          logLine(`restart failed: ${error.message}`);
          let alert;
          try { alert = await notify('ArvoBridge 重启异常', error.message, true, baseUrl, 'service.degraded'); } catch {}
          return { restarted: false, reason: 'RESTART_FAILED', pre_ntfy_id: preNotice, alert_ntfy_id: alert, message: error.message };
        }
      }
    } else {
      idleSince = 0;
      const busyKey = snap.reachable
        ? `${snap.running}/${snap.queued}/${snap.approvals}/${snap.questions}`
        : `unreachable_alive:${oldPid}`;
      if (busyKey !== lastBusyLogged) {
        lastBusyLogged = busyKey;
        logLine(snap.reachable
          ? `draining active work: running=${snap.running} queued=${snap.queued} approvals=${snap.approvals} questions=${snap.questions}`
          : `health probe transiently unreachable while oldPid=${oldPid} is alive; continuing drain wait`);
      }
    }
    await sleep(1000);
  }
  logLine(`aborted restart-when-idle: timed out after ${timeoutSec}s with active tasks`);
  return { restarted: false, reason: 'TIMEOUT_WAITING_IDLE' };
}

if (action === 'serve') {
  try { await serve(); }
  catch (error) {
    try { appendFileSync(join(stateDir, 'launcher.log'), new Date().toISOString() + ' ' + error.message + '\n'); } catch {}
    throw error;
  }
} else if (action === 'restart') {
  const res = await restartWhenIdle();
  console.log(JSON.stringify(res));
  if (!res.restarted) process.exitCode = 1;
} else if (action === 'restart-when-idle') {
  const flags = process.argv.slice(3);
  const detached = flags.includes('--detached');
  const timeoutArg = flags.find(f => f.startsWith('--timeout-sec='));
  const settleArg = flags.find(f => f.startsWith('--settle-ms='));
  const timeoutSec = timeoutArg ? Math.max(10, Number(timeoutArg.split('=')[1]) || 1800) : 1800;
  const settleMs = settleArg ? Math.max(200, Number(settleArg.split('=')[1]) || 3000) : 3000;
  const res = await restartWhenIdle({ detached, timeoutSec, settleMs });
  console.log(JSON.stringify(res));
  if (!res.restarted && !res.scheduled) process.exitCode = 1;
} else if (action === 'stop') {
  console.log(await stop() ? '已停止' : '没有发现由该启动器管理的工作台');
} else if (['start', 'status'].includes(action)) {
  const details = record();
  const running = details && await query('status', details.token);
  const status = running?.ok ? running : action === 'status' ? null : await launch();
  if (!status) {
    const owner = readServerLock(stateDir);
    if (!owner) console.log('未运行');
    else if (owner.pid && !processIsAlive(owner.pid)) console.log('未运行（检测到已退出进程的残留锁，启动时将自动回收）');
    else console.log('存在前台实例或残留锁，请核对 server.lock');
  } else console.log(status.url);
} else throw new Error('Use start, status, stop, restart or restart-when-idle.');
