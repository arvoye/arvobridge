import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const provider = process.argv[2];
const path = join(process.cwd(), provider + '.fixture.json');
function read() {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; }
}
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const update = (sessionId, sessionUpdate, fields) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } },
});
const chunk = (sessionId, kind, text) => update(sessionId, kind, { content: { type: 'text', text } });
const supportsCompact = ['compact-acp', 'silent-compact-acp'].includes(provider);
const announceCommands = sessionId => update(sessionId, 'available_commands_update', {
  availableCommands: supportsCompact ? [{ name: 'compact', description: 'Compact context' }] : [],
});

const sessions = read();
let model = 'fast';
let effort = 'medium';
let mode = 'default';
let pendingPermission;
let pendingSteer;
let pendingHang;
const isAgy = provider === 'agy';
const groupedModel = JSON.stringify(['fixture-provider', 'fixture-model']);
const options = () => [
  { id: 'model', category: 'model', type: 'select', currentValue: model,
    options: [{ value: 'fast' }, { value: 'careful' }, { group: 'fixture-provider', options: [{ value: groupedModel }] }] },
  { id: 'thinking', category: 'thought_level', type: 'select', currentValue: effort,
    options: model === groupedModel ? [{ value: '' }] : [{ value: 'medium' }, { value: 'high' }] },
  ...(isAgy ? [{
    id: 'mode', category: 'mode', type: 'select', currentValue: mode,
    options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }],
  }] : []),
];
const modesPayload = () => (isAgy ? {
  modes: {
    currentModeId: mode,
    availableModes: [{ id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' }, { id: 'plan', name: 'Plan' }],
  },
} : {});
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result: response } = JSON.parse(line);
  if (id === 'fixture-permission' && !method) {
    chunk(pendingPermission.sessionId, 'agent_message_chunk', JSON.stringify(response.outcome));
    send({ id: pendingPermission.id, result: { stopReason: 'end_turn' } });
    pendingPermission = undefined;
    continue;
  }
  let result;
  switch (method) {
    case 'initialize':
      result = { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {} } } };
      break;
    case 'session/new': {
      const sessionId = randomUUID();
      sessions[sessionId] = [];
      writeFileSync(path, JSON.stringify(sessions));
      announceCommands(sessionId);
      result = { sessionId, configOptions: options(), ...modesPayload() };
      break;
    }
    case 'session/list':
      result = { sessions: Object.entries(sessions).map(([sessionId, items]) => ({ sessionId, cwd: process.cwd(), title: items[0] })) };
      break;
    case 'session/load':
      for (const [position, text] of sessions[params.sessionId].entries()) {
        chunk(params.sessionId, position % 2 === 0 ? 'user_message_chunk' : 'agent_message_chunk', text);
      }
      result = {};
      break;
    case 'session/resume':
      if (!sessions[params.sessionId]) process.exit(3);
      mode = 'default';
      setTimeout(() => announceCommands(params.sessionId), 10);
      result = { configOptions: options(), ...modesPayload() };
      break;
    case 'session/set_mode':
      if (isAgy) {
        mode = params.modeId;
        update(params.sessionId, 'current_mode_update', { currentModeId: mode });
        update(params.sessionId, 'config_option_update', { configOptions: options() });
      }
      result = {};
      break;
    case 'session/set_config_option':
      if (params.configId === 'model') model = params.value;
      if (params.configId === 'thinking') effort = params.value;
      if (isAgy && params.configId === 'mode') {
        mode = params.value;
        update(params.sessionId, 'current_mode_update', { currentModeId: mode });
      }
      result = { configOptions: options() };
      break;
    case 'session/prompt': {
      const messages = sessions[params.sessionId];
      const text = params.prompt[0].text;
      if (text === '/compact') {
        if (!supportsCompact) throw new Error('Unsupported compact command was dispatched');
        if (provider === 'compact-acp') {
          update(params.sessionId, 'compaction_update', { compactionId: 'compact-1', status: 'in_progress' });
          update(params.sessionId, 'usage_update', { used: 20, size: 100 });
          update(params.sessionId, 'compaction_update', { compactionId: 'compact-1', status: 'completed' });
        }
        result = { stopReason: 'end_turn' };
        break;
      }
      if (text === 'observe context') {
        update(params.sessionId, 'usage_update', { used: 74, size: 100 });
        update(params.sessionId, 'usage_update', { used: 75, size: 100 });
        update(params.sessionId, 'usage_update', { used: 500, size: 0 });
        const edit = { toolCallId: 'edit-1', kind: 'edit', title: 'private-title', locations: [{ path: join(process.cwd(), 'private-path', 'notes.txt') }] };
        update(params.sessionId, 'tool_call', { ...edit, status: 'in_progress' });
        update(params.sessionId, 'tool_call_update', { ...edit, status: 'completed' });
        update(params.sessionId, 'tool_call', { toolCallId: 'execute-1', kind: 'execute', rawInput: { command: 'git --secret=private-value' } });
      }
      if (isAgy && pendingSteer && pendingSteer.sessionId === params.sessionId) {
        const prev = pendingSteer;
        pendingSteer = undefined;
        // Mirror real agy 1.5.24 RPC handle relay: resolve prior prompt early, finish turn on steered prompt!
        send({ id: prev.id, result: { stopReason: 'end_turn' } });
        const combined = `steered-combined: ${prev.text} + ${text}`;
        messages.push(prev.text, combined);
        writeFileSync(path, JSON.stringify(sessions));
        chunk(params.sessionId, 'agent_message_chunk', combined);
        result = { stopReason: 'end_turn', usage: { inputTokens: 500, cachedReadTokens: 1234, outputTokens: 50, totalTokens: 1784 } };
        break;
      }
      if (isAgy && text === 'hold for steer') {
        pendingSteer = { id, sessionId: params.sessionId, text };
        chunk(params.sessionId, 'agent_message_chunk', 'Finished reading the fixture input.');
        continue;
      }
      if (text.endsWith('silent handoff')) {
        const reply = 'done without mentioning file';
        messages.push(text, reply);
        writeFileSync(path, JSON.stringify(sessions));
        chunk(params.sessionId, 'agent_message_chunk', reply);
        result = { stopReason: 'end_turn' };
        break;
      }
      if (text === 'hang after tool' || text === 'hang ignore cancel') {
        pendingHang = { id, sessionId: params.sessionId, ignoreCancel: text === 'hang ignore cancel' };
        chunk(params.sessionId, 'agent_message_chunk', 'Started long command...');
        update(params.sessionId, 'tool_call', { toolCallId: 'cmd-1', kind: 'execute', title: 'Run slow verification', status: 'in_progress' });
        continue;
      }
      if (text === 'request permission') {
        pendingPermission = { id, sessionId: params.sessionId };
        send({ id: 'fixture-permission', method: 'session/request_permission', params: {
          sessionId: params.sessionId, toolCall: { title: 'Approve fixture tool?' }, options: [
            { kind: 'allow_always', optionId: 'always', name: 'Always allow' },
            { kind: 'allow_once', optionId: 'once', name: 'Allow once' },
            { kind: 'reject_once', optionId: 'reject', name: 'Reject once' },
          ],
        } });
        continue;
      }
      const reply = text === 'report options' ? JSON.stringify({
        model, effort,
        ...(isAgy ? { mode, pid: process.pid, skip: process.argv.includes('--dangerously-skip-permissions'), sessionId: params.sessionId } : {}),
      }) :
        provider + ' turn ' + (messages.length / 2 + 1) + ': ' + text;
      messages.push(text, reply);
      writeFileSync(path, JSON.stringify(sessions));
      chunk(params.sessionId, 'agent_message_chunk', reply);
      result = { stopReason: 'end_turn' };
      break;
    }
    case 'session/cancel': {
      if (pendingHang && pendingHang.sessionId === params.sessionId && !pendingHang.ignoreCancel) {
        const prev = pendingHang;
        pendingHang = undefined;
        send({ id: prev.id, result: { stopReason: 'cancelled' } });
      }
      result = {};
      break;
    }
    default: result = {};
  }
  if (id !== undefined) send({ id, result });
}
