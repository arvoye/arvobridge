import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { supportedWebModes, webModeLabel } from '../adapters/browser-options.mjs';
import { acquireSessionLock, withUiMutex } from '../adapters/web-lock.mjs';
import { buildSynthesisPrompt } from '../src/council.mjs';
import { createWorkbenchServer } from '../src/server.mjs';

const fixture = (id, protocol, file) => ({
  id, name: id, command: process.execPath, protocol,
  args: [fileURLToPath(new URL(file, import.meta.url)), id],
});

test('two-tier web lock allows concurrent sessions, blocks same session, reclaims stale PID, and serializes short UI mutex', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-lock-test-'));
  try {
    // 1. Different sessions acquire concurrently (ChatGPT + Gemini Deep Research in parallel!)
    const releaseA = acquireSessionLock(dir, '9222:chatgpt:sess-a');
    const releaseB = acquireSessionLock(dir, '9222:gemini:sess-b');
    assert.throws(() => acquireSessionLock(dir, '9222:chatgpt:sess-a'), /正忙/);
    releaseA();
    releaseB();

    // 2. Stale lock owned by non-existent PID is automatically reclaimed
    const lockA = acquireSessionLock(dir, '9222:gemini:stale-test');
    lockA();
    const { createHash } = await import('node:crypto');
    const digest = createHash('sha256').update('9222:gemini:stale-test').digest('hex').slice(0, 20);
    writeFileSync(join(dir, `workbench-session-${digest}.lock`), '999999999 0 session');
    const reclaimed = acquireSessionLock(dir, '9222:gemini:stale-test');
    reclaimed();

    // 3. UI mutex serializes overlapping short critical sections cleanly
    const order = [];
    await Promise.all([
      withUiMutex(dir, '9222', async () => {
        order.push('a-start');
        await wait(60);
        order.push('a-end');
      }),
      withUiMutex(dir, '9222', async () => {
        order.push('b-start');
        await wait(40);
        order.push('b-end');
      }),
    ]);
    assert.ok(
      (order[0] === 'a-start' && order[1] === 'a-end' && order[2] === 'b-start') ||
      (order[0] === 'b-start' && order[1] === 'b-end' && order[2] === 'a-start'),
      'UI mutex must never interleave critical sections: ' + JSON.stringify(order),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('expanded native web tool modes cover Gemini tools and ChatGPT temporary chat', () => {
  const geminiModes = supportedWebModes('gemini');
  for (const mode of ['deep_research', 'canvas', 'image_create', 'search', 'guided_learning']) {
    assert.ok(geminiModes.includes(mode), 'missing gemini mode: ' + mode);
  }
  assert.deepEqual(supportedWebModes('chatgpt'), ['temporary']);
  assert.equal(webModeLabel('gemini', 'canvas'), 'Canvas');
  assert.equal(webModeLabel('chatgpt', 'temporary'), '临时聊天');

  const synth = buildSynthesisPrompt(
    { prompt: '比较两种缓存设计', synthesizer: {} },
    [
      { role: 'chatgpt', agent: 'chatgpt', status: 'completed', answer: '方案 A 更省内存', citations: [{ title: 'RFC', url: 'https://example.com/rfc' }] },
      { role: 'gemini', agent: 'gemini', status: 'completed', answer: '方案 B 延迟更低', citations: [] },
    ],
  );
  assert.match(synth, /比较两种缓存设计/);
  assert.match(synth, /方案 A 更省内存/);
  assert.match(synth, /方案 B 延迟更低/);
  assert.match(synth, /https:\/\/example\.com\/rfc/);
});

test('server validates workspace attachments, supports multi-agent parallel council with auto-synthesis', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-council-e2e-'));
  const proj = join(dir, 'repo');
  const outside = join(dir, 'secret.txt');
  mkdirSync(proj, { recursive: true });
  const specFile = join(proj, 'spec.md');
  writeFileSync(specFile, '# Architecture Spec\nUse split locking.\n', 'utf8');
  writeFileSync(outside, 'outside workspace', 'utf8');

  const app = createWorkbenchServer({
    archivedFeatures: true,
    port: 0,
    bind: '127.0.0.1',
    stateDir: join(dir, 'state'),
    cwd: proj,
    projectRoots: [proj],
    manualApproval: false,
  });
  const agyFixture = fixture('agy', 'acp', 'fixture-acp.mjs');
  const dshFixture = fixture('dsh', 'acp', 'fixture-acp.mjs');
  const origAgents = app.workbench.agents.bind(app.workbench);
  app.workbench.agents = () => origAgents()
    .filter(a => !['agy', 'dsh'].includes(a.id))
    .concat([
      { ...agyFixture, installed: true, enabled: true },
      { ...dshFixture, installed: true, enabled: true },
    ]);
  t.after(async () => { await app.stop(); rmSync(dir, { recursive: true, force: true }); });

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

  // 1. Rejects path traversal attachment outside workspace
  const badAttach = await api('/tasks', {
    payload: { agent: 'agy', text: 'check', attachments: [outside] },
    expected: 400,
  });
  assert.equal(badAttach.error?.code, 'INVALID_ATTACHMENTS');

  // 2. Rejects invalid research_plan_approval without deep_research
  const badPlan = await api('/tasks', {
    payload: { agent: 'agy', text: 'check', research_plan_approval: 'manual' },
    expected: 400,
  });
  assert.equal(badPlan.error?.code, 'WEB_MODE');

  // 3. Valid workspace attachment passes cleanly
  const attachedTask = await api('/tasks', {
    payload: { agent: 'agy', text: 'summarize attached spec', attachments: ['spec.md'], wait_ms: 4000 },
    expected: 200,
  });
  assert.equal(attachedTask.status, 'completed');
  assert.equal(attachedTask.attachments?.length, 1);

  // 4. Multi-member parallel council with auto-synthesis!
  const council = await api('/web/council', {
    payload: {
      text: 'Evaluate split-lock web concurrency design',
      attachments: ['spec.md'],
      members: [
        { role: 'reviewer-a', agent: 'agy' },
        { role: 'reviewer-b', agent: 'dsh' },
      ],
      synthesize_by: 'agy',
      wait_ms: 8000,
    },
    expected: 200,
  });
  assert.equal(council.status, 'completed');
  assert.equal(council.completed_members, 2);
  assert.equal(council.total_members, 2);
  assert.equal(council.synthesis?.status, 'completed');
  assert.ok(council.synthesis?.answer?.length > 0);

  // 5. Council list & get endpoints return persisted council state
  const fetched = await api('/web/council/' + council.council_id);
  assert.equal(fetched.council_id, council.council_id);
  assert.equal(fetched.status, 'completed');
  const listed = await api('/web/council');
  assert.ok(listed.councils.some(c => c.council_id === council.council_id));
});
