import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { processIsAlive } from '../src/state-lock.mjs';

function readLockPid(file) {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    const pid = Number(raw.split(/\s+/)[0]);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function tryCreateLock(file, label) {
  mkdirSync(join(file, '..'), { recursive: true });
  let handle;
  try {
    handle = openSync(file, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const ownerPid = readLockPid(file);
    // Reclaim stale lock left behind by a dead process.
    if (ownerPid && !processIsAlive(ownerPid)) {
      try { unlinkSync(file); } catch {}
      try { handle = openSync(file, 'wx', 0o600); } catch (retryErr) {
        if (retryErr.code === 'EEXIST') return null;
        throw retryErr;
      }
    } else {
      return null;
    }
  }
  const stamp = `${process.pid} ${Date.now()} ${label}`;
  try { writeFileSync(handle, stamp); }
  finally { closeSync(handle); }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (readFileSync(file, 'utf8').trim() === stamp) unlinkSync(file);
    } catch {}
  };
}

/**
 * Per-session exclusive lock so the same web conversation never double-submits,
 * while different tabs (e.g. ChatGPT + Gemini Deep Research) run concurrently.
 */
export function acquireSessionLock(lockDir, key, busyMessage = '该网页会话正忙，请等待上一轮结束后再试。') {
  const digest = createHash('sha256').update(String(key)).digest('hex').slice(0, 20);
  const file = join(lockDir, `workbench-session-${digest}.lock`);
  const release = tryCreateLock(file, 'session');
  if (!release) {
    throw Object.assign(new Error(busyMessage), { code: 'WEB_BUSY' });
  }
  return release;
}

/**
 * Short cooperative UI interaction mutex held ONLY while opening/focusing a tab,
 * picking models/tools, attaching files, or clicking Send (~1-4s), then immediately
 * released so multi-tab observation runs concurrently!
 */
export async function withUiMutex(lockDir, port, fn, { timeoutMs = 25000, signal } = {}) {
  const file = join(lockDir, `workbench-ui-${port}.lock`);
  const deadline = Date.now() + timeoutMs;
  let release = null;
  while (!release) {
    if (signal?.aborted) throw Object.assign(new Error('网页任务已取消'), { code: 'WEB_CANCELLED' });
    release = tryCreateLock(file, 'ui');
    if (release) break;
    if (Date.now() >= deadline) {
      throw Object.assign(new Error('等待浏览器交互锁超时，请确认 Chrome 没有卡死。'), { code: 'WEB_BUSY' });
    }
    await wait(120 + Math.floor(Math.random() * 90));
  }
  try {
    return await fn();
  } finally {
    release();
  }
}
