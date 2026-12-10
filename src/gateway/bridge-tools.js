import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { WorkbenchError } from './bridge-client.js';

export const PREVIEW_UI_URI = 'ui://workbench/preview.html';
export const PREVIEW_MIME_TYPE = 'text/html;profile=mcp-app';

export function buildPreviewResourceMeta(publicBaseUrl = '') {
  const resourceDomains = [];
  if (publicBaseUrl) {
    try { resourceDomains.push(new URL(publicBaseUrl).origin); } catch {}
  }
  return {
    ui: {
      prefersBorder: true,
      csp: {
        connectDomains: [],
        resourceDomains,
      },
    },
    'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'Workbench Artifact Preview：在对话内嵌查看本机 Agent 生成的原图、多图缩略图切换、1:1 缩放、文档/代码预览、原件下载与快捷反馈讨论。',
    'openai/widgetCSP': {
      connect_domains: [],
      resource_domains: resourceDomains,
    },
  };
}

function globToRegExp(pattern) {
  const escaped = String(pattern || '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function classifyPreviewKind(mimeType, name) {
  const m = String(mimeType || '').toLowerCase();
  const n = String(name || '').toLowerCase();
  if (m.startsWith('image/') || n.endsWith('.svg')) return 'image';
  if (/\.(pdf|docx|xlsx|pptx)$/.test(n)) return 'document';
  if (m.startsWith('text/') || m.includes('json') || m.includes('yaml') || m.includes('javascript')
    || /\.(md|txt|log|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|c|cpp|h|css|html|xml|yml|yaml|toml|ini|sh|ps1|sql|diff|patch|csv)$/.test(n)) {
    return 'text';
  }
  return 'binary';
}

const agent = z.enum(['dsh', 'agy', 'codex', 'gemini', 'chatgpt']);
const supportedAgents = new Set(agent.options);
const webAgent = z.enum(['gemini', 'chatgpt']);
const webModes = {
  gemini: ['deep_research', 'canvas', 'image_create', 'search', 'guided_learning'],
  chatgpt: ['temporary'],
};
const webMode = z.enum(['deep_research', 'canvas', 'image_create', 'search', 'guided_learning', 'temporary']);
const attachments = z.array(z.string().min(1).max(4096).refine(p => Boolean(p.trim()))).max(10);
const id = z.string().regex(/^[a-z0-9-]{1,128}$/);
const value = z.string().trim().min(1).max(256);
const text = z.string().min(1).max(100000).refine(input => Boolean(input.trim()), 'text 不能为空白。');
const requestId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);
const permissionMode = z.enum(['read_only', 'plan', 'normal', 'accept_edits', 'guardian', 'full']);
const deliveryMode = z.enum(['auto', 'queue', 'steer', 'interrupt', 'reject']);
const sessionMode = z.enum(['auto', 'continue', 'new']);
const handoffMode = z.enum(['auto', 'file', 'inline']);
const maxChars = z.number().int().min(1).max(48000).default(6000);

function enrichPublicLinks(value, publicBaseUrl) {
  if (!publicBaseUrl || !value || typeof value !== 'object') return value;
  const base = publicBaseUrl.replace(/\/+$/, '');
  const walk = node => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = walk(v);
    const rel = typeof out.interaction_path === 'string' ? out.interaction_path
      : typeof out.approval_path === 'string' ? out.approval_path : null;
    if (rel && rel.startsWith('/a/')) {
      if (!out.interaction_url) out.interaction_url = base + rel;
      if (out.approval_path && !out.approval_url) out.approval_url = base + out.approval_path;
    }
    return out;
  };
  return walk(value);
}
const outputCap = 100000;
const readOnly = { readOnlyHint: true };
const invalid = message => new WorkbenchError('INVALID_ARGUMENTS', message);

function checkWebMode(agentId, mode) {
  if (mode !== undefined && !webModes[agentId]?.includes(mode)) throw invalid('web_mode 与所选 Agent 不匹配。');
}

function requireSupportedAgent(agentId) {
  if (!supportedAgents.has(agentId)) throw new WorkbenchError('AGENT_UNSUPPORTED', '此桥接未启用该 Agent。');
}

function normalizeApproveDecision(raw) {
  const map = {
    approve: 'approve',
    accept: 'approve',
    allow_once: 'approve',
    approve_session: 'approve_session',
    acceptForSession: 'approve_session',
    allow_always: 'approve_session',
    approve_rule: 'approve_rule',
    deny: 'deny',
    decline: 'deny',
    reject_once: 'deny',
    cancel: 'cancel',
  };
  return map[raw] ?? raw;
}

function compactObservability(obs, full = false, { ultra = false } = {}) {
  if (!obs || typeof obs !== 'object' || full) return obs;
  if (ultra) {
    return {
      native_continuity: obs.native_continuity,
      confirmed_compactions: obs.confirmed_compactions ?? 0,
      ...(obs.latest_event ? { latest_kind: obs.latest_event.kind, latest_at: obs.latest_event.at ?? null } : {}),
      ...(obs.cache ? {
        cached_read_tokens: obs.cache.cached_read_tokens ?? null,
        cache_hit_ratio: obs.cache.cache_hit_ratio ?? null,
      } : {}),
    };
  }
  const { events, ...rest } = obs;
  return {
    ...rest,
    ...(Array.isArray(events) && events.length ? { events_count: events.length } : {}),
  };
}

function compactAgentView(agentRow, full = false) {
  if (!agentRow || typeof agentRow !== 'object' || full) return agentRow;
  const out = { ...agentRow };
  if (Array.isArray(out.models)) {
    if (out.models.length) {
      const def = out.models.find(m => m?.default)?.id ?? out.models[0]?.id ?? null;
      out.models = out.models.map(m => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
      if (def) out.default_model = def;
    } else {
      delete out.models;
    }
  }
  if (Array.isArray(out.options)) {
    if (out.options.length) {
      out.options = out.options.map(opt => ({
        id: opt.id,
        current: opt.current,
        choices_count: Array.isArray(opt.choices) ? opt.choices.length : 0,
      }));
    } else {
      delete out.options;
    }
  }
  if (out.capabilities && typeof out.capabilities === 'object') delete out.capabilities;
  if (Array.isArray(out.native_commands) && out.native_commands.length) {
    const highCost = out.native_commands.filter(c => c?.cost_tier === 'high' && c?.name).map(c => c.name);
    out.native_commands = out.native_commands.map(c => (typeof c === 'string' ? c : c?.name)).filter(Boolean);
    if (highCost.length) out.high_cost_commands = highCost;
  }
  if (Array.isArray(out.native_skills) && out.native_skills.length) {
    out.native_skills = out.native_skills.map(s => (typeof s === 'string' ? s : s?.name)).filter(Boolean);
  }
  if (out.quota_meta && typeof out.quota_meta === 'object') {
    const { note, ...restMeta } = out.quota_meta;
    out.quota_meta = restMeta;
  }
  if (out.prompt_limit !== undefined) delete out.prompt_limit;
  if (out.web === false) delete out.web;
  if (out.process_metrics && !out.process_metrics.spawns && !out.process_metrics.active_connections) {
    delete out.process_metrics;
  }
  if (out.quota?.cost && Array.isArray(out.quota.cost.days) && out.quota.cost.days.length > 3) {
    out.quota = {
      ...out.quota,
      cost: {
        ...out.quota.cost,
        days_count: out.quota.cost.days.length,
        days: out.quota.cost.days.slice(-3),
      },
    };
  }
  return out;
}

function compactProjects(projects, full = false) {
  if (!Array.isArray(projects) || full) return { projects };
  const mapped = projects.map(p => {
    if (!p || typeof p !== 'object') return p;
    const { planner, executor, lastSessions, ...rest } = p;
    return rest;
  });
  if (mapped.length <= 8) return { projects: mapped };
  const scored = projects.map((raw, idx) => ({
    item: mapped[idx],
    score: (raw?.project_id === 'local' ? 1000 : 0) + (raw?.lastSessions && Object.keys(raw.lastSessions).length ? 100 : 0) + (raw?.defaults && Object.keys(raw.defaults).length ? 50 : 0),
  }));
  scored.sort((a, b) => b.score - a.score);
  return {
    projects: scored.slice(0, 8).map(s => s.item),
    projects_total: projects.length,
    projects_truncated: true,
  };
}

function stripEmpty(obj, keepKeys = new Set()) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (keepKeys.has(k)) { out[k] = v; continue; }
    if (v === null || v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    out[k] = v;
  }
  return out;
}

function compactSessionView(session, full = false) {
  if (!session || typeof session !== 'object' || full) return session;
  const out = { ...session };
  if (out.context_observability) out.context_observability = compactObservability(out.context_observability, false, { ultra: true });
  if (out.resume_command) delete out.resume_command;
  if (out.effective_permissions && typeof out.effective_permissions === 'object') {
    out.effective_permissions = out.effective_permissions.permission_mode ?? out.permission_mode ?? out.effective_permissions;
  }
  return stripEmpty(out, new Set(['session_id', 'agent', 'title', 'run_state', 'last_task_at']));
}

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function compactTaskView(task, full = false, { inboxList = false } = {}) {
  if (!task || typeof task !== 'object' || full) return task;
  const out = { ...task };
  if (out.effective_permissions && typeof out.effective_permissions === 'object') {
    out.effective_permissions = out.effective_permissions.permission_mode ?? out.permission_mode ?? out.effective_permissions;
  }
  if (inboxList) {
    const terminal = TERMINAL_TASK_STATUSES.has(out.status);
    if (terminal) {
      delete out.progress;
      delete out.context_observability;
      delete out.context_usage;
      delete out.config_sources;
      delete out.delivery;
      delete out.started_at;
      delete out.effective_permissions;
      if (out.stage === out.status) delete out.stage;
      if (out.usage_summary && out.usage) delete out.usage;
      if (Array.isArray(out.changed_files)) {
        if (out.changed_files.length) {
          out.changed_files_count = out.changed_files.length;
          out.changed_files_sample = out.changed_files.slice(0, 3);
        }
        delete out.changed_files;
      }
      if (out.result && typeof out.result.text === 'string' && out.result.text.length > 140) {
        out.result = { ...out.result, text: out.result.text.slice(0, 139) + '…', truncated: true };
      }
    } else if (out.progress && typeof out.progress === 'object' && !webModes[out.agent]) {
      out.progress = stripEmpty({
        elapsed_ms: out.progress.elapsed_ms,
        liveness: out.progress.liveness?.state ?? out.progress.liveness,
        stage_summary: out.progress.latest_stage_summary ?? out.progress.stage_summary,
        last_activity_at: out.progress.last_activity_at,
      });
      delete out.context_observability;
    }
    return stripEmpty(out, new Set(['task_id', 'session_id', 'agent', 'status']));
  }
  if (out.context_observability) out.context_observability = compactObservability(out.context_observability, false);
  return stripEmpty(out, new Set(['task_id', 'session_id', 'agent', 'status', 'events', 'next_seq', 'has_more', 'result']));
}

function compactNotificationList(data, full = false) {
  if (!data || typeof data !== 'object' || full || !Array.isArray(data.notifications)) return data;
  return {
    ...data,
    notifications: data.notifications.map(n => {
      if (!n || typeof n !== 'object') return n;
      const { dedupe_key, coalesce_key, ...rest } = n;
      if (rest.interaction_url && rest.interaction_path) delete rest.interaction_path;
      if (typeof rest.result_preview === 'string' && rest.result_preview.length > 100) {
        rest.result_preview = rest.result_preview.slice(0, 99) + '…';
      }
      return rest;
    }),
  };
}

async function recentSessions(request, { agent, project_id, limit, detail = 'compact' }) {
  const full = detail === 'full';
  const deadline = Date.now() + 48000;
  const { sessions } = await request('/api/sessions', { query: { project_id, include_native: 1 } });
  const filtered = sessions.filter(session => supportedAgents.has(session.agent) && (!agent || session.agent === agent));
  if (filtered.length === 0) return { sessions: [] };
  if (filtered.every(session => Object.hasOwn(session, 'last_task_at'))) {
    const sorted = [...filtered].sort((a, b) => (b.last_task_at ?? -1) - (a.last_task_at ?? -1));
    return { sessions: sorted.slice(0, limit).map(s => compactSessionView(s, full)) };
  }
  const remaining = new Map(filtered.map(session => [session.session_id, session]));
  const results = [];
  let offset = 0;
  while (remaining.size && results.length < limit) {
    const budget = deadline - Date.now();
    if (budget <= 0) throw new WorkbenchError('WORKBENCH_TIMEOUT', '读取最近会话超时。');
    const page = await request('/api/tasks', {
      query: { limit: 200, offset, output_limit: 0 }, timeout: Math.min(budget, 8000),
    });
    for (const task of page.tasks) {
      const session = remaining.get(task.session_id);
      if (!session) continue;
      results.push({ ...session, last_task_at: task.created_at });
      remaining.delete(task.session_id);
      if (results.length === limit) break;
    }
    const next = page.next_offset;
    if (next === null || !remaining.size || results.length === limit) break;
    if (!Number.isSafeInteger(next) || next <= offset) {
      throw new WorkbenchError('WORKBENCH_INVALID_RESPONSE', 'Workbench 返回的任务分页游标无效。');
    }
    offset = next;
  }
  const unused = [...remaining.values()].reverse().slice(0, limit - results.length);
  return { sessions: [...results, ...unused.map(session => ({ ...session, last_task_at: null }))].map(s => compactSessionView(s, full)) };
}

function recentMessages(messages, turns, budget) {
  const selected = [];
  let shownTurns = 0;
  for (let index = messages.length - 1; index >= 0 && budget > 0; index--) {
    const { role, text = '', ...metadata } = messages[index];
    const folded = role === 'tool' && text.length > 240;
    const display = folded ? '[工具输出已折叠，共 ' + text.length + ' 字符]' : text;
    const tail = display.slice(-budget);
    selected.push({ ...metadata, role, text: tail,
      ...(folded ? { folded: true } : {}), ...(tail.length < display.length ? { truncated: true } : {}) });
    budget -= tail.length;
    if (role === 'user' && ++shownTurns === turns) break;
  }
  return { messages: selected.reverse(), total_messages: messages.length,
    truncated: selected.length < messages.length || selected.some(item => item.folded || item.truncated) };
}

function resultWindow(result, offset, maxChars) {
  if (!result) return null;
  const paged = result.offset === offset;
  const text = paged ? result.text : result.text.slice(offset, offset + maxChars);
  const end = offset + text.length;
  const available = paged ? result.length : Math.min(result.length, outputCap);
  return { text, length: result.length, offset, available_length: available, truncated: end < result.length,
    next_offset: text.length && end < available ? end : null };
}

const taskPath = id => '/api/tasks/' + id;

function withControlReceipt(result, action, targetTaskId, text) {
  const method = result.delivery_applied;
  return {
    ...result,
    control_receipt: {
      action,
      target_task_id: targetTaskId,
      instruction_preview: cleanControlPreview(text),
      ...(result.task_id ? { result_task_id: result.task_id } : {}),
      ...(result.status ? { status: result.status } : {}),
      ...(method ? { delivery_applied: method } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    },
  };
}

function cleanControlPreview(text) {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length <= 120 ? line : line.slice(0, 119) + '…';
}
const sessionPath = id => '/api/sessions/' + id;
const afterSeq = z.number().int().nonnegative().default(0);

function taskEvents(request, path, after_seq, limit) {
  return request(path + '/events', { query: { after_seq, limit } });
}

export const tools = {
  workbench_overview: {
    description: '查看 Workbench 健康、运行指标、三端 Agent 能力/额度/默认配置、项目列表及可选收件箱。',
    inputSchema: z.strictObject({
      project_id: id.optional(),
      probe_native: z.boolean().default(false).describe('主动探测 ACP 选项（会建空会话）。'),
      include_quota: z.boolean().default(true).describe('返回缓存额度（SWR 异步刷新）。'),
      include_inbox: z.boolean().default(false).describe('附带待办/运行中收件箱。'),
      detail: z.enum(['compact', 'full']).default('compact').describe('compact 精简；full 展开全部。'),
    }),
    async run(request, { project_id, probe_native, include_quota, include_inbox, detail }) {
      const full = detail === 'full';
      // Prefer single-shot /api/overview (1 HTTP call); fall back to legacy multi-call on older Workbench builds
      let raw = null;
      try {
        const candidate = await request('/api/overview', {
          query: {
            project_id,
            probe: probe_native ? 1 : 0,
            quota: include_quota ? 1 : 0,
            include_inbox: include_inbox ? 1 : 0,
          },
          timeout: 48000,
        });
        if (candidate && Array.isArray(candidate.projects) && Array.isArray(candidate.agents) && candidate.agents.every(Boolean)) {
          raw = candidate;
        }
      } catch (err) {
        if (!(err instanceof WorkbenchError) || err.payload?.http_status !== 404) throw err;
      }
      if (!raw) {
        const calls = [
          request('/api/health', { query: { project_id } }),
          request('/api/projects'),
          ...agent.options.map(a => request('/api/agents', {
            query: { agent: a, project_id, probe: probe_native ? 1 : 0, ...(include_quota ? { quota: 1 } : {}) }, timeout: 48000,
          })),
        ];
        if (include_inbox) calls.push(request('/api/inbox'));
        const [health, projects, ...rest] = await Promise.all(calls);
        const inbox = include_inbox ? rest.pop() : undefined;
        raw = {
          status: health.status,
          runtime_metrics: health.runtime_metrics,
          agents: rest.flatMap(data => data.agents),
          projects: projects.projects,
          ...(inbox ? { inbox } : {}),
        };
      }
      const projSlice = compactProjects(raw.projects, full);
      const agentsOut = (raw.agents || [])
        .filter(a => a && supportedAgents.has(a.id ?? a.agent))
        .map(a => compactAgentView(a, full));
      let inboxOut = raw.inbox;
      if (!full && inboxOut && typeof inboxOut === 'object') {
        inboxOut = { ...inboxOut };
        for (const key of ['running', 'queued']) {
          if (Array.isArray(inboxOut[key])) inboxOut[key] = inboxOut[key].map(t => compactTaskView(t, false, { inboxList: true }));
        }
        if (Array.isArray(inboxOut.recent_completed)) {
          const total = inboxOut.recent_completed.length;
          inboxOut.recent_completed = inboxOut.recent_completed.slice(0, 5).map(t => compactTaskView(t, false, { inboxList: true }));
          if (total > 5) inboxOut.recent_completed_total = total;
        }
      }
      return {
        health: raw.status ?? raw.health ?? 'ok',
        ...(raw.runtime_metrics ? { runtime_metrics: raw.runtime_metrics } : {}),
        agents: agentsOut,
        ...projSlice,
        ...(inboxOut ? { inbox: inboxOut } : {}),
      };
    },
  },
  workbench_sessions: {
    description: '列出、读取、导入、压缩、原生分支(fork)或配置 Workbench 会话。fork 支持 AGY(session/fork) 与 Codex(thread/fork) 低成本建分支并保护主会话缓存；web_list/web_read/import 管理网页历史。',
    inputSchema: z.strictObject({
      action: z.enum(['list', 'read', 'import', 'compact', 'fork', 'configure', 'web_list', 'web_read']),
      agent: agent.optional(),
      project_id: id.optional(),
      session_id: id.optional(),
      title: z.string().min(1).max(120).optional().describe('fork 新分支会话的可选标题。'),
      conversation_url: z.string().trim().url().max(4096).optional()
        .describe('用于 import 或 web_read。传原生 Gemini/ChatGPT 会话 URL。'),
      conversation_id: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/).optional().describe('web_read 可用原生网页 ID 和 agent 定位。'),
      hydrate: z.boolean().optional().describe('按 URL 导入时默认补全网页历史，false 只绑定会话。'),
      save_to_workspace: z.boolean().optional().describe('web_read 时将历史另存到指定工作区。'),
      download_artifacts: z.boolean().optional().describe('web_read 时下载上游支持的网页产物。'),
      task_id: id.optional().describe('read 时附带任务事件。'),
      option_id: z.string().trim().min(1).max(64).optional().describe('configure 选项 ID（省略则仅读取）。'),
      option_value: z.string().max(256).optional().describe('configure 新值。'),
      after_seq: afterSeq,
      limit: z.number().int().min(1).max(50).default(15),
      turns: z.number().int().min(1).max(20).default(3),
      max_chars: maxChars,
      detail: z.enum(['compact', 'full']).default('compact'),
    }),
    async run(request, args) {
      if (args.conversation_url !== undefined && !['import', 'web_read'].includes(args.action)) {
        throw invalid('conversation_url 仅用于 import 或 web_read。');
      }
      if (args.hydrate !== undefined && (args.action !== 'import' || !args.conversation_url)) {
        throw invalid('hydrate 仅用于按 URL 导入。');
      }
      if (args.action !== 'web_read' && [args.conversation_id, args.save_to_workspace, args.download_artifacts].some(v => v !== undefined)) {
        throw invalid('conversation_id、save_to_workspace 和 download_artifacts 仅用于 web_read。');
      }
      if (args.action === 'web_list' || args.action === 'web_read') {
        if (args.agent && !webAgent.options.includes(args.agent)) throw invalid('网页历史仅支持 gemini 或 chatgpt。');
        if (args.action === 'web_list') return request('/api/web/conversations', {
          query: { provider: args.agent ?? 'all', limit: args.limit }, timeout: 60000,
        });
        if (Boolean(args.conversation_url) === Boolean(args.conversation_id) || (args.conversation_id && !args.agent)) {
          throw invalid('web_read 需要 conversation_url，或同时提供 conversation_id 和 agent。');
        }
        const { messages, ...detail } = await request('/api/web/conversations/read', { method: 'POST', timeout: 90000,
          body: { provider: args.agent, conversation_url: args.conversation_url, conversation_id: args.conversation_id,
            project_id: args.project_id, save_to_workspace: args.save_to_workspace, download_artifacts: args.download_artifacts } });
        return { ...detail, ...recentMessages(messages, args.turns, args.max_chars) };
      }
      if (args.action === 'list') return recentSessions(request, args);
      if (args.action === 'import') {
        if (!args.agent) throw invalid('import 需要 agent。');
        const imported = await request('/api/sessions/import', { method: 'POST', timeout: args.conversation_url ? 90000 : 48000,
          body: { agent: args.agent, project_id: args.project_id,
            ...(args.conversation_url !== undefined ? { conversation_url: args.conversation_url } : {}),
            ...(args.hydrate !== undefined ? { hydrate: args.hydrate } : {}) } });
        if (args.conversation_url !== undefined && !imported?.session?.session_id) {
          throw new WorkbenchError('WORKBENCH_WEB_IMPORT_UNAVAILABLE', '本机 Workbench 尚未加载网页会话导入功能。');
        }
        return imported;
      }
      if (!args.session_id) throw invalid(`${args.action} 需要 session_id。`);
      const path = sessionPath(args.session_id);
      if (args.action === 'compact') return request(path + '/compact', { method: 'POST', timeout: 160000 });
      if (args.action === 'fork') {
        return request(path + '/fork', { method: 'POST', timeout: 30000, body: { ...(args.title ? { title: args.title } : {}) } });
      }
      if (args.action === 'configure') {
        if (args.option_id === undefined) return request(path + '/options', { timeout: 48000 });
        if (args.option_value === undefined) throw invalid('configure 修改选项需要 option_value。');
        return request(path + '/options', { method: 'POST', timeout: 48000, body: { id: args.option_id, value: args.option_value } });
      }

      const { messages, ...detail } = await request(path, { timeout: 48000 });
      requireSupportedAgent(detail.session.agent);
      const history = { ...detail, ...recentMessages(messages, args.turns, args.max_chars) };
      if (!args.task_id) return history;
      const task = taskPath(args.task_id);
      const { session_id } = await request(task, { query: { output_limit: 0 } });
      if (session_id !== args.session_id) throw invalid('task_id 不属于指定会话。');
      const { events, next_seq, has_more } = await taskEvents(request, task, args.after_seq, args.limit);
      return { ...history, events, next_seq, has_more };
    },
  },
  workbench_dispatch: {
    description: '派发本机或网页 Agent 任务，支持本地图片原生视觉附件、AGY 原生斜杠命令(command)、Codex 快速档(service_tier=fast)/原生技能(skills)/原生评审(review)及网页模式。action=council 创建多 Agent 会诊。普通任务用 session_id 接续。',
    inputSchema: z.strictObject({
      action: z.enum(['dispatch', 'council']).optional(),
      agent: agent.optional(),
      text: text.optional().describe('任务指令；仅 Codex 使用原生 review 参数时可省略。'),
      command: z.string().min(1).max(64).optional().describe('仅 AGY：调用实装的原生斜杠命令/技能（如 plan/code-review/grill-me/goal/boost/swarm）。'),
      service_tier: z.enum(['default', 'fast']).optional().describe('仅 Codex：按回合选择标准档(default)或快速档(fast)，不改会话默认档。'),
      skills: z.array(z.string().min(1).max(80)).min(1).max(8).optional().describe('仅 Codex：按名称挂载已安装的原生 Codex Skill。'),
      review: z.strictObject({
        type: z.enum(['uncommittedChanges', 'baseBranch', 'commit', 'custom']),
        branch: z.string().min(1).max(120).optional(),
        sha: z.string().min(4).max(64).optional(),
        title: z.string().min(1).max(120).optional(),
        instructions: z.string().min(1).max(4000).optional(),
      }).optional().describe('仅 Codex：触发原生 review/start 代码评审（未提交改动/对比分支/指定提交/自定义说明）。'),
      members: z.array(z.union([agent, z.strictObject({
        agent, role: z.string().min(1).max(40).optional(), model: value.optional(),
        reasoning_effort: value.optional(), web_mode: webMode.optional(), prompt_suffix: text.optional(),
      })])).min(1).max(6).optional().describe('仅 Council，省略使用 ChatGPT 和 Gemini。'),
      synthesize_by: z.union([agent, z.strictObject({
        agent, model: value.optional(), reasoning_effort: value.optional(), prompt: text.optional(),
        permission_mode: permissionMode.optional(),
      })]).optional().describe('仅 Council，可选综合 Agent。'),
      attachments: attachments.optional().describe('工作区或 Workbench 目录内的本地文件路径，最多 10 个。'),
      project_id: id.optional().describe('项目 ID（支持内置独立临时区 scratch）。'),
      cwd: z.string().min(1).max(4096).refine(input => Boolean(input.trim()), 'cwd 不能为空白。').optional().describe('工作区绝对路径，须符合服务端配置的范围。'),
      session_id: id.optional(),
      source_session_id: id.optional().describe('跨会话/跨 Agent 交接来源会话 ID。'),
      source_task_id: id.optional(),
      model: value.optional(),
      reasoning_effort: value.optional(),
      web_mode: webMode.optional().describe('Gemini 支持 deep_research/canvas/image_create/search/guided_learning，ChatGPT 支持 temporary。以网页实际可用为准。'),
      research_plan_approval: z.enum(['auto', 'manual']).optional().describe('仅 Gemini deep_research，manual 使用 workbench_control approve 确认研究计划。'),
      permission_mode: permissionMode.optional().describe('权限档位，省略按四层继承。'),
      sandbox: z.boolean().optional(),
      delivery: deliveryMode.optional().describe('忙碌策略：auto/queue/steer/interrupt/reject。'),
      fallback: z.enum(['queue', 'reject']).optional(),
      session_mode: sessionMode.optional().describe('auto/continue/new。'),
      new_session: z.boolean().optional(),
      handoff_mode: handoffMode.optional(),
      handoff_file: z.string().min(1).max(256).optional(),
      wait_ms: z.number().int().min(0).max(25000).optional(),
      title: z.string().min(1).max(120).optional(),
      worktree: z.union([z.boolean(), z.string().min(1).max(40)]).optional().describe('为 Git 新会话建隔离 worktree。'),
      resource_scope: z.string().min(1).max(256).optional().describe('锁范围：workspace(默认)/read/none/session/isolated/path:<子路径>/自定义名。'),
      app_data_dir: z.enum(['antigravity', 'antigravity-cli']).optional().describe('AGY 新会话归属库（antigravity 为 IDE 可见）。'),
      notify: z.union([z.enum(['normal', 'minimal', 'silent', 'no_progress']), z.record(z.string(), z.unknown())]).optional(),
      client_request_id: requestId.optional(),
      dry_run: z.boolean().optional(),
    }),
    async run(request, { dry_run, action, members, synthesize_by, ...args }) {
      if (action === 'council') {
        const { text, project_id, cwd, source_session_id, source_task_id, attachments, wait_ms, notify, ...other } = args;
        if (!text) throw invalid('Council 需要 text 议题。');
        if (Object.values(other).some(v => v !== undefined)) throw invalid('Council 只接受议题、成员、综合 Agent、工作区、来源、附件、等待及通知参数。');
        for (const member of members ?? []) {
          if (typeof member === 'object') checkWebMode(member.agent, member.web_mode);
        }
        if (dry_run) return { dry_run: true, valid: true, validation: 'schema' };
        return request('/api/web/council', { method: 'POST', timeout: Math.max(8000, (wait_ms ?? 0) + 12000),
          body: { text, project_id, cwd, source_session_id, source_task_id, attachments, wait_ms, notify, members, synthesize_by } });
      }
      if (!args.agent) throw invalid('普通派发需要 agent。');
      if (!args.text && !args.review) throw invalid('普通派发需要 text（或 Codex 原生 review）。');
      if (args.command !== undefined && args.agent !== 'agy') throw invalid('command 仅适用于 AGY。');
      if ((args.service_tier !== undefined || args.skills !== undefined || args.review !== undefined) && args.agent !== 'codex') {
        throw invalid('service_tier / skills / review 仅适用于 Codex。');
      }
      if (members !== undefined || synthesize_by !== undefined) throw invalid('members 和 synthesize_by 仅用于 Council。');
      checkWebMode(args.agent, args.web_mode);
      if (args.research_plan_approval !== undefined && args.web_mode !== 'deep_research') {
        throw invalid('research_plan_approval 仅适用于 Gemini deep_research。');
      }
      if (dry_run) return { dry_run: true, valid: true, validation: 'schema' };
      const client_request_id = args.client_request_id ?? randomUUID();
      try {
        const timeout = args.wait_ms ? Math.max(25000, args.wait_ms + 12000) : undefined;
        const accepted = await request('/api/tasks', {
          method: 'POST',
          body: { ...args, client_request_id },
          ...(timeout ? { timeout } : {}),
        });
        return { ...accepted, client_request_id };
      } catch (error) {
        if (error instanceof WorkbenchError) error.payload.client_request_id = client_request_id;
        throw error;
      }
    },
  },
  workbench_poll: {
    description: '用 task_id 查单任务、网页产物、增量进展（传入 after_seq 可按自己的游标读取），用 council_id 查会诊成员及综合结果，省略两者查看全局收件箱。',
    inputSchema: z.strictObject({
      task_id: id.optional(),
      council_id: id.optional(),
      after_seq: z.number().int().nonnegative().optional(),
      since_event_id: z.number().int().nonnegative().optional().describe('收件箱增量游标；无新事件且无活跃任务时仅返回极简摘要。'),
      limit: z.number().int().min(1).max(100).default(20),
      max_chars: maxChars,
      output_offset: z.number().int().nonnegative().default(0),
      mark_read: z.boolean().optional().describe('用户主动阅读时传 true 以延后重复进度推送。'),
      detail: z.enum(['compact', 'full']).default('compact'),
    }),
    async run(request, { task_id, council_id, after_seq, since_event_id, limit, max_chars, output_offset, mark_read, detail }, ctx) {
      const full = detail === 'full';
      if (council_id) {
        if (task_id || output_offset || after_seq || since_event_id !== undefined || mark_read) {
          throw invalid('会诊查询用 council_id 和 max_chars，成员分页及事件用其 task_id。');
        }
        return enrichPublicLinks(await request('/api/web/council/' + council_id, { query: { output_limit: max_chars } }), ctx?.publicBaseUrl);
      }
      if (!task_id) {
        const inbox = await request('/api/inbox', { query: { limit: Math.min(limit, 50) } });
        if (
          since_event_id !== undefined
          && typeof inbox?.last_event_id === 'number'
          && inbox.last_event_id <= since_event_id
          && !(inbox.running?.length || inbox.queued?.length || inbox.pending_approvals?.length || inbox.pending_questions?.length)
        ) {
          return {
            unchanged: true,
            last_event_id: inbox.last_event_id,
            running_count: 0,
            queued_count: 0,
            pending_approvals_count: 0,
            pending_questions_count: 0,
          };
        }
        if (!full && inbox && typeof inbox === 'object') {
          for (const key of ['running', 'queued']) {
            if (Array.isArray(inbox[key])) inbox[key] = inbox[key].map(t => compactTaskView(t, false, { inboxList: true }));
          }
          if (Array.isArray(inbox.recent_completed)) {
            const total = inbox.recent_completed.length;
            inbox.recent_completed = inbox.recent_completed.slice(0, 8).map(t => compactTaskView(t, false, { inboxList: true }));
            if (total > 8) inbox.recent_completed_total = total;
          }
        }
        const inboxOut = enrichPublicLinks(inbox, ctx?.publicBaseUrl);
        return { ...inboxOut, attention_summary: {
          running_count: inbox.running?.length ?? 0,
          queued_count: inbox.queued?.length ?? 0,
          needs_attention_count: (inbox.pending_approvals?.length ?? 0) + (inbox.pending_questions?.length ?? 0),
          recent_completed_count: inbox.recent_completed_total ?? inbox.recent_completed?.length ?? 0,
        } };
      }
      const query = { output_limit: max_chars, output_offset, ...(mark_read ? { user_read: 1 } : {}) };
      const path = taskPath(task_id);
      let task = await request(path, { query });
      requireSupportedAgent(task.agent);
      const page = await taskEvents(request, path, after_seq, limit);
      if (task.status !== page.status) task = await request(path, { query });
      if (output_offset && task.result && task.result.offset === undefined) {
        task = await request(path, { query: { output_limit: Math.min(output_offset + max_chars, outputCap) } });
      }
      const { events, next_seq, has_more } = page;
      const compacted = enrichPublicLinks(
        compactTaskView({ ...task, events, next_seq, has_more, result: resultWindow(task.result, output_offset, max_chars) }, full),
        ctx?.publicBaseUrl,
      );
      // Sequence belongs to the caller. An empty event page does not rule out a changed snapshot.
      return after_seq !== undefined && events?.length
        ? { ...compacted, delta: { has_changes: true, new_events_count: events.length } }
        : compacted;
    },
  },
  workbench_control: {
    description: '控制任务(steer/interrupt/approve/answer/cancel)、配置四层默认项与通知偏好(set_defaults/set_project_defaults，支持全局/按Agent/按项目及恢复默认)、管理项目共享待办(todos，不自动派发)或清理 worktree(cleanup_worktree)。',
    inputSchema: z.strictObject({
      task_id: id.optional(),
      action: z.enum(['steer', 'interrupt', 'approve', 'answer', 'cancel', 'set_defaults', 'set_project_defaults', 'todos', 'cleanup_worktree']),
      text: text.optional(),
      fallback: z.enum(['queue', 'reject']).optional(),
      input_id: id.optional(),
      choice: value.optional(),
      decision: value.optional(),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
      elicitation_action: z.enum(['accept', 'decline', 'cancel']).optional(),
      content: z.record(z.string(), z.unknown()).optional(),
      agent: agent.optional(),
      default_agent: z.union([agent, z.null()]).optional(),
      project_id: z.union([id, z.null()]).optional(),
      cwd: z.union([z.string().min(1).max(4096), z.null()]).optional(),
      model: z.union([value, z.null()]).optional(),
      reasoning_effort: z.union([z.string().max(64), z.null()]).optional(),
      permission_mode: z.union([permissionMode, z.null()]).optional(),
      delivery: z.union([deliveryMode, z.null()]).optional(),
      sandbox: z.union([z.boolean(), z.null()]).optional(),
      resource_scope: z.union([z.string().min(1).max(256), z.null()]).optional(),
      agy_app_data_dir: z.union([z.enum(['antigravity', 'antigravity-cli']), z.null()]).optional(),
      notifications: z.union([
        z.enum(['default', 'normal', 'recommended', 'completed_and_errors', 'results_only', 'no_progress', 'minimal', 'urgent', 'silent', 'off']),
        z.record(z.string(), z.unknown()),
        z.null(),
      ]).optional().describe('通知偏好：recommended/completed_and_errors/minimal/silent，或 {enabled_events, progress_mode: periodic/event/hybrid/off, progress_interval_min, silence_enabled, detail_enabled}。null 恢复默认。'),
      todo_action: z.enum(['list', 'upsert', 'delete']).optional(),
      todo_id: z.string().regex(/^[A-Za-z0-9_-]{3,40}$/).optional(),
      todo_status: z.enum(['to_discuss', 'confirmed', 'in_progress', 'verifying', 'done', 'deferred']).optional(),
      title: z.string().min(1).max(160).optional(),
      note: z.union([z.string().max(1000), z.null()]).optional(),
      session_id: id.optional(),
      force: z.boolean().optional(),
      client_request_id: requestId.optional(),
    }),
    async run(request, args) {
      const { task_id, action, text, fallback, input_id, choice, decision, answers, elicitation_action, content, client_request_id } = args;
      if (action === 'cleanup_worktree') {
        if (!args.project_id) throw invalid('cleanup_worktree 需要 worktree 的 project_id。');
        return request('/api/projects/' + args.project_id + '/worktree/cleanup', {
          method: 'POST',
          body: { force: Boolean(args.force) },
        });
      }
      if (action === 'todos') {
        const projId = args.project_id || 'local';
        const sub = args.todo_action || 'list';
        if (sub === 'list') return request('/api/projects/' + projId + '/todos', { query: { status: args.todo_status } });
        if (sub === 'delete') {
          if (!args.todo_id) throw invalid('删除待办需要 todo_id。');
          return request('/api/projects/' + projId + '/todos/' + args.todo_id, { method: 'DELETE' });
        }
        return request('/api/projects/' + projId + '/todos', {
          method: 'POST',
          body: {
            ...(args.todo_id ? { todo_id: args.todo_id } : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.todo_status !== undefined ? { status: args.todo_status } : {}),
            ...(args.note !== undefined ? { note: args.note } : {}),
            ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
            ...(args.task_id !== undefined ? { task_id: args.task_id } : {}),
          },
        });
      }
      if (action === 'set_defaults') {
        const body = {};
        if (args.agent) body.agent = args.agent;
        for (const key of ['project_id', 'cwd', 'model', 'reasoning_effort', 'permission_mode', 'delivery', 'sandbox', 'resource_scope', 'agy_app_data_dir', 'notifications']) {
          if (args[key] !== undefined) body[key] = args[key];
        }
        if (Object.keys(body).length === 0) throw invalid('set_defaults 需要 agent 或至少一项默认配置。');
        return request('/api/defaults', { method: 'POST', body });
      }
      if (action === 'set_project_defaults') {
        if (!args.project_id) throw invalid('set_project_defaults 需要 project_id。');
        const body = {};
        const perAgentKeys = ['model', 'reasoning_effort', 'permission_mode', 'delivery', 'sandbox', 'resource_scope', 'agy_app_data_dir'];
        const hasScopedConfig = [...perAgentKeys, 'notifications'].some(k => args[k] !== undefined);
        if (args.default_agent !== undefined) body.default_agent = args.default_agent;
        if (args.agent !== undefined) {
          if (args.default_agent === undefined && !hasScopedConfig) body.default_agent = args.agent;
          else body.agent = args.agent;
        }
        for (const key of [...perAgentKeys, 'notifications']) {
          if (args[key] !== undefined) body[key] = args[key];
        }
        return request('/api/projects/' + args.project_id + '/defaults', { method: 'POST', body });
      }
      if (!task_id) throw invalid(`${action} 需要 task_id。`);
      const path = taskPath(task_id);
      const task = await request(path, { query: { output_limit: 0 } });
      requireSupportedAgent(task.agent);
      if (action === 'cancel') return request(path + '/cancel', { method: 'POST' });
      if (action === 'steer') {
        if (!text) throw invalid('steer 需要非空 text。');
        const result = await request(path + '/steer', { method: 'POST', body: { text, fallback, client_request_id } });
        return withControlReceipt(result, action, task_id, text);
      }
      if (action === 'interrupt') {
        if (!text) throw invalid('interrupt 需要非空 text。');
        const result = await request('/api/tasks', {
          method: 'POST',
          body: {
            agent: task.agent,
            session_id: task.session_id,
            text,
            delivery: 'interrupt',
            client_request_id: client_request_id ?? randomUUID(),
          },
        });
        return withControlReceipt(result, action, task_id, text);
      }
      if (action === 'approve') {
        const resolved = normalizeApproveDecision(decision ?? choice);
        if (!input_id || !resolved) throw invalid('approve 需要 input_id 和 decision/choice。');
        return request(path + '/approve', { method: 'POST', body: { input_id, decision: resolved } });
      }
      if (action === 'answer') {
        if (!input_id) throw invalid('answer 需要 input_id。');
        return request(path + '/answer', {
          method: 'POST',
          body: { input_id, answers, action: elicitation_action, content },
        });
      }
      throw invalid('未知控制操作: ' + action);
    },
  },
  workbench_notifications: {
    description: '查看(list)、详情(detail)、确认已读(ack)、推送与订阅状态(status)或发送不启动 Agent 的明确标记测试通知(test_push)。',
    inputSchema: z.strictObject({
      action: z.enum(['list', 'detail', 'ack', 'status', 'test_push']).default('list'),
      consumer: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/).default('dot'),
      after_event_id: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(100).default(20),
      coalesce: z.boolean().default(true),
      include_acked: z.boolean().default(false),
      types: z.array(z.string().min(1).max(64)).max(10).optional(),
      event_id: z.number().int().positive().optional(),
      up_to_event_id: z.number().int().nonnegative().optional(),
      event_ids: z.array(z.number().int().positive()).max(100).optional(),
      message: z.string().min(1).max(240).optional(),
      detail: z.enum(['compact', 'full']).default('compact'),
    }),
    async run(request, args, ctx) {
      if (args.action === 'status') {
        return request('/api/notifications/status');
      }
      if (args.action === 'test_push') {
        return enrichPublicLinks(
          await request('/api/notifications/test', { method: 'POST', body: { message: args.message }, timeout: 15000 }),
          ctx?.publicBaseUrl,
        );
      }
      if (args.action === 'detail') {
        if (!args.event_id) throw invalid('detail 需要 event_id。');
        return enrichPublicLinks(await request('/api/notifications/' + args.event_id), ctx?.publicBaseUrl);
      }
      if (args.action === 'ack') {
        if (args.up_to_event_id === undefined && !args.event_ids?.length) {
          throw invalid('ack 需要 up_to_event_id 或 event_ids。');
        }
        return request('/api/notifications/ack', {
          method: 'POST',
          body: {
            consumer: args.consumer,
            up_to_event_id: args.up_to_event_id,
            event_ids: args.event_ids,
          },
        });
      }
      return enrichPublicLinks(compactNotificationList(await request('/api/notifications', {
        query: {
          consumer: args.consumer,
          after_event_id: args.after_event_id,
          limit: args.limit,
          coalesce: args.coalesce ? 1 : 0,
          include_acked: args.include_acked ? 1 : 0,
          types: args.types?.length ? args.types.join(',') : undefined,
        },
      }), args.detail === 'full'), ctx?.publicBaseUrl);
    },
  },

  workbench_file: {
    title: '本机文件直读、原件下载与反向上传',
    description: '直接读取或交换已授权工作区文件。读取不进入命令审批流程。action=list 浏览/查找项目文件；action=read 直接读取文本/代码/图片(ImageContent)/PDF/Office(DOCX/XLSX/PPTX)供当前模型理解；action=share 签发短时 HTTPS 原件下载链接（逐字节保真，可选 push_to_phone 经 ntfy 附件卡片推到手机）；action=receive 把当前 ChatGPT 对话里用户上传的附件（通过 openai/fileParams）直接保存到本机项目；action=upload_ticket 生成通用手机上传页链接（任何手机浏览器/Gemini 均可直接向电脑传文件）；action=ticket_status 查看票据下载或已上传文件回执。',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      'openai/fileParams': ['file'],
    },
    inputSchema: {
      action: z.enum(['list', 'read', 'share', 'receive', 'upload_ticket', 'ticket_status']).default('read')
        .describe('操作类型：list 列目录、read 直读给模型、share 发原件下载链、receive 收当前聊天附件到电脑、upload_ticket 发手机上传页、ticket_status 查回执。'),
      project_id: z.string().min(1).max(80).optional().describe('目标项目 ID，默认 local。'),
      cwd: z.string().min(1).max(260).optional().describe('已有工作区绝对路径，须符合服务端配置的工作区范围（与 project_id 二选一）。'),
      path: z.string().min(1).max(260).optional().describe('相对项目目录或已授权绝对文件路径（list 时默认 "."）。'),
      query: z.string().max(120).optional().describe('list 时的文件名关键字筛选。'),
      depth: z.number().int().min(1).max(6).optional().describe('list 扫描深度，默认 2。'),
      limit: z.number().int().min(1).max(200).optional().describe('list 返回条数上限，默认 50。'),
      start_line: z.number().int().min(1).optional().describe('read 文本/代码起始行（1-based）。'),
      max_lines: z.number().int().min(1).max(800).optional().describe('read 文本/代码最多返回行数，默认 220。'),
      max_chars: z.number().int().min(500).max(48000).optional().describe('read 返回字符上限，默认 16000。'),
      start_page: z.number().int().min(1).optional().describe('read PDF 起始页（1-based）。'),
      max_pages: z.number().int().min(1).max(30).optional().describe('read PDF 每次最多读取页数，默认 10。'),
      include_download_link: z.boolean().optional().describe('read 时顺带签发原文件下载链接，默认 false。'),
      ttl_seconds: z.number().int().min(60).max(3600).optional().describe('下载/上传票据有效期（秒），默认 600。'),
      max_downloads: z.number().int().min(1).max(50).optional().describe('下载票据最多下载次数，默认 8。'),
      max_files: z.number().int().min(1).max(20).optional().describe('上传票据最多允许上传文件数，默认 10。'),
      push_to_phone: z.boolean().optional().describe('share 或 upload_ticket 时同步经私有 ntfy 推送到手机。'),
      file: z.object({
        download_url: z.string().url().optional(),
        file_id: z.string().max(160).optional(),
        name: z.string().max(180).optional(),
        mime_type: z.string().max(120).optional(),
      }).optional().describe('action=receive 时由 ChatGPT openai/fileParams 自动注入的当前对话附件对象。'),
      download_url: z.string().url().optional().describe('action=receive 时的显式 HTTPS 下载地址（未注入 file 对象时备用）。'),
      filename: z.string().max(180).optional().describe('action=receive 保存到本机时的文件名。'),
      target_dir: z.string().max(180).optional().describe('receive / upload_ticket 的项目内目标子目录，默认 .workbench-inbox。'),
      overwrite: z.boolean().optional().describe('receive 时是否允许覆盖同名文件，默认 false（自动重命名避免覆盖）。'),
      ticket_id: z.string().min(8).max(64).optional().describe('action=ticket_status 对应的票据前缀或 ID。'),
    },
    async run(request, args, ctx) {
      const pubBase = String(ctx?.publicBaseUrl || '').trim().replace(/\/+$/, '');
      const fillFileUrls = obj => {
        if (!obj || typeof obj !== 'object' || !pubBase) return obj;
        const copy = { ...obj };
        if (copy.download_path && !copy.download_url) copy.download_url = pubBase + copy.download_path;
        if (copy.view_path && !copy.view_url) copy.view_url = pubBase + copy.view_path;
        if (copy.upload_path && !copy.upload_url) copy.upload_url = pubBase + copy.upload_path;
        if (copy.download && typeof copy.download === 'object') copy.download = fillFileUrls(copy.download);
        return copy;
      };

      if (args.action === 'list') {
        return await request('/api/files/list', {
          query: {
            project_id: args.project_id,
            cwd: args.cwd,
            path: args.path || '.',
            query: args.query,
            depth: args.depth,
            limit: args.limit,
          },
          timeout: 15000,
        });
      }
      if (args.action === 'share') {
        if (!args.path) throw new WorkbenchError('INVALID_PATH', 'action=share 需要提供 path。');
        const data = await request('/api/files/share', {
          method: 'POST',
          body: {
            project_id: args.project_id,
            cwd: args.cwd,
            path: args.path,
            ttl_seconds: args.ttl_seconds,
            max_downloads: args.max_downloads,
            push_to_phone: args.push_to_phone,
          },
          timeout: 20000,
        });
        return fillFileUrls(data);
      }
      if (args.action === 'receive') {
        const downloadUrl = args.file?.download_url || args.download_url;
        if (!downloadUrl) {
          throw new WorkbenchError(
            'FILE_PARAM_MISSING',
            '未收到附件的 download_url（若当前客户端不支持 openai/fileParams 自动传入附件，请改用 action=upload_ticket 生成手机上传链接）。',
          );
        }
        return await request('/api/files/receive', {
          method: 'POST',
          body: {
            project_id: args.project_id,
            cwd: args.cwd,
            download_url: downloadUrl,
            filename: args.filename || args.file?.name,
            target_dir: args.target_dir || '.workbench-inbox',
            overwrite: Boolean(args.overwrite),
          },
          timeout: 55000,
        });
      }
      if (args.action === 'upload_ticket') {
        const data = await request('/api/files/upload-ticket', {
          method: 'POST',
          body: {
            project_id: args.project_id,
            cwd: args.cwd,
            target_dir: args.target_dir || '.workbench-inbox',
            ttl_seconds: args.ttl_seconds,
            max_files: args.max_files,
            push_to_phone: args.push_to_phone,
          },
          timeout: 15000,
        });
        return fillFileUrls(data);
      }
      if (args.action === 'ticket_status') {
        if (!args.ticket_id) throw new WorkbenchError('INVALID_TICKET', 'action=ticket_status 需要提供 ticket_id。');
        return await request('/api/files/tickets/' + encodeURIComponent(args.ticket_id), { timeout: 10000 });
      }
      // Default: action === 'read'
      if (!args.path) throw new WorkbenchError('INVALID_PATH', 'action=read 需要提供 path。');
      const data = fillFileUrls(await request('/api/files/read', {
        method: 'POST',
        body: {
          project_id: args.project_id,
          cwd: args.cwd,
          path: args.path,
          start_line: args.start_line,
          max_lines: args.max_lines,
          max_chars: args.max_chars,
          start_page: args.start_page,
          max_pages: args.max_pages,
          include_download_link: args.include_download_link,
        },
        timeout: 35000,
      }));
      if (data.kind === 'image' && data.image?.base64) {
        const { image, ...meta } = data;
        const safeMeta = {
          ...meta,
          image_delivery: {
            mime_type: image.mime_type,
            bytes: image.bytes,
            resized: Boolean(image.resized),
            ...(image.width ? { width: image.width, height: image.height } : {}),
          },
        };
        // Omit structuredContent on ImageContent responses so Gemini/hosts do not drop the image block.
        return {
          __mcpResult: {
            content: [
              { type: 'image', data: image.base64, mimeType: image.mime_type },
              { type: 'text', text: JSON.stringify(safeMeta) },
            ],
          },
        };
      }
      return data;
    },
  },

  workbench_preview: {
    title: '在对话内嵌预览本机图片与产物',
    description: '打开交互式内嵌预览组件（ui://workbench/preview.html），让用户在当前对话直接浏览本机 Agent 生成的单张/多张原图（缩略图切换、1:1 放大、高清/100%原图按需加载、原件下载及快捷提修改意见），并自然延伸支持 Markdown/代码/PDF/Office 产物预览。支持传 path、paths 数组、dir（可配 pattern 如 "v2-*.png"）或 task_id 自动聚合。初始仅返回精简元数据，不占模型上下文。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: {
      ui: {
        resourceUri: PREVIEW_UI_URI,
      },
      'ui/resourceUri': PREVIEW_UI_URI,
      'openai/outputTemplate': PREVIEW_UI_URI,
      'openai/widgetAccessible': true,
      'openai/widgetDescription': '交互式本地产物预览画廊（支持切图、捏合/双击缩放、局部坐标标注与焦点自动同步）。切图或标注后会通过上下文通知模型当前焦点文件与原开发会话。',
      'openai/toolInvocation/invoking': '正在准备内嵌预览…',
      'openai/toolInvocation/invoked': '预览画廊已就绪',
    },
    inputSchema: {
      project_id: z.string().min(1).max(80).optional().describe('目标项目 ID（默认 local，临时区用 scratch）。'),
      cwd: z.string().min(1).max(260).optional().describe('已有工作区绝对路径，须符合服务端配置的工作区范围（与 project_id 二选一）。'),
      path: z.string().min(1).max(260).optional().describe('单个文件相对路径或绝对路径。'),
      paths: z.array(z.string().min(1).max(260)).min(1).max(12).optional().describe('多个文件路径数组（最多 12 项，适合多图画廊）。'),
      dir: z.string().min(1).max(260).optional().describe('按目录自动搜集可预览文件（例如 "docs/assets"）。'),
      pattern: z.string().max(120).optional().describe('配合 dir 使用的文件名通配符（例如 "v2-*.png"）。'),
      task_id: id.optional().describe('按已完成任务 ID 自动搜集该任务生成/改动的文件与图片，并自动关联原开发会话。'),
      source_session_id: id.optional().describe('可选关联的来源开发会话 ID，供局部修改意见直接续接原会话。'),
      source_agent: agent.optional().describe('可选关联的来源 Agent（agy/codex/dsh/chatgpt/gemini）。'),
      title: z.string().max(120).optional().describe('自定义预览标题。'),
      initial_index: z.number().int().min(0).max(11).optional().describe('初始聚焦索引（0-based）。'),
    },
    async run(request, args, ctx) {
      const pubBase = String(ctx?.publicBaseUrl || '').trim().replace(/\/+$/, '');
      const fillUrls = obj => {
        if (!obj || typeof obj !== 'object' || !pubBase) return obj;
        const copy = { ...obj };
        if (copy.download_path && !copy.download_url) copy.download_url = pubBase + copy.download_path;
        if (copy.view_path && !copy.view_url) copy.view_url = pubBase + copy.view_path;
        return copy;
      };

      let projectId = args.project_id;
      let targetPaths = [];
      let sourceMeta = null;
      if (args.path) targetPaths.push(args.path);
      if (Array.isArray(args.paths)) targetPaths.push(...args.paths);

      if (args.task_id) {
        const task = await request('/api/tasks/' + encodeURIComponent(args.task_id), { query: { output_limit: 0 }, timeout: 10000 });
        if (!projectId && task.project_id) projectId = task.project_id;
        sourceMeta = {
          task_id: args.task_id,
          ...(task.session_id ? { session_id: task.session_id } : {}),
          ...(task.agent ? { agent: task.agent } : {}),
          ...(task.title ? { title: task.title } : {}),
        };
        for (const img of task.web_artifacts?.images || []) {
          if (img?.local_path) targetPaths.push(img.local_path);
        }
        for (const f of task.changed_files || []) {
          if (typeof f === 'string' && f.trim()) targetPaths.push(f.trim());
        }
      }
      if (args.source_session_id || args.source_agent) {
        sourceMeta = {
          ...(sourceMeta || {}),
          ...(args.source_session_id ? { session_id: args.source_session_id } : {}),
          ...(args.source_agent ? { agent: args.source_agent } : {}),
        };
      }

      if (args.dir) {
        const listed = await request('/api/files/list', {
          query: {
            project_id: projectId,
            cwd: args.cwd,
            path: args.dir,
            depth: 1,
            limit: 60,
          },
          timeout: 12000,
        });
        const re = args.pattern ? globToRegExp(args.pattern) : null;
        for (const ent of listed.items || []) {
          if (ent.directory) continue;
          if (re && !re.test(ent.name)) continue;
          targetPaths.push(ent.path);
        }
      }

      const uniquePaths = [...new Set(targetPaths.map(p => String(p).trim()).filter(Boolean))].slice(0, 12);
      if (!uniquePaths.length) {
        throw new WorkbenchError('PREVIEW_EMPTY', '请提供 path、paths、dir 或包含产物的 task_id。');
      }

      const settled = await Promise.all(uniquePaths.map(async p => {
        const shared = fillUrls(await request('/api/files/share', {
          method: 'POST',
          body: {
            project_id: projectId,
            cwd: args.cwd,
            path: p,
            ttl_seconds: 900,
            max_downloads: 10,
          },
          timeout: 15000,
        }));
        return {
          project_id: shared.project_id,
          project_name: shared.project_name,
          name: shared.filename,
          rel_path: shared.rel_path,
          kind: classifyPreviewKind(shared.mime_type, shared.filename),
          mime_type: shared.mime_type,
          bytes: shared.bytes,
          sha256: shared.sha256,
          download_path: shared.download_path,
          download_url: shared.download_url,
          view_path: shared.view_path,
          view_url: shared.view_url,
        };
      }));

      // Generate lightweight 480px WebP inline thumbnails (~14-25 KB each) for up to 4 images
      // placed ONLY inside widget-only _meta so model context pays 0 tokens while widget paints instantaneously!
      const inlineThumbs = {};
      const imgItems = settled.filter(it => it.kind === 'image').slice(0, 4);
      await Promise.all(imgItems.map(async it => {
        try {
          const thumb = await request('/api/files/preview-asset', {
            method: 'POST',
            body: {
              project_id: it.project_id,
              cwd: args.cwd,
              path: it.rel_path,
              quality: 'thumb',
            },
            timeout: 20000,
          });
          if (thumb?.data_url) {
            inlineThumbs[it.rel_path] = {
              data_url: thumb.data_url,
              width: thumb.width,
              height: thumb.height,
              original_width: thumb.original_width,
              original_height: thumb.original_height,
              delivered_bytes: thumb.delivered_bytes,
            };
            if (thumb.original_width) {
              it.width = thumb.original_width;
              it.height = thumb.original_height;
            }
          }
        } catch {}
      }));

      const resolvedProjectId = settled[0].project_id || projectId || 'local';
      const resolvedProjectName = settled[0].project_name || resolvedProjectId;
      const structured = {
        title: args.title || (settled.length === 1 ? settled[0].name : `${resolvedProjectName} · ${settled.length} 项预览`),
        project_id: resolvedProjectId,
        project_name: resolvedProjectName,
        initial_index: Math.max(0, Math.min(settled.length - 1, Number(args.initial_index) || 0)),
        count: settled.length,
        ...(sourceMeta ? { source: sourceMeta } : {}),
        items: settled,
      };
      const summaryLines = [
        `已打开内嵌预览组件（${settled.length} 项，项目：${resolvedProjectName}）：`,
        ...settled.map((it, idx) => `${idx + 1}. ${it.name}（${it.kind}${it.width ? `, ${it.width}×${it.height}` : ''}, ${Math.max(1, Math.round(it.bytes / 1024))} KB）`),
      ];
      return {
        __mcpResult: {
          content: [{ type: 'text', text: summaryLines.join('\n') }],
          structuredContent: structured,
          _meta: {
            inline_thumbs: inlineThumbs,
            preview_mode: 'hybrid_mcp_app',
          },
        },
      };
    },
  },

  workbench_preview_asset: {
    title: '预览组件按需资源拉取',
    description: '供 workbench_preview 内嵌组件按需加载高清/100%原图或文档/代码正文的内部接口，不向模型暴露。',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: {
      ui: {
        visibility: ['app'],
      },
      'openai/widgetAccessible': true,
    },
    inputSchema: {
      project_id: z.string().min(1).max(80).optional(),
      cwd: z.string().min(1).max(260).optional(),
      path: z.string().min(1).max(260),
      quality: z.enum(['thumb', 'view', 'original']).default('view'),
      start_line: z.number().int().min(1).optional(),
      max_lines: z.number().int().min(1).max(800).optional(),
      start_page: z.number().int().min(1).optional(),
      max_pages: z.number().int().min(1).max(30).optional(),
    },
    async run(request, args) {
      return await request('/api/files/preview-asset', {
        method: 'POST',
        body: {
          project_id: args.project_id,
          cwd: args.cwd,
          path: args.path,
          quality: args.quality || 'view',
          start_line: args.start_line,
          max_lines: args.max_lines,
          start_page: args.start_page,
          max_pages: args.max_pages,
        },
        timeout: 30000,
      });
    },
  },
};

// Keep legacy implementation available to explicitly opted-in deployments.
export function activeTools(definitions) {
  const { workbench_dispatch: dispatch, workbench_poll: poll, workbench_sessions: sessions } = definitions;
  const localAgent = z.enum(['dsh', 'agy', 'codex']).optional();
  return {
    ...definitions,
    workbench_dispatch: {
      ...dispatch,
      description: '向本机 Coding Agent 派发任务，支持原生会话接续、跨 Agent 交接与多个独立任务。',
      inputSchema: dispatch.inputSchema.omit({
        members: true, synthesize_by: true, web_mode: true, research_plan_approval: true,
      }).extend({ action: z.literal('dispatch').optional(), agent: localAgent }),
    },
    workbench_sessions: {
      ...sessions,
      description: '管理本机 Coding Agent 会话，支持原生导入、续接、分支和配置。',
      inputSchema: sessions.inputSchema.omit({
        conversation_url: true, conversation_id: true, hydrate: true, save_to_workspace: true, download_artifacts: true,
      }).extend({
        action: z.enum(['list', 'read', 'import', 'compact', 'fork', 'configure']),
        agent: localAgent,
      }),
    },
    workbench_poll: {
      ...poll,
      description: '查看任务快照、按游标读取事件，或查看全局收件箱。',
      inputSchema: poll.inputSchema.omit({ council_id: true }),
    },
  };
}
