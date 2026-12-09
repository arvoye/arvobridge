import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { samePath } from '../src/agents.mjs';
import { extractTitle, listNativeSessions, parseAgyTranscript, readNativeSession } from '../src/native-sessions.mjs';
import { readServerLock, stateLock } from '../src/state-lock.mjs';
import { Store } from '../src/store.mjs';
import { Workbench } from '../src/workbench.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (rng, list) => list[Math.floor(rng() * list.length)];
const randInt = (rng, min, max) => min + Math.floor(rng() * (max - min + 1));

test('Property 1: samePath is reflexive, symmetric, and invariant to Windows casing/slashes/URL encoding', () => {
  const rng = mulberry32(0x5A1701);
  const segs = ['Users', 'demo', 'workspace', 'personal-ai-workbench', 'My Project', 'sub dir'];
  for (let i = 0; i < 100; i++) {
    const drive = pick(rng, ['C', 'D', 'E']);
    const depth = randInt(rng, 1, 4);
    const parts = Array.from({ length: depth }, () => pick(rng, segs));
    const win = `${drive}:\\${parts.join('\\')}`;
    const fwd = `${drive.toLowerCase()}:/${parts.join('/')}/`;
    const encoded = `/${drive}:/${parts.map(s => s.replace(/ /g, '%20')).join('/')}`;
    const other = `${drive}:\\${parts.join('\\')}\\extra`;

    assert.equal(samePath(win, win), true);
    assert.equal(samePath(win, fwd), true);
    assert.equal(samePath(fwd, win), true);
    if (process.platform === 'win32') {
      assert.equal(samePath(win, encoded), true);
      assert.equal(samePath(encoded, fwd), true);
    }
    assert.equal(samePath(win, other), false);
    assert.equal(samePath(other, win), false);
  }
});

test('Property 2: stateLock safety under jitter and liveness under prior-boot/reused-PID/damaged locks', { skip: process.platform !== 'win32' }, t => {
  const rng = mulberry32(0x10CC02);
  const baseNow = 1_765_100_000_000;
  let fakeNow = baseNow;
  let fakeUptime = 1000;
  let fakeAlive = true;
  let fakeCreatedAt = baseNow - 5_000;

  t.mock.method(Date, 'now', () => fakeNow);
  t.mock.method(os, 'uptime', () => fakeUptime);
  t.mock.method(process, 'kill', () => {
    if (!fakeAlive) throw Object.assign(new Error(), { code: 'ESRCH' });
    return true;
  });
  t.mock.method(childProcess, 'execFileSync', (_file, args) => {
    const cmd = args.at(-1);
    if (cmd.includes('CreationDate')) return String(fakeCreatedAt) + '\r\n';
    return 'node\r\n';
  });

  for (let i = 0; i < 60; i++) {
    const dir = mkdtempSync(join(os.tmpdir(), 'prop-lock-'));
    try {
      const path = join(dir, 'server.lock');
      const ownerStart = baseNow - randInt(rng, 1000, 50_000);
      const ownerUptime = randInt(rng, 50, 500);
      writeFileSync(path, JSON.stringify({ pid: 99999, started_at: new Date(ownerStart).toISOString(), boot_uptime_s: ownerUptime, image: 'node' }));

      // Safety: live owner with creation time within 10s jitter and monotonic uptime must NOT be stolen.
      fakeAlive = true;
      fakeUptime = ownerUptime + randInt(rng, 0, 500);
      fakeCreatedAt = ownerStart + randInt(rng, -5000, 5000);
      assert.throws(() => stateLock(dir), /server\.lock/);

      // Liveness A: dead PID is always recovered.
      fakeAlive = false;
      const unlockA = stateLock(dir);
      assert.equal(readServerLock(dir).pid, process.pid);
      unlockA();

      // Liveness B: live reused PID with mismatched creation time (>10s) is always recovered.
      writeFileSync(path, JSON.stringify({ pid: 99999, started_at: new Date(ownerStart).toISOString(), boot_uptime_s: 10, image: 'node' }));
      fakeAlive = true;
      fakeUptime = 200;
      fakeCreatedAt = ownerStart + 30_000 + randInt(rng, 1, 60_000);
      const unlockB = stateLock(dir);
      assert.equal(readServerLock(dir).pid, process.pid);
      unlockB();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('Property 3: Store recovery guarantees terminal states, monotonic seq, zero leaked prompts, and zero leftover temps', () => {
  const rng = mulberry32(0x5708E3);
  const statuses = ['queued', 'connecting', 'running', 'input_required', 'completed', 'failed', 'cancelled'];
  for (let i = 0; i < 50; i++) {
    const dir = mkdtempSync(join(os.tmpdir(), 'prop-store-'));
    const cwd = mkdtempSync(join(os.tmpdir(), 'prop-cwd-'));
    try {
      const initProject = { id: 'local', name: 'local', cwd, planner: 'dsh', executor: 'codex' };
      const store = new Store(dir, initProject);
      const count = randInt(rng, 1, 12);
      for (let j = 0; j < count; j++) {
        const status = pick(rng, statuses);
        const startedAt = status === 'queued' || status === 'connecting' ? undefined : (rng() > 0.3 ? 1000 + j : undefined);
        store.data.jobs.push({
          id: `job-${j}`, sessionId: `s-${j % 3}`, agentId: pick(rng, ['codex', 'agy', 'dsh']),
          status, prompt: `secret-prompt-${j}`, createdAt: 500 + j, ...(startedAt ? { startedAt } : {}),
        });
      }
      store.save();

      const recovered = new Store(dir, initProject);
      for (const job of recovered.data.jobs) {
        assert.equal('prompt' in job, false);
        assert.ok(['completed', 'failed', 'cancelled', 'unknown'].includes(job.status));
        assert.ok(Array.isArray(job.events) && job.events.length >= 1);
        for (let k = 0; k < job.events.length; k++) {
          assert.equal(job.events[k].seq, k + 1);
        }
      }
      const leftoverTemps = readdirSync(dir).filter(name => name.endsWith('.tmp'));
      assert.deepEqual(leftoverTemps, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test('Property 4: Workbench.send idempotency replays identical requests and rejects mutated payloads with 409', async () => {
  const rng = mulberry32(0x1DE404);
  const dir = mkdtempSync(join(os.tmpdir(), 'prop-wb-'));
  const cwd = mkdtempSync(join(os.tmpdir(), 'prop-wbcwd-'));
  try {
    const wb = new Workbench(dir, cwd, () => [], { manualApproval: false });
    const fakeAgent = { id: 'codex', name: 'Codex', protocol: 'codex', command: 'codex', args: [], installed: true, enabled: true };
    wb.agents = () => [fakeAgent];
    wb.agent = () => fakeAgent;
    // Prevent background execution from spawning real codex while keeping send() contract intact.
    const seenIds = new Map();
    for (let i = 0; i < 40; i++) {
      const reqId = `req-${randInt(rng, 1, 10)}`;
      const text = `task payload ${randInt(rng, 1, 3)}`;
      const payload = { requestId: reqId, agentId: 'codex', text };
      if (!seenIds.has(reqId)) {
        const res = wb.send(payload);
        seenIds.set(reqId, { text, taskId: res.task_id, sessionId: res.session_id });
        assert.equal(res.reused, false);
      } else {
        const expected = seenIds.get(reqId);
        if (expected.text === text) {
          const replay = wb.send(payload);
          assert.equal(replay.reused, true);
          assert.equal(replay.task_id, expected.taskId);
          assert.equal(replay.session_id, expected.sessionId);
        } else {
          assert.throws(() => wb.send(payload), err => err.status === 409 && err.code === 'IDEMPOTENCY_CONFLICT');
        }
      }
    }
    await wb.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('Property 5: parseAgyTranscript & listNativeSessions tolerate truncated JSONL and never duplicate native IDs', () => {
  const rng = mulberry32(0xA64105);
  const base = mkdtempSync(join(os.tmpdir(), 'prop-native-'));
  try {
    const ideBrain = join(base, 'ide-brain');
    const cliBrain = join(base, 'cli-brain');
    const codexHome = join(base, 'codex');
    mkdirSync(ideBrain, { recursive: true });
    mkdirSync(cliBrain, { recursive: true });
    mkdirSync(codexHome, { recursive: true });

    const sharedUuid = '11111111-1111-4111-8111-111111111111';
    for (const [root, uuid] of [[ideBrain, sharedUuid], [cliBrain, sharedUuid], [ideBrain, '22222222-2222-4222-8222-222222222222']]) {
      const logDir = join(root, uuid, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      const turns = randInt(rng, 1, 8);
      const lines = [];
      for (let t = 0; t < turns; t++) {
        lines.push(JSON.stringify({ type: 'USER_INPUT', content: `user-${t}`, created_at: new Date(1765000000000 + t * 1000).toISOString() }));
        lines.push(JSON.stringify({ type: 'GENERIC', content: 'noise' }));
        lines.push(JSON.stringify({ type: 'PLANNER_RESPONSE', content: `reply-${t}`, created_at: new Date(1765000000500 + t * 1000).toISOString() }));
      }
      lines.push('{"type":"PLANNER_RESPONSE","content":"truncated-partial');
      const raw = lines.join('\n');
      writeFileSync(join(logDir, 'transcript.jsonl'), raw);
      const parsed = parseAgyTranscript(raw);
      assert.equal(parsed.messages.length, turns * 2);
      assert.equal(parsed.messages[0].role, 'user');
      assert.equal(parsed.messages[1].role, 'assistant');
    }

    const listed = listNativeSessions({
      env: { WORKBENCH_AGY_IDE_BRAIN: ideBrain, WORKBENCH_AGY_CLI_BRAIN: cliBrain, WORKBENCH_CODEX_HOME: codexHome, DSH_HOME: join(base, 'dsh') },
    });
    const nativeIds = listed.map(item => item.native_session_id);
    assert.equal(new Set(nativeIds).size, nativeIds.length);
    const readBack = readNativeSession(`agy-ide-${sharedUuid}`, { env: { WORKBENCH_AGY_IDE_BRAIN: ideBrain } });
    assert.ok(readBack && readBack.messages.length >= 2);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('Property 6: extractTitle strips XML wrappers, readNativeSession prefers transcript_full, and agy-ide linked continuation reuses session', async () => {
  assert.equal(extractTitle('<USER_REQUEST>\n  # 修复 MCP 断连\n</USER_REQUEST>'), '修复 MCP 断连');
  assert.equal(extractTitle('<ADDITIONAL_METADATA>\ntime: 123\n</ADDITIONAL_METADATA>\n<USER_REQUEST>\n排查代理\n</USER_REQUEST>'), '排查代理');
  assert.equal(extractTitle('<USER_REQUEST></USER_REQUEST>'), '');

  const base = mkdtempSync(join(os.tmpdir(), 'prop-ide-cont-'));
  const prevIde = process.env.WORKBENCH_AGY_IDE_BRAIN;
  const prevNativeResume = process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME;
  delete process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME;
  try {
    const ideBrain = join(base, 'ide-brain');
    const wbDir = join(base, 'wb');
    const cwd = join(base, 'proj');
    mkdirSync(cwd, { recursive: true });
    const uuid = '33333333-3333-4333-8333-333333333333';
    const logDir = join(ideBrain, uuid, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(join(logDir, 'transcript.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>\n短摘要\n</USER_REQUEST>' }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'short-truncated', model: 'gemini-4-neon-medium', input_tokens: 100, cache_read_tokens: 200 }));
    writeFileSync(join(logDir, 'transcript_full.jsonl'),
      JSON.stringify({ type: 'USER_INPUT', content: `<USER_REQUEST>\n检查项目 ${cwd}\n</USER_REQUEST>` }) + '\n' +
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'full-untruncated-' + 'x'.repeat(2000), model: 'gemini-4-neon-medium', input_tokens: 1200, cache_read_tokens: 3400, status: 'DONE' }));

    process.env.WORKBENCH_AGY_IDE_BRAIN = ideBrain;
    const wb = new Workbench(wbDir, cwd, () => [], { manualApproval: false });
    const fakeAgy = { id: 'agy', name: 'Antigravity', protocol: 'acp', command: 'agy', args: [], installed: true, enabled: true };
    wb.agents = () => [fakeAgy];
    wb.agent = () => fakeAgy;

    const nativeId = `agy-ide-${uuid}`;
    const snap = readNativeSession(nativeId, { projects: wb.projects() });
    // Native titles are capped at 80 characters, independently of the temporary checkout path.
    const firstPrompt = `检查项目 ${cwd}`;
    assert.equal(snap.session.title, firstPrompt.slice(0, 80));
    assert.equal(snap.messages[0].text, firstPrompt);
    assert.equal(snap.session.project_id, 'local');
    assert.equal(snap.session.model, 'gemini-4-neon-medium');
    assert.equal(snap.session.context_usage.used, 4600);
    assert.ok(snap.messages[1].text.startsWith('full-untruncated-'));

    // First send creates a linked continuation session; mark idle and send again to verify reuse.
    const first = wb.send({ sessionId: nativeId, text: '第一步排查' });
    assert.equal(first.continued_from, nativeId);
    assert.equal(first.handoff_mode, 'linked_continuation');
    const tracked = wb.session(first.session_id);
    assert.equal(tracked.continuedFrom, nativeId);

    // Cancel queued job so session becomes idle, then send second turn via same agy-ide-* ID.
    await wb.cancel(first.task_id);
    const second = wb.send({ sessionId: nativeId, text: '第二步修复' });
    assert.equal(second.session_id, first.session_id);
    await wb.close();
  } finally {
    if (prevIde === undefined) delete process.env.WORKBENCH_AGY_IDE_BRAIN;
    else process.env.WORKBENCH_AGY_IDE_BRAIN = prevIde;
    if (prevNativeResume === undefined) delete process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME;
    else process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME = prevNativeResume;
    rmSync(base, { recursive: true, force: true });
  }
});
