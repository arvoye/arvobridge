import childProcess from 'node:child_process';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, join } from 'node:path';

const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
const runtimeImage = basename(process.execPath, '.exe').toLowerCase();

export function processIsAlive(pid) {
  if (!validPid(pid)) return true;
  try { process.kill(pid, 0); }
  catch (error) { if (error.code === 'ESRCH') return false; }
  return true;
}

function windowsProcessImage(pid) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const output = childProcess.execFileSync(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${pid} -ErrorAction Stop).ProcessName`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000, windowsHide: true }).trim();
    return /^[^\r\n\0]+$/.test(output) ? output.toLowerCase() : null;
  } catch { return null; }
}

// Win32_Process works for processes of other sessions where Get-Process hides StartTime.
function windowsProcessCreatedAt(pid) {
  const powershell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try {
    const output = childProcess.execFileSync(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
      `([DateTimeOffset](Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction Stop).CreationDate).ToUnixTimeMilliseconds()`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true }).trim();
    return /^\d{10,}$/.test(output) ? Number(output) : null;
  } catch { return null; }
}

function lockIsStale(owner, path) {
  if (!validPid(owner.pid)) return false;
  const startedAt = typeof owner.started_at === 'string' ? Date.parse(owner.started_at) : NaN;
  if ('started_at' in owner && !Number.isFinite(startedAt)) return false;
  if ('boot_uptime_s' in owner && (!Number.isSafeInteger(owner.boot_uptime_s) || owner.boot_uptime_s < 0 ||
    !Number.isFinite(startedAt) || typeof owner.image !== 'string' || !owner.image)) return false;
  if (!processIsAlive(owner.pid)) return true;
  if (process.platform !== 'win32') return false;

  const uptime = os.uptime();
  if (!Number.isFinite(startedAt)) return false;
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file?.isFile()) return false;

  // Windows uptime cannot go backwards within a boot. This also handles reuse by Node.
  if (owner.boot_uptime_s > uptime + 1) return true;

  // started_at is the owner's process start. A live PID created at another time is a reused PID,
  // e.g. an early-boot lock whose PID now belongs to a boot-time Node service.
  const createdAt = windowsProcessCreatedAt(owner.pid);
  if (createdAt !== null && Math.abs(createdAt - startedAt) > 10_000) return true;

  // Legacy records lack a monotonic timestamp. An estimated boot time alone is
  // insufficient after wall-clock changes, so also require a different process image.
  const beforeBoot = Date.now() - uptime * 1000 - 60_000;
  if (Math.max(startedAt, file.birthtimeMs, file.mtimeMs) >= beforeBoot) return false;
  const image = windowsProcessImage(owner.pid);
  return image !== null && !['node', runtimeImage, owner.image].includes(image);
}

export function readServerLock(stateDir) {
  let content;
  try { content = readFileSync(join(stateDir, 'server.lock'), 'utf8').trim(); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  try {
    const record = JSON.parse(content);
    if (typeof record === 'number') return { pid: record };
    return record && typeof record === 'object' ? record : {};
  } catch { return {}; }
}

function unlinkIfPresent(path) {
  try { unlinkSync(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

export function stateLock(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'server.lock');
  const record = { pid: process.pid, started_at: new Date(Date.now() - process.uptime() * 1000).toISOString() };
  if (process.platform === 'win32') {
    record.boot_uptime_s = Math.floor(os.uptime());
    record.image = runtimeImage;
  }
  const busy = () => new Error('工作台数据目录已被使用，或 server.lock 无法确认已过期。');
  const acquire = () => {
    const handle = openSync(path, 'wx', 0o600);
    try {
      try { writeFileSync(handle, JSON.stringify(record) + '\n'); }
      finally { closeSync(handle); }
    } catch (error) { unlinkIfPresent(path); throw error; }
  };
  try { acquire(); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    // Serialize stale-lock removal so competing starters cannot remove a replacement lock.
    const recoveryPath = path + '.recovering';
    let recovery;
    try { recovery = openSync(recoveryPath, 'wx', 0o600); }
    catch (error) { if (error.code === 'EEXIST') throw busy(); throw error; }
    try {
      const owner = readServerLock(stateDir);
      if (owner && !lockIsStale(owner, path)) throw busy();
      if (owner) unlinkIfPresent(path);
      try { acquire(); }
      catch (error) { if (error.code === 'EEXIST') throw busy(); throw error; }
    } finally {
      closeSync(recovery);
      unlinkIfPresent(recoveryPath);
    }
  }
  return () => {
    const owner = readServerLock(stateDir);
    if (owner?.pid === record.pid && owner.started_at === record.started_at) unlinkIfPresent(path);
  };
}
