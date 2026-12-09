import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractFinalConclusion, formatDurationZh } from './progress-notifier.mjs';
import { redactSecrets } from './file-exchange.mjs';

const MAX_SUBSCRIPTIONS = 32;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DELIVERY_LOG = 50;
const MAX_DEDUPE_KEYS = 500;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

const OUTBOX_LIMIT = 64;
const IMPORTANT = new Set(['task.completed', 'task.failed', 'task.blocked', 'task.approval_required',
  'task.question_required', 'quota.low', 'quota.recovered', 'cache.anomaly', 'service.maintenance', 'service.recovered', 'service.degraded']);
const TERMINAL = new Set(['task.completed', 'task.failed', 'task.blocked', 'task.cancelled']);
const RECOVERY_DELAYS = [15_000, 60_000, 5 * 60_000, 15 * 60_000];
const digest = text => createHash('sha256').update(text).digest('hex');

let tmpSeq = 0;

function ntfyRequest(url, token, msg) {
  const parsed = new URL(url);
  const topic = parsed.pathname.replace(/^\/+|\/+$/g, '');
  return {
    endpoint: topic ? `${parsed.origin}/` : url,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', ...(token ? { authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify({
        topic: topic || 'workbench',
        title: msg.title,
        message: msg.body,
        priority: Number.isInteger(msg.priority) ? msg.priority : (msg.urgent ? 5 : 3),
        tags: msg.tags,
        ...(msg.url ? { click: msg.url } : {}),
        ...(msg.receipt ? { receipt: msg.receipt } : {}),
        ...(msg.task ? { task: msg.task, terminal: msg.terminal, progress: msg.progress } : {}),
        ...(msg.attach ? { attach: msg.attach, ...(Number.isSafeInteger(msg.attachExpires) ? { attach_expires: msg.attachExpires } : {}) } : {}),
        ...(msg.filename ? { filename: msg.filename } : {}),
        ...(msg.attachType ? { attach_type: msg.attachType } : {}),
        ...(Number.isSafeInteger(msg.attachSize) ? { attach_size: msg.attachSize } : {}),
      }),
    },
  };
}

export async function publishMaintenanceNtfy(title, body, urgent = false, env = process.env, detailUrl) {
  const url = env.WORKBENCH_NTFY_URL?.trim();
  const token = readSecretSetting(env, 'WORKBENCH_NTFY_TOKEN', 'WORKBENCH_NTFY_TOKEN_FILE');
  if (!url || !token || !isTrustedPrivateNtfyTarget(url, token, env)) {
    throw new Error('重启需要配置已认证的私有 ntfy 投递渠道。');
  }
  const { endpoint, init } = ntfyRequest(url, token, { title, body, urgent, url: detailUrl, receipt: randomBytes(32).toString('hex'), tags: ['gear'] });
  let response;
  try { response = await fetch(endpoint, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) }); }
  catch { throw new Error('ntfy 维护通知请求未确认。'); }
  if (!response.ok) throw new Error('ntfy 维护通知被拒绝（HTTP ' + response.status + '）。');
  const ack = await response.json().catch(() => null);
  if (ack?.event !== 'message' || typeof ack?.id !== 'string' || !ack.id) {
    throw new Error('ntfy 未返回维护通知的消息回执。');
  }
  return ack.id;
}

const SERVICE_EVENTS = {
  'service.maintenance': '服务维护',
  'service.recovered': '服务恢复',
  'service.degraded': '通知通道持续异常',
};

export const WORKBENCH_EVENT_CATALOG = [
  { name: 'task.queued', description: '任务持续等待前序任务或资源。' },
  ...Object.entries(SERVICE_EVENTS).map(([name, description]) => ({ name, description })),
  {
    name: 'task.approval_required',
    description: 'Agent 请求执行敏感工具/命令/文件操作，等待人工审批。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.question_required',
    description: 'Agent 在执行中发起提问或表单补充请求，等待用户回答。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.progress',
    description: '长任务运行中的真实阶段成果或渐进式保底进度更新（含真实工具/推理心跳与异常静默提示）。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.completed',
    description: '后台任务已完成，包含结果摘要与改动文件统计。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.failed',
    description: '后台任务执行失败，包含错误摘要。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.blocked',
    description: '后台任务异常阻塞、超时结果未确认或因服务重启中断，需要人工核对。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task.cancelled',
    description: '任务已被用户或中断策略取消。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'dsh', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'quota.low',
    description: 'AGY / Codex 额度窗口触及 20% 或 5% 预警阈值。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'quota.recovered',
    description: 'AGY / Codex 额度窗口已重置或恢复（每个周期通知一次）。',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', enum: ['agy', 'codex'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cache.anomaly',
    description: '续接会话任务出现高未命中输入与低缓存命中率异常。',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string' },
        agent: { type: 'string', enum: ['agy', 'codex'] },
        session_id: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
];

const KNOWN_EVENT_NAMES = new Set(WORKBENCH_EVENT_CATALOG.map(e => e.name));

export function signStandardWebhook(secret, webhookId, timestampSec, rawBody) {
  const keyBytes = typeof secret === 'string' && secret.startsWith('whsec_')
    ? Buffer.from(secret.slice(6), 'base64')
    : Buffer.from(String(secret || ''), 'utf8');
  const content = `${webhookId}.${timestampSec}.${rawBody}`;
  const sig = createHmac('sha256', keyBytes).update(content, 'utf8').digest('base64');
  return `v1,${sig}`;
}

export function validateCallbackUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) throw new Error('callbackUrl 无效');
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { throw new Error('callbackUrl 不是合法 URL'); }
  if (parsed.username || parsed.password) throw new Error('callbackUrl 不允许内嵌凭据');
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (!isHttps && !isLocalHttp) throw new Error('callbackUrl 仅支持 HTTPS 或本机回环测试地址');
  return parsed.toString();
}

function maskUrl(raw) {
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname.slice(0, 24)}${u.pathname.length > 24 ? '…' : ''}`;
  } catch {
    return '<invalid>';
  }
}

function readSecretSetting(env, directKey, fileKey) {
  const direct = env?.[directKey]?.trim();
  if (direct) return direct;
  const filePath = env?.[fileKey]?.trim();
  if (filePath && existsSync(filePath)) {
    try {
      const value = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
      if (value) return value;
    } catch {}
  }
  return '';
}

function isTrustedPrivateNtfyTarget(ntfyUrl, token, env) {
  if (env?.WORKBENCH_PUSH_ALLOW_THIRD_PARTY_TICKETS === '1') return true;
  if (!token) return false;
  try {
    const parsed = new URL(ntfyUrl);
    const host = parsed.hostname.toLowerCase();
    if (host === 'ntfy.sh' || host.endsWith('.ntfy.sh')) return false;
    return parsed.protocol === 'https:' || LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function formatPushMessage(event, { disclosure = 'minimal', includeUrl = true } = {}) {
  const agentLabel = (event.agent || 'agent').toUpperCase();
  const detailed = disclosure === 'detailed';
  const url = includeUrl ? (event.interaction_url || event.input?.approval_url || event.input?.interaction_url || null) : null;
  const projectLabel = event.project_name ? ` · ${event.project_name}` : '';
  const readableName = event.task_title || event.session_title || '';
  const namePrefix = readableName ? `「${String(readableName).slice(0, 32)}」` : '';
  const suffix = url ? '点开查看详情' : '请返回对话查看处理';
  if (event.type === 'notification.test') {
    return { title: '[测试通知] ArvoBridge', body: String(event.summary || '请查看手机通知和详情页。').slice(0, 220), priority: 3, tags: ['bell'] };
  }
  if (Object.hasOwn(SERVICE_EVENTS, event.type)) {
    return { title: '[' + SERVICE_EVENTS[event.type] + '] ArvoBridge',
      body: String(event.summary || SERVICE_EVENTS[event.type]).slice(0, 220),
      priority: event.type === 'service.degraded' ? 4 : 3, url, tags: ['gear'] };
  }
  if (event.type === 'task.queued' || event.type === 'task.cancelled') {
    const queued = event.type === 'task.queued';
    return { title: (queued ? '[排队中] ' : '[已取消] ') + agentLabel + projectLabel,
      body: (namePrefix + (queued ? '正在等待前序任务或资源' : '执行已取消')).slice(0, 220),
      priority: 3, url, tags: [queued ? 'hourglass_flowing_sand' : 'stop_sign'] };
  }
  if (event.type === 'task.approval_required') {
    const category = event.input?.category || '敏感操作';
    const detail = detailed
      ? (event.input?.command
        || event.input?.files?.map(f => f.path).filter(Boolean).slice(0, 2).join(', ')
        || event.input?.tool
        || event.summary
        || '需要确认操作')
      : `${namePrefix}${category}等待确认，${suffix}`;
    return {
      title: `[待审批] ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220),
      urgent: true,
      url,
      tags: ['rotating_light', 'lock'],
    };
  }
  if (event.type === 'task.question_required') {
    const qCount = Array.isArray(event.input?.questions) ? event.input.questions.length : 0;
    const detail = detailed
      ? (event.input?.questions?.[0]?.question || event.input?.message || event.summary || '需要补充信息')
      : `${namePrefix}${qCount > 0 ? `有 ${qCount} 个问题` : '需要补充信息'}待回复，请返回原对话讨论回答`;
    return {
      title: `[待回答] ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220),
      urgent: true,
      priority: 4,
      url: null,
      tags: ['question', 'speech_balloon'],
    };
  }
  if (event.type === 'task.progress') {
    const p = event.progress || {};
    const elapsedLabel = Number.isFinite(p.elapsed_ms) ? `已运行 ${formatDurationZh(p.elapsed_ms)}` : '运行中';
    const isSilence = p.progress_kind === 'silence_warning' || p.liveness?.state === 'prolonged_silence';
    const filesPart = event.changed_files_count ? `改动 ${event.changed_files_count} 文件` : '';
    const stateLabel = p.liveness?.label || '执行中';
    const activeTool = p.liveness?.active_tool || p.latest_tool || '';
    const toolPart = activeTool ? `${stateLabel}(${activeTool})` : stateLabel;
    const stageSnippet = !p.unchanged_since_last && !p.stage_unchanged && p.stage_summary ? String(p.stage_summary).slice(0, activeTool ? 125 : 180) : '';
    const detail = isSilence
      ? `${namePrefix}${elapsedLabel}，${toolPart}（无新事件），请回对话查看`
      : stageSnippet
        ? `${stageSnippet}\n${elapsedLabel}${activeTool ? ' · ' + toolPart : ''}${filesPart ? ' · ' + filesPart : ''}`
        : `${namePrefix}${elapsedLabel} · ${toolPart}${filesPart ? ' · ' + filesPart : ''}`;
    return {
      title: `${isSilence ? '[静默提醒]' : '[进展]'} ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220),
      urgent: isSilence,
      priority: isSilence ? 4 : 3,
      url: null,
      tags: isSilence ? ['hourglass_flowing_sand', 'warning'] : ['rocket'],
    };
  }
  if (event.type === 'task.started') {
    return {
      title: `[已开始] ${agentLabel}${projectLabel}`,
      body: `${namePrefix}已开始执行`.slice(0, 220),
      urgent: false,
      priority: 3,
      url: null,
      tags: ['arrow_forward'],
    };
  }
  if (event.type === 'task.completed') {
    const filesNote = event.changed_files_count ? `改动 ${event.changed_files_count} 个文件` : '执行完成';
    const duration = Number.isFinite(event.duration_ms) ? ` · 耗时 ${formatDurationZh(event.duration_ms)}` : '';
    const changed = event.changed_files_count ? ` · 改动 ${event.changed_files_count} 个文件` : '';
    const detail = detailed
      ? extractFinalConclusion(event.result_preview || event.summary || '任务已完成', 220 - duration.length - changed.length) + changed
      : `${namePrefix}${filesNote}，请返回原对话查看成果`;
    return {
      title: `[已完成] ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220 - duration.length) + duration,
      urgent: false,
      priority: 3,
      url: null,
      tags: ['white_check_mark'],
    };
  }
  if (event.type === 'task.blocked') {
    const partial = event.result_preview ? '\n部分成果：' + extractFinalConclusion(event.result_preview, 85)
      : event.changed_files_count ? '\n已改动 ' + event.changed_files_count + ' 个文件' : '';
    const detail = detailed
      ? String(event.error || event.summary || '任务中断或结果未确认').slice(0, 220 - partial.length) + partial
      : `${namePrefix}中断或结果待核对，请返回原对话检查`;
    return {
      title: `[异常阻塞] ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220),
      urgent: true,
      priority: 5,
      url: null,
      tags: ['warning'],
    };
  }
  if (event.type === 'task.failed') {
    const partial = event.result_preview ? '\n部分成果：' + extractFinalConclusion(event.result_preview, 85)
      : event.changed_files_count ? '\n已改动 ' + event.changed_files_count + ' 个文件' : '';
    const detail = detailed
      ? String(event.error || event.summary || '任务执行失败').slice(0, 220 - partial.length) + partial
      : `${namePrefix}执行失败，请返回原对话排查`;
    return {
      title: `[失败] ${agentLabel}${projectLabel}`,
      body: String(detail).slice(0, 220),
      urgent: true,
      priority: 5,
      url: null,
      tags: ['x'],
    };
  }
  if (event.type === 'quota.low') {
    const q = event.quota || {};
    const urgent = Boolean(q.urgent || (Number.isFinite(q.threshold) && q.threshold <= 5));
    const bucket = q.label || '额度';
    const pct = Number.isFinite(q.remaining_percent) ? `${Math.round(q.remaining_percent)}%` : '偏低';
    const thresholdNote = Number.isFinite(q.threshold) ? `（触及 ${q.threshold}% 阈值）` : '';
    const resetNote = q.reset_label ? `，预计 ${q.reset_label} 重置` : '';
    return {
      title: `${urgent ? `[额度告急 ${pct}]` : `[额度预警 ${pct}]`} ${agentLabel} · ${bucket}`,
      body: String(event.summary || `剩余 ${pct}${thresholdNote}${resetNote}`).slice(0, 220),
      urgent,
      priority: urgent ? 5 : 4,
      url: null,
      tags: urgent ? ['rotating_light', 'battery'] : ['warning', 'battery'],
    };
  }
  if (event.type === 'quota.recovered') {
    const q = event.quota || {};
    const bucket = q.label || '额度';
    return {
      title: `[额度已恢复] ${agentLabel} · ${bucket}`,
      body: String(event.summary || `${bucket} 窗口已重置恢复`).slice(0, 220),
      urgent: false,
      priority: 3,
      url: null,
      tags: ['white_check_mark', 'battery'],
    };
  }
  if (event.type === 'cache.anomaly') {
    return {
      title: `[缓存异常] ${agentLabel}${projectLabel}`,
      body: String(event.summary || `${namePrefix}缓存命中率异常偏低`).slice(0, 220),
      urgent: false,
      priority: 4,
      url: null,
      tags: ['warning', 'chart_with_downwards_trend'],
    };
  }
  return {
    title: `[通知] ${agentLabel}${projectLabel}`,
    body: String(detailed ? (event.summary || event.type) : `${namePrefix}状态更新，${suffix}`).slice(0, 220),
    urgent: false,
    url,
    tags: ['bell'],
  };
}

function matchesSubscription(sub, event, now) {
  if (sub.expires_at && now >= sub.expires_at) return false;
  if (!sub.events.includes('*') && !sub.events.includes(event.type)) return false;
  const f = sub.filters || {};
  if (f.project_id && f.project_id !== event.project_id) return false;
  if (f.agent && f.agent !== event.agent) return false;
  if (f.session_id && f.session_id !== event.session_id) return false;
  return true;
}

export class PushNotifier {
  #stateDir;
  #path;
  #env;
  #fetch;
  #retryDelaysMs;
  #subscriptions = [];
  #deliveries = [];
  #dedupe = new Set();
  #inFlight = new Set();
  #ntfyActive = new Set();
  #ntfyOutbox = new Map();
  #ntfyNamespace = randomBytes(16).toString('hex');
  #ntfyTimer;
  #ntfyCurrent = () => true;
  #ntfyDetails = () => null;
  #stateError = null;
  #outage = null;
  #onNtfyState = () => {};
  #recoveringNtfy = false;
  #legacyNtfyKeys = new Set();
  #closed = false;
  #timers = new Map();

  constructor(stateDir, { env, fetchFn = fetch, retryDelaysMs = [500, 2000] } = {}) {
    this.#stateDir = stateDir;
    const testIsolated = env === undefined && Boolean(process.env.NODE_TEST_CONTEXT || process.env.WORKBENCH_DISABLE_PUSH === '1');
    this.#env = testIsolated ? {} : (env ?? process.env);
    this.#fetch = fetchFn;
    this.#retryDelaysMs = retryDelaysMs;
    mkdirSync(stateDir, { recursive: true });
    this.#path = join(stateDir, 'event-subscriptions.json');
    this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (raw?.schema === 1 && Array.isArray(raw.subscriptions)) {
        const now = Date.now();
        this.#subscriptions = raw.subscriptions.filter(s => s && typeof s.id === 'string' && typeof s.callback_url === 'string' && (!s.expires_at || s.expires_at > now));
      }
      if (raw?.ntfy_outage?.failures > 0) this.#outage = raw.ntfy_outage;
      if (typeof raw?.ntfy_namespace === 'string') this.#ntfyNamespace = raw.ntfy_namespace;
      for (const entry of Array.isArray(raw?.ntfy_outbox) ? raw.ntfy_outbox.slice(-OUTBOX_LIMIT) : []) {
        if (entry?.key && entry.expiresAt > Date.now()) this.#ntfyOutbox.set(entry.key, entry);
      }
      if (Array.isArray(raw?.delivered_keys)) {
        for (const k of raw.delivered_keys.slice(-MAX_DEDUPE_KEYS)) {
          if (typeof k !== 'string' || !k) continue;
          if (!raw.ntfy_namespace && k.startsWith('ntfy:') && !raw.recent_deliveries?.some(d => d.channel === 'ntfy' && d.ok && k === 'ntfy:' + d.event_id)) {
            // Older stores did not distinguish reserved keys from confirmed delivery.
            this.#legacyNtfyKeys.add(k);
          } else this.#dedupe.add(k);
        }
      }
      if (Array.isArray(raw?.recent_deliveries)) {
        this.#deliveries = raw.recent_deliveries.slice(-MAX_DELIVERY_LOG);
      }
    } catch {
      this.#subscriptions = [];
    }
  }

  #save() {
    const tmp = `${this.#path}.${process.pid}.${++tmpSeq}.tmp`;
    const body = JSON.stringify({
      schema: 1,
      subscriptions: this.#subscriptions,
      ntfy_namespace: this.#ntfyNamespace,
      ntfy_outage: this.#outage ?? undefined,
      ntfy_outbox: [...this.#ntfyOutbox.values()],
      delivered_keys: [...this.#dedupe].slice(-MAX_DEDUPE_KEYS),
      recent_deliveries: this.#deliveries.slice(-MAX_DELIVERY_LOG),
    });
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, this.#path);
      this.#stateError = null;
    } catch (error) {
      this.#stateError = error?.code ?? 'WRITE_FAILED';
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  #recordDelivery(item) {
    this.#deliveries.push({ at: Date.now(), ...item });
    if (this.#deliveries.length > MAX_DELIVERY_LOG) {
      this.#deliveries.splice(0, this.#deliveries.length - MAX_DELIVERY_LOG);
    }
    try { this.#save(); } catch {}
  }

  #markDedupe(key) {
    if (this.#dedupe.has(key)) return false;
    this.#dedupe.add(key);
    if (this.#dedupe.size > MAX_DEDUPE_KEYS) {
      const first = this.#dedupe.values().next().value;
      if (first !== undefined) this.#dedupe.delete(first);
    }
    try { this.#save(); } catch {}
    return true;
  }

  hasDeliveredDirect(event) {
    if (!event) return true;
    const dedupeBase = event.dedupe_key || String(event.event_id);
    const channels = this.#env.WORKBENCH_NTFY_URL?.trim() ? ['ntfy'] : ['bark', 'pushover', 'telegram', 'webhook'];
    return channels.some(ch => this.#dedupe.has(ch + ':' + dedupeBase) || this.#dedupe.has(ch + ':' + event.event_id));
  }

  configuredChannels() {
    const env = this.#env;
    if (env?.WORKBENCH_DISABLE_PUSH === '1') return [];
    const channels = [];
    if (env.WORKBENCH_BARK_URL?.trim()) channels.push({ type: 'bark', configured: true });
    if (env.WORKBENCH_NTFY_URL?.trim()) {
      const token = readSecretSetting(env, 'WORKBENCH_NTFY_TOKEN', 'WORKBENCH_NTFY_TOKEN_FILE');
      const trusted = isTrustedPrivateNtfyTarget(env.WORKBENCH_NTFY_URL.trim(), token, env);
      channels.push({ type: 'ntfy', configured: true, authenticated: Boolean(token), ticket_links_enabled: trusted });
    }
    if (env.WORKBENCH_PUSHOVER_TOKEN?.trim() && env.WORKBENCH_PUSHOVER_USER?.trim()) channels.push({ type: 'pushover', configured: true });
    if (env.WORKBENCH_TELEGRAM_BOT_TOKEN?.trim() && env.WORKBENCH_TELEGRAM_CHAT_ID?.trim()) channels.push({ type: 'telegram', configured: true });
    if (env.WORKBENCH_WEBHOOK_URL?.trim()) channels.push({ type: 'webhook', configured: true });
    return channels;
  }

  listSubscriptions() {
    const now = Date.now();
    this.#subscriptions = this.#subscriptions.filter(s => !s.expires_at || s.expires_at > now);
    return this.#subscriptions.map(s => ({
      subscription_id: s.id,
      events: s.events,
      filters: s.filters || {},
      callback_preview: maskUrl(s.callback_url),
      created_at: s.created_at,
      expires_at: s.expires_at,
      last_delivered_event_id: s.last_delivered_event_id ?? 0,
      last_delivery_at: s.last_delivery_at ?? null,
      last_error: s.last_error ?? null,
      failure_count: s.failure_count ?? 0,
    }));
  }

  status() {
    return {
      channels: this.configuredChannels(),
      subscriptions: this.listSubscriptions(),
      subscriptions_count: this.#subscriptions.length,
      ntfy_pending: this.#ntfyOutbox.size,
      ntfy_degraded: Boolean(this.#outage?.announced),
      delivery_state_error: this.#stateError,
      recent_deliveries: this.#deliveries.slice(-15),
    };
  }

  async subscribe({ events, callbackUrl, secret, filters = {}, ttlMs = DEFAULT_TTL_MS, verifyChallenge = true } = {}) {
    const url = validateCallbackUrl(callbackUrl);
    const eventList = Array.isArray(events) && events.length
      ? [...new Set(events.map(e => String(e).trim()).filter(Boolean))]
      : ['*'];
    for (const ev of eventList) {
      if (ev !== '*' && !KNOWN_EVENT_NAMES.has(ev)) {
        throw new Error('不支持的事件类型: ' + ev);
      }
    }
    const cleanFilters = {};
    if (filters && typeof filters === 'object') {
      for (const k of ['project_id', 'agent', 'session_id']) {
        if (typeof filters[k] === 'string' && filters[k].trim()) cleanFilters[k] = filters[k].trim();
      }
    }
    const id = 'sub_' + randomBytes(12).toString('hex');
    const createdAt = Date.now();
    const boundedTtl = Math.min(Math.max(60_000, Number(ttlMs) || DEFAULT_TTL_MS), 7 * 24 * 60 * 60 * 1000);
    const expiresAt = createdAt + boundedTtl;

    if (verifyChallenge) {
      const challenge = 'ch_' + randomBytes(16).toString('hex');
      const rawBody = JSON.stringify({ type: 'url_verification', challenge, subscriptionId: id });
      const ts = String(Math.floor(Date.now() / 1000));
      const msgId = 'verify_' + id;
      const headers = {
        'content-type': 'application/json',
        'x-mcp-subscription-id': id,
        'webhook-id': msgId,
        'webhook-timestamp': ts,
        ...(secret ? { 'webhook-signature': signStandardWebhook(secret, msgId, ts, rawBody) } : {}),
      };
      let res;
      try {
        res = await this.#fetch(url, { method: 'POST', headers, body: rawBody, redirect: 'error', signal: AbortSignal.timeout(8000) });
      } catch (err) {
        throw new Error('回调地址验证失败（网络不可达）: ' + (err?.message || 'NETWORK_ERROR'));
      }
      const text = await res.text().catch(() => '');
      if (!res.ok) throw new Error(`回调地址验证被拒绝（HTTP ${res.status}）`);
      let echoed = text.trim();
      if (echoed.startsWith('{')) {
        try { echoed = String(JSON.parse(echoed)?.challenge ?? '').trim(); } catch {}
      }
      if (echoed !== challenge) {
        throw new Error('回调地址未正确回显 challenge 校验值');
      }
    }

    const record = {
      id,
      events: eventList,
      callback_url: url,
      secret: typeof secret === 'string' && secret.trim() ? secret.trim() : null,
      filters: cleanFilters,
      created_at: createdAt,
      expires_at: expiresAt,
      last_delivered_event_id: 0,
      last_delivery_at: null,
      last_error: null,
      failure_count: 0,
    };
    this.#subscriptions.push(record);
    if (this.#subscriptions.length > MAX_SUBSCRIPTIONS) {
      this.#subscriptions.splice(0, this.#subscriptions.length - MAX_SUBSCRIPTIONS);
    }
    this.#save();
    return {
      subscriptionId: id,
      events: eventList,
      filters: cleanFilters,
      refreshBefore: new Date(Math.max(createdAt + 60_000, expiresAt - 3600_000)).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
      verified: Boolean(verifyChallenge),
    };
  }

  unsubscribe(subscriptionId) {
    const idx = this.#subscriptions.findIndex(s => s.id === subscriptionId);
    if (idx < 0) return { removed: false };
    this.#subscriptions.splice(idx, 1);
    this.#save();
    return { removed: true, subscriptionId };
  }

  async #sleep(ms) {
    if (this.#closed || ms <= 0) return;
    await new Promise(resolve => {
      const t = setTimeout(() => { this.#timers.delete(t); resolve(); }, ms);
      t.unref?.();
      this.#timers.set(t, resolve);
    });
  }

  async #postWithRetry(url, init, label, { current = () => true, requireReceipt = false, attempts = 1 + this.#retryDelaysMs.length } = {}) {
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (this.#closed) return { ok: false, error: 'CLOSED' };
      if (!current()) return { ok: false, skipped: true, error: 'SUPERSEDED' };
      try {
        const res = await this.#fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(8000) });
        if (res.ok && requireReceipt) {
          const ack = await res.json().catch(() => null);
          if (ack?.event === 'message' && typeof ack.id === 'string' && ack.id) return { ok: true, status: res.status };
          lastError = 'INVALID_RECEIPT';
        } else {
          await res.body?.cancel().catch(() => {});
          if (res.ok) return { ok: true, status: res.status };
          lastError = 'HTTP_' + res.status;
        }
        if (res.status >= 400 && res.status < 500 && res.status !== 429) {
          return { ok: false, status: res.status, error: lastError };
        }
      } catch (err) {
        lastError = err?.cause?.code || err?.name || 'FETCH_ERROR';
      }
      if (attempt < this.#retryDelaysMs.length) {
        await this.#sleep(this.#retryDelaysMs[attempt]);
      }
    }
    return { ok: false, error: `${label}:${lastError}` };
  }

  async #deliverSubscription(sub, event) {
    const dedupeKey = `sub:${sub.id}:${event.event_id}`;
    if (!this.#markDedupe(dedupeKey)) return { target: sub.id, skipped: true };
    const msgId = `evt_${event.event_id}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const formatted = formatPushMessage(event);
    const rawBody = JSON.stringify({
      subscriptionId: sub.id,
      eventId: msgId,
      event: event.type,
      timestamp: new Date(event.at || Date.now()).toISOString(),
      data: {
        ...event,
        title: formatted.title,
        body: formatted.body,
      },
    });
    const headers = {
      'content-type': 'application/json',
      'x-mcp-subscription-id': sub.id,
      'webhook-id': msgId,
      'webhook-timestamp': ts,
      ...(sub.secret ? { 'webhook-signature': signStandardWebhook(sub.secret, msgId, ts, rawBody) } : {}),
    };
    const outcome = await this.#postWithRetry(sub.callback_url, { method: 'POST', headers, body: rawBody }, 'sub');
    if (outcome.ok) {
      sub.last_delivered_event_id = Math.max(sub.last_delivered_event_id || 0, event.event_id || 0);
      sub.last_delivery_at = Date.now();
      sub.last_error = null;
      sub.failure_count = 0;
    } else {
      sub.last_error = outcome.error;
      sub.failure_count = (sub.failure_count || 0) + 1;
    }
    try { this.#save(); } catch {}
    const entry = { channel: 'mcp_event', target: sub.id, event_id: event.event_id, type: event.type, ...outcome };
    this.#recordDelivery(entry);
    return entry;
  }

  async #deliverDirectChannels(event, { skipNtfy = false } = {}) {
    const env = this.#env;
    if (env?.WORKBENCH_DISABLE_PUSH === '1') return [];
    const disclosure = env.WORKBENCH_PUSH_DISCLOSURE?.trim().toLowerCase() === 'detailed' ? 'detailed' : 'minimal';
    const msg = formatPushMessage(event, { disclosure, includeUrl: true });
    const tasks = [];

    const dedupeBase = event.dedupe_key || String(event.event_id);
    const barkUrl = env.WORKBENCH_BARK_URL?.trim();
    if (barkUrl && this.#markDedupe(`bark:${dedupeBase}`)) {
      tasks.push((async () => {
        const payload = {
          title: msg.title,
          body: msg.body,
          group: 'workbench',
          level: msg.urgent ? 'timeSensitive' : 'active',
          ...(msg.url ? { url: msg.url } : {}),
        };
        const outcome = await this.#postWithRetry(barkUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
        }, 'bark');
        const entry = { channel: 'bark', event_id: event.event_id, type: event.type, ...outcome };
        this.#recordDelivery(entry);
        return entry;
      })());
    }

    const ntfyUrl = env.WORKBENCH_NTFY_URL?.trim();
    const ntfyKey = `ntfy:${dedupeBase}`;
    if (ntfyUrl && !skipNtfy) tasks.push(this.#enqueueNtfy(event, ntfyKey, ntfyUrl, disclosure));
      const pushoverToken = env.WORKBENCH_PUSHOVER_TOKEN?.trim();
    const pushoverUser = env.WORKBENCH_PUSHOVER_USER?.trim();
    if (pushoverToken && pushoverUser && this.#markDedupe(`pushover:${event.event_id}`)) {
      tasks.push((async () => {
        const payload = {
          token: pushoverToken,
          user: pushoverUser,
          title: msg.title,
          message: msg.body,
          priority: msg.urgent ? 1 : 0,
          ...(msg.url ? { url: msg.url, url_title: '查看详情 / 确认操作' } : {}),
        };
        const outcome = await this.#postWithRetry('https://api.pushover.net/1/messages.json', {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
        }, 'pushover');
        const entry = { channel: 'pushover', event_id: event.event_id, type: event.type, ...outcome };
        this.#recordDelivery(entry);
        return entry;
      })());
    }

    const tgToken = env.WORKBENCH_TELEGRAM_BOT_TOKEN?.trim();
    const tgChat = env.WORKBENCH_TELEGRAM_CHAT_ID?.trim();
    if (tgToken && tgChat && this.#markDedupe(`telegram:${event.event_id}`)) {
      tasks.push((async () => {
        const payload = {
          chat_id: tgChat,
          text: `${msg.title}\n${msg.body}`,
          ...(msg.url ? { reply_markup: { inline_keyboard: [[{ text: '打开详情 / 确认操作', url: msg.url }]] } } : {}),
        };
        const outcome = await this.#postWithRetry(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
        }, 'telegram');
        const entry = { channel: 'telegram', event_id: event.event_id, type: event.type, ...outcome };
        this.#recordDelivery(entry);
        return entry;
      })());
    }

    const webhookUrl = env.WORKBENCH_WEBHOOK_URL?.trim();
    if (webhookUrl && this.#markDedupe(`webhook:${event.event_id}`)) {
      tasks.push((async () => {
        const msgId = `evt_${event.event_id}`;
        const ts = String(Math.floor(Date.now() / 1000));
        const rawBody = JSON.stringify({
          event_id: event.event_id,
          type: event.type,
          title: msg.title,
          body: msg.body,
          urgent: msg.urgent,
          interaction_url: msg.url,
          event,
        });
        const secret = env.WORKBENCH_WEBHOOK_SECRET?.trim();
        const headers = {
          'content-type': 'application/json; charset=utf-8',
          'webhook-id': msgId,
          'webhook-timestamp': ts,
          ...(secret ? { 'webhook-signature': signStandardWebhook(secret, msgId, ts, rawBody) } : {}),
        };
        const outcome = await this.#postWithRetry(webhookUrl, { method: 'POST', headers, body: rawBody }, 'webhook');
        const entry = { channel: 'webhook', event_id: event.event_id, type: event.type, ...outcome };
        this.#recordDelivery(entry);
        return entry;
      })());
    }

    return (await Promise.all(tasks)).filter(Boolean);
  }

  startNtfyRecovery({ current, details, stateChanged } = {}) {
    if (current) this.#ntfyCurrent = current;
    if (details) this.#ntfyDetails = details;
    if (stateChanged) this.#onNtfyState = stateChanged;
    this.#scheduleNtfy();
  }

  #scheduleNtfy() {
    clearTimeout(this.#ntfyTimer);
    if (this.#closed || this.#recoveringNtfy || this.#env.WORKBENCH_DISABLE_PUSH === '1') return;
    const next = [...this.#ntfyOutbox.values()].filter(entry => !this.#ntfyActive.has(entry.key))
      .reduce((at, entry) => Math.min(at, entry.nextAt, entry.expiresAt), Infinity);
    if (!Number.isFinite(next)) return;
    this.#ntfyTimer = setTimeout(async () => {
      this.#recoveringNtfy = true;
      try {
        const ready = [...this.#ntfyOutbox.values()].find(entry =>
          !this.#ntfyActive.has(entry.key) && Math.min(entry.nextAt, entry.expiresAt) <= Date.now());
        if (ready) await this.#sendNtfy(ready, true, true);
      } catch (error) {
        this.#stateError = error?.code ?? 'NTFY_RECOVERY_FAILED';
      } finally {
        this.#recoveringNtfy = false;
        this.#scheduleNtfy();
      }
    }, Math.max(1000, next - Date.now()));
    this.#ntfyTimer.unref?.();
  }

  #enqueueNtfy(event, key, url, disclosure) {
    if (this.#dedupe.has(key) || this.#ntfyActive.has(key)) return null;
    const pending = this.#ntfyOutbox.get(key);
    if (pending) return this.#sendNtfy(pending, true);
    // Do not replay unverified pre-upgrade keys automatically.
    if (this.#legacyNtfyKeys.has(key) && event.at < Date.now() - 60_000) return null;
    const progress = ['task.progress', 'task.started', 'task.queued'].includes(event.type);
    const terminal = TERMINAL.has(event.type);
    const ntfyToken = readSecretSetting(this.#env, 'WORKBENCH_NTFY_TOKEN', 'WORKBENCH_NTFY_TOKEN_FILE');
    const privateTarget = Boolean(ntfyToken && isTrustedPrivateNtfyTarget(url, ntfyToken, {}));
    const trusted = isTrustedPrivateNtfyTarget(url, ntfyToken, this.#env);
    const pushEvent = privateTarget ? event : {
      ...event, task_title: undefined, session_title: undefined, project_name: undefined,
      ...(event.progress ? { progress: { elapsed_ms: event.progress.elapsed_ms, progress_kind: event.progress.progress_kind } } : {}),
    };
    const msg = formatPushMessage(pushEvent, { disclosure: privateTarget ? disclosure : 'minimal', includeUrl: trusted });
    msg.title = redactSecrets(msg.title);
    msg.body = redactSecrets(msg.body);
    // Read-only detail and mobile question URLs are limited to a private authenticated endpoint.
    if (privateTarget && !msg.url) msg.url = this.#ntfyDetails(event);
    if (msg.url && event.type === 'task.question_required' && disclosure !== 'detailed') {
      msg.body = 'Agent 等待补充信息。点开回答，或返回原对话。';
    }
    if (terminal || progress) {
      Object.assign(msg, { task: event.task_id ? digest(this.#ntfyNamespace + ':' + event.task_id) : undefined, terminal, progress });
    }
    msg.receipt = digest(this.#ntfyNamespace + ':' + key);
    const at = event.at ?? Date.now();
    const persistent = IMPORTANT.has(event.type);
    const entry = {
      key, destination: digest(url), event_id: event.event_id, type: event.type, task_id: event.task_id,
      input_id: event.input?.input_id, msg, attempt: 0, nextAt: Date.now(),
      collapse: event.quota?.bucket_id ? 'quota:' + event.agent + ':' + event.quota.bucket_id
        : terminal && event.task_id ? 'terminal:' + event.task_id : null,
      expiresAt: Math.min(at + (persistent ? 12 * 3600_000 : 5 * 60_000), event.input?.expires_at ?? Infinity),
    };
    if (persistent) {
      // Keep room for new failures and approvals without growing state indefinitely.
      for (const [oldKey, old] of this.#ntfyOutbox) {
        if (old.expiresAt <= Date.now() || (entry.collapse && old.collapse === entry.collapse)) this.#ntfyOutbox.delete(oldKey);
      }
      if (this.#ntfyOutbox.size >= OUTBOX_LIMIT) {
        const oldKey = this.#ntfyOutbox.keys().next().value;
        this.#ntfyOutbox.delete(oldKey);
        this.#recordDelivery({ channel: 'ntfy', ok: false, error: 'OUTBOX_CAPACITY' });
      }
      this.#ntfyOutbox.set(key, entry);
      try { this.#save(); }
      catch {
        this.#ntfyOutbox.delete(key);
        return { channel: 'ntfy', ok: false, error: 'OUTBOX_WRITE_FAILED' };
      }
    }
    return this.#sendNtfy(entry, persistent);
  }

  async #sendNtfy(entry, persistent, recovering = false) {
    const { key, event_id, type } = entry;
    if (this.#closed || this.#ntfyActive.has(key)) return { channel: 'ntfy', skipped: true };
    if (this.#dedupe.has(key)) {
      if (this.#ntfyOutbox.delete(key)) {
        try { this.#save(); } catch {}
      }
      return null;
    }
    this.#ntfyActive.add(key);
    try {
      const url = this.#env.WORKBENCH_NTFY_URL?.trim();
      const token = readSecretSetting(this.#env, 'WORKBENCH_NTFY_TOKEN', 'WORKBENCH_NTFY_TOKEN_FILE');
      const current = () => entry.expiresAt > Date.now() && (!persistent || this.#ntfyOutbox.get(key) === entry)
        && this.#ntfyCurrent(entry);
      let outcome = { ok: false, skipped: true, error: 'SUPERSEDED' };
      if (url && digest(url) === entry.destination && current()) {
        const request = (() => { try { return ntfyRequest(url, token, entry.msg); } catch { return null; } })();
        outcome = request ? await this.#postWithRetry(request.endpoint, request.init, 'ntfy', {
          current, requireReceipt: this.#env.WORKBENCH_NTFY_REQUIRE_RECEIPT === '1',
          ...(recovering || entry.msg.progress ? { attempts: 1 } : {}),
        }) : { ok: false, skipped: true, error: 'invalid_ntfy_url' };
      }
      if (outcome.ok) this.#markDedupe(key);
      if (persistent) {
        if (outcome.ok || outcome.skipped || (outcome.status >= 400 && outcome.status < 500 && outcome.status !== 429)
          || entry.attempt >= RECOVERY_DELAYS.length) {
          this.#ntfyOutbox.delete(key);
        } else {
          entry.nextAt = Date.now() + RECOVERY_DELAYS[entry.attempt++];
        }
      }
      const result = { channel: 'ntfy', event_id, type, authenticated: Boolean(token), ticket_link_sent: Boolean(entry.msg.url), ...outcome };
      let stateChange;
      if (outcome.ok) {
        if (this.#outage?.announced) stateChange = 'service.recovered';
        this.#outage = null;
      } else if (!outcome.skipped && !['notification.test', 'service.recovered'].includes(type)) {
        this.#outage ??= { failures: 0, announced: false };
        this.#outage.failures++;
        if (this.#outage.failures >= 2 && !this.#outage.announced) {
          this.#outage.announced = true;
          stateChange = 'service.degraded';
        }
      }
      this.#recordDelivery(result);
      if (stateChange) this.#onNtfyState(stateChange);
      return result;
    } finally {
      this.#ntfyActive.delete(key);
      this.#scheduleNtfy();
    }
  }

  async dispatch(event, options) {
    if (this.#closed || !event) return [];
    const work = (async () => {
      const now = Date.now();
      const matching = this.#subscriptions.filter(sub => matchesSubscription(sub, event, now));
      const [subResults, directResults] = await Promise.all([
        Promise.all(matching.map(sub => this.#deliverSubscription(sub, event))),
        this.#deliverDirectChannels(event, options),
      ]);
      return [...subResults, ...directResults];
    })();
    this.#inFlight.add(work);
    try { return await work; }
    finally { this.#inFlight.delete(work); }
  }

  async flush(timeoutMs = 3000) {
    if (!this.#inFlight.size) return;
    let timer;
    try {
      await Promise.race([
        Promise.allSettled([...this.#inFlight]),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async sendFileNotice({ title, body, url, attach, filename, attachType, attachSize, attachExpires, tags = ['page_facing_up'] } = {}) {
    if (this.#closed) return { sent: false, reason: 'closed' };
    const env = this.#env;
    if (env?.WORKBENCH_DISABLE_PUSH === '1') return { sent: false, reason: 'disabled' };
    const ntfyUrl = env.WORKBENCH_NTFY_URL?.trim();
    const ntfyToken = readSecretSetting(env, 'WORKBENCH_NTFY_TOKEN', 'WORKBENCH_NTFY_TOKEN_FILE');
    if (!ntfyUrl || !ntfyToken || !isTrustedPrivateNtfyTarget(ntfyUrl, ntfyToken, env)) {
      return { sent: false, reason: 'untrusted_or_unconfigured_ntfy' };
    }
    let req;
    try {
      req = ntfyRequest(ntfyUrl, ntfyToken, { title, body, url, attach, filename, attachType, attachSize, attachExpires, receipt: randomBytes(32).toString('hex'), tags });
    } catch {
      return { sent: false, reason: 'invalid_ntfy_url' };
    }
    const outcome = await this.#postWithRetry(req.endpoint, req.init, 'ntfy', { requireReceipt: this.#env.WORKBENCH_NTFY_REQUIRE_RECEIPT === '1' });
    return { sent: Boolean(outcome.ok), status: outcome.status ?? null, ...(outcome.error ? { error: outcome.error } : {}) };
  }

  async sendTest(event) {
    const results = await this.dispatch(event);
    return {
      tested_at: Date.now(),
      configured_channels: this.configuredChannels(),
      subscriptions_count: this.#subscriptions.length,
      deliveries: results,
    };
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#ntfyTimer);
    for (const [timer, resolve] of this.#timers) { clearTimeout(timer); resolve(); }
    this.#timers.clear();
  }
}
