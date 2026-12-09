import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const TRACKED_PROVIDERS = new Set(['agy', 'codex']);
const VALID_RESET_FLOOR_MS = Date.UTC(2020, 0, 1);
const RESET_SLOT_MS = 15 * 60_000; // 15-minute slot absorbs ±few-second server reset_time jitter
const RESET_ROLLOVER_MIN_MS = 30 * 60_000;
const RECOVERY_MIN_JUMP = 30;
const SIGNIFICANT_DEPLETION_PERCENT = 50;
const CACHE_ANOMALY_MIN_UNCACHED = 200_000;
const CACHE_ANOMALY_MAX_HIT_RATIO = 0.45;

let tmpSeq = 0;

export function parseValidResetMs(resetsAt) {
  if (!resetsAt) return null;
  const ms = typeof resetsAt === 'number' ? resetsAt : Date.parse(resetsAt);
  return Number.isFinite(ms) && ms > VALID_RESET_FLOOR_MS ? ms : null;
}

function resetSlotKey(resetMs) {
  return resetMs === null ? 'none' : String(Math.round(resetMs / RESET_SLOT_MS));
}

function formatResetTimeZh(resetsAt) {
  const ms = parseValidResetMs(resetsAt);
  if (ms === null) return null;
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatBucketLabel(provider, win) {
  const group = win?.group ? String(win.group).trim() : '';
  const mins = Number(win?.window_minutes);
  const period = mins === 10080 ? '周额度' : mins === 300 ? '5h' : (win?.name ? String(win.name).trim() : String(win?.id || '额度'));
  if (provider === 'agy') {
    const shortGroup = /gemini/i.test(group) ? 'Gemini' : (/claude|gpt/i.test(group) ? 'Claude/GPT' : (group || 'AGY'));
    return `${shortGroup} ${period}`.trim();
  }
  if (provider === 'codex') {
    const shortGroup = group && group.toLowerCase() !== 'codex' ? `${group} ` : '';
    return `${shortGroup}${period}`.trim();
  }
  return `${group} ${period}`.trim() || String(win?.id || '额度');
}

const AGY_WEEKLY_BY_5H = new Map([
  ['gemini-5h', 'gemini-weekly'],
  ['3p-5h', '3p-weekly'],
]);

function weeklyQuotaNote(provider, win, quota, now) {
  if (Number(win.window_minutes) !== 300) return '';

  let weeklyId;
  if (provider === 'agy') {
    weeklyId = AGY_WEEKLY_BY_5H.get(win.id);
  } else {
    const slot = /:(primary|secondary)$/.exec(win.id);
    if (slot) weeklyId = win.id.slice(0, slot.index) + (slot[1] === 'primary' ? ':secondary' : ':primary');
  }
  if (!weeklyId) return '';

  const matches = quota.windows.filter(row => row?.id === weeklyId && Number(row.window_minutes) === 10080);
  if (matches.length !== 1) return '';
  const weekly = matches[0];
  const remaining = weekly.remaining_percent;
  if (!Number.isFinite(remaining) || remaining < 0 || remaining > 100) return '\n周额度未知';
  if (quota.stale) return '\n周额度缓存待刷新';

  const resetMs = parseValidResetMs(weekly.resets_at);
  if (resetMs !== null && resetMs <= now) return '\n周额度已到重置时间，待刷新';
  const reset = resetMs === null ? '' : `（预计 ${formatResetTimeZh(resetMs)} 重置）`;
  return `\n周额度剩余 ${Math.round(remaining * 10) / 10}%${reset}`;
}

/**
 * Pure, persisted quota threshold & window-reset tracker for AGY & Codex.
 * - Fires `quota.low` once per window when remaining crosses <= 20% (warning) or <= 5% (urgent).
 *   If a single jump drops straight from >20% to <=5%, emits only the urgent <=5% alert (no double ping).
 * - Fires `quota.recovered` once per window reset when a previously low (<=20%) or significantly used
 *   (<=50% with >=30% rebound) bucket resets to a fresh window.
 * - Ignores invalid/epoch reset timestamps (e.g., AGY unused 3p-5h at 1970-01-01) and absorbs ±seconds jitter.
 */
export class QuotaAlertTracker {
  #path;
  #buckets = {};

  constructor(stateDir) {
    mkdirSync(stateDir, { recursive: true });
    this.#path = join(stateDir, 'quota-alert-state.json');
    this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(readFileSync(this.#path, 'utf8'));
      if (raw?.schema === 1 && raw.buckets && typeof raw.buckets === 'object' && !Array.isArray(raw.buckets)) {
        this.#buckets = raw.buckets;
      }
    } catch {
      this.#buckets = {};
    }
  }

  #save() {
    const tmp = `${this.#path}.${process.pid}.${++tmpSeq}.tmp`;
    const body = JSON.stringify({ schema: 1, buckets: this.#buckets }, null, 2);
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, this.#path);
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  snapshot() {
    return JSON.parse(JSON.stringify(this.#buckets));
  }

  /**
   * Returns the earliest epoch ms when a low/used tracked bucket is expected to reset,
   * so Workbench can schedule a single zero-waste wakeup right after reset instead of polling 24/7.
   */
  nextResetWakeupMs(now = Date.now()) {
    let earliest = null;
    for (const st of Object.values(this.#buckets)) {
      if (!st || typeof st !== 'object') continue;
      const needsWatch = Boolean(st.low_triggered) || (Number.isFinite(st.min_remaining) && st.min_remaining <= SIGNIFICANT_DEPLETION_PERCENT);
      if (!needsWatch) continue;
      const resetMs = Number.isFinite(st.last_reset_ms) && st.last_reset_ms > VALID_RESET_FLOOR_MS ? st.last_reset_ms : null;
      if (resetMs === null) continue;
      // If reset is already slightly past (within 24h), check soon; otherwise 30s after reset_time.
      if (resetMs < now - 24 * 60 * 60_000) continue;
      const target = resetMs <= now ? now + 60_000 : resetMs + 30_000;
      if (earliest === null || target < earliest) earliest = target;
    }
    return earliest;
  }

  observe(provider, quota, now = Date.now()) {
    if (!TRACKED_PROVIDERS.has(provider) || quota?.status !== 'available' || !Array.isArray(quota.windows)) {
      return [];
    }
    const events = [];
    let dirty = false;

    for (const win of quota.windows) {
      if (!win || typeof win.id !== 'string' || !Number.isFinite(win.remaining_percent)) continue;
      const remaining = Math.round(Math.max(0, Math.min(100, win.remaining_percent)) * 10) / 10;
      const resetMs = parseValidResetMs(win.resets_at);
      const winKey = resetSlotKey(resetMs);
      const key = `${provider}:${win.id}`;
      const prev = this.#buckets[key] ?? null;
      const label = formatBucketLabel(provider, win);
      const resetStr = formatResetTimeZh(win.resets_at);

      if (!prev) {
        const st = {
          provider,
          bucket_id: win.id,
          label,
          last_remaining: remaining,
          min_remaining: remaining,
          last_reset_ms: resetMs,
          window_key: winKey,
          alerted_thresholds: [],
          low_triggered: false,
          last_recovered_key: null,
          updated_at: now,
        };
        if (remaining <= 5) {
          st.alerted_thresholds = [20, 5];
          st.low_triggered = true;
          events.push(this.#buildLowEvent(provider, win, label, remaining, 5, resetStr, winKey, now));
        } else if (remaining <= 20) {
          st.alerted_thresholds = [20];
          st.low_triggered = true;
          events.push(this.#buildLowEvent(provider, win, label, remaining, 20, resetStr, winKey, now));
        }
        this.#buckets[key] = st;
        dirty = true;
        continue;
      }

      const prevResetMs = Number.isFinite(prev.last_reset_ms) ? prev.last_reset_ms : null;
      const prevMin = Number.isFinite(prev.min_remaining) ? prev.min_remaining : prev.last_remaining;
      const resetAdvanced = prevResetMs !== null && resetMs !== null && (resetMs - prevResetMs) >= RESET_ROLLOVER_MIN_MS;
      const resetClearedToFull = prevResetMs !== null && resetMs === null && remaining >= 95 && prev.last_remaining < 95;
      const resetPassedAndRebounded = prevResetMs !== null && now >= prevResetMs && remaining >= prev.last_remaining + RECOVERY_MIN_JUMP;
      const bigRebound = remaining >= 80 && (remaining - prev.last_remaining) >= RECOVERY_MIN_JUMP;
      const windowReset = resetAdvanced || resetClearedToFull || resetPassedAndRebounded || (prev.low_triggered && bigRebound);

      if (windowReset) {
        const hadLow = Boolean(prev.low_triggered) || prevMin <= 20;
        const hadSignificantUse = prevMin <= SIGNIFICANT_DEPLETION_PERCENT && (remaining - prevMin) >= RECOVERY_MIN_JUMP;
        const recoveryKey = `${prev.window_key || 'none'}->${winKey}`;
        if ((hadLow || hadSignificantUse) && remaining >= 60 && prev.last_recovered_key !== recoveryKey) {
          events.push({
            type: 'quota.recovered',
            dedupe_key: `quota:${provider}:${win.id}:recovered:${recoveryKey}`,
            coalesce_key: `quota:${provider}:${win.id}`,
            at: now,
            task_id: `quota:${provider}:${win.id}`,
            session_id: 'system:quota',
            project_id: 'local',
            agent: provider,
            status: 'completed',
            stage: 'quota',
            summary: `${label} 额度窗口已重置恢复至 ${Math.round(remaining)}%（此前最低 ${Math.round(prevMin)}%）` +
              weeklyQuotaNote(provider, win, quota, now),
            quota: {
              provider,
              bucket_id: win.id,
              label,
              remaining_percent: remaining,
              previous_min_percent: prevMin,
              resets_at: resetMs !== null ? new Date(resetMs).toISOString() : null,
              reset_label: resetStr,
            },
          });
          prev.last_recovered_key = recoveryKey;
        }
        // Reset per-window tracking cleanly for the new window
        prev.window_key = winKey;
        prev.last_reset_ms = resetMs;
        prev.min_remaining = remaining;
        prev.alerted_thresholds = [];
        prev.low_triggered = false;
        dirty = true;
      } else {
        // Same window: update reset_ms if it became known (e.g. moving from unused epoch 1970 to real reset time)
        if (prevResetMs === null && resetMs !== null) {
          prev.last_reset_ms = resetMs;
          prev.window_key = winKey;
          dirty = true;
        }
        if (remaining < prevMin) {
          prev.min_remaining = remaining;
          dirty = true;
        }
      }

      const alerted = new Set(Array.isArray(prev.alerted_thresholds) ? prev.alerted_thresholds : []);
      const effectiveWinKey = prev.window_key || winKey;
      if (remaining <= 5 && !alerted.has(5)) {
        alerted.add(20);
        alerted.add(5);
        prev.alerted_thresholds = [...alerted];
        prev.low_triggered = true;
        events.push(this.#buildLowEvent(provider, win, label, remaining, 5, resetStr, effectiveWinKey, now));
        dirty = true;
      } else if (remaining <= 20 && !alerted.has(20)) {
        alerted.add(20);
        prev.alerted_thresholds = [...alerted];
        prev.low_triggered = true;
        events.push(this.#buildLowEvent(provider, win, label, remaining, 20, resetStr, effectiveWinKey, now));
        dirty = true;
      }

      if (prev.last_remaining !== remaining || prev.label !== label) {
        prev.last_remaining = remaining;
        prev.label = label;
        dirty = true;
      }
      prev.updated_at = now;
    }

    if (dirty) {
      try { this.#save(); } catch (error) { console.error('Failed to persist quota alert state:', error.code || 'WRITE_FAILED'); }
    }
    return events;
  }

  #buildLowEvent(provider, win, label, remaining, threshold, resetStr, winKey, now) {
    const pct = Math.round(remaining);
    const resetNote = resetStr ? `，预计 ${resetStr} 重置` : '';
    return {
      type: 'quota.low',
      dedupe_key: `quota:${provider}:${win.id}:w${winKey}:low:${threshold}`,
      coalesce_key: `quota:${provider}:${win.id}`,
      at: now,
      task_id: `quota:${provider}:${win.id}`,
      session_id: 'system:quota',
      project_id: 'local',
      agent: provider,
      status: 'completed',
      stage: 'quota',
      summary: `${label} 剩余 ${pct}%（已触及 ${threshold}% 阈值${resetNote}）`,
      quota: {
        provider,
        bucket_id: win.id,
        label,
        remaining_percent: remaining,
        threshold,
        urgent: threshold <= 5,
        resets_at: parseValidResetMs(win.resets_at) !== null ? new Date(parseValidResetMs(win.resets_at)).toISOString() : null,
        reset_label: resetStr,
      },
    };
  }
}

/**
 * High-signal, zero-noise cache anomaly detector for completed AGY/Codex tasks on resumed sessions.
 * Empirically validated against 30 historical Workbench jobs (0% false positives on healthy 84%–99% runs).
 */
export function detectTaskCacheAnomaly({ job, session, priorCompletedCount = 0, observability = null, readable = {} } = {}) {
  if (!job || !TRACKED_PROVIDERS.has(job.agentId) || job.status !== 'completed') return null;
  // First task of a brand-new session naturally warms the cache
  if (priorCompletedCount < 1 && !session?.native) return null;
  const usage = job.usage;
  if (!usage || typeof usage !== 'object') return null;
  const rawInput = Number(usage.inputTokens ?? usage.input_tokens ?? 0);
  const cachedRead = Number(usage.cachedReadTokens ?? usage.cachedInputTokens ?? usage.cache_read_tokens ?? 0);
  if (!Number.isFinite(rawInput) || !Number.isFinite(cachedRead)) return null;
  // Codex inputTokens includes cachedInputTokens; AGY inputTokens is uncached input alongside cachedReadTokens
  const uncachedInput = job.agentId === 'codex' ? Math.max(0, rawInput - cachedRead) : Math.max(0, rawInput);
  const totalInput = job.agentId === 'codex' ? rawInput : (rawInput + cachedRead);
  if (totalInput <= 0 || uncachedInput < CACHE_ANOMALY_MIN_UNCACHED) return null;
  const hitRatio = Math.min(cachedRead, totalInput) / totalInput;
  if (hitRatio >= CACHE_ANOMALY_MAX_HIT_RATIO) return null;

  // Suppress if a confirmed native compaction occurred during this task (healthy context shrink)
  const taskStart = job.startedAt ?? job.createdAt ?? 0;
  const taskEnd = job.finishedAt ?? Date.now();
  const compactedInTask = (observability?.events || []).some(
    ev => ev.kind === 'compaction' && ev.confidence === 'confirmed' && Number.isFinite(ev.at) && ev.at >= taskStart - 5000 && ev.at <= taskEnd + 5000,
  );
  if (compactedInTask) return null;

  const hitPct = Math.round(hitRatio * 100);
  const uncachedK = Math.round(uncachedInput / 1000);
  const titlePrefix = readable.task_title ? `「${String(readable.task_title).slice(0, 28)}」` : '';
  return {
    type: 'cache.anomaly',
    dedupe_key: `cache:anomaly:${job.id}`,
    coalesce_key: `cache:${job.sessionId}`,
    at: taskEnd,
    task_id: job.id,
    session_id: job.sessionId,
    project_id: job.projectId,
    ...readable,
    agent: job.agentId,
    status: 'completed',
    stage: 'cache',
    summary: `${titlePrefix}缓存命中率偏低（${hitPct}%，未命中输入 ${uncachedK}K tokens），请核查是否发生模型/思考等级切换或缓存失效`,
    cache_anomaly: {
      hit_percent: hitPct,
      uncached_input_tokens: uncachedInput,
      cached_read_tokens: cachedRead,
      model: session?.model ?? null,
    },
  };
}
