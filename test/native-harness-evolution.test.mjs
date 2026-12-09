import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessCapabilities } from '../src/harness-capabilities.mjs';
import { Workbench } from '../src/workbench.mjs';

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'wb-native-evo-'));
}

test('harnessCapabilities declares native fork, commands, skills, review, and service_tier cleanly per harness', () => {
  const agy = harnessCapabilities('agy', 'acp');
  assert.equal(agy.supports_fork, true);
  assert.equal(agy.supports_native_commands, true);

  const codex = harnessCapabilities('codex', 'codex');
  assert.equal(codex.supports_fork, true);
  assert.equal(codex.supports_native_skills, true);
  assert.equal(codex.supports_native_review, true);
  assert.equal(codex.supports_service_tier, true);
  assert.deepEqual(codex.service_tiers, ['default', 'fast']);
});

test('Workbench validates AGY command, Codex service_tier/skills/review, and prepends AGY command cleanly', async () => {
  const dir = makeTempDir();
  const fakeAgent = id => ({
    id,
    name: id.toUpperCase(),
    protocol: id === 'codex' ? 'codex' : 'acp',
    command: process.execPath,
    args: [],
    installed: true,
    enabled: true,
    web: false,
  });
  let wb;
  try {
    wb = new Workbench(dir, dir, () => [], { manualApproval: false });
    // Override agent discovery cleanly for pure validation tests
    wb.agents = () => [fakeAgent('agy'), fakeAgent('codex')];

    // Reject cross-harness native options
    assert.throws(() => wb.send({ agentId: 'codex', text: 'hi', command: 'plan' }), err => err.code === 'NATIVE_OPTION_UNSUPPORTED');
    assert.throws(() => wb.send({ agentId: 'agy', text: 'hi', serviceTier: 'fast' }), err => err.code === 'NATIVE_OPTION_UNSUPPORTED');
    assert.throws(() => wb.send({ agentId: 'agy', text: 'hi', skills: ['pdf'] }), err => err.code === 'NATIVE_OPTION_UNSUPPORTED');
    assert.throws(() => wb.send({ agentId: 'agy', text: 'hi', review: { type: 'uncommittedChanges' } }), err => err.code === 'NATIVE_OPTION_UNSUPPORTED');
    assert.throws(() => wb.send({ agentId: 'codex', text: 'hi', serviceTier: 'turbo' }), err => err.code === 'INVALID_SERVICE_TIER');
    assert.throws(() => wb.send({ agentId: 'codex', text: 'hi', review: { type: 'baseBranch' } }), err => err.code === 'INVALID_REVIEW_TARGET');

    // Valid AGY command prepends /code-review and records native_command
    const agyRes = wb.send({ agentId: 'agy', text: 'check src/quotas.mjs', command: '/code-review', permissionMode: 'read_only' });
    const agyJob = wb.getJob(agyRes.task_id);
    assert.equal(agyJob.nativeCommand, 'code-review');
    assert.match(agyJob.prompt, /^\/code-review check src\/quotas\.mjs/);
    const agyView = wb.describeTask(agyJob, 0);
    assert.equal(agyView.native_command, 'code-review');

    // Valid Codex native review without explicit text + fast service_tier + skills
    const revRes = wb.send({
      agentId: 'codex',
      review: { type: 'uncommittedChanges' },
      serviceTier: 'fast',
      skills: ['anti-defensive-writing'],
    });
    const revJob = wb.getJob(revRes.task_id);
    assert.deepEqual(revJob.review, { type: 'uncommittedChanges' });
    assert.equal(revJob.serviceTier, 'fast');
    assert.deepEqual(revJob.skills, ['anti-defensive-writing']);
    const revView = wb.describeTask(revJob, 0);
    assert.equal(revView.service_tier, 'fast');
    assert.deepEqual(revView.review, { type: 'uncommittedChanges' });
    assert.deepEqual(revView.skills, ['anti-defensive-writing']);
  } finally {
    await wb?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AgentConnection normalizes AGY compound model IDs, parses ACP commands, supports fork, and builds native image/review/fast payloads', async () => {
  const dir = makeTempDir();
  const imgPath = join(dir, 'sample.png');
  // 1x1 valid PNG bytes
  writeFileSync(imgPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  try {
    const { AgentConnection } = await import('../src/agents.mjs');

    // 1. Mock AGY ACP connection (real instance so private fields initialize cleanly)
    const agyCalls = [];
    const agyConn = new AgentConnection({ id: 'agy', protocol: 'acp', web: false, command: process.execPath, args: ['-e', ''] }, dir);
    await agyConn.rpc.close().catch(() => {});
    agyConn.capabilities = { promptCapabilities: { image: true }, sessionCapabilities: { fork: {} } };
    agyConn.acpOptions = {
      configOptions: [
        { id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
        { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
      ],
    };
    agyConn.syncEffectivePermissions = () => null;
    agyConn.rpc = {
      closed: false,
      on() {},
      off() {},
      once() {},
      touchCall() {},
      call: async (method, params) => {
        agyCalls.push({ method, params });
        if (method === 'session/set_config_option') {
          return { configOptions: agyConn.acpOptions.configOptions };
        }
        if (method === 'session/fork') {
          return { sessionId: 'agy-fork-2', configOptions: agyConn.acpOptions.configOptions };
        }
        if (method === 'session/prompt') {
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    };

    // Compound model ID "gemini-4-neon-high" automatically splits into model="gemini-4-neon" + thought_level="high"
    await agyConn.taskOptions('agy-1', {}, 'gemini-4-neon-high', undefined);
    assert.deepEqual(
      agyCalls.filter(c => c.method === 'session/set_config_option').map(c => [c.params.configId, c.params.value]),
      [['model', 'gemini-4-neon'], ['thought_level', 'high']],
    );

    // Native AGY session/fork
    const forkedAgy = await agyConn.fork('agy-1');
    assert.equal(forkedAgy.native, 'agy-fork-2');

    // Native AGY image attachment block in session/prompt
    await agyConn.prompt('agy-1', 'check image', () => {}, { attachments: [imgPath] });
    const promptCall = agyCalls.find(c => c.method === 'session/prompt');
    assert.equal(promptCall.params.prompt.length, 2);
    assert.equal(promptCall.params.prompt[1].type, 'image');
    assert.equal(promptCall.params.prompt[1].mimeType, 'image/png');

    // 2. Mock Codex connection for fork, skills, serviceTierForTurn, localImage, and review/start
    const codexCalls = [];
    const codexListeners = new Set();
    const codexConn = new AgentConnection({ id: 'codex', protocol: 'codex', web: false, command: process.execPath, args: ['-e', ''] }, dir);
    await codexConn.rpc.close().catch(() => {});
    codexConn.rpc = {
      closed: false,
      on(ev, fn) { if (ev === 'notification') codexListeners.add(fn); },
      off(ev, fn) { if (ev === 'notification') codexListeners.delete(fn); },
      once() {},
      call: async (method, params) => {
        codexCalls.push({ method, params });
        if (method === 'skills/list') {
          return { data: [{ skills: [{ name: 'pdf', description: 'PDF helper', path: 'C:/skills/pdf/SKILL.md', enabled: true }] }] };
        }
        if (method === 'thread/fork') {
          return { thread: { id: 'codex-fork-2' }, model: 'gpt-6.2-sol', reasoningEffort: 'high' };
        }
        if (method === 'turn/start' || method === 'review/start') {
          queueMicrotask(() => {
            for (const fn of codexListeners) {
              fn('turn/started', { threadId: params.threadId, turn: { id: 'turn-1' } });
              fn('item/agentMessage/delta', { threadId: params.threadId, delta: 'OK' });
              fn('turn/completed', { threadId: params.threadId, turn: { id: 'turn-1', status: 'completed' } });
            }
          });
          return { turn: { id: 'turn-1' } };
        }
        return {};
      },
    };

    const skills = await codexConn.skills(dir);
    assert.equal(skills.length, 1);
    assert.equal(skills[0].name, 'pdf');

    const forkedCodex = await codexConn.fork('codex-1');
    assert.equal(forkedCodex.native, 'codex-fork-2');

    // Codex turn/start with serviceTierForTurn='fast', native skill block, and native localImage block
    const r1 = await codexConn.prompt('codex-1', 'inspect', () => {}, { serviceTier: 'fast', skills: ['pdf'], attachments: [imgPath] });
    assert.equal(r1.status, 'completed');
    const turnCall = codexCalls.find(c => c.method === 'turn/start');
    assert.equal(turnCall.params.serviceTierForTurn, 'fast');
    assert.equal(turnCall.params.input[0].type, 'skill');
    assert.equal(turnCall.params.input[0].name, 'pdf');
    assert.equal(turnCall.params.input[2].type, 'localImage');
    assert.equal(turnCall.params.input[2].path, imgPath);

    // Codex native review/start
    const r2 = await codexConn.prompt('codex-1', 'review', () => {}, { review: { type: 'uncommittedChanges' } });
    assert.equal(r2.status, 'completed');
    const revCall = codexCalls.find(c => c.method === 'review/start');
    assert.deepEqual(revCall.params.target, { type: 'uncommittedChanges' });
    assert.equal(revCall.params.delivery, 'inline');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
