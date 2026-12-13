import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';

const thread = 'fixture-thread';
const catalog = ['fast', 'careful'].map((model, index) => ({ model, displayName: model, isDefault: index === 0,
  defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] }));
let turn = 0;
let active;
let previous = [];
let settings;
const approvals = new Map();
const post = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const event = (method, value) => post({ method, params: { threadId: thread, ...value } });
const usage = (turnId, used, threadId = thread) => event('thread/tokenUsage/updated', { threadId, turnId,
  tokenUsage: { modelContextWindow: 100, total: { totalTokens: 12345 }, last: { totalTokens: used } } });
function requestApproval(itemId, options = {}) {
  const id = 'fixture-approval-' + active.id + '-' + itemId;
  approvals.set(id, itemId);
  const turnId = active.id;
  const command = 'Write-Output "<fixture-private-command>"';
  const cwd = process.cwd();
  const item = options.file ? { type: 'fileChange', id: itemId, changes: [
    { path: join(cwd, 'fixture-private-file'), kind: { type: 'add' } },
  ] } : { type: 'commandExecution', id: itemId, command, cwd };
  event('item/started', { turnId, item });
  post({ id, method: options.file ? 'item/fileChange/requestApproval' : 'item/commandExecution/requestApproval',
    params: { threadId: thread, turnId, itemId, reason: 'fixture-private-reason',
      availableDecisions: ['accept', 'acceptForSession', 'decline', 'cancel'], ...options.params } });
  return id;
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result: response } = JSON.parse(line);
  if (!method && typeof id === 'string' && id.startsWith('fixture-question-')) {
    event('item/agentMessage/delta', { delta: 'answers: ' + JSON.stringify(response.action ? response : response.answers ?? {}) });
    event('turn/completed', { turn: { id: active.id, status: 'completed' } });
    active = undefined;
    continue;
  }
  if (!method && typeof id === 'string' && id.startsWith('fixture-approval-')) {
    if (!approvals.delete(id)) throw new Error('Unexpected approval response');
    const decision = response.decision;
    if (decision === 'accept') appendFileSync(join(process.cwd(), 'fixture-approved'), 'accept\n');
    event('item/agentMessage/delta', { delta: 'approval: ' + decision + (approvals.size ? '\n' : '') });
    if (!approvals.size) {
      event('turn/completed', { turn: { id: active.id, status: 'completed' } });
      active = undefined;
    }
    continue;
  }
  if (!id) continue;
  if (method === 'thread/resume' && process.argv[2] === 'locked') {
    post({ id, error: { code: -32600, message: 'rollout already has an active writer' } });
    continue;
  }
  let result;
  if (method === 'initialize') result = {};
  if (method === 'model/list') result = { data: catalog };
  if (method === 'account/rateLimits/read') result = { rateLimits: {
    limitId: 'codex', primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1796497200 },
    secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1797102000 },
  } };
  if (['thread/start', 'thread/resume', 'thread/read'].includes(method)) {
    result = { thread: { id: thread, turns: previous }, model: 'fast', reasoningEffort: 'medium' };
    if (method !== 'thread/read') settings = { approvalPolicy: params.approvalPolicy, sandbox: params.sandbox };
  }
  if (method === 'turn/start') {
    if (active) throw new Error('overlapping fixture prompt');
    active = { id: 'turn-' + ++turn, input: params.input, model: params.model, effort: params.effort };
    result = { turn: { id: active.id } };
    event('turn/started', result);
    if (params.input[0].text === 'report settings') {
      event('item/agentMessage/delta', { delta: JSON.stringify(settings) });
      event('turn/completed', { turn: { id: active.id, status: 'completed' } });
      active = undefined;
    } else if (params.input[0].text === 'report codex home') {
      event('item/agentMessage/delta', { delta: process.env.CODEX_HOME || '(default)' });
      event('turn/completed', { turn: { id: active.id, status: 'completed' } });
      active = undefined;
    } else if (params.input[0].text.includes('observe message phases')) {
      const turnId = active.id;
      const message = (id, phase, body) => {
        const item = { id, type: 'agentMessage', phase, text: '' };
        event('item/started', { turnId, item });
        for (const delta of body) event('item/agentMessage/delta', { turnId, itemId: id, delta });
        event('item/completed', { turnId, item: { ...item, text: body.join('') } });
      };
      message('progress', 'commentary', ['A preliminary ', 'stage was reported.']);
      event('item/agentMessage/delta', { turnId: 'previous-turn', itemId: 'other', delta: 'Ignore foreign turn.' });
      message('final', 'final_answer', ['## Delivery', '\n\nVerified.']);
      event('turn/completed', { turn: { id: turnId, status: 'completed' } });
      active = undefined;
    } else if (params.input[0].text === 'observe context') {
      const turnId = active.id;
      const item = { type: 'commandExecution', id: 'command-1', command: 'git --secret=private-value' };
      event('item/started', { turnId, item });
      event('item/completed', { turnId, item });
      event('item/started', { turnId, item: { type: 'fileChange', id: 'edit-1', changes: [{ path: join(process.cwd(), 'private-path', 'notes.txt') }] } });
      usage(turnId, 75);
      usage(turnId, 99, 'other-thread');
      event('item/agentMessage/delta', { turnId, delta: 'observed' });
      event('turn/completed', { turn: { id: turnId, status: 'completed' } });
      active = undefined;
    } else if (params.input[0].text === 'request approval') {
      requestApproval('file', { file: true });
    } else if (params.input[0].text === 'request command') {
      requestApproval('command');
    } else if (params.input[0].text === 'request parallel approvals') {
      requestApproval('command');
      requestApproval('file', { file: true });
    } else if (params.input[0].text === 'request foreign approval') {
      requestApproval('wrong-thread', { params: { threadId: 'wrong-thread' } });
      requestApproval('wrong-turn', { params: { turnId: 'wrong-turn' } });
    } else if (params.input[0].text === 'request persistent approval') {
      requestApproval('persistent', { params: { availableDecisions: ['acceptForSession', 'cancel'] } });
    } else if (params.input[0].text === 'request released approval') {
      const requestId = requestApproval('released');
      setTimeout(() => {
        approvals.delete(requestId);
        event('serverRequest/resolved', { requestId });
        event('turn/completed', { turn: { id: active.id, status: 'completed' } });
        active = undefined;
      }, 1200);
    } else if (params.input[0].text === 'request confirmation') {
      post({ id: 'fixture-question-' + active.id, method: 'mcpServer/elicitation/request',
        params: { threadId: thread, turnId: active.id, serverName: 'fixture', message: 'Continue?',
          mode: 'form', requestedSchema: { type: 'object', properties: {} } } });
    } else if (params.input[0].text === 'request question') {
      post({
        id: 'fixture-question-' + active.id,
        method: 'item/tool/requestUserInput',
        params: {
          threadId: thread,
          turnId: active.id,
          itemId: 'q-item-1',
          isBlocking: true,
          questions: [{
            id: 'target_env',
            header: '部署环境',
            question: '请选择目标环境',
            isOther: false,
            isSecret: false,
            options: [{ label: 'staging', description: '预发' }, { label: 'prod', description: '生产' }],
          }],
        },
      });
    } else if (params.input[0].text === 'request lost connection') {
      requestApproval('lost');
      setTimeout(() => process.exit(0), 1200);
    }
  }
  if (method === 'thread/compact/start') {
    if (active || params.threadId !== thread) throw new Error('Unexpected fixture compaction');
    const turnId = 'turn-' + ++turn;
    active = { id: turnId };
    result = {};
    setTimeout(() => {
      event('turn/started', { turn: { id: turnId } });
      const item = { type: 'contextCompaction', id: 'compact-1' };
      event('item/started', { turnId, item });
      event('item/completed', { turnId, item });
      usage(turnId, 25);
      event('turn/completed', { turn: { id: turnId, status: 'completed' } });
      active = undefined;
    }, 20);
  }
  if (method === 'turn/steer') {
    if (active?.id !== params.expectedTurnId) {
      post({ id, error: { code: -32602, message: 'Mismatched fixture turn' } });
      continue;
    }
    const reply = [active.model, active.effort, active.input[0].text, params.input[0].text].join('\n');
    previous.push({ items: [{ type: 'userMessage', content: active.input }, { type: 'agentMessage', text: reply }] });
    event('item/agentMessage/delta', { delta: reply });
    event('item/completed', { item: { type: 'fileChange', status: 'completed', changes: [{ path: 'fixture.txt' }] } });
    event('turn/completed', { turn: { status: 'completed' } });
    result = { turnId: active.id };
    active = undefined;
  }
  if (method === 'turn/interrupt') {
    if (active?.input?.[0].text === 'wait for timeout') {
      event('item/agentMessage/delta', { delta: 'interrupt received' });
    }
    for (const requestId of approvals.keys()) event('serverRequest/resolved', { requestId });
    approvals.clear();
    event('turn/completed', { turn: { id: active?.id, status: 'interrupted' } });
    active = undefined;
    result = {};
  }
  post({ id, result });
}
