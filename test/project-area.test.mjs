import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { createWorkbenchServer } from '../src/server.mjs';
import { projectDirectoryName } from '../src/project-area.mjs';

const windows = process.platform === 'win32';
const operatorKey = randomBytes(32).toString('hex');
const operatorDigest = createHash('sha256').update(operatorKey).digest('hex');

async function fixture(t, enabled = true) {
  const tempRoot = resolve(tmpdir());
  const scratch = mkdtempSync(join(tempRoot, 'wb-project-area-'));
  const [cwd, root, alternate] = ['ordinary', 'projects', 'alternate'].map(name => join(scratch, name));
  for (const path of [cwd, root, alternate]) mkdirSync(path);
  const token = randomBytes(32).toString('hex');
  let app;
  t.after(async () => {
    await app?.stop();
    if (dirname(scratch) === tempRoot && basename(scratch).startsWith('wb-project-area-')) {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
  app = createWorkbenchServer({ cwd, port: 0, stateDir: join(scratch, 'state'), token, operatorDigest,
    projectRoots: enabled ? [cwd, root, alternate] : [cwd], newProjectRoots: enabled ? [root, alternate] : [], agents: [
      { id: 'fixture', name: 'fixture', command: process.execPath, args: [], protocol: 'acp' },
    ] });
  const base = await app.start();
  async function call(path, body, expected, who = 'operator') {
    const response = await fetch(base + '/api' + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer ' + (who === 'operator' ? operatorKey : token),
        ...(who === 'operator' ? { Origin: base } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const result = await response.json();
    if (expected === undefined) return response.status;
    assert.equal(response.status, expected, result.error?.code ?? path);
    return result;
  }
  return { cwd, root, alternate, app, call };
}

test('project directory names are a single Windows-safe name', () => {
  for (const value of ['.', '..', 'D:\\other', '/other', '\\server\\share', 'a/child', 'a\\child', 'x:stream',
    'CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM¹', 'LPT9', 'NUL.txt', 'name.', ' name', 'name ', 'x?y', 123]) {
    assert.throws(() => projectDirectoryName(value), /项目名称/);
  }
  assert.equal(projectDirectoryName('项目_1'), '项目_1');
});

test('owner opens existing projects without moving them and dispatch stays disabled for this project area', { skip: !windows }, async t => {
  const { call, cwd, root } = await fixture(t);
  const path = join(cwd, 'existing');
  mkdirSync(path);
  const request = { cwd: path, name: 'existing' };
  assert.equal((await call('/operator/projects/open', request, 201)).cwd, path);
  const same = await call('/operator/projects/open', request, 200);
  assert.equal((await call('/projects', undefined, 200, 'dispatch')).projects.filter(p => p.cwd === path).length, 1);
  await call('/operator/projects/open', { cwd: join(cwd, 'missing') }, 400);
  await call('/operator/projects/create', { name: 'from-dispatch' }, 401, 'dispatch');
  await call('/operator/projects/create', { name: 'smuggle', cwd: join(cwd, 'smuggle') }, 400);
  assert.equal((await call('/tasks', { project_id: same.project_id, agent: 'fixture', text: 'fixture' }, 403, 'dispatch')).error.code,
    'PROJECT_ISOLATION_UNVERIFIED');
  await call('/tasks', { cwd: join(root, 'from-task'), agent: 'fixture', text: 'fixture' }, 403, 'dispatch');
  await call('/sessions/import', { project_id: same.project_id, agent: 'fixture' }, 403, 'dispatch');
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(readdirSync(cwd), ['existing']);
});

test('Windows creates only empty direct children, rejects collisions and junctions, and rolls back failed registration', { skip: !windows }, async t => {
  const { call, root, alternate, cwd, app } = await fixture(t);
  const create = (body, status) => call('/operator/projects/create', body, status);
  const opened = await create({ name: '项目_1' }, 201);
  assert.equal(opened.cwd, join(root, '项目_1'));
  assert.deepEqual(readdirSync(opened.cwd), []);
  await create({ name: '项目_1' }, 409);
  const other = await create({ name: 'Elsewhere', root_index: 1 }, 201);
  assert.equal(other.cwd, join(alternate, 'Elsewhere'));
  await create({ name: 'Elsewhere', root_index: 2 }, 400);
  mkdirSync(join(root, 'Occupied'));
  await create({ name: 'occupied' }, 409);
  symlinkSync(cwd, join(root, 'linked'), 'junction');
  await create({ name: 'linked' }, 409);
  await call('/operator/projects/open', { cwd: join(root, 'linked') }, 400);
  const parallel = await Promise.all(['Parallel', 'parallel'].map(name => create({ name })));
  assert.deepEqual(parallel.sort(), [201, 409]);
  const save = app.workbench.store.save;
  app.workbench.store.save = () => { throw new Error('synthetic persistence failure'); };
  try { await create({ name: 'rollback' }, 503); }
  finally { app.workbench.store.save = save; }
  assert.equal(existsSync(join(root, 'rollback')), false);
  assert.equal((await call('/projects', undefined, 200, 'dispatch')).projects.some(p => p.name === 'rollback'), false);
  assert.deepEqual(readdirSync(cwd), []);
});

test('legacy project registration and sessions stay available by default and reject a mismatched continuation', async t => {
  const { call, cwd } = await fixture(t, false);
  await call('/operator/projects/create', { name: 'disabled' }, 404);
  const one = await call('/projects', { name: 'one', cwd }, 201, 'dispatch');
  const other = join(cwd, 'second');
  mkdirSync(other);
  const two = await call('/projects', { name: 'two', cwd: other }, 201, 'dispatch');
  const session = await call('/sessions', { agent: 'fixture', project_id: one.project_id }, 201, 'dispatch');
  await call('/tasks', { session_id: session.session_id, project_id: two.project_id, text: 'fixture' }, 409, 'dispatch');
  await call('/tasks', { session_id: session.session_id, cwd: other, text: 'fixture' }, 409, 'dispatch');
  assert.equal((await call('/sessions', undefined, 200, 'dispatch')).sessions[0].cwd, cwd);
});
