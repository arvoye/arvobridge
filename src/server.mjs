import { createServer } from 'node:http';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderApprovalTicketHtml, renderExpiredTicketHtml, renderNotificationDetailHtml, renderQuestionTicketHtml } from './approval-tickets.mjs';
import { CodexRuntimeError } from './codex-runtime.mjs';
import { CouncilManager } from './council.mjs';
import { Workbench, RequestError } from './workbench.mjs';
import { stateDirectory } from './paths.mjs';
import { creationRoots, ProjectAreaError } from './project-area.mjs';
import { stateLock } from './state-lock.mjs';
import { taskStatus, terminalStatuses } from './tasks.mjs';

async function jsonBody(request) {
  if (!/^application\/json(?:;|$)/i.test(request.headers['content-type'] || '')) throw new RequestError('需要 JSON 请求', 415);
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > 768 * 1024) {
      request.resume();
      throw new RequestError('请求太长', 413);
    }
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks)); } catch { throw new RequestError('JSON 无法读取'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new RequestError('需要 JSON 对象');
  return data;
}

function json(response, status, data, headers = {}) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  response.end(JSON.stringify(data));
}

function fixedTimeEqual(a, b) {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function loadConfiguration(path) {
  if (!path) return [];
  const settings = JSON.parse(readFileSync(path, 'utf8'));
  const agents = settings.agents ?? [];
  const reserved = new Set(['dsh', 'agy', 'codex', 'chatgpt', 'gemini']);
  if (!Array.isArray(agents) || agents.length > 32) throw new Error('Invalid custom agent list');
  for (const agent of agents) {
    if (!agent || !/^[a-z][a-z0-9-]{0,39}$/.test(agent.id) || reserved.has(agent.id) ||
      typeof agent.name !== 'string' || !agent.name.trim() || agent.name.length > 70 ||
      typeof agent.command !== 'string' || !agent.command || !Array.isArray(agent.args) ||
      agent.args.some(arg => typeof arg !== 'string')) throw new Error('Invalid or duplicate custom ACP agent');
    reserved.add(agent.id);
  }
  return agents.map(({ id, name, command, args }) => ({ id, name, command, args, protocol: 'acp' }));
}

function liveConfiguration(path) {
  let value = loadConfiguration(path);
  if (!path) return () => value;
  let stamp = statSync(path).mtimeMs;
  return () => {
    let next;
    try { next = statSync(path).mtimeMs; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      stamp = null;
      value = [];
      return value;
    }
    if (next !== stamp) {
      stamp = next;
      try { value = loadConfiguration(path); }
      catch (error) { console.error('Invalid ACP configuration update:', error.message); }
    }
    return value;
  };
}

const statuses = new Set(['queued', 'running', 'input_required', ...terminalStatuses]);
const operatorApi = '/api/operator/approvals';
const operatorAssets = new Map([
  ['/approvals', ['index.html', 'text/html']],
  ['/approvals/app.js', ['app.js', 'text/javascript']],
  ['/approvals/style.css', ['style.css', 'text/css']],
].map(([path, [file, type]]) => [path, { body: readFileSync(new URL('./approval-ui/' + file, import.meta.url)), type }]));
const hashKey = key => createHash('sha256').update(key).digest('hex');
const errorCodes = {
  400: 'INVALID_REQUEST', 401: 'UNAUTHORIZED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'METHOD_NOT_ALLOWED',
  409: 'CONFLICT', 413: 'REQUEST_TOO_LARGE', 415: 'UNSUPPORTED_MEDIA_TYPE', 500: 'INTERNAL_ERROR', 503: 'SERVICE_UNAVAILABLE',
};

function apiToken(stateDir, explicit, path = process.env.WORKBENCH_TOKEN_FILE || join(stateDir, 'api-token')) {
  const token = explicit ?? process.env.WORKBENCH_TOKEN;
  if (token !== undefined) {
    if (!/^[A-Za-z0-9._~-]{24,256}$/.test(token)) throw new Error('Invalid WORKBENCH_TOKEN (24–256 URL-safe characters required)');
    return token;
  }
  let value;
  try { value = readFileSync(path, 'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    value = randomBytes(32).toString('hex');
    writeFileSync(path, value + '\n', { mode: 0o600, flag: 'wx' });
  }
  if (!/^[A-Za-z0-9._~-]{24,256}$/.test(value)) throw new Error('Invalid token file: ' + path);
  return value;
}

function string(data, key, { allowEmpty = false } = {}) {
  const value = data[key];
  if (value === undefined) return undefined;
  if (allowEmpty && value === '') return value;
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new RequestError(key + ' 无效');
  return value;
}

function requestId(input, request) {
  const supplied = string(input, 'client_request_id');
  const header = request.headers['idempotency-key'];
  const key = supplied ?? header;
  if (key !== undefined && (!/^[A-Za-z0-9._:-]{1,128}$/.test(key) || (supplied && header !== undefined && supplied !== header))) {
    throw new RequestError('幂等键无效或与 client_request_id 不一致', 400, 'INVALID_IDEMPOTENCY_KEY');
  }
  return key;
}

function integer(query, key, fallback, minimum, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = query.get(key);
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RequestError(key + ' 超出范围');
  }
  return value;
}

function flagRequested(query, key) {
  const value = query.get(key);
  if (value !== null && value !== '1' && value !== '0') throw new RequestError(key + ' 仅支持 0 或 1');
  return value === '1';
}

function projectView({ id, ...fields }) { return { project_id: id, ...fields }; }

function requireMethod(request, response, ...allowed) {
  if (!allowed.includes(request.method)) {
    response.setHeader('Allow', allowed.join(', '));
    throw new RequestError('请求方法不受支持', 405);
  }
}

function streamGlobalEvents(response, workbench, afterId, limit, streams) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  response.flushHeaders();
  const close = () => response.end();
  let cursor = afterId;
  const writeEvent = entry => {
    if (response.writableEnded || response.destroyed || entry.event_id <= cursor) return true;
    cursor = entry.event_id;
    return response.write('id: ' + entry.event_id + '\nevent: ' + entry.type + '\ndata: ' + JSON.stringify(entry) + '\n\n');
  };
  const replay = workbench.eventsSince(cursor, limit);
  for (const entry of replay.events) writeEvent(entry);
  const onEvent = entry => { void writeEvent(entry); };
  const heartbeat = setInterval(() => {
    if (!response.writableNeedDrain && !response.writableEnded) response.write(': heartbeat\n\n');
  }, 15000).unref();
  streams.add(close);
  workbench.globalEvents.on('event', onEvent);
  response.once('close', () => {
    clearInterval(heartbeat);
    streams.delete(close);
    workbench.globalEvents.off('event', onEvent);
  });
}

function streamEvents(response, workbench, job, after, limit, streams) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  response.flushHeaders();
  const close = () => response.end();
  const flush = () => {
    if (response.writableEnded || response.destroyed || response.writableNeedDrain) return;
    while (after < job.events.length) {
      for (const event of job.events.slice(after, after + limit)) {
        after = event.seq;
        if (!response.write('id: ' + event.seq + '\nevent: task\ndata: ' + JSON.stringify(event) + '\n\n')) return;
      }
    }
    if (terminalStatuses.has(taskStatus(job))) close();
  };
  const heartbeat = setInterval(() => {
    if (!response.writableNeedDrain && !response.writableEnded) response.write(': heartbeat\n\n');
  }, 15000).unref();
  streams.add(close);
  workbench.events.on(job.id, flush);
  response.on('drain', flush);
  response.once('close', () => {
    clearInterval(heartbeat);
    streams.delete(close);
    workbench.events.off(job.id, flush);
  });
  flush();
}

export function createWorkbenchServer(options = {}) {
  const archivedFeatures = options.archivedFeatures ?? (process.env.WORKBENCH_ARCHIVED_FEATURES === '1');
  const stateDir = stateDirectory(options.stateDir);
  const cwd = resolve(options.cwd || process.env.WORKBENCH_CWD || process.cwd());
  const bind = options.bind || process.env.WORKBENCH_BIND || '127.0.0.1';
  if (!['127.0.0.1', '::1'].includes(bind)) throw new Error('WORKBENCH_BIND must be 127.0.0.1 or ::1');
  const port = Number(options.port ?? process.env.WORKBENCH_PORT ?? 38781);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid WORKBENCH_PORT');
  const custom = options.agents ? () => options.agents : liveConfiguration(process.env.WORKBENCH_CONFIG);
  const newProjectRoots = creationRoots(options.newProjectRoots ?? process.env.WORKBENCH_NEW_PROJECT_ROOTS, stateDir);
  const operatorDigest = options.operatorDigest ?? process.env.WORKBENCH_APPROVAL_KEY_SHA256;
  if (newProjectRoots.length && !operatorDigest) throw new Error('项目区需要独立的人工审批密钥摘要');
  const unlock = stateLock(stateDir);
  let workbench;
  let token;
  let closing;
  try {
    token = apiToken(stateDir, options.token, options.tokenFile);
    if (operatorDigest !== undefined && (!/^[a-f0-9]{64}$/.test(operatorDigest) || fixedTimeEqual(hashKey(token), operatorDigest))) {
      throw new Error('WORKBENCH_APPROVAL_KEY_SHA256 must be a SHA-256 digest of a separate operator key');
    }
    workbench = new Workbench(stateDir, cwd, custom, { manualApproval: operatorDigest ? true : options.manualApproval,
      strictOperator: Boolean(operatorDigest), archivedFeatures,
      publicBaseUrl: options.publicBaseUrl,
      pushEnv: options.pushEnv,
      pushFetch: options.pushFetch,
      pushRetryDelaysMs: options.pushRetryDelaysMs,
      deferStartupNotifications: options.deferStartupNotifications,
      projectRoots: options.projectRoots, approvalTimeoutMs: options.approvalTimeoutMs, newProjectRoots });
  } catch (error) { unlock(); throw error; }
  const councils = new CouncilManager(workbench, stateDir);
  const streams = new Set();
  const host = bind.includes(':') ? '[' + bind + ']' : bind;
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '[::1]']);

  const server = createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      let url;
      try {
        if (!request.url.startsWith('/') || request.url.startsWith('//')) throw new Error();
        url = new URL(request.url, 'http://' + request.headers.host);
      } catch { throw new RequestError('请求地址无效'); }
      if (!allowedHosts.has(url.hostname) || url.username || url.password) {
        throw new RequestError('仅允许本机客户端调用', 403);
      }
      const { pathname: path, searchParams: query } = url;
      const fileTicketMatch = /^\/f\/([a-f0-9]{64})(?:\/([^/]{1,200}))?$/.exec(path);
      if (fileTicketMatch) {
        if (operatorDigest) throw new RequestError('接口不存在', 404);
        if (request.method === 'POST') {
          const origin = request.headers.origin;
          const fetchSite = request.headers['sec-fetch-site'];
          if ((origin && origin !== url.origin) || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
            throw new RequestError('文件上传仅接受同源提交', 403);
          }
        }
        try { await workbench.fileTickets.handleHttp(request, response, url); }
        catch (error) {
          if (error.status >= 400 && error.status < 500) throw new RequestError(error.message, error.status, error.code);
          throw error;
        }
        return;
      }
      const detailMatch = /^\/n\/([1-9][0-9]{0,15})\/([a-f0-9]{64})$/.exec(path);
      if (detailMatch && !operatorDigest) {
        requireMethod(request, response, 'GET');
        const detail = workbench.notificationDetail(Number(detailMatch[1]), detailMatch[2]);
        response.writeHead(detail ? 200 : 410, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        });
        response.end(detail ? renderNotificationDetailHtml(detail) : renderNotificationDetailHtml(null));
        return;
      }
      const ticketMatch = /^\/a\/([a-f0-9]{64})$/.exec(path);
      if (ticketMatch) {
        if (operatorDigest) throw new RequestError('接口不存在', 404);
        const tokenId = ticketMatch[1];
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') {
          const record = workbench.getApprovalTicket(tokenId);
          const htmlHeaders = {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
            'Referrer-Policy': 'no-referrer',
            'X-Frame-Options': 'DENY',
          };
          if (!record) {
            response.writeHead(410, htmlHeaders);
            response.end(renderExpiredTicketHtml());
            return;
          }
          response.writeHead(200, htmlHeaders);
          response.end(record.kind === 'question' ? renderQuestionTicketHtml(record) : renderApprovalTicketHtml(record));
          return;
        }
        const origin = request.headers.origin;
        const fetchSite = request.headers['sec-fetch-site'];
        if ((origin && origin !== url.origin) || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
          throw new RequestError('审批确认页仅接受同源提交', 403);
        }
        const input = await jsonBody(request);
        json(response, 200, await workbench.resolveApprovalTicket(tokenId, input));
        return;
      }
      const provided = /^Bearer (\S+)$/i.exec(request.headers.authorization || '')?.[1];
      const asset = operatorAssets.get(path);
      const projectAction = /^\/api\/operator\/projects\/(open|create)$/.exec(path)?.[1];
      const agyModeSession = /^\/api\/operator\/sessions\/([a-z0-9-]+)\/agy-mode$/.exec(path)?.[1];
      if (asset || projectAction || agyModeSession || path === operatorApi || path.startsWith(operatorApi + '/')) {
        if (!operatorDigest || (projectAction && !newProjectRoots.length)) throw new RequestError('接口不存在', 404);
        const origin = request.headers.origin;
        const fetchSite = request.headers['sec-fetch-site'];
        if ((origin && origin !== url.origin) || (fetchSite && !['same-origin', 'none'].includes(fetchSite))) {
          throw new RequestError('审批页面仅接受同源访问', 403);
        }
        if (asset) {
          requireMethod(request, response, 'GET');
          response.writeHead(200, { 'Content-Type': asset.type + '; charset=utf-8', 'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
            'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY' });
          response.end(asset.body);
          return;
        }
        if (!provided || !/^[a-f0-9]{64}$/.test(provided) || fixedTimeEqual(provided, token) || !fixedTimeEqual(hashKey(provided), operatorDigest)) {
          response.setHeader('WWW-Authenticate', 'Bearer');
          throw new RequestError('需要独立的人工审批密钥', 401);
        }
        if (closing) throw new RequestError('工作台正在退出', 503);
        if (agyModeSession) {
          requireMethod(request, response, 'POST');
          if (origin !== url.origin) throw new RequestError('权限模式需要同源请求', 403);
          const input = await jsonBody(request);
          const mode = string(input, 'mode');
          if (!mode) throw new RequestError('需要 AGY 公布的 mode 值');
          if (closing || request.aborted || response.destroyed) throw new RequestError('工作台正在退出', 503);
          const { options } = await workbench.configure(agyModeSession, 'mode', mode, { operatorAgyMode: true });
          json(response, 200, { mode: options.find(option => option.id === 'mode') });
          return;
        }
        if (projectAction) {
          requireMethod(request, response, 'POST');
          if (origin !== url.origin) throw new RequestError('项目登记需要同源请求', 403);
          const input = await jsonBody(request);
          if (closing || request.aborted || response.destroyed) throw new RequestError('工作台正在退出', 503);
          const result = projectAction === 'open' ? workbench.openExistingProject(input) : await workbench.createProject(input);
          json(response, result.reused ? 200 : 201, projectView(result.project));
          return;
        }
        if (path === operatorApi) {
          requireMethod(request, response, 'GET');
          json(response, 200, { approvals: workbench.pendingApprovals() });
          return;
        }
        const approvalTask = /^\/api\/operator\/approvals\/([a-z0-9-]+)$/.exec(path);
        if (!approvalTask) throw new RequestError('接口不存在', 404);
        requireMethod(request, response, 'POST');
        if (origin !== url.origin) throw new RequestError('审批答复需要同源请求', 403);
        const input = await jsonBody(request);
        const sessionId = string(input, 'session_id');
        const inputId = string(input, 'input_id');
        if (!sessionId || !inputId || !['approve', 'deny'].includes(input.decision)) throw new RequestError('审批参数无效');
        if (closing || request.aborted || response.destroyed) throw new RequestError('审批服务不可用', 503);
        workbench.approve(approvalTask[1], sessionId, inputId, input.decision);
        json(response, 200, { decision: input.decision });
        return;
      }
      if (request.headers.origin) throw new RequestError('仅允许本机客户端调用', 403);
      if (!path.startsWith('/api/')) throw new RequestError('接口不存在', 404);
      if (!fixedTimeEqual(provided, token)) {
        response.setHeader('WWW-Authenticate', 'Bearer');
        throw new RequestError('需要有效的 Bearer Token', 401);
      }

      if (closing) throw new RequestError('工作台正在退出', 503);
      let value;
      let status = 200;
      if (path === '/api/overview') {
        requireMethod(request, response, 'GET');
        const ov = await workbench.overview({
          projectId: query.get('project_id') || 'local',
          probe: flagRequested(query, 'probe'),
          refreshQuota: query.get('quota') !== '0',
          includeInbox: flagRequested(query, 'include_inbox'),
        });
        value = { ...ov, projects: ov.projects.map(projectView) };
      } else if (path === '/api/health' || path === '/api/agents') {
        const health = path.endsWith('/health');
        requireMethod(request, response, ...(health ? ['GET'] : ['GET', 'POST']));
        if (request.method === 'POST') {
          const input = await jsonBody(request);
          workbench.toggleAgent(string(input, 'agent'), input.enabled);
          value = { ok: true };
        } else {
          const agentId = query.get('agent') || undefined;
          if (agentId) workbench.agent(agentId, false);
          const probe = flagRequested(query, 'probe');
          const refreshQuota = !health && flagRequested(query, 'quota');
          const agents = await workbench.describeAgents({ health, probe, agentId,
            refreshQuota,
            staleOk: !probe && !refreshQuota,
            projectId: query.get('project_id') || undefined });
          value = health ? { status: 'ok', agents, runtime_metrics: workbench.runtimeMetrics() } : { agents };
        }
      } else if (path === '/api/projects') {
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') value = { projects: workbench.projects().map(projectView) };
        else {
          const input = await jsonBody(request);
          const id = string(input, 'project_id');
          value = projectView(workbench.editProject({ ...input, id }));
          status = id ? 200 : 201;
        }
      } else if (/^\/api\/projects\/([a-z0-9-]+)\/defaults$/.test(path)) {
        requireMethod(request, response, 'POST');
        const projId = /^\/api\/projects\/([a-z0-9-]+)\/defaults$/.exec(path)[1];
        value = workbench.setProjectDefaults(projId, await jsonBody(request));
      } else if (/^\/api\/projects\/([a-z0-9-]+)\/worktree\/cleanup$/.test(path)) {
        requireMethod(request, response, 'POST');
        const projId = /^\/api\/projects\/([a-z0-9-]+)\/worktree\/cleanup$/.exec(path)[1];
        const body = request.headers['content-type'] ? await jsonBody(request) : {};
        value = await workbench.cleanupWorktree(projId, { force: Boolean(body.force) });
      } else if (/^\/api\/projects\/([a-z0-9-]+)\/todos(?:\/([A-Za-z0-9_-]{3,40}))?$/.test(path)) {
        const [, projId, todoId] = /^\/api\/projects\/([a-z0-9-]+)\/todos(?:\/([A-Za-z0-9_-]{3,40}))?$/.exec(path);
        if (todoId) {
          requireMethod(request, response, 'DELETE');
          value = workbench.deleteTodo(projId, todoId);
        } else {
          requireMethod(request, response, 'GET', 'POST');
          if (request.method === 'GET') value = workbench.listTodos(projId, { status: query.get('status') || undefined });
          else {
            value = workbench.upsertTodo(projId, await jsonBody(request));
            status = 200;
          }
        }
      } else if (path === '/api/notifications') {
        requireMethod(request, response, 'GET');
        const rawAfter = query.get('after_event_id');
        const afterEventId = rawAfter === null ? undefined : (/^\d+$/.test(rawAfter) ? Number(rawAfter) : -1);
        if (afterEventId !== undefined && (!Number.isSafeInteger(afterEventId) || afterEventId < 0)) {
          throw new RequestError('after_event_id 无效');
        }
        const rawTypes = query.get('types');
        const types = rawTypes ? rawTypes.split(',').map(s => s.trim()).filter(Boolean) : null;
        value = workbench.listNotifications({
          consumer: query.get('consumer') || 'default',
          afterEventId,
          limit: integer(query, 'limit', 20, 1, 100),
          coalesce: query.get('coalesce') !== '0',
          includeAcked: flagRequested(query, 'include_acked'),
          types,
        });
      } else if (path === '/api/notifications/status') {
        requireMethod(request, response, 'GET');
        value = workbench.notificationStatus();
      } else if (path === '/api/notifications/service') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        const { enabled, url } = workbench.recordServiceNotification(input.type, input.message);
        value = { enabled, url };
      } else if (path === '/api/notifications/test') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.sendTestNotification({ message: string(input, 'message') });
      } else if (path === '/api/notifications/ack') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = workbench.ackNotifications({
          consumer: string(input, 'consumer') ?? 'default',
          upToEventId: input.up_to_event_id,
          eventIds: input.event_ids,
        });
      } else if (path === '/api/event-subscriptions') {
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') {
          value = { catalog: workbench.listEventCatalog(), subscriptions: workbench.listEventSubscriptions() };
        } else {
          value = await workbench.subscribeEvents(await jsonBody(request));
          status = 201;
        }
      } else if (/^\/api\/event-subscriptions\/([A-Za-z0-9_-]{4,64})$/.test(path)) {
        requireMethod(request, response, 'DELETE');
        const subId = /^\/api\/event-subscriptions\/([A-Za-z0-9_-]{4,64})$/.exec(path)[1];
        value = workbench.unsubscribeEvents(subId);
      } else if (/^\/api\/notifications\/(\d+)$/.test(path)) {
        requireMethod(request, response, 'GET');
        const eid = Number(/^\/api\/notifications\/(\d+)$/.exec(path)[1]);
        value = workbench.getNotificationDetail(eid);
      } else if (/^\/api\/approval-tickets\/([a-f0-9]{64})$/.test(path)) {
        if (operatorDigest) throw new RequestError('接口不存在', 404);
        const tokenId = /^\/api\/approval-tickets\/([a-f0-9]{64})$/.exec(path)[1];
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') {
          const record = workbench.getApprovalTicket(tokenId);
          if (!record) throw new RequestError('该审批链接已失效或已使用', 410, 'INPUT_EXPIRED');
          value = { ticket: record.token, kind: record.kind, approval: record.view };
        } else {
          const input = await jsonBody(request);
          value = await workbench.resolveApprovalTicket(tokenId, input);
        }
      } else if (path === '/api/sessions') {
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') {
          value = { sessions: workbench.sessions(query.get('project_id'), query.get('agent'),
            { includeNative: flagRequested(query, 'include_native') }) };
        } else {
          const input = await jsonBody(request);
          value = workbench.sessionSummary(workbench.createSession(string(input, 'project_id') ?? 'local', string(input, 'agent')));
          status = 201;
        }
      } else if (path === '/api/sessions/import') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.importSessions(
          string(input, 'project_id') ?? 'local',
          string(input, 'agent'),
          string(input, 'conversation_url'),
          { hydrate: input.hydrate !== false },
        );
      } else if (path === '/api/files/list') {
        requireMethod(request, response, 'GET');
        value = workbench.listProjectFiles({
          projectId: query.get('project_id') || undefined,
          cwd: query.get('cwd') || undefined,
          path: query.get('path') || '.',
          query: query.get('query') || '',
          depth: integer(query, 'depth', 2, 1, 6),
          limit: integer(query, 'limit', 50, 1, 200),
        });
      } else if (path === '/api/files/read') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.readProjectFile({
          projectId: string(input, 'project_id'),
          cwd: string(input, 'cwd'),
          path: string(input, 'path'),
          startLine: input.start_line === undefined ? 1 : Number(input.start_line),
          maxLines: input.max_lines === undefined ? 220 : Number(input.max_lines),
          maxChars: input.max_chars === undefined ? 16000 : Number(input.max_chars),
          startPage: input.start_page === undefined ? 1 : Number(input.start_page),
          maxPages: input.max_pages === undefined ? 10 : Number(input.max_pages),
          maxImageDim: input.max_image_dim === undefined ? 1600 : Number(input.max_image_dim),
          includeDownloadLink: Boolean(input.include_download_link),
        });
      } else if (path === '/api/files/share') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.shareProjectFile({
          projectId: string(input, 'project_id'),
          cwd: string(input, 'cwd'),
          path: string(input, 'path'),
          ttlSeconds: input.ttl_seconds === undefined ? undefined : Number(input.ttl_seconds),
          maxDownloads: input.max_downloads === undefined ? undefined : Number(input.max_downloads),
          pushToPhone: Boolean(input.push_to_phone),
        });
      } else if (path === '/api/files/receive') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.receiveProjectFile({
          projectId: string(input, 'project_id'),
          cwd: string(input, 'cwd'),
          downloadUrl: string(input, 'download_url'),
          filename: string(input, 'filename'),
          targetDir: string(input, 'target_dir') || '.workbench-inbox',
          overwrite: Boolean(input.overwrite),
        });
      } else if (path === '/api/files/upload-ticket') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.createProjectUploadTicket({
          projectId: string(input, 'project_id'),
          cwd: string(input, 'cwd'),
          targetDir: string(input, 'target_dir') || '.workbench-inbox',
          ttlSeconds: input.ttl_seconds === undefined ? undefined : Number(input.ttl_seconds),
          maxFiles: input.max_files === undefined ? undefined : Number(input.max_files),
          pushToPhone: Boolean(input.push_to_phone),
        });
      } else if (path === '/api/files/preview-asset') {
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.previewProjectAsset({
          projectId: string(input, 'project_id'),
          cwd: string(input, 'cwd'),
          path: string(input, 'path'),
          quality: string(input, 'quality') || 'view',
          startLine: input.start_line === undefined ? 1 : Number(input.start_line),
          maxLines: input.max_lines === undefined ? 240 : Number(input.max_lines),
          maxChars: input.max_chars === undefined ? 24000 : Number(input.max_chars),
          startPage: input.start_page === undefined ? 1 : Number(input.start_page),
          maxPages: input.max_pages === undefined ? 10 : Number(input.max_pages),
        });
      } else if (/^\/api\/files\/tickets\/([a-f0-9]{8,64})$/.test(path)) {
        requireMethod(request, response, 'GET');
        const tid = /^\/api\/files\/tickets\/([a-f0-9]{8,64})$/.exec(path)[1];
        value = workbench.getFileTicketStatus(tid);
      } else if (path === '/api/web/conversations') {
        if (!archivedFeatures) throw new RequestError('网页 Agent 已归档', 403, 'ARCHIVED_FEATURE');
        requireMethod(request, response, 'GET');
        value = await workbench.listWebConversations({
          provider: query.get('provider') || 'all',
          limit: integer(query, 'limit', 25, 1, 100),
        });
      } else if (path === '/api/web/conversations/read') {
        if (!archivedFeatures) throw new RequestError('网页 Agent 已归档', 403, 'ARCHIVED_FEATURE');
        requireMethod(request, response, 'POST');
        const input = await jsonBody(request);
        value = await workbench.readWebConversation({
          provider: string(input, 'provider'),
          url: string(input, 'url') ?? string(input, 'conversation_url'),
          conversationId: string(input, 'conversation_id'),
          projectId: string(input, 'project_id'),
          saveToWorkspace: Boolean(input.save_to_workspace),
          downloadArtifacts: Boolean(input.download_artifacts),
        });
      } else if (path === '/api/web/council') {
        if (request.method === 'POST' && !archivedFeatures) throw new RequestError('自动会诊已归档', 403, 'ARCHIVED_FEATURE');
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') {
          value = { councils: councils.list(integer(query, 'limit', 20, 1, 50)) };
        } else {
          const input = await jsonBody(request);
          try {
            value = await councils.create({
              text: input.text,
              members: input.members,
              synthesizeBy: input.synthesize_by,
              projectId: string(input, 'project_id'),
              cwd: string(input, 'cwd'),
              fromSessionId: string(input, 'source_session_id'),
              fromJobId: string(input, 'source_task_id'),
              attachments: input.attachments,
              waitMs: input.wait_ms === undefined ? 0 : Number(input.wait_ms),
              outputLimit: input.output_limit === undefined ? 12000 : Number(input.output_limit),
              ...(input.notify !== undefined ? { notify: input.notify } : {}),
            });
          } catch (error) {
            if (error instanceof RequestError) throw error;
            throw new RequestError(error.message, 400);
          }
          response.setHeader('Location', '/api/web/council/' + value.council_id);
          status = ['completed', 'partial', 'failed'].includes(value.status) ? 200 : 202;
        }
      } else if (/^\/api\/web\/council\/([a-z0-9-]+)$/.test(path)) {
        requireMethod(request, response, 'GET');
        const cid = /^\/api\/web\/council\/([a-z0-9-]+)$/.exec(path)[1];
        const found = councils.describe(cid, { outputLimit: integer(query, 'output_limit', 12000, 0, 100000) });
        if (!found) throw new RequestError('会诊任务不存在', 404);
        value = found;
      } else if (path === '/api/defaults') {
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'GET') value = { defaults: workbench.defaults() };
        else value = workbench.setDefaults(await jsonBody(request));
      } else if (path === '/api/inbox') {
        requireMethod(request, response, 'GET');
        value = workbench.inbox({ limit: integer(query, 'limit', 10, 1, 50) });
      } else if (path === '/api/events') {
        requireMethod(request, response, 'GET');
        const sse = (request.headers.accept || '').split(',').some(item => /^text\/event-stream\s*(?:;|$)/i.test(item.trim()));
        const rawAfter = query.get('after_event_id') ?? (sse ? request.headers['last-event-id'] : null);
        const afterId = rawAfter === null || rawAfter === undefined ? 0 : (/^\d+$/.test(String(rawAfter)) ? Number(rawAfter) : -1);
        if (!Number.isSafeInteger(afterId) || afterId < 0) throw new RequestError('after_event_id 无效');
        const limit = integer(query, 'limit', 50, 1, 200);
        if (sse) { streamGlobalEvents(response, workbench, afterId, limit, streams); return; }
        value = workbench.eventsSince(afterId, limit);
      } else if (path === '/api/tasks') {
        requireMethod(request, response, 'GET', 'POST');
        if (request.method === 'POST') {
          const input = await jsonBody(request);
          const waitMs = input.wait_ms === undefined ? 0 : Number(input.wait_ms);
          if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > 25000) throw new RequestError('wait_ms 需在 0–25000 之间');
          value = await workbench.dispatch({
            requestId: requestId(input, request),
            agentId: string(input, 'agent'),
            model: string(input, 'model'),
            effort: string(input, 'reasoning_effort', { allowEmpty: true }),
            command: string(input, 'command'),
            serviceTier: string(input, 'service_tier'),
            skills: input.skills,
            review: input.review,
            webMode: string(input, 'web_mode'),
            researchPlanApproval: string(input, 'research_plan_approval'),
            attachments: input.attachments,
            permissionMode: string(input, 'permission_mode'),
            delivery: string(input, 'delivery'),
            fallback: string(input, 'fallback'),
            sessionMode: string(input, 'session_mode'),
            newSession: typeof input.new_session === 'boolean' ? input.new_session : undefined,
            handoffMode: string(input, 'handoff_mode'),
            handoffFile: string(input, 'handoff_file'),
            sandbox: typeof input.sandbox === 'boolean' ? input.sandbox : undefined,
            waitMs,
            projectId: string(input, 'project_id'),
            cwd: string(input, 'cwd'),
            sessionId: string(input, 'session_id'),
            fromSessionId: string(input, 'source_session_id'),
            fromJobId: string(input, 'source_task_id'),
            title: string(input, 'title'),
            resourceScope: string(input, 'resource_scope'),
            appDataDir: string(input, 'app_data_dir'),
            ...(input.notify !== undefined ? { notify: input.notify } : {}),
            ...(typeof input.worktree === 'boolean' || (typeof input.worktree === 'string' && input.worktree.trim()) ? { worktree: input.worktree } : {}),
            text: input.text,
          });
          response.setHeader('Location', '/api/tasks/' + value.task_id);
          status = value.reused || value.steered || terminalStatuses.has(value.status) || value.status === 'input_required' ? 200 : 202;
        } else {
          const filter = query.get('status');
          if (filter !== null && !statuses.has(filter)) throw new RequestError('任务状态无效');
          value = workbench.listTasks({ status: filter, sessionId: query.get('session_id'),
            limit: integer(query, 'limit', 50, 1, 200), offset: integer(query, 'offset', 0, 0),
            outputLimit: integer(query, 'output_limit', 0, 0, 100000) });
        }
      } else {
        const session = /^\/api\/sessions\/([a-z0-9-]+)(?:\/(options|compact|fork))?$/.exec(path);
        const task = /^\/api\/tasks\/([a-z0-9-]+)(?:\/(events|steer|approve|answer|cancel|handoff\/ack|read))?$/.exec(path);
        if (session) {
          if (session[2] === 'compact') {
            requireMethod(request, response, 'POST');
            value = await workbench.compact(session[1]);
          } else if (session[2] === 'fork') {
            requireMethod(request, response, 'POST');
            const input = await jsonBody(request).catch(() => ({}));
            value = await workbench.forkSession(session[1], { title: string(input, 'title') });
            status = 201;
          } else if (!session[2]) {
            requireMethod(request, response, 'GET');
            const { messages, ...detail } = await workbench.open(session[1]);
            value = { ...detail, native_session_id: detail.native_session_id ?? workbench.session(session[1]).native ?? null,
              context_usage: detail.session.context_usage,
              messages: messages.map(({ jobId, ...message }) => ({ ...message, ...(jobId ? { task_id: jobId } : {}) })) };
          } else {
            requireMethod(request, response, 'GET', 'POST');
            if (request.method === 'GET') value = await workbench.configure(session[1]);
            else {
              const input = await jsonBody(request);
              const id = string(input, 'id');
              const option = string(input, 'value', { allowEmpty: true });
              if (!id || option === undefined) throw new RequestError('需要 id 和 value');
              value = await workbench.configure(session[1], id, option);
              if (value?.deferred) status = 202;
            }
          }
        } else if (task) {
          const [, id, action] = task;
          requireMethod(request, response, ['steer', 'approve', 'answer', 'cancel', 'handoff/ack', 'read'].includes(action) ? 'POST' : 'GET');
          if (action === 'approve' && operatorDigest) throw new RequestError('审批仅可通过人工入口答复', 403, 'HUMAN_APPROVAL_REQUIRED');
          const input = ['steer', 'approve', 'answer'].includes(action) ? await jsonBody(request) : undefined;
          if (action === 'steer' && input && (input.input_id !== undefined || input.choice !== undefined || input.decision !== undefined)) {
            throw new RequestError('审批仅可通过人工入口答复', 403, 'HUMAN_APPROVAL_REQUIRED');
          }
          const job = workbench.getJob(id);
          if (action === 'events') {
            const sse = (request.headers.accept || '').split(',').some(item => /^text\/event-stream\s*(?:;|$)/i.test(item.trim()));
            const resume = new URLSearchParams(query);
            if (!resume.has('after_seq') && sse && request.headers['last-event-id']) resume.set('after_seq', request.headers['last-event-id']);
            const after = integer(resume, 'after_seq', 0, 0);
            const limit = integer(query, 'limit', 50, 1, 200);
            if (after > job.events.length) throw new RequestError('游标超过当前事件序号', 400, 'INVALID_CURSOR');
            if (sse) { streamEvents(response, workbench, job, after, limit, streams); return; }
            const events = job.events.slice(after, after + limit);
            const next = events.at(-1)?.seq ?? after;
            value = { task_id: id, events, next_seq: next, has_more: next < job.events.length, status: taskStatus(job) };
          } else if (action === 'approve') {
            const inputId = string(input, 'input_id');
            const decision = string(input, 'decision') ?? string(input, 'choice');
            if (!inputId || !decision) throw new RequestError('approve 需要 input_id 和 decision');
            workbench.approve(id, null, inputId, decision, { allowExpanded: true });
            value = { decision, task: workbench.describeTask(job, 0) };
          } else if (action === 'answer') {
            const inputId = string(input, 'input_id');
            if (!inputId) throw new RequestError('answer 需要 input_id');
            workbench.answer(id, inputId, { answers: input.answers, action: input.action, content: input.content, decision: input.decision });
            value = { answered: true, task: workbench.describeTask(job, 0) };
          } else if (action === 'steer') {
            const steered = await workbench.steer({
              jobId: id,
              requestId: requestId(input, request) ?? randomUUID(),
              text: input.text,
              fallback: string(input, 'fallback'),
            });
            if (steered?.queued) {
              value = steered;
              status = 202;
            } else {
              value = { ...workbench.describeTask(job), steered: true, delivery_applied: 'native_steer' };
            }
          } else if (action === 'handoff/ack') {
            value = workbench.ackHandoff(id);
          } else if (action === 'read') {
            value = { read_marked: workbench.markTaskReadByUser(id), task: workbench.describeTask(job, 0) };
          } else if (action === 'cancel') {
            value = await workbench.cancel(id);
            status = value.status === 'cancelled' ? 200 : 202;
          } else {
            if (flagRequested(query, 'user_read')) workbench.markTaskReadByUser(id);
            value = workbench.describeTask(job, integer(query, 'output_limit', 4000, 0, 100000),
              integer(query, 'output_offset', undefined, 0));
          }
        }
      }
      if (value === undefined) throw new RequestError('接口不存在', 404);
      json(response, status, value);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) { response.destroy(); return; }
      const status = error instanceof RequestError || error instanceof CodexRuntimeError || error instanceof ProjectAreaError ? error.status : 500;
      if (status === 500) console.error(error);
      json(response, status, { error: { code: status === 500 ? 'INTERNAL_ERROR' : error.code || errorCodes[status],
        message: status === 500 ? '工作台内部错误' : error.message } });
    }
  });
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;

  function start() {
    return new Promise((done, fail) => {
      const onError = error => { void stop().then(() => fail(error), fail); };
      server.once('error', onError);
      server.listen(port, bind, () => {
        server.off('error', onError);
        done('http://' + host + ':' + server.address().port);
      });
    });
  }

  function stop() {
    closing ??= (async () => {
      const stopped = server.listening ? new Promise((done, fail) => server.close(error => error ? fail(error) : done())) : undefined;
      for (const close of streams) close();
      // Incomplete requests and stalled response readers can outlive server.close().
      const socketDeadline = stopped && setTimeout(() => server.closeAllConnections(), 1500).unref();
      const outcomes = await Promise.allSettled([
        stopped?.finally(() => clearTimeout(socketDeadline)),
        workbench.close(),
      ]);
      unlock();
      for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    })();
    return closing;
  }
  return { start, stop, workbench };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = createWorkbenchServer();
  await app.start().then(address => console.log('ArvoBridge daemon ' + address));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void app.stop());
}
