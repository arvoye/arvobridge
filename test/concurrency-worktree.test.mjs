import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkbenchServer } from '../src/server.mjs';
import { createIsolatedWorktree, removeIsolatedWorktree, WorkspaceLockManager } from '../src/worktree.mjs';

const fixture = (id, protocol, file) => ({
  id, name: id, command: process.execPath, protocol,
  args: [fileURLToPath(new URL(file, import.meta.url)), id],
});

test('WorkspaceLockManager allows concurrent readers across distinct sessions, serializes same session and enforces exclusive writers', async () => {
  const mgr = new WorkspaceLockManager();
  const events = [];

  // Two readers on DIFFERENT sessions in the SAME workspace overlap!
  const r1 = mgr.schedule({ workspace: 'ws1', sessionId: 's1', mode: 'read' }, async () => {
    events.push('r1:start');
    await wait(90);
    events.push('r1:end');
  });
  const r2 = mgr.schedule({ workspace: 'ws1', sessionId: 's2', mode: 'read' }, async () => {
    events.push('r2:start');
    await wait(90);
    events.push('r2:end');
  });
  // A writer waits until both readers finish
  const w1 = mgr.schedule({ workspace: 'ws1', sessionId: 's3', mode: 'write' }, async () => {
    events.push('w1:start');
    await wait(60);
    events.push('w1:end');
  });
  // A reader queued behind the writer waits until writer finishes (no writer starvation)
  const r3 = mgr.schedule({ workspace: 'ws1', sessionId: 's4', mode: 'read' }, async () => {
    events.push('r3:start');
  });

  await Promise.all([r1, r2, w1, r3]);
  assert.ok(events.indexOf('r2:start') < events.indexOf('r1:end'), 'Distinct read sessions must overlap: ' + JSON.stringify(events));
  assert.ok(events.indexOf('w1:start') > events.indexOf('r1:end') && events.indexOf('w1:start') > events.indexOf('r2:end'), 'Writer must wait for active readers');
  assert.ok(events.indexOf('r3:start') > events.indexOf('w1:end'), 'Reader after writer must wait for writer');

  // Same session ALWAYS serializes even when both tasks are mode='read'
  const sameEvents = [];
  const sr1 = mgr.schedule({ workspace: 'ws2', sessionId: 'same', mode: 'read' }, async () => {
    sameEvents.push('sr1:start');
    await wait(60);
    sameEvents.push('sr1:end');
  });
  const sr2 = mgr.schedule({ workspace: 'ws2', sessionId: 'same', mode: 'read' }, async () => {
    sameEvents.push('sr2:start');
  });
  await Promise.all([sr1, sr2]);
  assert.deepEqual(sameEvents, ['sr1:start', 'sr1:end', 'sr2:start']);
});

test('Workbench allows parallel read_only sessions on same default cwd and isolates parallel writers via Git worktree', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-conc-wt-'));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, windowsHide: true });
  writeFileSync(join(repo, 'README.md'), '# Repo\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, windowsHide: true });

  const app = createWorkbenchServer({
    port: 0,
    bind: '127.0.0.1',
    stateDir: join(dir, 'state'),
    cwd: repo,
    projectRoots: [repo],
    agents: [fixture('reader1', 'acp', 'fixture-acp.mjs'), fixture('reader2', 'acp', 'fixture-acp.mjs')],
    manualApproval: false,
  });
  const agyFixture = fixture('agy', 'acp', 'fixture-acp.mjs');
  const origAgents = app.workbench.agents.bind(app.workbench);
  app.workbench.agents = () => origAgents().filter(a => a.id !== 'agy').concat([{ ...agyFixture, installed: true, enabled: true }]);

  let createdWorktreePath = null;
  t.after(async () => {
    await app.stop();
    if (createdWorktreePath) removeIsolatedWorktree(repo, createdWorktreePath, { force: true });
    rmSync(dir, { recursive: true, force: true });
  });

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

  // 1. Start a held read_only AGY session on repo; simultaneously run a read_only reader2 task on the EXACT same repo!
  const holdRo = await api('/tasks', { payload: { agent: 'agy', permission_mode: 'read_only', text: 'hold for steer' }, expected: 202 });
  assert.equal(holdRo.workspace_lock_mode, 'read');
  for (let i = 0; i < 80; i++) {
    if ((await api('/tasks/' + holdRo.task_id)).status === 'running') break;
    await wait(25);
  }
  const parallelRo = await api('/tasks', { payload: { agent: 'reader2', permission_mode: 'read_only', text: 'hello read', wait_ms: 4000 }, expected: 200 });
  assert.equal(parallelRo.status, 'completed', 'Unrelated read_only task must complete concurrently while another read_only task holds the same cwd');

  // 2. While holdRo is STILL holding the repo read lock, a write task with worktree: true runs immediately in an isolated worktree!
  const wtTask = await api('/tasks', { payload: { agent: 'reader1', worktree: 'parallel-fix', text: 'write in wt', wait_ms: 4000 }, expected: 200 });
  assert.equal(wtTask.status, 'completed');
  assert.ok(wtTask.worktree_path && existsSync(wtTask.worktree_path));
  createdWorktreePath = wtTask.worktree_path;
  assert.ok(createdWorktreePath.startsWith(join(repo, '.workbench-worktrees') + sep));

  // Release held task & clean up worktree cleanly
  await api('/tasks/' + holdRo.task_id + '/steer', { payload: { text: 'done' }, expected: 200 });
  for (let i = 0; i < 80; i++) {
    if ((await api('/tasks/' + holdRo.task_id)).status === 'completed') break;
    await wait(25);
  }
  // Default HTTP cleanup safely refuses dirty worktree (fixture wrote untracked state); force: true cleans cleanly!
  const safeRefuse = await api('/projects/' + wtTask.project_id + '/worktree/cleanup', { payload: { force: false } });
  assert.equal(safeRefuse.removed, false);
  const cleanup = await api('/projects/' + wtTask.project_id + '/worktree/cleanup', { payload: { force: true } });
  assert.equal(cleanup.removed, true, JSON.stringify(cleanup));
  assert.equal(existsSync(createdWorktreePath), false);
  createdWorktreePath = null;
});
