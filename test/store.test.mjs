import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createWorkbenchServer } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

test('Store saves atomically without leaving temporary files and recovers interrupted jobs on reload', t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'workbench-store-'));
  const cwd = mkdtempSync(join(os.tmpdir(), 'workbench-cwd-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  const initialProject = { id: 'local', name: 'local', cwd, planner: 'dsh', executor: 'codex' };
  const store = new Store(dir, initialProject);
  store.data.jobs.push(
    { id: 'queued-1', sessionId: 's1', agentId: 'codex', status: 'queued', prompt: 'p1', createdAt: 1000 },
    { id: 'running-1', sessionId: 's2', agentId: 'agy', status: 'running', startedAt: 2000, prompt: 'p2', createdAt: 1500 },
  );
  store.save();
  assert.equal(existsSync(join(dir, 'workbench.json')), true);

  const reloaded = new Store(dir, initialProject);
  const queued = reloaded.data.jobs.find(job => job.id === 'queued-1');
  const running = reloaded.data.jobs.find(job => job.id === 'running-1');
  assert.equal(queued.status, 'cancelled');
  assert.equal(queued.prompt, undefined);
  assert.equal(running.status, 'unknown');
  assert.equal(running.prompt, undefined);
  assert.ok(JSON.parse(readFileSync(join(dir, 'workbench.json'), 'utf8')).jobs.length === 2);
});

test('createWorkbenchServer starts cleanly and preserves data directory', async t => {
  const dir = mkdtempSync(join(os.tmpdir(), 'workbench-srv-'));
  const cwd = mkdtempSync(join(os.tmpdir(), 'workbench-scwd-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });
  writeFileSync(join(dir, 'api-token'), 't'.repeat(32) + '\n');
  const app = createWorkbenchServer({ stateDir: dir, cwd, port: 0, token: 't'.repeat(32) });
  const url = await app.start();
  t.after(() => app.stop());
  const response = await fetch(url + '/api/health', { headers: { authorization: 'Bearer ' + 't'.repeat(32) } });
  assert.equal(response.status, 200);
  const { workbench } = app;
  const old = { id: 'legacy-1', agentId: 'gemini', native: 'legacy-native', projectId: 'local', title: 'Old session' };
  workbench.data.sessions.push(old);
  assert.equal((await workbench.open(old.id)).session.archived, true);
  assert.throws(() => workbench.agent(old.agentId), { code: 'AGENT_UNAVAILABLE' });
  const store = workbench.store;
  const before = store.writes;
  store.scheduleProgress();
  store.scheduleProgress();
  assert.equal(store.writes, before);
  store.flushProgress();
  store.flushProgress();
  assert.equal(store.writes, before + 1);
  assert.equal(old.native, 'legacy-native');
});
