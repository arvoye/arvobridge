import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readServerLock, stateLock } from '../src/state-lock.mjs';

const busy = /server\.lock/;

function temporaryState(t) {
  const dir = mkdtempSync(join(os.tmpdir(), 'workbench-lock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'server.lock') };
}

test('an active owner keeps its lock', t => {
  const { dir, path } = temporaryState(t);
  const unlock = stateLock(dir);
  const record = readFileSync(path, 'utf8');
  assert.throws(() => stateLock(dir), busy);
  assert.equal(readFileSync(path, 'utf8'), record);
  unlock();
  assert.equal(readServerLock(dir), null);
});

test('a dead PID is recoverable, including a legacy PID-only lock', t => {
  const { dir, path } = temporaryState(t);
  const deadPid = 12345;
  const signal = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, deadPid);
    assert.equal(signal, 0);
    throw Object.assign(new Error(), { code: 'ESRCH' });
  });
  for (const record of [deadPid, { pid: deadPid, started_at: new Date().toISOString() }]) {
    writeFileSync(path, JSON.stringify(record));
    const unlock = stateLock(dir);
    assert.equal(readServerLock(dir).pid, process.pid);
    unlock();
    assert.equal(readServerLock(dir), null);
  }
  assert.equal(signal.mock.callCount(), 2);
});

test('a Windows legacy lock predates reboot and the reused PID belongs to another image', { skip: process.platform !== 'win32' }, t => {
  const { dir, path } = temporaryState(t);
  const oldTime = Date.now();
  const old = JSON.stringify({ pid: 12345, started_at: new Date(oldTime).toISOString() });
  writeFileSync(path, old);
  t.mock.method(Date, 'now', () => oldTime + 600_000);
  t.mock.method(os, 'uptime', () => 100);
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  const image = t.mock.method(childProcess, 'execFileSync', () => 'node\r\n');
  assert.throws(() => stateLock(dir), busy);
  assert.equal(readFileSync(path, 'utf8'), old);
  image.mock.mockImplementation(() => { throw new Error('probe unavailable'); });
  assert.throws(() => stateLock(dir), busy);
  assert.equal(readFileSync(path, 'utf8'), old);
  image.mock.mockImplementation(() => 'OtherWindowsProcess\r\n');
  const unlock = stateLock(dir);
  assert.equal(readServerLock(dir).pid, process.pid);
  unlock();
});

test('a Windows uptime reset proves a newer lock came from a prior boot even with PID reuse', { skip: process.platform !== 'win32' }, t => {
  const { dir, path } = temporaryState(t);
  writeFileSync(path, JSON.stringify({ pid: 12345, started_at: new Date().toISOString(), boot_uptime_s: 600, image: 'node' }));
  t.mock.method(os, 'uptime', () => 100);
  t.mock.method(process, 'kill', () => true);
  const unlock = stateLock(dir);
  assert.equal(readServerLock(dir).pid, process.pid);
  unlock();
});

test('a Windows early-boot lock is stale when its live PID was created at another time', { skip: process.platform !== 'win32' }, t => {
  const { dir, path } = temporaryState(t);
  const startedAt = Date.now() - 3_600_000;
  const old = JSON.stringify({ pid: 12345, started_at: new Date(startedAt).toISOString(), boot_uptime_s: 20, image: 'node' });
  writeFileSync(path, old);
  t.mock.method(os, 'uptime', () => 100);
  t.mock.method(process, 'kill', () => true);
  const probe = t.mock.method(childProcess, 'execFileSync', (file, args) =>
    args.at(-1).includes('CreationDate') ? String(startedAt + 2_000) + '\r\n' : 'node\r\n');
  assert.throws(() => stateLock(dir), busy);
  assert.equal(readFileSync(path, 'utf8'), old);
  probe.mock.mockImplementation((file, args) => args.at(-1).includes('CreationDate') ? String(Date.now() - 60_000) : 'node');
  const unlock = stateLock(dir);
  assert.equal(readServerLock(dir).pid, process.pid);
  unlock();
});

test('damaged locks and unconfirmed owners are preserved', t => {
  const { dir, path } = temporaryState(t);
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  for (const input of ['', '{', '{"pid":0}', '12345', '{"pid":12345,"started_at":"unknown"}']) {
    writeFileSync(path, input);
    assert.throws(() => stateLock(dir), busy);
    assert.equal(readFileSync(path, 'utf8'), input);
  }
});
