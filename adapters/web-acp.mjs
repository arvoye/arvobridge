import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { browse, conversation, listWebConversations, readWebConversation } from './browser.mjs';
import { acquireSessionLock, withUiMutex } from './web-lock.mjs';
import { webSessions } from './web-sessions.mjs';
import { LEGACY_WEB_LIMIT, TEXT_LIMIT, useDirectBrowser as direct } from '../src/limits.mjs';

const provider = process.argv[2];
if (!['chatgpt', 'gemini'].includes(provider)) throw new Error('Usage: web-acp.mjs chatgpt|gemini [state-directory]');
const stateDir = process.argv[3] || '.workbench';
const { read, save: persist, list } = webSessions(stateDir, provider);
const bridge = process.env.WEBASK_SCRIPT || join(homedir(), '.ai-browser-bridge', 'webask.mjs');
const port = process.env.WEBASK_PORT || '9222';
const lockPath = process.env.WEBASK_LOCK || join(homedir(), '.ai-browser-bridge', 'workbench-' + port + '.lock');
const lockDir = dirname(lockPath);

const displayName = { chatgpt: 'ChatGPT Web', gemini: 'Gemini Web' }[provider];
const configOptions = [{ id: 'model', name: 'Browser provider', category: 'model', type: 'select',
  currentValue: provider, options: [{ value: provider, name: displayName }] }];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const update = (sessionId, sessionUpdate, text) => send({
  method: 'session/update', params: { sessionId, update: { sessionUpdate, content: { type: 'text', text } } },
});

const activeControllers = new Map();
const pendingClientCalls = new Map();
let nextClientId = 1;

function requestClient(method, params, timeoutMs = 15 * 60 * 1000) {
  const id = 'web-req-' + (nextClientId++);
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      pendingClientCalls.delete(id);
      rejectPromise(Object.assign(new Error('等待客户端确认超时'), { code: 'WEB_CANCELLED' }));
    }, timeoutMs);
    pendingClientCalls.set(id, {
      resolve: value => { clearTimeout(timer); resolvePromise(value); },
      reject: error => { clearTimeout(timer); rejectPromise(error); },
    });
    send({ id, method, params });
  });
}

function lockLegacyBrowser() {
  let handle;
  try {
    handle = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('网页桥正忙。若上一次异常退出，请确认桥接已结束后再清理锁。');
  }
  try { writeFileSync(handle, String(process.pid)); }
  finally { closeSync(handle); }
  return () => { try { unlinkSync(lockPath); } catch {} };
}

function validReply(result) {
  return typeof result?.reply === 'string' && result.reply.trim() &&
    typeof result.conversationId === 'string' && result.conversationId.trim() &&
    !/sorry,\s*something went wrong|please try your request again|出了点问题|请重试您的请求/i.test(result.reply);
}

async function prompt(id, params) {
  if (params.prompt.some(block => block.type !== 'text')) throw new Error('网页 Agent 提示块需为文本，本地文件请使用 attachments 参数');
  const text = params.prompt.map(block => block.text).join('\n');
  const limit = direct ? TEXT_LIMIT : LEGACY_WEB_LIMIT;
  if (!text.trim() || text.length > limit) throw new Error('网页消息需在 1–' + limit + ' 字符内');
  const webMeta = params._meta?.web ?? {};
  const attachments = Array.isArray(webMeta.attachments) ? webMeta.attachments.filter(p => typeof p === 'string' && p.trim()) : [];
  if (!direct && attachments.length) {
    throw Object.assign(new Error('网页原生文件附件需要 Playwright CDP 模式。'), { code: 'WEB_MODE' });
  }

  const controller = new AbortController();
  activeControllers.set(id, controller);
  const unlock = direct
    ? acquireSessionLock(lockDir, `${port}:${provider}:${id}`)
    : lockLegacyBrowser();
  try {
    const session = read(id);
    if (direct) {
      const pending = session.pending;
      let result;
      const options = {
        model: webMeta.model ?? session.model,
        effort: webMeta.effort,
        mode: webMeta.mode,
        research_plan_approval: webMeta.research_plan_approval || 'auto',
      };
      const artifactDir = webMeta.artifactDir || undefined;
      const onResearchPlan = options.research_plan_approval === 'manual'
        ? async planText => {
          const reply = await requestClient('session/request_permission', {
            sessionId: id,
            toolCall: {
              toolCallId: 'web-research-plan-' + randomUUID().slice(0, 8),
              title: '确认启动 Gemini Deep Research 研究计划',
              kind: 'other',
              rawInput: { plan: planText },
            },
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: '确认并开始研究' },
              { optionId: 'reject_once', kind: 'reject_once', name: '取消本次研究' },
            ],
          });
          return reply?.outcome?.outcome === 'selected' && reply.outcome.optionId === 'allow_once';
        }
        : undefined;

      try {
        result = await browse({
          provider,
          session,
          text,
          pending,
          options,
          attachments,
          artifactDir,
          signal: controller.signal,
          withUiLock: fn => withUiMutex(lockDir, port, fn, { signal: controller.signal }),
          onResearchPlan,
          onProgress: web => {
            if (!session.conversationId && web.confirmed_at && web.conversation_url) {
              const observed = conversation(web.conversation_url, provider);
              if (observed) {
                session.conversationId = observed;
                session.url = web.conversation_url;
                persist(id, session);
              }
            }
            send({ method: 'session/update', params: { sessionId: id, update: { sessionUpdate: 'workbench_web_progress', web } } });
          },
          remember: attempt => {
            session.pending = attempt;
            persist(id, session);
          },
        });
      } catch (error) {
        if (error.code === 'WEB_CANCELLED') {
          delete session.pending;
          persist(id, session);
          return { stopReason: 'cancelled', _meta: { web: { state: 'cancelled', summary: error.message } } };
        }
        if (error.code === 'WEB_PROVIDER_REJECTED' && session.pending) {
          const observed = conversation(error.providerUrl, provider);
          if (!session.conversationId && observed) {
            session.conversationId = observed;
            session.url = error.providerUrl;
          }
          delete session.pending;
          persist(id, session);
        }
        if (!error.code?.startsWith?.('WEB_')) {
          const network = String(error.message).match(/net::ERR_[A-Z_]+/)?.[0];
          const message = session.pending ? '发送状态待核对，请保留网页标签。' :
            '网页桥尚未提交本轮。' + (network ? ' 浏览器错误 ' + network + '。' : ' 请检查 Chrome、Playwright 和页面状态。');
          throw Object.assign(new Error(message), { code: session.pending ? 'WEB_SEND_UNKNOWN' : 'WEB_NOT_READY' });
        }
        throw error;
      }
      if (session.conversationId && !result.conversationId.startsWith('temp-') && session.conversationId !== result.conversationId) {
        throw new Error('网页返回了不同的会话 ID，已停止回写。');
      }
      const actualText = pending?.text ?? text;
      if (!result.conversationId.startsWith('temp-')) {
        session.conversationId = result.conversationId;
        session.url = result.url;
      }
      session.title ||= actualText.trim().slice(0, 52);
      session.updatedAt = new Date().toISOString();
      session.messages.push({ role: 'user', text: actualText }, { role: 'assistant', text: result.reply });
      if (result.artifacts) session.lastArtifacts = result.artifacts;
      delete session.pending;
      persist(id, session);
      if (actualText !== text) throw Object.assign(new Error('已从网页恢复上一轮回复，本轮未发送。'),
        { code: 'WEB_RECOVERED' });
      update(id, 'agent_message_chunk', result.reply);
      return {
        stopReason: 'end_turn',
        _meta: {
          workbenchReconciled: Boolean(pending),
          web: result.web,
          ...(result.artifacts ? { artifacts: result.artifacts } : {}),
        },
      };
    }
    if (Object.values(params._meta?.web ?? {}).some(Boolean)) {
      throw Object.assign(new Error('网页模型、强度和工具参数需要 Playwright CDP 模式。'), { code: 'WEB_MODE' });
    }
    if (session.pending) throw new Error('此会话有一轮待核对，请先用 CDP 模式读取网页历史。');
    const args = session.conversationId ? ['continue', session.conversationId] : ['ask'];
    // Prefix the argument to preserve text starting with flags.
    args.push('用户消息：\n' + text, '--provider', provider, '--json', '--timeout', '80');
    if (process.env.WORKBENCH_KEEP_BROWSER === '1') args.push('--keep');
    let parsed;
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [bridge, ...args],
        { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 205000, windowsHide: true });
      parsed = JSON.parse(stdout);
    } catch {
      throw new Error('网页桥未确认本轮结果。请先在网页核对发送记录，再决定是否重发。');
    }
    const result = parsed[provider] ?? parsed;
    if (!validReply(result)) throw new Error(displayName + ' 未返回有效回复或会话 ID，请检查网页登录和页面状态。');
    if (session.conversationId && session.conversationId !== result.conversationId) {
      throw new Error('网页桥返回了不同的会话 ID，已停止回写。');
    }
    session.conversationId = result.conversationId;
    session.title ||= text.trim().slice(0, 52);
    session.updatedAt = new Date().toISOString();
    session.messages.push({ role: 'user', text }, { role: 'assistant', text: result.reply });
    persist(id, session);
    update(id, 'agent_message_chunk', result.reply);
    return { stopReason: 'end_turn' };
  } finally {
    if (activeControllers.get(id) === controller) activeControllers.delete(id);
    unlock();
  }
}

async function dispatch(method, params) {
  if (method === 'initialize') return { protocolVersion: 1, authMethods: [],
    agentInfo: { name: 'webask-' + provider, version: '0.2.0' },
    agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } } };
  if (method === 'session/new') {
    const sessionId = randomUUID();
    persist(sessionId, { cwd: resolve(params.cwd), messages: [] });
    return { sessionId, configOptions };
  }
  if (method === 'session/list') {
    const sessions = list().flatMap(sessionId => {
      const session = read(sessionId);
      return !params.cwd || session.cwd === resolve(params.cwd)
        ? [{ sessionId, cwd: session.cwd, title: session.title || '新会话', updatedAt: session.updatedAt }] : [];
    });
    return { sessions };
  }
  if (method === 'session/cancel') {
    const ctrl = activeControllers.get(params.sessionId);
    if (ctrl) ctrl.abort();
    return { cancelled: Boolean(ctrl) };
  }
  if (method === 'workbench/browser/models' && direct) {
    const session = params.sessionId ? read(params.sessionId) : {};
    const result = await browse({
      provider,
      session,
      withUiLock: fn => withUiMutex(lockDir, port, fn),
    });
    session.modelChoices = result.options.map(({ id, name }) => ({ value: id, name }));
    session.observedModel = result.current;
    if (params.sessionId) persist(params.sessionId, session);
    return result;
  }
  if (method === 'workbench/browser/conversations' && direct) {
    return await listWebConversations({
      provider,
      limit: params.limit,
      withUiLock: fn => withUiMutex(lockDir, port, fn),
    });
  }
  if (method === 'workbench/browser/read' && direct) {
    return await readWebConversation({
      provider,
      url: params.url,
      conversationId: params.conversationId,
      artifactDir: params.artifactDir,
      withUiLock: fn => withUiMutex(lockDir, port, fn),
    });
  }
  if (method === 'session/set_config_option' && params.configId === 'model') {
    if (!direct && params.value === provider) return { configOptions };
    const session = read(params.sessionId);
    if (direct && typeof params.value === 'string' && params.value.length > 0 && params.value.length <= 100 &&
      (!session.modelChoices?.length || session.modelChoices.some(model => model.value === params.value))) {
      session.model = params.value;
      persist(params.sessionId, session);
      return { configOptions: [{ ...configOptions[0], currentValue: session.model,
        options: session.modelChoices || [{ value: session.model, name: session.model }] }] };
    }
    throw new Error('请先读取网页提供的模型清单。');
  }
  if (['session/load', 'session/resume', 'session/close'].includes(method)) {
    const session = read(params.sessionId);
    if (params.cwd && resolve(params.cwd) !== session.cwd) throw new Error('Session workspace mismatch');
    if (method === 'session/load') for (const message of session.messages) {
      update(params.sessionId, message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', message.text);
    }
    return { configOptions };
  }
  if (method === 'session/prompt') return prompt(params.sessionId, params);
  throw Object.assign(new Error('Unsupported ACP method'), { rpcCode: -32601 });
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', async line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  // Handle response from Workbench client (e.g. session/request_permission reply)
  if (!message?.method && 'id' in message && pendingClientCalls.has(message.id)) {
    const waiter = pendingClientCalls.get(message.id);
    pendingClientCalls.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message || 'Client request failed'));
    else waiter.resolve(message.result);
    return;
  }
  if (!message?.method) return;
  try {
    const result = await dispatch(message.method, message.params ?? {});
    if ('id' in message) send({ id: message.id, result });
  } catch (error) {
    if ('id' in message) send({ id: message.id, error: { code: error.rpcCode ?? -32603,
      message: error.message, data: error.code?.startsWith?.('WEB_') ? { kind: error.code } : undefined } });
  }
});
