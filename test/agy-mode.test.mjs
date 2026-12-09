import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { AgentConnection, discover } from '../src/agents.mjs';
import { createWorkbenchServer } from '../src/server.mjs';

const choices = [{ id: 'default', name: 'Default' }, { id: 'turbo', name: 'Turbo' }];
const native = 'synthetic-session';

test('AGY locates SQLite and legacy conversations before applying the new-session directory', t => {
  const tempRoot = resolve(tmpdir());
  const directory = mkdtempSync(join(tempRoot, 'wb-agy-storage-'));
  const profile = process.env.USERPROFILE;
  process.env.USERPROFILE = directory;
  t.after(() => {
    if (profile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = profile;
    if (dirname(directory) === tempRoot && basename(directory).startsWith('wb-agy-storage-')) rmSync(directory, { recursive: true, force: true });
  });
  const { workbench } = createWorkbenchServer({ cwd: directory, stateDir: directory, newProjectRoots: [] });
  const session = { id: native, agentId: 'agy', projectId: 'local', native };
  const write = (appDataDir, extension) => {
    const conversations = join(directory, '.gemini', appDataDir, 'conversations');
    mkdirSync(conversations, { recursive: true });
    writeFileSync(join(conversations, native + extension), '');
  };
  write('antigravity', '.pb');
  assert.equal(workbench.sessionSummary(session).ide_visible, true);
  write('antigravity-cli', '.db');
  assert.equal(workbench.sessionSummary(session).ide_visible, false);
  assert.equal(workbench.sessionSummary({ ...session, appDataDir: 'antigravity' }).ide_visible, true);
  write('antigravity', '.db');
  rmSync(join(directory, '.gemini', 'antigravity', 'conversations', native + '.pb'));
  rmSync(join(directory, '.gemini', 'antigravity-cli', 'conversations', native + '.db'));
  assert.equal(workbench.sessionSummary(session).ide_visible, true);
});

test('only an explicit local opt-in adds the AGY skip-permissions launch argument', () => {
  const key = 'WORKBENCH_AGY_SKIP_PERMISSIONS';
  const previous = process.env[key];
  const args = id => discover([], [], tmpdir()).find(spec => spec.id === id).args;
  try {
    delete process.env[key];
    assert.deepEqual(args('agy'), ['acp']);
    process.env[key] = '0';
    assert.deepEqual(args('agy'), ['acp']);
    process.env[key] = '1';
    assert.deepEqual(args('agy'), ['acp', '--dangerously-skip-permissions']);
    assert.deepEqual(args('dsh'), ['acp']);
    delete process.env[key];
    assert.deepEqual(args('agy'), ['acp']);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});

function connection(acpOptions, reply, id = 'agy') {
  const calls = [];
  const agent = {
    spec: { id, protocol: 'acp' }, codex: false, acpOptions,
    options: AgentConnection.prototype.options,
    setOption: AgentConnection.prototype.setOption,
    applyOptions: AgentConnection.prototype.applyOptions,
    rpc: { async call(...args) { calls.push(args); return reply?.(...args); } },
  };
  return { agent, calls };
}

test('AGY advertises native modes and sends only explicit, advertised mode IDs', async () => {
  const { agent, calls } = connection({ modes: { currentModeId: 'default', availableModes: choices } });
  const [mode] = await agent.options(native);
  assert.equal(mode.current, 'default');
  assert.deepEqual(mode.choices.map(item => item.value), ['default', 'turbo']);
  await agent.applyOptions(native, {});
  await assert.rejects(agent.setOption(native, 'mode', 'unknown'), { code: 'INVALID_AGENT_OPTION' });
  assert.deepEqual(calls, []);
  await agent.setOption(native, 'mode', 'turbo');
  await agent.applyOptions(native, { mode: 'turbo' });
  assert.deepEqual(calls, [['session/set_mode', { sessionId: native, modeId: 'turbo' }]]);
  assert.equal((await agent.options(native))[0].current, 'turbo');
  assert.deepEqual(await connection(agent.acpOptions, undefined, 'dsh').agent.options(native), []);
});

test('AGY accepts a native permission config option and requires an acknowledged update', async () => {
  const mode = currentValue => ({ id: 'permission_mode', type: 'select', currentValue,
    options: choices.map(({ id, name }) => ({ value: id, name })) });
  const { agent, calls } = connection({ configOptions: [mode('default')] }, () => ({ configOptions: [mode('turbo')] }));
  await agent.applyOptions(native, { mode: 'turbo' });
  assert.deepEqual(calls, [['session/set_config_option', { sessionId: native, configId: 'permission_mode', value: 'turbo' }]]);
  const missing = connection({ configOptions: [] });
  await assert.rejects(missing.agent.applyOptions(native, { mode: 'turbo' }), { code: 'INVALID_AGENT_OPTION' });
  assert.deepEqual(missing.calls, []);
  const unconfirmed = connection({ configOptions: [mode('default')] });
  await assert.rejects(unconfirmed.agent.setOption(native, 'mode', 'turbo'), { code: 'INVALID_AGENT_OPTION' });
});

test('only the independent operator route may set an AGY session mode', async t => {
  const tempRoot = resolve(tmpdir());
  const directory = mkdtempSync(join(tempRoot, 'wb-agy-mode-'));
  const operatorKey = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const operatorDigest = createHash('sha256').update(operatorKey).digest('hex');
  const app = createWorkbenchServer({ cwd: directory, stateDir: directory, port: 0, token, operatorDigest, newProjectRoots: [] });
  t.after(async () => {
    await app.stop();
    if (dirname(directory) === tempRoot && basename(directory).startsWith('wb-agy-mode-')) rmSync(directory, { recursive: true, force: true });
  });
  app.workbench.data.sessions.push({ id: native, agentId: 'agy', projectId: 'local' });
  const url = await app.start();
  const post = (path, key, body, origin) => fetch(url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + key,
    'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  const ordinary = await post('/api/sessions/' + native + '/options', token, { id: 'mode', value: 'turbo' });
  assert.equal(ordinary.status, 403);
  assert.equal((await ordinary.json()).error.code, 'HUMAN_APPROVAL_REQUIRED');
  const path = '/api/operator/sessions/' + native + '/agy-mode';
  assert.equal((await post(path, token, { mode: 'turbo' }, url)).status, 401);
  assert.equal((await post(path, operatorKey, { mode: 'turbo' })).status, 403);
  const configured = [];
  app.workbench.configure = async (...args) => {
    configured.push(args);
    return { options: [{ id: 'mode', current: 'turbo' }] };
  };
  const result = await post(path, operatorKey, { mode: 'turbo' }, url);
  assert.equal(result.status, 200);
  assert.deepEqual(configured, [[native, 'mode', 'turbo', { operatorAgyMode: true }]]);
  assert.equal((await result.json()).mode.current, 'turbo');
});
