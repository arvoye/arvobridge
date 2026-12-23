import { createHash } from 'node:crypto';

export const ALL_PUSH_EVENT_TYPES = [
  'task.queued',
  'task.started',
  'task.approval_required',
  'task.question_required',
  'task.progress',
  'task.completed',
  'task.failed',
  'task.blocked',
  'task.cancelled',
  'quota.low',
  'quota.recovered',
  'cache.anomaly',
  'service.maintenance',
  'service.recovered',
  'service.degraded',
];

export const DEFAULT_ENABLED_PUSH_EVENTS = [
  'task.queued',
  'task.started',
  'task.approval_required',
  'task.question_required',
  'task.progress',
  'task.completed',
  'task.failed',
  'task.blocked',
  'quota.low',
  'quota.recovered',
  'cache.anomaly',
  'service.maintenance',
  'service.recovered',
  'service.degraded',
];

export const DEFAULT_NOTIFICATION_CONFIG = {
  progress_enabled: true,
  progress_mode: 'hybrid',
  silence_enabled: true,
  detail_enabled: true,
  progress_only_on_change: true,
  progress_tiers: [{ until_min: null, interval_min: 5 }],
  min_milestone_gap_sec: 30,
  silence_threshold_min: 10,
  tool_silence_threshold_min: 15,
  enabled_events: [...DEFAULT_ENABLED_PUSH_EVENTS],
};

function clampNumber(val, min, max, fallback) {
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function normalizeTiers(rawTiers, scheduleMinutes) {
  if (Array.isArray(rawTiers) && rawTiers.length) {
    const out = [];
    for (const tier of rawTiers.slice(0, 6)) {
      if (!tier || typeof tier !== 'object') continue;
      if (Number.isFinite(tier.interval_ms) && tier.interval_ms >= 50) {
        out.push({
          until_ms: tier.until_ms == null ? null : Math.max(0, Number(tier.until_ms)),
          interval_ms: Math.max(50, Number(tier.interval_ms)),
        });
      } else if (Number.isFinite(tier.interval_min) && tier.interval_min > 0) {
        const intervalMin = clampNumber(tier.interval_min, 0.5, 180, 5);
        const untilMin = tier.until_min == null ? null : clampNumber(tier.until_min, 1, 1440, 20);
        out.push({ until_min: untilMin, interval_min: intervalMin });
      }
    }
    if (out.length) return out;
  }
  if (Array.isArray(scheduleMinutes) && scheduleMinutes.length >= 1) {
    const nums = scheduleMinutes.slice(0, 3).map(n => clampNumber(n, 0.5, 180, 5));
    const [t1, t2 = t1 * 2, t3 = Math.max(t2, 15)] = nums;
    return [
      { until_min: 20, interval_min: t1 },
      { until_min: 60, interval_min: t2 },
      { until_min: null, interval_min: t3 },
    ];
  }
  return null;
}

export function normalizeNotificationConfig(raw, base = DEFAULT_NOTIFICATION_CONFIG) {
  const merged = {
    progress_enabled: base?.progress_enabled ?? DEFAULT_NOTIFICATION_CONFIG.progress_enabled,
    progress_mode: base?.progress_mode ?? (base?.progress_enabled === false ? 'off' : 'hybrid'),
    silence_enabled: base?.silence_enabled ?? base?.progress_enabled ?? true,
    detail_enabled: base?.detail_enabled ?? true,
    progress_only_on_change: base?.progress_only_on_change ?? DEFAULT_NOTIFICATION_CONFIG.progress_only_on_change,
    progress_tiers: Array.isArray(base?.progress_tiers) ? base.progress_tiers.map(t => ({ ...t })) : DEFAULT_NOTIFICATION_CONFIG.progress_tiers.map(t => ({ ...t })),
    min_milestone_gap_sec: base?.min_milestone_gap_sec ?? DEFAULT_NOTIFICATION_CONFIG.min_milestone_gap_sec,
    ...(Number.isFinite(base?.min_milestone_gap_ms) ? { min_milestone_gap_ms: base.min_milestone_gap_ms } : {}),
    silence_threshold_min: base?.silence_threshold_min ?? DEFAULT_NOTIFICATION_CONFIG.silence_threshold_min,
    ...(Number.isFinite(base?.silence_threshold_ms) ? { silence_threshold_ms: base.silence_threshold_ms } : {}),
    tool_silence_threshold_min: base?.tool_silence_threshold_min ?? DEFAULT_NOTIFICATION_CONFIG.tool_silence_threshold_min,
    ...(Number.isFinite(base?.tool_silence_threshold_ms) ? { tool_silence_threshold_ms: base.tool_silence_threshold_ms } : {}),
    enabled_events: Array.isArray(base?.enabled_events) ? [...base.enabled_events] : [...DEFAULT_ENABLED_PUSH_EVENTS],
  };
  if (raw === undefined || raw === null) return merged;
  if (typeof raw === 'string') {
    const mode = raw.trim().toLowerCase();
    if (mode === 'default') return merged;
    if (mode === 'normal' || mode === 'recommended') {
      return {
        ...merged,
        progress_enabled: true,
        progress_mode: merged.progress_mode === 'off' ? DEFAULT_NOTIFICATION_CONFIG.progress_mode : merged.progress_mode,
        silence_enabled: true,
        enabled_events: [...DEFAULT_ENABLED_PUSH_EVENTS],
      };
    }
    if (mode === 'factory_default') {
      return {
        ...DEFAULT_NOTIFICATION_CONFIG,
        progress_tiers: DEFAULT_NOTIFICATION_CONFIG.progress_tiers.map(t => ({ ...t })),
        enabled_events: [...DEFAULT_ENABLED_PUSH_EVENTS],
      };
    }
    if (mode === 'silent' || mode === 'none' || mode === 'off') {
      return { ...merged, progress_enabled: false, progress_mode: 'off', silence_enabled: false, enabled_events: [] };
    }
    if (mode === 'minimal' || mode === 'urgent') {
      return {
        ...merged,
        progress_enabled: false,
        progress_mode: 'off',
        silence_enabled: false,
        enabled_events: ['task.approval_required', 'task.question_required', 'task.failed', 'task.blocked', 'quota.low', 'cache.anomaly'],
      };
    }
    if (mode === 'completed_and_errors' || mode === 'results_only' || mode === 'no_progress') {
      return {
        ...merged,
        progress_enabled: false,
        progress_mode: 'off',
        silence_enabled: false,
        enabled_events: DEFAULT_ENABLED_PUSH_EVENTS.filter(e => e !== 'task.progress'),
      };
    }
    return merged;
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return merged;

  if (['periodic', 'event', 'hybrid', 'off'].includes(raw.progress_mode)) {
    merged.progress_mode = raw.progress_mode;
    merged.progress_enabled = raw.progress_mode !== 'off';
  }
  if (typeof raw.detail_enabled === 'boolean') merged.detail_enabled = raw.detail_enabled;
  if (typeof raw.silence_enabled === 'boolean') merged.silence_enabled = raw.silence_enabled;
  else if (raw.progress_enabled === false || raw.progress === false) merged.silence_enabled = false;
  if (typeof raw.progress_enabled === 'boolean') merged.progress_enabled = raw.progress_enabled;
  else if (typeof raw.progress === 'boolean') merged.progress_enabled = raw.progress;
  if (typeof raw.progress_only_on_change === 'boolean') merged.progress_only_on_change = raw.progress_only_on_change;

  if (raw.progress_interval_min === false || raw.progress_interval_min === 0 || raw.progress_interval_min === null) {
    merged.progress_enabled = false;
  } else if (Number.isFinite(Number(raw.progress_interval_min)) && Number(raw.progress_interval_min) > 0) {
    const interval = clampNumber(raw.progress_interval_min, 1, 180, 5);
    if (raw.progress_mode === undefined) merged.progress_enabled = true;
    merged.progress_tiers = [{ until_min: null, interval_min: interval }];
    if (!merged.enabled_events.includes('task.progress')) merged.enabled_events.push('task.progress');
  }

  const tiers = normalizeTiers(raw.progress_tiers, raw.progress_schedule_minutes ?? raw.schedule_minutes);
  if (tiers) merged.progress_tiers = tiers;

  if (Number.isFinite(raw.min_milestone_gap_ms) && raw.min_milestone_gap_ms >= 0) {
    merged.min_milestone_gap_ms = Math.max(0, Number(raw.min_milestone_gap_ms));
  } else if (Number.isFinite(raw.min_milestone_gap_sec)) {
    merged.min_milestone_gap_sec = clampNumber(raw.min_milestone_gap_sec, 10, 3600, merged.min_milestone_gap_sec);
  }
  if (Number.isFinite(raw.silence_threshold_ms) && raw.silence_threshold_ms >= 50) {
    merged.silence_threshold_ms = Math.max(50, Number(raw.silence_threshold_ms));
  } else if (Number.isFinite(raw.silence_threshold_min)) {
    merged.silence_threshold_min = clampNumber(raw.silence_threshold_min, 1, 180, merged.silence_threshold_min);
  }
  if (Number.isFinite(raw.tool_silence_threshold_ms) && raw.tool_silence_threshold_ms >= 50) {
    merged.tool_silence_threshold_ms = Math.max(50, Number(raw.tool_silence_threshold_ms));
  } else if (Number.isFinite(raw.tool_silence_threshold_min)) {
    merged.tool_silence_threshold_min = clampNumber(raw.tool_silence_threshold_min, 1, 240, merged.tool_silence_threshold_min);
  }
  if (Array.isArray(raw.enabled_events ?? raw.events)) {
    const valid = new Set(ALL_PUSH_EVENT_TYPES);
    merged.enabled_events = [...new Set((raw.enabled_events ?? raw.events).map(s => String(s).trim()).filter(s => valid.has(s)))];
  }
  if (merged.progress_enabled && merged.progress_mode === 'off') merged.progress_mode = 'hybrid';
  if (!merged.progress_enabled) merged.progress_mode = 'off';
  if (merged.progress_enabled && !merged.enabled_events.includes('task.progress') && (raw.progress === true || (raw.progress_mode && !raw.enabled_events))) {
    merged.enabled_events.push('task.progress');
  }
  return merged;
}

export function progressIntervalMs(elapsedMs, config = DEFAULT_NOTIFICATION_CONFIG) {
  const tiers = config?.progress_tiers?.length ? config.progress_tiers : DEFAULT_NOTIFICATION_CONFIG.progress_tiers;
  for (const tier of tiers) {
    const untilMs = tier.until_ms !== undefined
      ? tier.until_ms
      : (tier.until_min == null ? null : tier.until_min * 60_000);
    const intervalMs = tier.interval_ms !== undefined
      ? tier.interval_ms
      : (tier.interval_min * 60_000);
    if (untilMs === null || elapsedMs < untilMs) return Math.max(50, Math.round(intervalMs));
  }
  const last = tiers.at(-1);
  return Math.max(50, Math.round(last.interval_ms ?? (last.interval_min * 60_000)));
}

export function cleanReadableTitle(text, maxLen = 40) {
  if (typeof text !== 'string') return '';
  let s = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, ' ')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, ' ')
    .replace(/<\/?[A-Za-z0-9_:-]+[^>]*>/g, ' ');
  const firstLine = s.split(/\r?\n/).map(line => line.replace(/^\s*(?:[#>*\-]+|\d+[.)、])\s*/, '').trim()).find(Boolean) || '';
  s = firstLine
    .replace(/^\/[a-z][a-z0-9_-]*\s+/i, '')
    .replace(/`+/g, '')
    .replace(/\*\*+/g, '')
    .replace(/[A-Za-z]:\\[^\s，。；;、"'<>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip verbose meta preambles when substantive text follows
  const stripped = s.replace(/^(?:请(?:你|先|帮我|帮忙)?|帮我|继续(?:原定|个人版|刚刚的)?|接续(?:刚刚(?:取消的)?|当前|上一轮)?|恢复(?:上次因[^，。]+的)?)\s*/u, '').trim();
  if (stripped.length >= 6) s = stripped;
  s = s.replace(/^[，,、：:\s]+/, '').trim();
  if (!s) return '';
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen);
  const boundary = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('，'),
    slice.lastIndexOf('：'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('; '),
  );
  if (boundary >= Math.floor(maxLen * 0.45)) return slice.slice(0, boundary).trim();
  return slice.slice(0, maxLen - 1).trim() + '…';
}

export function extractStageUpdate(answerText) {
  const empty = { stage_summary: null, next_step: null };
  if (typeof answerText !== 'string' || !answerText.trim()) return empty;
  const prose = answerText.replace(/```[\s\S]*?(?:```|$)/g, '\n');
  const plans = /^(?:计划(?=[：:\s]|$)|接下来|下一步|我会|我将|我先|先(?:读取|查看|检查|核对|确认)|I(?:'ll| will)\b|(?:Plan|Next steps?)(?=[：:\s]|$))/i;
  const nextStepPattern = /(?:下一步|接下来|随后|接着|然后|Next(?:\s+step)?)[：:\s]+([^。\n；;]{4,90})/i;
  for (const paragraph of prose.trim().split(/\r?\n\s*\r?\n/).reverse()) {
    if (/^\{[\s\S]*\}$/.test(paragraph.trim())) continue;
    const sentences = paragraph.split(/(?<=[。！？!?])|(?<=\.)\s+|\r?\n/)
      .map(line => line.replace(/^\s*([#>*-]+|\d+[.)])\s*/, '').replace(/\`+|\*\*+/g, '').trim())
      .filter(line => line.length >= 10 && !plans.test(line) &&
        (/[。！？.!?]$/.test(line) || /^(?:最新阶段[：:]|阶段进展[：:]|已(?:完成|验证|修复|确认)|(?:Completed|Verified|Fixed)\b)/i.test(line)));
    if (!sentences.length) continue;
    const complete = sentences.filter(line => line.length <= 1000);
    if (!complete.length) continue;
    let stage = complete.pop();
    for (const line of complete.reverse()) {
      if (line.length + stage.length + 1 > 180) break;
      stage = line + ' ' + stage;
    }
    const original = paragraph.trim();
    return {
      stage_summary: stage,
      stage_detail: original.length <= 1600 ? original : null,
      next_step: nextStepPattern.exec(original)?.[1]?.trim() ?? null,
    };
  }
  return empty;
}

/**
 * Extract the final conclusion from a potentially long multi-step answer with zero LLM calls.
 * - Short answers (<= maxLen) are returned verbatim.
 * - Long answers prefer the final explicit conclusion/summary heading section if it fits cleanly,
 *   otherwise fall back to a paragraph-aligned tail slice so the opening preamble never hides the final result.
 */
export function extractFinalConclusion(answerText, maxLen = 6000, { explicitOnly = false, includeFullText = false } = {}) {
  if (typeof answerText !== 'string') return '';
  const trimmed = answerText.trim();
  if (!trimmed) return '';
  const headingRe = /^(?:#{1,6}[ \t]*|\*\*)?(?:最终结论|结论|总结|最终结果|验收结论|交付汇总|完成汇总|Summary|Final Conclusion|Conclusion|Results?)(?:\*\*)?(?=[ \t]*[：:]|[ \t]*$)/gim;
  let lastMatchIdx = -1;
  for (const m of trimmed.matchAll(headingRe)) {
    const start = m.index;
    lastMatchIdx = start;
  }
  if (!includeFullText && lastMatchIdx >= 0) {
    const section = trimmed.slice(lastMatchIdx).trim();
    return section.length > maxLen ? section.slice(0, maxLen - 1).trimEnd() + '…' : section;
  }
  if (explicitOnly) return '';

  if (trimmed.length <= maxLen) return trimmed;

  const prefix = '…（前文已省略）\n';
  const budget = Math.max(60, maxLen - prefix.length);
  const rawTail = trimmed.slice(-budget);
  const paraBreak = rawTail.indexOf('\n\n');
  if (paraBreak > 0 && paraBreak <= Math.floor(budget * 0.35)) {
    return prefix + rawTail.slice(paraBreak + 2).trim();
  }
  const lineBreak = rawTail.indexOf('\n');
  if (lineBreak > 0 && lineBreak <= Math.floor(budget * 0.25)) {
    return prefix + rawTail.slice(lineBreak + 1).trim();
  }
  return prefix + rawTail.trim();
}

/**
 * Build a compact deduplicated list of recent meaningful activity events from job.events (zero LLM calls).
 */
export function extractRecentActivities(events, maxItems = 5) {
  if (!Array.isArray(events) || !events.length) return [];
  const skipStages = new Set(['queued', 'connecting', 'running', 'completed', 'failed', 'cancelled']);
  const out = [];
  for (let i = events.length - 1; i >= 0 && out.length < maxItems; i--) {
    const ev = events[i];
    if (!ev || skipStages.has(ev.stage)) continue;
    const label = String(ev.summary || ev.stage || '').replace(/\s+/g, ' ').trim();
    if (!label) continue;
    if (out.length && out[0].summary === label) continue;
    out.unshift({ stage: ev.stage, summary: label.slice(0, 100), at: ev.at ?? null });
  }
  return out;
}

export function classifyTaskLiveness(runtime, jobStatus, now = Date.now(), config = DEFAULT_NOTIFICATION_CONFIG) {
  if (jobStatus === 'input_required') {
    return { state: 'waiting_input', label: '等待人工审批/回答', silent_ms: 0 };
  }
  if (jobStatus === 'queued') {
    return { state: 'queued', label: '排队等待执行', silent_ms: 0 };
  }
  if (jobStatus === 'unknown') {
    return { state: 'unknown', label: '状态未确认，需人工核对', silent_ms: 0 };
  }
  if (['completed', 'failed', 'cancelled'].includes(jobStatus)) {
    return { state: jobStatus, label: { completed: '已完成', failed: '执行失败', cancelled: '已取消' }[jobStatus], silent_ms: 0 };
  }
  if (runtime?.disconnected) {
    return { state: 'disconnected', label: 'Agent 连接已断开', silent_ms: 0 };
  }
  const lastActivity = runtime?.lastActivityAt ?? runtime?.startedAt ?? now;
  const silentMs = Math.max(0, now - lastActivity);
  const silenceThresholdMs = config.silence_threshold_ms ?? (config.silence_threshold_min * 60_000);
  const toolSilenceThresholdMs = config.tool_silence_threshold_ms ?? (config.tool_silence_threshold_min * 60_000);
  const activeTools = runtime?.activeTools ? [...runtime.activeTools.values()] : [];

  if (activeTools.length > 0) {
    const currentTool = activeTools.at(-1);
    if (silentMs >= toolSilenceThresholdMs) {
      return {
        state: 'prolonged_silence',
        substate: 'tool_running',
        label: '工具运行中（长时间无新输出）',
        active_tool: currentTool.summary || currentTool.name || '工具调用',
        silent_ms: silentMs,
        last_activity_at: lastActivity,
      };
    }
    return {
      state: 'tool_running',
      label: '工具运行中',
      active_tool: currentTool.summary || currentTool.name || '工具调用',
      silent_ms: silentMs,
      last_activity_at: lastActivity,
    };
  }

  if (runtime?.lastThoughtAt && (now - runtime.lastThoughtAt) < silenceThresholdMs
    && (!runtime.lastVisibleTextAt || runtime.lastThoughtAt >= runtime.lastVisibleTextAt)) {
    return {
      state: 'thinking',
      label: '深度推理中',
      silent_ms: silentMs,
      last_activity_at: lastActivity,
    };
  }

  if (silentMs >= silenceThresholdMs) {
    return {
      state: 'prolonged_silence',
      substate: 'idle_or_long_reasoning',
      label: '长时间无新事件',
      silent_ms: silentMs,
      last_activity_at: lastActivity,
    };
  }

  return {
    state: 'active',
    label: '执行输出中',
    silent_ms: silentMs,
    last_activity_at: lastActivity,
  };
}

export function formatDurationZh(ms) {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec} 秒`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem ? `${hrs} 小时 ${rem} 分钟` : `${hrs} 小时`;
}

function contentHash(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 12);
}

export class TaskProgressTracker {
  #job;
  #config;
  #onEmit;
  #now;
  #timer = null;
  #stopped = false;
  #paused = false;
  #nextFallbackAt = 0;
  #lastPushAt = 0;
  #lastPushHash = '';
  #lastEmittedStageText = '';
  #pushCount = 0;
  #silenceSent = false;
  #runtime;

  constructor(job, config, onEmit, { now = Date.now } = {}) {
    this.#job = job;
    this.#config = normalizeNotificationConfig(config);
    this.#onEmit = onEmit;
    this.#now = now;
    const startedAt = job.startedAt ?? now();
    this.#runtime = {
      startedAt,
      lastActivityAt: startedAt,
      lastThoughtAt: null,
      lastVisibleTextAt: null,
      latestToolSummary: null,
      latestStageText: null,
      latestNextStep: null,
      activeTools: new Map(),
      disconnected: false,
      lastUserReadAt: job.progress?.last_user_read_at ?? null,
    };
    this.#pushCount = job.progress?.push_count ?? 0;
    this.#lastPushAt = job.progress?.last_push_at ?? 0;
    this.#lastPushHash = job.progress?.last_push_hash ?? '';
    this.#lastEmittedStageText = job.progress?.last_emitted_stage_text ?? '';
    this.#syncJobSnapshot();
    const firstInterval = progressIntervalMs(0, this.#config);
    this.#nextFallbackAt = startedAt + firstInterval;
    this.#arm();
  }

  get enabled() {
    return Boolean((this.#config.progress_enabled || this.#config.silence_enabled) && this.#config.enabled_events.includes('task.progress'));
  }

  get snapshot() {
    const now = this.#job.finishedAt ?? this.#now();
    const elapsedMs = Math.max(0, now - this.#runtime.startedAt);
    const liveness = classifyTaskLiveness(this.#runtime, this.#job.status, now, this.#config);
    return {
      elapsed_ms: elapsedMs,
      liveness,
      last_activity_at: this.#runtime.lastActivityAt,
      latest_tool: this.#runtime.latestToolSummary,
      latest_stage_summary: this.#runtime.latestStageText,
      next_step: this.#runtime.latestNextStep,
      last_user_read_at: this.#runtime.lastUserReadAt,
      last_push_at: this.#lastPushAt || null,
      next_progress_at: this.#stopped || this.#paused || !this.enabled ? null : this.#nextFallbackAt,
      push_count: this.#pushCount,
      last_push_hash: this.#lastPushHash || undefined,
      last_emitted_stage_text: this.#lastEmittedStageText || undefined,
    };
  }

  #syncJobSnapshot() {
    this.#job.progress = this.snapshot;
  }

  #minMilestoneGapMs() {
    if (Number.isFinite(this.#config.min_milestone_gap_ms)) return this.#config.min_milestone_gap_ms;
    return this.#config.min_milestone_gap_sec * 1000;
  }

  #usesMsTiers() {
    const tiers = this.#config?.progress_tiers;
    return Array.isArray(tiers) && tiers.some(t => Number.isFinite(t?.interval_ms));
  }

  #firstProgressMs() {
    const base = progressIntervalMs(0, this.#config);
    // For normal minute-based production tiers, guarantee short tasks (< 60s) prefer completion notice over progress spam.
    return this.#usesMsTiers() ? base : Math.max(base, 60_000);
  }

  #arm() {
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    if (this.#stopped || this.#paused || !this.enabled) return;
    const delay = Math.max(25, this.#nextFallbackAt - this.#now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#handleFallback();
    }, delay);
    this.#timer.unref?.();
  }

  pause() {
    this.#paused = true;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    this.#syncJobSnapshot();
  }

  resume() {
    if (this.#stopped || !this.#paused) return;
    this.#paused = false;
    const now = this.#now();
    this.#runtime.lastActivityAt = now;
    this.#silenceSent = false;
    const elapsed = Math.max(0, now - this.#runtime.startedAt);
    this.#nextFallbackAt = Math.max(this.#nextFallbackAt, now + progressIntervalMs(elapsed, this.#config));
    this.#syncJobSnapshot();
    this.#arm();
  }

  stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; }
    this.#syncJobSnapshot();
  }

  markUserRead(at = this.#now()) {
    if (this.#stopped) return false;
    this.#runtime.lastUserReadAt = at;
    const elapsed = Math.max(0, at - this.#runtime.startedAt);
    const interval = progressIntervalMs(elapsed, this.#config);
    this.#nextFallbackAt = Math.max(this.#nextFallbackAt, at + interval);
    this.#syncJobSnapshot();
    this.#arm();
    return true;
  }

  recordHeartbeat(evt) {
    if (this.#stopped || !evt) return;
    const at = Number.isFinite(evt.at) ? evt.at : this.#now();
    if (at > this.#runtime.lastActivityAt) this.#silenceSent = false;
    this.#runtime.lastActivityAt = Math.max(this.#runtime.lastActivityAt, at);
    if (evt.kind === 'thought') {
      this.#runtime.lastThoughtAt = at;
    } else if (evt.kind === 'tool_start') {
      const id = evt.tool_id || evt.summary || 'tool';
      this.#runtime.activeTools.set(id, { name: evt.name || id, summary: evt.summary || evt.name || '执行工具', started_at: at });
      if (evt.summary) this.#runtime.latestToolSummary = evt.summary;
    } else if (evt.kind === 'tool_end') {
      if (evt.tool_id) this.#runtime.activeTools.delete(evt.tool_id);
      else this.#runtime.activeTools.clear();
      if (evt.summary) this.#runtime.latestToolSummary = evt.summary;
    } else if (evt.kind === 'tool_activity' && evt.summary) {
      this.#runtime.latestToolSummary = evt.summary;
    } else if (evt.kind === 'disconnected') {
      this.#runtime.disconnected = true;
    }
    this.#syncJobSnapshot();
  }

  recordAnswerText(fullText, at = this.#now()) {
    if (this.#stopped) return;
    this.#runtime.lastActivityAt = Math.max(this.#runtime.lastActivityAt, at);
    this.#runtime.lastVisibleTextAt = at;
    this.#silenceSent = false;
    const { stage_summary, stage_detail, next_step } = extractStageUpdate(fullText);
    if (stage_summary) {
      this.#runtime.latestStageText = stage_summary;
      this.#job.stageDetail = stage_detail !== stage_summary ? stage_detail : null;
      this.#runtime.latestNextStep = next_step;
    }
    this.#syncJobSnapshot();
    this.#maybeEmitMilestone(at);
  }

  #maybeEmitMilestone(now) {
    if (this.#stopped || this.#paused || !this.enabled) return;
    if (this.#job.status !== 'running') return;
    const elapsed = Math.max(0, now - this.#runtime.startedAt);
    if (!this.#config.progress_enabled || this.#config.progress_mode === 'periodic') return;
    if (this.#usesMsTiers() && elapsed < this.#firstProgressMs()) return;
    if (this.#lastPushAt && (now - this.#lastPushAt) < this.#minMilestoneGapMs()) return;
    if (!this.#runtime.latestStageText) return;
    // Only emit a milestone when the stage text itself genuinely changed (file count churn must not repeat an old intro).
    if (this.#lastEmittedStageText && this.#runtime.latestStageText === this.#lastEmittedStageText) return;
    const hash = contentHash([this.#runtime.latestStageText, (this.#job.changedFiles || []).length, this.#runtime.latestToolSummary || '']);
    if (hash === this.#lastPushHash) return;
    this.#emitProgress('milestone', now, hash);
  }

  #handleFallback() {
    if (this.#stopped || this.#paused || !this.enabled) return;
    if (this.#job.status !== 'running') {
      this.#arm();
      return;
    }
    const now = this.#now();
    if (now < this.#nextFallbackAt) {
      this.#arm();
      return;
    }
    const liveness = classifyTaskLiveness(this.#runtime, this.#job.status, now, this.#config);
    const silent = liveness.state === 'prolonged_silence';
    const kind = silent ? 'silence_warning' : 'heartbeat';
    if (silent ? (!this.#config.silence_enabled || this.#silenceSent)
      : (!this.#config.progress_enabled || this.#config.progress_mode === 'event')) {
      this.#nextFallbackAt = now + progressIntervalMs(now - this.#runtime.startedAt, this.#config);
      this.#arm();
      return;
    }
    if (silent) this.#silenceSent = true;
    if (!silent && this.#config.progress_only_on_change && !this.#runtime.latestStageText
      && !this.#runtime.latestToolSummary && !(this.#job.changedFiles || []).length) {
      this.#nextFallbackAt = now + progressIntervalMs(now - this.#runtime.startedAt, this.#config);
      this.#arm();
      return;
    }
    const hash = contentHash([this.#runtime.latestStageText || '', (this.#job.changedFiles || []).length, this.#runtime.latestToolSummary || '']);
    if (kind !== 'silence_warning' && this.#config.progress_only_on_change && this.#pushCount > 0 && this.#lastPushHash && hash === this.#lastPushHash) {
      const elapsed = Math.max(0, now - this.#runtime.startedAt);
      this.#nextFallbackAt = now + progressIntervalMs(elapsed, this.#config);
      this.#syncJobSnapshot();
      this.#arm();
      return;
    }
    this.#emitProgress(kind, now, hash);
  }

  #emitProgress(kind, now, hash) {
    const elapsed = Math.max(0, now - this.#runtime.startedAt);
    const liveness = classifyTaskLiveness(this.#runtime, this.#job.status, now, this.#config);
    const unchanged = Boolean(this.#lastPushHash && hash === this.#lastPushHash);
    const stageUnchanged = Boolean(this.#lastEmittedStageText && this.#runtime.latestStageText === this.#lastEmittedStageText);
    this.#pushCount++;
    this.#lastPushAt = now;
    this.#lastPushHash = hash;
    if (this.#runtime.latestStageText) this.#lastEmittedStageText = this.#runtime.latestStageText;
    const nextInterval = progressIntervalMs(elapsed, this.#config);
    this.#nextFallbackAt = now + nextInterval;
    this.#syncJobSnapshot();

    const payload = {
      progress_kind: kind, // 'milestone' | 'heartbeat' | 'silence_warning'
      progress_seq: this.#pushCount,
      elapsed_ms: elapsed,
      liveness,
      unchanged_since_last: unchanged,
      stage_unchanged: stageUnchanged,
      stage_summary: this.#runtime.latestStageText,
      next_step: this.#runtime.latestNextStep,
      latest_tool: this.#runtime.latestToolSummary,
      changed_files_count: (this.#job.changedFiles || []).length,
      next_interval_ms: nextInterval,
      dedupe_key: `${this.#job.id}:task.progress:${this.#pushCount}:${kind}:${hash}`,
    };
    try { this.#onEmit(payload); } catch {}
    this.#arm();
  }
}
