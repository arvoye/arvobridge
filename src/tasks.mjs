import { cleanReadableTitle } from './progress-notifier.mjs';

export const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);
const statusNames = { starting: 'queued', approval: 'input_required', unknown: 'failed' };

export function taskStatus(job) {
  return statusNames[job.status] || job.status;
}

export function taskError(job) {
  if (job.status === 'unknown') {
    return {
      code: job.errorCode || 'OUTCOME_UNKNOWN',
      message: job.error || '任务结果待核对',
      ...(job.timeoutDiagnostics ? { diagnostics: job.timeoutDiagnostics } : {}),
    };
  }
  if (job.status === 'failed') {
    return {
      code: job.errorCode || 'AGENT_FAILED',
      message: job.error || 'Agent 执行失败',
      ...(job.timeoutDiagnostics ? { diagnostics: job.timeoutDiagnostics } : {}),
    };
  }
  return null;
}

export function approvalStatus(input, { includeDetail = false } = {}) {
  if (!input) return null;
  if (input.type === 'question') {
    return {
      type: 'question',
      ...(input.input_id ? { input_id: input.input_id } : {}),
      ...(input.category ? { category: input.category } : {}),
      ...(input.server_name ? { server_name: input.server_name } : {}),
      ...(input.message ? { message: input.message } : {}),
      ...(Array.isArray(input.questions) ? { questions: input.questions } : {}),
      ...(includeDetail && input.approval_path ? { approval_path: input.approval_path } : {}),
      ...(includeDetail && input.interaction_path ? { interaction_path: input.interaction_path } : {}),
      ...(includeDetail && input.interaction_url ? { interaction_url: input.interaction_url } : {}),
      ...(Number.isSafeInteger(input.expires_at) ? { expires_at: input.expires_at } : {}),
    };
  }
  if (input.type !== 'approval') return null;
  if (!includeDetail) {
    return { type: 'approval', ...(Number.isSafeInteger(input.expires_at) ? { expires_at: input.expires_at } : {}) };
  }
  return {
    type: 'approval',
    input_id: input.input_id,
    category: input.category,
    ...(input.tool ? { tool: input.tool } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.command ? { command: input.command } : {}),
    ...(input.files?.length ? { files: input.files } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.grant_root ? { grant_root: input.grant_root } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.impact ? { impact: input.impact } : {}),
    ...(input.permissions ? { permissions: input.permissions } : {}),
    can_approve: Boolean(input.can_approve),
    ...(Array.isArray(input.available_decisions) ? { available_decisions: input.available_decisions } : {}),
    ...(input.approval_path ? { approval_path: input.approval_path } : {}),
    ...(input.approval_url ? { approval_url: input.approval_url } : {}),
    ...(input.interaction_path ? { interaction_path: input.interaction_path } : {}),
    ...(input.interaction_url ? { interaction_url: input.interaction_url } : {}),
    ...(Number.isSafeInteger(input.expires_at) ? { expires_at: input.expires_at } : {}),
  };
}

export function addEvent(job, stage, summary, input, at = Date.now()) {
  const events = job.events ??= [];
  const event = { seq: events.length + 1, at, stage, summary, status: taskStatus(job) };
  if (input) event.input = input;
  if (terminalStatuses.has(event.status)) event.error = taskError(job);
  events.push(event);
}

export function classifyTaskError(job) {
  const err = taskError(job);
  if (!err) return null;
  const msg = String(err.message || '');
  if (job.status === 'unknown' || err.code === 'OUTCOME_UNKNOWN' || err.code === 'ACP_PROMPT_TIMEOUT') {
    const diag = job.timeoutDiagnostics;
    return {
      category: diag ? 'acp_timeout' : 'outcome_unknown',
      retry_safe: false,
      ...(diag ? { timeout_diagnostics: diag } : {}),
      hint: diag
        ? `ACP 响应超时（静默 ${Math.round(diag.idle_ms / 1000)}s${diag.last_tool ? `，最后工具：${diag.last_tool}` : ''}）；已请求取消但可能存在未确认副作用，请先核查会话历史与 git status 后再决定续接，切勿盲目重跑。`
        : '任务在执行期间中断或结果未确认，切勿盲目重跑写操作；请先核对 git status 与已改动文件再决定是否续接。',
    };
  }
  if (err.code === 'CODEX_LOCKED') {
    return {
      category: 'session_locked',
      retry_safe: false,
      hint: 'Codex 会话正在被其他客户端写入，请待对方回合结束后再续接。',
    };
  }
  if (/authentication required|unauthenticated|invalid_grant|oauth|login required|token expired|\b401\b|\b403\b/i.test(msg)) {
    return {
      category: 'auth_failure',
      retry_safe: false,
      hint: '认证或登录态校验失败（常见原因：未开启代理/VPN 导致 OAuth 失败，或 CLI 登录已过期）；请先检查代理与本机登录状态后再重试。',
    };
  }
  if (/econnrefused|enotfound|etimedout|econnreset|err_tls|fetch failed|socket hang up|network|proxy|unreachable|dns/i.test(msg)) {
    return {
      category: 'network_error',
      retry_safe: !job.startedAt,
      hint: '网络连接或代理/VPN 异常；请检查代理与外网连通性，若任务已开始请先确认工作区状态后再重试。',
    };
  }
  if (/\b429\b|\b50[0234]\b|rate limit|quota|overloaded|resource_exhausted|upstream|model .* unavailable|service unavailable/i.test(msg)) {
    return {
      category: 'upstream_service_error',
      retry_safe: !job.startedAt,
      hint: '上游模型服务限流、配额不足或暂时不可用；可稍后重试或切换模型/Agent。',
    };
  }
  if (/agent disconnected|agent connection closed|response timeout|timed out/i.test(msg)) {
    return {
      category: 'process_disconnect',
      retry_safe: false,
      hint: 'Agent 子进程异常断开或响应超时；若任务已开始执行，请先核对改动再决定是否续接。',
    };
  }
  return {
    category: 'agent_error',
    retry_safe: !job.startedAt,
    hint: 'Agent 返回执行错误；请结合错误详情排查后重试。',
  };
}

export function normalizeTaskUsageSummary(raw, agentId = null) {
  if (!raw || typeof raw !== 'object') return null;
  const num = v => (Number.isFinite(v) && v >= 0 ? v : null);
  const input = num(raw.inputTokens ?? raw.input_tokens);
  const cached = num(raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_tokens);
  const output = num(raw.outputTokens ?? raw.output_tokens);
  const total = num(raw.totalTokens ?? raw.total_tokens);
  if (input === null && cached === null && output === null && total === null) return null;
  const source = raw.source || (agentId ? `${agentId}_prompt_usage` : 'provider_reported');
  const isCodex = source === 'codex_thread_delta' || agentId === 'codex';
  let ratio = null;
  if (cached !== null && input !== null) {
    const denom = isCodex ? input : (input + cached);
    if (denom > 0) ratio = Math.round((Math.min(cached, denom) / denom) * 10000) / 10000;
  }
  return {
    input_tokens: input,
    cached_read_tokens: cached,
    output_tokens: output,
    total_tokens: total,
    cache_hit_ratio: ratio,
    source,
    accuracy: raw.accuracy || 'real',
  };
}

export function taskView(job, outputLimit = 0, input = null, outputOffset) {
  const answer = job.answer || '';
  const start = outputOffset ?? 0;
  const latest = job.events.at(-1);
  const error = taskError(job);
  const errorDiagnostic = error ? classifyTaskError(job) : null;
  const usageSummary = job.usage ? normalizeTaskUsageSummary(job.usage, job.agentId) : null;
  return {
    task_id: job.id, session_id: job.sessionId, project_id: job.projectId, agent: job.agentId,
    ...(job.title ? { title: cleanReadableTitle(job.title, 48) || job.title } : {}),
    status: taskStatus(job), stage: latest.stage, summary: latest.summary,
    created_at: job.createdAt, started_at: job.startedAt ?? null, finished_at: job.finishedAt ?? null,
    ...(job.startedAt ? { elapsed_ms: Math.max(0, (job.finishedAt ?? Date.now()) - job.startedAt) } : {}),
    source_session_id: job.sourceSessionId ?? null, source_task_id: job.fromJobId ?? null,
    model: job.model ?? null, reasoning_effort: job.effort ?? null,
    ...(job.nativeCommand ? { native_command: job.nativeCommand } : {}),
    ...(job.serviceTier ? { service_tier: job.serviceTier } : {}),
    ...(job.skills?.length ? { skills: job.skills } : {}),
    ...(job.review ? { review: job.review } : {}),
    ...(job.attachments?.length ? { attachments: job.attachments } : {}),
    ...(job.permissionMode ? { permission_mode: job.permissionMode } : {}),
    ...(job.effectivePermissions ? { effective_permissions: job.effectivePermissions } : {}),
    ...(job.lockScope ? { lock_scope: job.lockScope } : {}),
    ...(job.configSources ? { config_sources: job.configSources } : {}),
    ...(job.delivery ? { delivery: job.delivery } : {}),
    ...(job.queuedBehindTaskId ? { queued_behind_task_id: job.queuedBehindTaskId } : {}),
    ...(job.handoff ? { handoff: job.handoff } : {}),
    ...(job.handoffRelPath ? {
      handoff_file: job.handoffRelPath,
      handoff_read_confirmed: Boolean(job.handoffReadConfirmed),
      handoff_cleaned: Boolean(job.handoffCleaned),
    } : {}),
    ...(job.usage ? { usage: job.usage } : {}),
    ...(usageSummary ? { usage_summary: usageSummary } : {}),
    ...(job.progress ? { progress: job.progress } : {}),
    ...(job.diffSummary ? { diff_summary: job.diffSummary } : {}),
    changed_files: job.changedFiles || [], input, error,
    ...(errorDiagnostic ? { error_diagnostic: errorDiagnostic } : {}),
    result: answer ? { text: answer.slice(start, start + outputLimit), length: answer.length,
      truncated: answer.length > start + outputLimit, ...(outputOffset !== undefined ? { offset: start } : {}) } : null,
  };
}
