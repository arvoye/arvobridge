import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createWorkbenchServer } from '../src/server.mjs';

test('explicit workspace roots cover registered projects, tasks and file access paths', async t => {
  const root = mkdtempSync(join(tmpdir(), 'wb-workspace-scope-'));
  const allowed = join(root, 'Project');
  const sibling = join(root, 'Project-other');
  const stateDir = join(root, 'operator-state');
  const sample = 'first-read.txt';
  for (const [path, contents] of [[allowed, 'allowed content'], [sibling, 'sibling content']]) {
    mkdirSync(path);
    writeFileSync(join(path, sample), contents);
  }
  let app, base, token;
  t.after(async () => {
    await app?.stop();
    rmSync(root, { recursive: true, force: true });
  });
  async function launch(projectRoots) {
    await app?.stop();
    app = createWorkbenchServer({
      cwd: allowed, stateDir, port: 0, projectRoots, pushEnv: {},
      agents: [{
        id: 'fixture', name: 'fixture', protocol: 'acp', command: process.execPath,
        args: [fileURLToPath(new URL('fixture-acp.mjs', import.meta.url)), 'fixture'],
      }],
    });
    base = await app.start();
    token = readFileSync(join(stateDir, 'api-token'), 'utf8').trim();
  }
  async function call(path, body, status = 200, code) {
    const result = await fetch(base + '/api' + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = await result.json();
    assert.equal(result.status, status, JSON.stringify({ path, data }));
    if (code) assert.equal(data.error.code, code);
    return data;
  }
  const read = '/files/read';
  const forbidden = 'CWD_OUTSIDE_PROJECT_ROOTS';
  const dispatch = args => ({ agent: 'fixture', text: 'scope fixture', ...args });

  await launch();
  const { project_id: projectId } = await call('/projects', { cwd: sibling, name: 'Registered sibling' }, 201);
  const { session_id: sessionId } = await call('/sessions', { project_id: projectId, agent: 'fixture' }, 201);
  assert.equal((await call(read, { cwd: sibling, path: sample })).text, 'sibling content');
  assert.equal((await call(read, { project_id: projectId, path: sample })).text, 'sibling content');
  assert.equal((await call('/tasks', dispatch({ cwd: sibling, wait_ms: 5000 }))).status, 'completed');
  const oldTask = (await call('/tasks')).tasks.find(item => item.project_id === projectId);
  assert.ok(oldTask);

  const scopedRoot = process.platform === 'win32' ? allowed.toLowerCase() : allowed;
  await launch([scopedRoot]);
  assert.deepEqual((await call('/projects')).projects.map(p => p.project_id), ['local']);
  assert.equal((await call('/sessions')).sessions.some(item => item.session_id === sessionId), false);
  assert.equal((await call('/tasks')).tasks.some(item => item.task_id === oldTask.task_id), false);
  await call('/tasks/' + oldTask.task_id, undefined, 403, forbidden);

  for (const selection of [{ cwd: sibling }, { project_id: projectId }]) {
    await call(read, { ...selection, path: sample }, 403, forbidden);
    await call('/files/list?' + new URLSearchParams(selection), undefined, 403, forbidden);
    await call('/files/share', { ...selection, path: sample }, 403, forbidden);
    await call('/files/preview-asset', { ...selection, path: sample }, 403, forbidden);
    await call('/files/upload-ticket', selection, 403, forbidden);
    await call('/files/receive', selection, 403, forbidden);
    await call('/tasks', dispatch(selection), 403, forbidden);
  }
  await call('/tasks', { session_id: sessionId, text: 'scope fixture' }, 403, forbidden);
  await call('/projects', { cwd: sibling, name: 'outside' }, 403, forbidden);
  await call('/defaults', { agent: 'fixture', cwd: sibling }, 403, forbidden);
  await call(read, { path: join(sibling, sample) }, 403, 'PATH_OUTSIDE_ROOT');
  await call('/tasks', dispatch({ attachments: [join(sibling, sample)] }), 400, 'INVALID_ATTACHMENTS');

  const junction = join(allowed, 'linked-out');
  symlinkSync(sibling, junction, process.platform === 'win32' ? 'junction' : 'dir');
  await call(read, { cwd: junction, path: sample }, 403, forbidden);
  await call(read, { path: join(junction, sample) }, 403, 'SYMLINK_BLOCKED');
  await call('/files/upload-ticket', { target_dir: 'linked-out/new' }, 403, 'PATH_OUTSIDE_ROOT');
  await call('/tasks', dispatch({ cwd: join(junction, 'new') }), 400, forbidden);
  assert.ok(!existsSync(join(sibling, 'new')));

  const upload = await call('/files/upload-ticket', { target_dir: 'new-inbox' });
  symlinkSync(sibling, join(allowed, 'new-inbox'), process.platform === 'win32' ? 'junction' : 'dir');
  const blockedUpload = await fetch(base + upload.upload_path, {
    method: 'POST', headers: { 'x-filename': 'outside-upload.txt' }, body: 'fixture',
  });
  assert.equal(blockedUpload.status, 403);
  assert.ok(!existsSync(join(sibling, 'outside-upload.txt')));
  rmSync(join(allowed, 'new-inbox'));
  const goodUpload = await fetch(base + upload.upload_path, {
    method: 'POST', headers: { 'x-filename': 'inside-upload.txt' }, body: 'fixture',
  });
  assert.equal(goodUpload.status, 200);

  const artifact = join(stateDir, 'artifacts', sample);
  mkdirSync(join(stateDir, 'artifacts'));
  writeFileSync(artifact, 'generated artifact');
  mkdirSync(join(stateDir, 'scratch'));
  writeFileSync(join(stateDir, 'scratch', sample), 'scratch note');
  await call(read, { path: join(stateDir, 'workbench.json') }, 403, 'PATH_OUTSIDE_ROOT');
  assert.equal((await call(read, { path: artifact })).text, 'generated artifact');
  assert.equal((await call(read, { project_id: 'scratch', path: sample })).text, 'scratch note');
  assert.equal((await call(read, { cwd: scopedRoot, path: sample })).text, 'allowed content');
  assert.equal((await call('/files/preview-asset', { path: sample })).text, 'allowed content');
  const shared = await call('/files/share', { path: sample });
  assert.equal(await (await fetch(base + shared.download_path)).text(), 'allowed content');
  const child = join(allowed, 'new-child', 'nested');
  const task = await call('/tasks', dispatch({ cwd: child, attachments: [artifact], wait_ms: 5000 }));
  assert.equal(task.status, 'completed');
  assert.ok(existsSync(child));
});
