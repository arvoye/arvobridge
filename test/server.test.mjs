import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createWorkbenchServer } from '../src/server.mjs';

const config = (directory, agents = []) => ({ cwd: directory, stateDir: directory, port: 0, bind: '127.0.0.1',
  projectRoots: [directory], agents });
const fixture = (id, protocol, file) => ({ id, name: id, command: process.execPath, protocol,
  args: [fileURLToPath(new URL(file, import.meta.url)), id] });
const operatorKey = randomBytes(32).toString('hex');
const operatorDigest = createHash('sha256').update(operatorKey).digest('hex');

function setEnv(t, key, value) {
  const previous = process.env[key];
  t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function service(t, agents, options) {
  const directory = mkdtempSync(join(tmpdir(), 'wb-api-'));
  let app;
  let base;
  let token;
  async function restart() {
    await app?.stop();
    app = createWorkbenchServer({ ...config(directory, agents), ...options });
    base = await app.start();
    token = (options?.token || process.env.WORKBENCH_TOKEN || readFileSync(join(directory, 'api-token'), 'utf8')).trim();
  }
  t.after(async () => { await app?.stop(); rmSync(directory, { recursive: true, force: true }); });
  await restart();
  const fetchAPI = (path, options = {}) => fetch(base + path, { ...options,
    headers: { Authorization: 'Bearer ' + token, ...options.headers } });
  const json = async (path, { payload, expected = 200, headers, method } = {}) => {
    const response = await fetchAPI('/api' + path, { method: method || (payload === undefined ? 'GET' : 'POST'),
      headers: { ...headers, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload) });
    const data = await response.json();
    assert.equal(response.status, expected, JSON.stringify(data));
    return data;
  };
  async function until(id, expected) {
    for (let n = 0; n < 240; n++) {
      const result = await json('/tasks/' + id);
      if (result.status === expected) return result;
      assert.ok(!['failed', 'completed', 'cancelled'].includes(result.status), JSON.stringify(result));
      await wait(25);
    }
    assert.fail('Timed out waiting for ' + expected);
  }
  const operator = (path = '', { body, origin = base, authorization = 'Bearer ' + operatorKey, headers } = {}) =>
    fetch(base + '/api/operator/approvals' + path, { method: body ? 'POST' : 'GET',
      headers: { Authorization: authorization, ...(origin ? { Origin: origin } : {}), ...headers,
        ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const inbox = async () => {
    const response = await operator();
    assert.equal(response.status, 200);
    return (await response.json()).approvals;
  };
  const decide = (item, decision) => operator('/' + item.task_id, {
    body: { session_id: item.session_id, input_id: item.input_id, decision } });
  return { directory, fetchAPI, json, until, restart, operator, inbox, decide, stop: () => app.stop(), address: () => base };
}

test('local bearer auth and routing replace the former web surface', async t => {
  const { directory, json, fetchAPI, address } = await service(t);
  assert.throws(() => createWorkbenchServer({ ...config(directory), bind: '0.0.0.0' }), /WORKBENCH_BIND/);
  const rejected = await fetch(address() + '/api/health');
  assert.equal(rejected.status, 401);
  assert.equal(rejected.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await rejected.json()).error.code, 'UNAUTHORIZED');
  assert.equal((await fetchAPI('/api/health', { headers: { Origin: address() } })).status, 403);
  for (const path of ['/', '/app.js', '/style.css', '/sw.js', '/manifest.webmanifest', '/icon.png', '/api/state', '/api/login', '/api/web/conversations', '/api/web/council',
    '/approvals', '/api/operator/approvals']) {
    const response = await fetchAPI(path);
    assert.equal(response.status, 404, path);
    assert.equal((await response.json()).error.code, 'NOT_FOUND');
  }
  assert.equal((await json('/health')).status, 'ok');
  const method = await fetchAPI('/api/health', { method: 'POST' });
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET');
  const badType = await fetchAPI('/api/tasks', { method: 'POST', body: '{}' });
  assert.equal(badType.status, 415);
  const tooLarge = await fetchAPI('/api/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'x'.repeat(768 * 1024) }) });
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).error.code, 'REQUEST_TOO_LARGE');
});

test('the DSH quota HTTP query refreshes read-only data and normal agent listings use cached results', async t => {
  setEnv(t, 'WORKBENCH_DSH_BALANCE_API_KEY', undefined);
  const { directory, json } = await service(t);
  const path = join(directory, 'ledger.json');
  setEnv(t, 'WORKBENCH_DSH_LEDGER_PATH', path);
  writeFileSync(path, JSON.stringify({ days: { '2026-12-05': { apiCost: 0.5 } } }));

  const dsh = async (path = '/agents?agent=dsh') => (await json(path)).agents[0];
  const before = await dsh();
  assert.equal(before.quota, undefined);
  const refresh = await dsh('/agents?agent=dsh&quota=1');
  assert.equal(refresh.quota.balance.error.code, 'DSH_BALANCE_NOT_CONFIGURED');
  assert.equal(refresh.quota.cost.amount, 0.5);
  assert.equal(refresh.runtime_state, before.runtime_state);

  writeFileSync(path, JSON.stringify({ days: {} }));
  assert.deepEqual((await dsh()).quota, refresh.quota);
  assert.equal((await dsh('/health?agent=dsh&quota=1')).quota, undefined);
  await json('/agents?agent=dsh&quota=invalid', { expected: 400 });
});

test('state lock recovers dead owners in JSON and legacy formats and preserves live owners', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wb-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'server.lock');
  const oldPid = process.pid + 1;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === oldPid) throw Object.assign(new Error('dead process'), { code: 'ESRCH' });
    if (pid !== process.pid) throw Object.assign(new Error('access denied'), { code: 'EPERM' });
    return true;
  });
  for (const stale of [String(oldPid), JSON.stringify({ pid: oldPid, started_at: '2026-01-01T00:00:00Z' })]) {
    writeFileSync(path, stale);
    const app = createWorkbenchServer(config(directory));
    try {
      const owner = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(owner.pid, process.pid);
      assert.ok(Number.isFinite(Date.parse(owner.started_at)));
      assert.throws(() => createWorkbenchServer(config(directory)), /server\.lock/);
      assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), owner);
    } finally { await app.stop(); }
    assert.ok(!existsSync(path));
  }
  writeFileSync(path, String(oldPid + 1));
  assert.throws(() => createWorkbenchServer(config(directory)), /server\.lock/);
  assert.equal(readFileSync(path, 'utf8'), String(oldPid + 1));
});

test('discovers and reuses canonical project IDs and enforces explicit roots for existing and new cwd', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wb-projects-'));
  let app;
  t.after(async () => { await app?.stop(); rmSync(directory, { recursive: true, force: true }); });
  const allowed = join(directory, 'projects');
  const existing = join(allowed, 'Alpha');
  mkdirSync(existing, { recursive: true });
  mkdirSync(join(allowed, '.hidden'));
  mkdirSync(join(existing, 'nested'));
  writeFileSync(join(existing, '.git'), 'gitdir: example');
  const outside = join(directory, 'projects-outside');
  mkdirSync(outside);
  symlinkSync(outside, join(allowed, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const local = join(directory, 'local');
  mkdirSync(local);

  app = await service(t, [fixture('executor', 'acp', 'fixture-acp.mjs')], { cwd: local, projectRoots: [local, allowed, allowed] });
  const list = async () => (await app.json('/projects')).projects;
  assert.deepEqual((await list()).map(project => project.name), ['本机工作区', 'Alpha']);
  const [, alpha] = await list();
  assert.equal(alpha.has_git, true);
  await app.restart();
  assert.equal((await list())[1].project_id, alpha.project_id);
  const submit = (payload, expected = 202) => app.json('/tasks', { payload: { agent: 'executor', text: 'hello', ...payload }, expected });
  const reused = await submit({ project_id: alpha.project_id });
  assert.equal((await app.until(reused.task_id, 'completed')).project_id, alpha.project_id);
  assert.equal((await list()).filter(project => project.cwd === alpha.cwd).length, 1);

  const newCwd = join(allowed, 'new project', 'nested');
  assert.ok(!existsSync(newCwd));
  const created = await submit({ cwd: newCwd });
  assert.equal((await app.until(created.task_id, 'completed')).status, 'completed');
  assert.ok(existsSync(newCwd));
  for (const cwd of [join(outside, 'blocked'), allowed + sep + '..' + sep + 'projects-outside' + sep + 'blocked',
    join(allowed, 'link', 'blocked')]) {
    assert.equal((await submit({ cwd }, 400)).error.code, 'CWD_OUTSIDE_PROJECT_ROOTS');
  }
  assert.ok(!existsSync(join(outside, 'blocked')));
  await submit({ cwd: parse(directory).root }, 400);
  assert.equal((await submit({ cwd: outside }, 403)).error.code, 'CWD_OUTSIDE_PROJECT_ROOTS');
});

test('HTTP handoff, cwd, persistent idempotency, JSON/SSE replay and bounded results', async t => {
  const { directory, fetchAPI, json, until, restart } = await service(t,
    ['planner', 'executor'].map(id => fixture(id, 'acp', 'fixture-acp.mjs')));
  const submit = (payload, expected = 202, headers) => json('/tasks', { payload, expected, headers });
  const health = await json('/health?agent=planner&probe=1');
  assert.equal(health.agents[0].runtime_state, 'ready');
  const catalog = await json('/agents?agent=planner&probe=1');
  assert.equal(catalog.agents[0].options[0].current, 'fast');
  assert.equal(catalog.agents[0].options[1].current, 'medium');
  assert.equal((await json('/projects')).projects[0].cwd, directory);

  const plan = { agent: 'planner', cwd: directory, text: 'plan', model: 'careful', reasoning_effort: 'high' };
  const key = 'plan.1';
  const [a, b] = await Promise.all([1, 2].map(() => fetchAPI('/api/tasks', {
    method: 'POST', headers: { 'Idempotency-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify(plan),
  })));
  assert.deepEqual([a.status, b.status].sort(), [200, 202]);
  const accepted = await (a.status === 202 ? a : b).json();
  const replay = await (a.status === 200 ? a : b).json();
  assert.equal(accepted.status, 'queued');
  assert.equal(replay.task_id, accepted.task_id);
  assert.equal((await submit({ ...plan, text: 'different', client_request_id: key }, 409)).error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await submit({ ...plan, client_request_id: key }, 400, { 'Idempotency-Key': 'different' })).error.code, 'INVALID_IDEMPOTENCY_KEY');

  const source = await until(accepted.task_id, 'completed');
  assert.match(source.result.text, /planner turn 1: plan/);
  assert.equal(source.model, 'careful');
  assert.equal(source.reasoning_effort, 'high');
  const invalid = await submit({ session_id: source.session_id, model: 'does-not-exist', text: 'invalid config' });
  assert.equal((await until(invalid.task_id, 'failed')).error.code, 'INVALID_AGENT_OPTION');
  const target = await until((await submit({ agent: 'executor', project_id: 'local', text: 'prime' })).task_id, 'completed');
  const executed = await until((await submit({ session_id: target.session_id, text: 'edited ' + source.result.text,
    source_session_id: source.session_id, source_task_id: source.task_id })).task_id, 'completed');
  assert.equal(executed.session_id, target.session_id);
  assert.equal(executed.source_session_id, source.session_id);
  assert.match(executed.result.text, /executor turn 2: edited planner turn 1: plan/);

  const prefix = '/tasks/' + source.task_id;
  const first = await json(prefix + '/events?after_seq=0&limit=2');
  assert.deepEqual(first.events.map(e => e.seq), [1, 2]);
  assert.equal(first.has_more, true);
  const rest = await json(prefix + '/events?after_seq=' + first.next_seq);
  assert.deepEqual(rest.events.map(e => e.status), ['running', 'running', 'completed']);
  assert.equal(rest.has_more, false);
  const empty = await json(prefix + '/events?after_seq=' + rest.next_seq);
  assert.equal(empty.next_seq, rest.next_seq);
  assert.deepEqual(empty.events, []);
  const sse = await fetchAPI('/api' + prefix + '/events', { headers: { Accept: 'text/event-stream', 'Last-Event-ID': String(first.next_seq) } });
  assert.match(sse.headers.get('content-type'), /text\/event-stream/);
  assert.deepEqual((await sse.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))), rest.events);
  const truncated = await json(prefix + '?output_limit=3');
  assert.deepEqual(truncated.result, { text: 'pla', length: source.result.text.length, truncated: true });
  const nextPage = await json(prefix + '?output_limit=4&output_offset=3');
  assert.deepEqual(nextPage.result, { text: source.result.text.slice(3, 7), length: source.result.text.length,
    truncated: true, offset: 3 });
  const list = await json('/tasks?session_id=' + source.session_id + '&status=completed&limit=1');
  assert.equal(list.tasks[0].result.text, '');
  assert.equal(list.next_offset, null);

  await restart();
  assert.deepEqual(await json(prefix + '/events?after_seq=0&limit=2'), first);
  const restored = await json('/sessions/' + target.session_id);
  assert.equal(restored.messages.length, 4);
  assert.equal((await submit({ ...plan, client_request_id: key }, 200)).task_id, source.task_id);
  const returned = await until((await submit({ session_id: source.session_id, text: 'summary ' + executed.result.text,
    source_session_id: executed.session_id, source_task_id: executed.task_id })).task_id, 'completed');
  assert.equal(returned.session_id, source.session_id);
  assert.match(returned.result.text, /planner turn 2/);
  assert.equal((await json('/sessions?project_id=local')).sessions.length, 2);
  const workingDirectory = join(directory, 'another project');
  mkdirSync(workingDirectory);
  const separate = await until((await submit({ agent: 'executor', cwd: workingDirectory, text: 'separate project' })).task_id, 'completed');
  const projects = await json('/projects');
  assert.equal(projects.projects.find(project => project.project_id === separate.project_id).cwd, workingDirectory);
  assert.notEqual(separate.project_id, 'local');
  assert.deepEqual((await json('/sessions?agent=executor')).sessions.map(s => s.session_id), [target.session_id, separate.session_id]);
  assert.deepEqual((await json('/sessions?agent=executor&project_id=local')).sessions.map(s => s.session_id), [target.session_id]);
  assert.deepEqual((await json('/sessions?agent=planner&project_id=' + separate.project_id)).sessions, []);
  const importPlanner = () => json('/sessions/import', { payload: { project_id: 'local', agent: 'planner' } });
  assert.equal((await importPlanner()).imported, 1);
  assert.equal((await importPlanner()).imported, 0);

  const model = JSON.stringify(['fixture-provider', 'fixture-model']);
  const configured = await submit({ session_id: source.session_id, text: 'report options', model, reasoning_effort: '' });
  assert.deepEqual(JSON.parse((await until(configured.task_id, 'completed')).result.text), { model, effort: '' });
});

test('fieldless confirmations preserve the chosen action through Codex RPC', async t => {
  const { json, until } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs')]);
  for (const action of ['decline', 'accept']) {
    const key = 'confirm-' + action;
    const { task_id } = await json('/tasks', { payload: {
      agent: 'control', text: 'request confirmation', client_request_id: key,
    }, expected: 202 });
    assert.equal((await json('/dispatch-receipt?client_request_id=' + key)).task_id, task_id);
    const path = '/tasks/' + task_id;
    const { input } = await until(task_id, 'input_required');
    const payload = { input_id: input.input_id, answers: { elicitation: [action] } };
    await json(path + '/answer', { payload: { ...payload, action: 'cancel' }, expected: 400 });
    if (action === 'accept') await json(path + '/answer', { payload: { ...payload, action, decision: 'deny' }, expected: 400 });
    await json(path + '/answer', { payload });
    await until(task_id, 'completed');
    const result = await json(path + '?output_limit=500');
    assert.deepEqual(JSON.parse(result.result.text.slice('answers: '.length)), action === 'accept' ? { action, content: {} } : { action });
  }
});

test('trusted execution applies to new and resumed Codex threads and grants native approvals', async t => {
  setEnv(t, 'WORKBENCH_TRUST_MODE', 'full');
  setEnv(t, 'WORKBENCH_APPROVAL_MODE', undefined);
  const { json, until, restart } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs'),
    fixture('native-acp', 'acp', 'fixture-acp.mjs')]);
  async function submit(payload) {
    const { task_id } = await json('/tasks', { payload, expected: 202 });
    const result = await until(task_id, 'completed');
    const { events } = await json('/tasks/' + task_id + '/events');
    assert.ok(events.every(event => event.status !== 'input_required'));
    return result;
  }
  const settings = { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  const started = await submit({ agent: 'control', text: 'report settings' });
  assert.deepEqual(JSON.parse(started.result.text), settings);
  await restart();
  const resumed = await submit({ session_id: started.session_id, text: 'report settings' });
  assert.deepEqual(JSON.parse(resumed.result.text), settings);
  const codex = await submit({ session_id: started.session_id, text: 'request approval' });
  assert.equal(codex.result.text, 'approval: accept');
  const acp = await submit({ agent: 'native-acp', text: 'request permission' });
  assert.deepEqual(JSON.parse(acp.result.text), { outcome: 'selected', optionId: 'once' });
});

test('HTTP defaults to manual approval and supports Codex steer, active SSE and cancellation', async t => {
  setEnv(t, 'WORKBENCH_TRUST_MODE', undefined);
  setEnv(t, 'WORKBENCH_APPROVAL_MODE', undefined);
  const { directory, fetchAPI, json, until, stop, inbox, decide } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs')], { operatorDigest });
  const { agents: [agent] } = await json('/agents?agent=control');
  assert.deepEqual(agent.models[1].reasoning_efforts, ['medium', 'high']);
  assert.equal(agent.quota.status, 'available');
  assert.deepEqual(agent.quota.windows.map(window => window.window_minutes), [300, 10080]);
  const submit = async (text, extra = {}) => (await json('/tasks', { expected: 202,
    payload: { agent: 'control', text, ...extra } })).task_id;
  const manualSettings = { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
  assert.deepEqual(JSON.parse((await until(await submit('report settings'), 'completed')).result.text), manualSettings);
  const approval = await submit('request approval');
  const pending = await until(approval, 'input_required');
  const route = '/tasks/' + approval;
  assert.equal(pending.input.type, 'approval');
  const events = await json(route + '/events');
  assert.deepEqual(events.events.at(-1).input, pending.input);
  const stream = await fetchAPI('/api' + route + '/events?after_seq=' + events.next_seq, { headers: { Accept: 'text/event-stream' } });
  assert.equal((await json(route + '/steer', { payload: { input_id: 'old', choice: 'accept' }, expected: 403 })).error.code, 'HUMAN_APPROVAL_REQUIRED');
  const [review] = await inbox();
  assert.equal(review.files[0].path, join(directory, 'fixture-private-file'));
  assert.equal((await decide(review, 'deny')).status, 200);
  assert.match((await until(approval, 'completed')).result.text, /approval: decline/);
  assert.match(await stream.text(), /"status":"completed"/);

  const settings = await submit('report settings', { session_id: pending.session_id });
  assert.deepEqual(JSON.parse((await until(settings, 'completed')).result.text), manualSettings);

  const steer = await submit('original', { model: 'careful', reasoning_effort: 'high', session_id: pending.session_id });
  await until(steer, 'running');
  await json('/tasks/' + steer + '/steer', { payload: { text: 'additional' } });
  const steered = await until(steer, 'completed');
  assert.equal(steered.result.text, 'careful\nhigh\noriginal\nadditional');
  assert.deepEqual(steered.changed_files, [join(directory, 'fixture.txt')]);

  const cancel = await submit('cancel me', { session_id: pending.session_id });
  await until(cancel, 'running');
  const response = await fetchAPI('/api/tasks/' + cancel + '/cancel', { method: 'POST' });
  assert.ok([200, 202].includes(response.status), await response.text());
  assert.equal((await until(cancel, 'cancelled')).status, 'cancelled');
  assert.equal((await json('/tasks/' + cancel + '/cancel', { method: 'POST' })).status, 'cancelled');

  const interrupted = await submit('hold open');
  await until(interrupted, 'running');
  const live = await fetchAPI('/api/tasks/' + interrupted + '/events', { headers: { Accept: 'text/event-stream' } });
  await stop();
  assert.match(await live.text(), /event: task/);
});

test('operator and dispatch credentials are isolated, and a concurrent approval reaches Codex once', async t => {
  const dispatchKey = randomBytes(32).toString('hex');
  const { directory, address, fetchAPI, json, until, operator, inbox, decide } = await service(t,
    [fixture('control', 'codex', 'fixture-codex.mjs')], { operatorDigest, token: dispatchKey, manualApproval: false });
  const page = await fetch(address() + '/approvals');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.doesNotMatch(await page.text(), new RegExp(operatorKey + '|' + dispatchKey));
  assert.equal((await fetchAPI('/api/health', { headers: { Authorization: 'Bearer ' + operatorKey } })).status, 401);
  assert.equal((await operator('', { authorization: '' })).status, 401);
  assert.equal((await operator('', { authorization: 'Bearer ' + dispatchKey })).status, 401);
  assert.equal((await operator('', { authorization: 'Bearer ' + operatorDigest })).status, 401);
  assert.equal((await operator('', { origin: 'https://other.invalid' })).status, 403);
  assert.equal((await operator('', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

  const { task_id: id } = await json('/tasks', { expected: 202, payload: { agent: 'control', text: 'request command' } });
  const pending = await until(id, 'input_required');
  const path = '/tasks/' + id;
  const [review] = await inbox();
  assert.equal(review.task_id, id);
  assert.equal(review.session_id, pending.session_id);
  assert.equal(review.category, 'command');
  assert.equal(review.cwd, directory);
  assert.equal(review.command, 'Write-Output "<fixture-private-command>"');
  assert.ok(review.can_approve && review.expires_at > Date.now());
  assert.equal(existsSync(join(directory, 'fixture-approved')), false);
  const { events } = await json(path + '/events');
  const { tasks } = await json('/tasks?status=input_required');
  assert.deepEqual(pending.input, { type: 'approval', expires_at: review.expires_at });
  assert.deepEqual(events.at(-1).input, pending.input);
  assert.deepEqual(tasks[0].input, pending.input);
  assert.doesNotMatch(JSON.stringify({ events, tasks }), /fixture-private|input_id/);
  const body = { session_id: review.session_id, input_id: review.input_id, decision: 'approve' };
  for (const choice of ['accept', 'decline']) {
    for (const route of ['/approve', '/steer']) {
      const result = await json(path + route, { expected: 403, payload: { input_id: review.input_id, choice } });
      assert.equal(result.error.code, 'HUMAN_APPROVAL_REQUIRED');
    }
  }
  assert.equal((await operator('/' + id, { body, authorization: 'Bearer ' + dispatchKey })).status, 401);
  assert.equal((await operator('/' + id, { body, origin: null })).status, 403);
  assert.equal((await operator('/' + id, { body, origin: 'https://other.invalid' })).status, 403);
  assert.equal((await decide({ ...review, session_id: 'another-session' }, 'approve')).status, 409);
  assert.equal((await decide({ ...review, task_id: 'another-task' }, 'approve')).status, 409);
  assert.equal((await decide(review, 'acceptForSession')).status, 400);

  const responses = await Promise.all([decide(review, 'approve'), decide(review, 'approve')]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal((await until(id, 'completed')).result.text, 'approval: accept');
  assert.equal(readFileSync(join(directory, 'fixture-approved'), 'utf8'), 'accept\n');
  assert.deepEqual(await inbox(), []);
  const state = readFileSync(join(directory, 'workbench.json'), 'utf8');
  assert.doesNotMatch(state, /fixture-private|Write-Output/);
  const [audit] = JSON.parse(state).jobs[0].approvalAudit;
  assert.deepEqual(audit, { input_id: review.input_id, category: 'command', decision: 'approve', actor: 'local-operator', at: audit.at });
  assert.ok(audit.at >= review.created_at && audit.at < review.expires_at);
});

test('Codex approval queue rejects stale, foreign and persistent decisions', async t => {
  const { directory, json, until, inbox, decide } = await service(t,
    [fixture('control', 'codex', 'fixture-codex.mjs')], { operatorDigest });
  const submit = async text => (await json('/tasks', { expected: 202, payload: { agent: 'control', text } })).task_id;
  const queued = await submit('request parallel approvals');
  await until(queued, 'input_required');
  const [first] = await inbox();
  assert.equal((await inbox()).length, 1);
  assert.equal(first.category, 'command');
  assert.equal((await decide(first, 'deny')).status, 200);
  const [next] = await inbox();
  assert.equal(next.task_id, first.task_id);
  assert.notEqual(next.input_id, first.input_id);
  assert.equal(next.category, 'file_change');
  assert.equal((await decide(first, 'approve')).status, 409);
  assert.equal((await decide(next, 'deny')).status, 200);
  assert.equal((await until(queued, 'completed')).result.text, 'approval: decline\napproval: decline');

  const foreign = await submit('request foreign approval');
  assert.equal((await until(foreign, 'completed')).result.text, 'approval: cancel\napproval: cancel');
  const { events } = await json('/tasks/' + foreign + '/events');
  assert.ok(events.every(event => event.status !== 'input_required'));
  const persistent = await submit('request persistent approval');
  await until(persistent, 'input_required');
  const [onlyDeny] = await inbox();
  assert.equal(onlyDeny.can_approve, false);
  assert.equal((await decide(onlyDeny, 'approve')).status, 403);
  assert.equal((await decide(onlyDeny, 'deny')).status, 200);
  assert.equal((await until(persistent, 'completed')).result.text, 'approval: cancel');
  assert.equal(existsSync(join(directory, 'fixture-approved')), false);
});

test('Codex cancel, expiry, native withdrawal and disconnect never run the waiting action', async t => {
  const { directory, json, until, inbox, decide } = await service(t,
    [fixture('control', 'codex', 'fixture-codex.mjs')], { operatorDigest, approvalTimeoutMs: 1600 });
  const waitForApproval = async text => {
    const { task_id } = await json('/tasks', { expected: 202, payload: { agent: 'control', text } });
    await until(task_id, 'input_required');
    return (await inbox())[0];
  };
  const cancelled = await waitForApproval('request command');
  await json('/tasks/' + cancelled.task_id + '/cancel', { method: 'POST', expected: 202 });
  await until(cancelled.task_id, 'cancelled');
  assert.equal((await decide(cancelled, 'approve')).status, 409);

  const expired = await waitForApproval('request command');
  assert.equal((await until(expired.task_id, 'completed')).result.text, 'approval: cancel');
  assert.equal((await decide(expired, 'approve')).status, 409);

  const released = await waitForApproval('request released approval');
  assert.equal((await until(released.task_id, 'completed')).result, null);
  assert.equal((await decide(released, 'approve')).status, 409);

  const lost = await waitForApproval('request lost connection');
  await until(lost.task_id, 'failed');
  assert.equal((await decide(lost, 'approve')).status, 409);
  assert.deepEqual(await inbox(), []);
  assert.equal(existsSync(join(directory, 'fixture-approved')), false);
  const { jobs } = JSON.parse(readFileSync(join(directory, 'workbench.json'), 'utf8'));
  assert.deepEqual(jobs.map(job => job.approvalAudit[0].decision), ['cancelled', 'expired', 'runtime_closed', 'runtime_closed']);
});

test('restart invalidates outstanding approvals and strips old private details from event replay', async t => {
  const { directory, json, until, inbox, decide, stop, restart } = await service(t,
    [fixture('control', 'codex', 'fixture-codex.mjs')], { operatorDigest });
  const { task_id, session_id } = await json('/tasks', { expected: 202, payload: { agent: 'control', text: 'request command' } });
  await until(task_id, 'input_required');
  const [old] = await inbox();
  await stop();
  const path = join(directory, 'workbench.json');
  const legacy = JSON.parse(readFileSync(path, 'utf8'));
  legacy.jobs[0].events.find(event => event.input).input = { type: 'approval', input_id: old.input_id,
    title: 'old-private-command D:/old-private-path', options: [{ id: 'acceptForSession' }] };
  writeFileSync(path, JSON.stringify(legacy));
  await restart();
  assert.deepEqual(await inbox(), []);
  assert.doesNotMatch(JSON.stringify(await json('/tasks/' + task_id + '/events')), /old-private|acceptForSession|input_id/);
  const newer = await json('/tasks', { expected: 202, payload: { session_id, text: 'request command' } });
  await until(newer.task_id, 'input_required');
  const [current] = await inbox();
  assert.equal(current.session_id, old.session_id);
  assert.notEqual(current.input_id, old.input_id);
  assert.equal((await decide(old, 'approve')).status, 409);
  assert.equal((await decide({ ...current, input_id: old.input_id }, 'approve')).status, 409);
  assert.equal((await decide(current, 'deny')).status, 200);
  assert.equal((await until(newer.task_id, 'completed')).result.text, 'approval: decline');
  assert.equal(existsSync(join(directory, 'fixture-approved')), false);
});

test('Codex uses an existing home by default and passes a private home only to its child process', async t => {
  const { directory, json, until, restart } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs')]);
  const shared = join(directory, 'shared home');
  const isolated = join(directory, 'isolated home');
  setEnv(t, 'CODEX_HOME', shared);
  setEnv(t, 'WORKBENCH_CODEX_HOME', undefined);
  const reportHome = async () => {
    const { task_id } = await json('/tasks', { payload: { agent: 'control', text: 'report codex home' }, expected: 202 });
    return (await until(task_id, 'completed')).result.text;
  };
  assert.equal(await reportHome(), shared);
  process.env.WORKBENCH_CODEX_HOME = isolated;
  await restart();
  assert.equal(await reportHome(), isolated);
  assert.ok(existsSync(isolated));
  assert.equal(process.env.CODEX_HOME, shared);
});

test('resuming a Codex thread with an active writer surfaces desktop recovery in API and task errors', async t => {
  const { json, until, restart } = await service(t, [fixture('locked', 'codex', 'fixture-codex.mjs')]);
  const submit = async params => json('/tasks', { payload: { text: 'report settings', ...params }, expected: 202 });
  const started = await submit({ agent: 'locked' });
  await until(started.task_id, 'completed');
  await restart();
  const api = await json('/sessions/' + started.session_id + '/options', { expected: 409 });
  assert.equal(api.error.code, 'CODEX_LOCKED');
  assert.match(api.error.message, /Codex 桌面端.*WORKBENCH_CODEX_HOME/);
  const resumed = await submit({ session_id: started.session_id });
  assert.deepEqual((await until(resumed.task_id, 'failed')).error, api.error);
});

test('Codex timeout requests an interrupt before closing and allows the same thread to resume', async t => {
  const { json, until } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs')]);
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    schedule(callback, delay === 600000 ? 25 : delay, ...args));
  const task = await json('/tasks', { payload: { agent: 'control', text: 'wait for timeout' }, expected: 202 });
  const timedOut = await until(task.task_id, 'failed');
  assert.deepEqual(timedOut.error, { code: 'OUTCOME_UNKNOWN', message: 'Codex turn timed out' });
  assert.equal(timedOut.result.text, 'interrupt received');
  const resumed = await json('/tasks', { payload: { session_id: task.session_id, text: 'report settings' }, expected: 202 });
  assert.equal((await until(resumed.task_id, 'completed')).session_id, task.session_id);
});

test('persists Codex and ACP context usage, redacts tool heartbeats and confirms native compaction', async t => {
  const { json, until, restart } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs'),
    fixture('compact-acp', 'acp', 'fixture-acp.mjs')]);
  const sessions = [];
  for (const [agent, summary, compacted] of [['control', '执行命令 git', 25], ['compact-acp', '编辑文件', 20]]) {
    const { session_id: sessionId, context_usage } = await json('/sessions', { payload: { agent }, expected: 201 });
    assert.equal(context_usage, null);
    const { task_id: id } = await json('/tasks', { payload: { session_id: sessionId, text: 'observe context' }, expected: 202 });
    const task = await until(id, 'completed');
    assert.deepEqual(task.context_usage, { used: 75, size: 100, percent: 75, warning: true, updated_at: task.context_usage.updated_at });
    assert.ok(task.context_usage.updated_at >= task.started_at);
    const { events } = await json('/tasks/' + id + '/events');
    assert.deepEqual(events.filter(event => event.stage === 'tool').map(event => event.summary), [summary]);
    assert.doesNotMatch(JSON.stringify(events), /private-(value|title|path)/);
    sessions.push({ sessionId, taskId: id, usage: task.context_usage, compacted });
  }

  await restart();
  for (const { sessionId, taskId, usage, compacted } of sessions) {
    assert.deepEqual((await json('/sessions')).sessions.find(row => row.session_id === sessionId).context_usage, usage);
    const detail = await json('/sessions/' + sessionId);
    assert.deepEqual(detail.context_usage, usage);
    assert.deepEqual(detail.session.context_usage, usage);
    const result = await json('/sessions/' + sessionId + '/compact', { method: 'POST' });
    assert.equal(result.supported, true);
    assert.equal(result.status, 'completed');
    assert.equal(result.context_usage.used, compacted);
    assert.equal(result.context_usage.warning, false);
    assert.deepEqual((await json('/tasks/' + taskId)).context_usage, result.context_usage);
  }
});

test('ACP compaction distinguishes an unsupported command from an unconfirmed result', async t => {
  const { json, until } = await service(t, ['plain-acp', 'silent-compact-acp'].map(id => fixture(id, 'acp', 'fixture-acp.mjs')));
  for (const [agent, supported, status] of [['plain-acp', false, 'unsupported'], ['silent-compact-acp', true, 'unconfirmed']]) {
    const task = await json('/tasks', { payload: { agent, text: 'hello' }, expected: 202 });
    await until(task.task_id, 'completed');
    const result = await json('/sessions/' + task.session_id + '/compact', { method: 'POST' });
    assert.equal(result.supported, supported);
    assert.equal(result.status, status);
    assert.equal(result.context_usage, null);
  }
});

test('tasks sharing a canonical cwd run FIFO and tasks in another cwd proceed concurrently', async t => {
  const { directory, json, until, inbox, decide } = await service(t, [fixture('control', 'codex', 'fixture-codex.mjs'),
    fixture('writer', 'acp', 'fixture-acp.mjs')], { operatorDigest });
  const submit = (payload, expected = 202) => json('/tasks', { payload, expected });
  const first = await submit({ agent: 'writer', text: 'request permission' });
  const waitingApproval = await until(first.task_id, 'input_required');
  const alias = join(directory, 'same worktree');
  symlinkSync(directory, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const second = await submit({ agent: 'control', cwd: alias, text: 'report settings' });
  const cancelled = await submit({ agent: 'writer', text: 'never dispatched' });
  const third = await submit({ agent: 'writer', text: 'third' });
  assert.equal((await submit({ session_id: second.session_id, text: 'overlap' }, 409)).error.code, 'SESSION_BUSY');
  assert.equal((await json('/tasks/' + cancelled.task_id + '/cancel', { method: 'POST' })).status, 'cancelled');
  const fourth = await submit({ session_id: cancelled.session_id, text: 'fourth' });

  const elsewhere = join(directory, 'another worktree');
  mkdirSync(elsewhere);
  const parallel = await submit({ agent: 'control', cwd: elsewhere, text: 'report settings' });
  await until(parallel.task_id, 'completed');
  assert.equal((await json('/tasks/' + first.task_id)).status, 'input_required');
  for (const { task_id } of [second, third, fourth]) {
    const waiting = await json('/tasks/' + task_id);
    assert.equal(waiting.status, 'queued');
    assert.match(waiting.summary, /等待同一工作区/);
  }

  const [review] = await inbox();
  assert.equal(review.expires_at, waitingApproval.input.expires_at);
  assert.equal((await decide(review, 'approve')).status, 200);
  let previous;
  for (const { task_id } of [first, second, third, fourth]) {
    const done = await until(task_id, 'completed');
    if (previous) assert.ok(done.started_at >= previous.finished_at);
    previous = done;
  }
});

test('legacy and interrupted tasks expose stable terminal states and events', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wb-migrate-'));
  const path = join(directory, 'workbench.json');
  writeFileSync(path, JSON.stringify({ schema: 1, projects: [{ id: 'local', cwd: directory }], sessions: [], disabled: [],
    jobs: [{ id: 'old', status: 'running', createdAt: 1 }, { id: 'new', status: 'queued', createdAt: 2,
      events: [{ seq: 1, stage: 'queued', status: 'queued' }] }] }));
  const app = createWorkbenchServer(config(directory));
  t.after(async () => { await app.stop(); rmSync(directory, { recursive: true, force: true }); });
  const base = await app.start();
  const token = process.env.WORKBENCH_TOKEN ?? readFileSync(join(directory, 'api-token'), 'utf8').trim();
  const get = path => fetch(base + '/api/tasks/' + path, { headers: { Authorization: 'Bearer ' + token } }).then(r => r.json());
  assert.equal((await get('old')).error.code, 'OUTCOME_UNKNOWN');
  assert.equal((await get('old')).status, 'failed');
  const page = await get('new/events?after_seq=1');
  assert.equal(page.next_seq, 2);
  assert.equal(page.events[0].status, 'cancelled');
});
