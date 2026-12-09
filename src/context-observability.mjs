import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_CONTEXT_EVENTS = 12;
const AGY_LOG_CACHE = new Map();
const MAX_AGY_CACHE_ENTRIES = 64;
const DROP_RATIO_THRESHOLD = 0.25;
const DROP_TOKENS_THRESHOLD = 5000;

function finiteNonNeg(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function usageSnapshot(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const used = finiteNonNeg(usage.used);
  const size = Number.isFinite(usage.size) && usage.size > 0 ? usage.size : null;
  if (used === null && size === null) return null;
  const percent = used !== null && size ? Math.round((used / size) * 100000) / 1000 : (Number.isFinite(usage.percent) ? usage.percent : null);
  return { used, size, percent };
}

export function extractCacheMetrics(raw, source = null, at = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const cachedRead = finiteNonNeg(raw.cachedReadTokens ?? raw.cachedInputTokens ?? raw.cache_read_tokens ?? raw.cached_read_tokens);
  const inputTokens = finiteNonNeg(raw.inputTokens ?? raw.input_tokens);
  const cachedWrite = finiteNonNeg(raw.cachedWriteTokens ?? raw.cache_write_input_tokens ?? raw.cached_write_tokens);
  const outputTokens = finiteNonNeg(raw.outputTokens ?? raw.output_tokens);
  if (cachedRead === null && inputTokens === null && cachedWrite === null && outputTokens === null) return null;
  // Note: Codex inputTokens includes cachedInputTokens; AGY input_tokens is uncached input alongside cache_read_tokens.
  const isCodex = source === 'codex_token_usage';
  let ratio = null;
  if (cachedRead !== null && inputTokens !== null) {
    const denom = isCodex ? inputTokens : (inputTokens + cachedRead);
    if (denom > 0) ratio = Math.round((Math.min(cachedRead, denom) / denom) * 10000) / 10000;
  }
  return {
    cached_read_tokens: cachedRead,
    input_tokens: inputTokens,
    ...(cachedWrite !== null ? { cached_write_tokens: cachedWrite } : {}),
    ...(outputTokens !== null ? { output_tokens: outputTokens } : {}),
    cache_hit_ratio: ratio,
    source,
    updated_at: at,
  };
}

export function recordContextEvent(session, rawEvent) {
  if (!session || !rawEvent || !rawEvent.event_id) return null;
  const list = (session.contextEvents ??= []);
  const existing = list.find(e => e.event_id === rawEvent.event_id);
  if (existing) {
    if (!existing.after_usage && rawEvent.after_usage) existing.after_usage = rawEvent.after_usage;
    if (!existing.before_usage && rawEvent.before_usage) existing.before_usage = rawEvent.before_usage;
    if (rawEvent.confidence === 'confirmed') existing.confidence = 'confirmed';
    if (rawEvent.trigger && rawEvent.trigger !== 'unknown' && existing.trigger === 'unknown') existing.trigger = rawEvent.trigger;
    return existing;
  }
  const entry = {
    event_id: String(rawEvent.event_id),
    kind: rawEvent.kind || 'unknown_drop',
    trigger: rawEvent.trigger || 'unknown',
    at: Number.isFinite(rawEvent.at) ? rawEvent.at : Date.now(),
    source: rawEvent.source || 'usage_delta_observer',
    confidence: rawEvent.confidence === 'confirmed' ? 'confirmed' : 'inferred',
    before_usage: usageSnapshot(rawEvent.before_usage),
    after_usage: usageSnapshot(rawEvent.after_usage),
    ...(rawEvent.model_before ? { model_before: rawEvent.model_before } : {}),
    ...(rawEvent.model_after ? { model_after: rawEvent.model_after } : {}),
    ...(rawEvent.summary ? { summary: rawEvent.summary } : {}),
  };
  list.push(entry);
  if (list.length > MAX_CONTEXT_EVENTS) {
    list.splice(0, list.length - MAX_CONTEXT_EVENTS);
  }
  return entry;
}

export function observeUsageTransition(session, nextUsage, { justReconnected = false, model = null, at = Date.now() } = {}) {
  if (!session || !nextUsage) return null;
  const prev = session.contextUsage;
  const prevModel = session.lastObservedModel ?? session.model ?? null;
  const nextModel = model ?? session.model ?? null;
  if (nextModel) session.lastObservedModel = nextModel;

  // If a confirmed compaction event just happened and is awaiting after_usage, populate it directly.
  const pendingId = session._pendingCompactionEventId;
  if (pendingId && Array.isArray(session.contextEvents)) {
    const pending = session.contextEvents.find(e => e.event_id === pendingId);
    if (pending && !pending.after_usage && Number.isFinite(nextUsage.used)) {
      pending.after_usage = usageSnapshot(nextUsage);
      session._pendingCompactionEventId = null;
      return pending;
    }
  }

  if (!prev || !Number.isFinite(prev.used) || !Number.isFinite(nextUsage.used)) return null;
  const drop = prev.used - nextUsage.used;
  if (prev.used < DROP_TOKENS_THRESHOLD || drop < DROP_TOKENS_THRESHOLD || (drop / prev.used) < DROP_RATIO_THRESHOLD) {
    return null;
  }

  const windowChanged = Boolean(prev.size && nextUsage.size && prev.size !== nextUsage.size);
  const modelChanged = Boolean(prevModel && nextModel && prevModel !== nextModel);
  let kind = 'unknown_drop';
  let summary = '上下文占用显著下降（未收到原生压缩确认事件，原因待核实）';
  if (windowChanged || modelChanged) {
    kind = 'metric_or_model_change';
    summary = '上下文占用变化与模型或窗口口径变更同时发生';
  } else if (justReconnected) {
    kind = 'restart_rebuild';
    summary = '重启或重连后上下文占用显著下降（未收到原生压缩确认，可能为重建或口径重置）';
  }

  const bucket = Math.floor(at / 60_000);
  return recordContextEvent(session, {
    event_id: `delta:${kind}:${prev.used}->${nextUsage.used}:${bucket}`,
    kind,
    trigger: 'unknown',
    at,
    source: 'usage_delta_observer',
    confidence: 'inferred',
    before_usage: prev,
    after_usage: nextUsage,
    ...(prevModel ? { model_before: prevModel } : {}),
    ...(nextModel ? { model_after: nextModel } : {}),
    summary,
  });
}

function resolveAgyTranscriptFile(nativeId, appDataDir) {
  if (!nativeId || !/^[0-9a-f-]{36}$/i.test(nativeId)) return null;
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  const dirs = appDataDir ? [appDataDir, 'antigravity-cli', 'antigravity'] : ['antigravity-cli', 'antigravity'];
  const seen = new Set();
  for (const dir of dirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const compact = join(home, '.gemini', dir, 'brain', nativeId, '.system_generated', 'logs', 'transcript.jsonl');
    if (existsSync(compact)) return compact;
  }
  return null;
}

export function inspectAgyTranscriptObservability(nativeId, { appDataDir, transcriptPath, contextWindow = null } = {}) {
  const file = transcriptPath || resolveAgyTranscriptFile(nativeId, appDataDir);
  if (!file || !existsSync(file)) return null;
  let st;
  try { st = statSync(file); } catch { return null; }
  const cacheKey = `${file}`;
  const cached = AGY_LOG_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.value;
  }
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch { return null; }

  const checkpoints = [];
  let latestCache = null;
  let latestModel = null;
  let pendingCheckpoint = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Fast-path filter before JSON.parse so huge transcripts parse in <5ms
    const maybeCheckpoint = line.includes('"CHECKPOINT"');
    const maybePlanner = line.includes('"PLANNER_RESPONSE"');
    if (!maybeCheckpoint && !maybePlanner) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const ts = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : NaN;
    const at = Number.isFinite(ts) ? ts : null;

    if (entry.type === 'CHECKPOINT') {
      const inp = finiteNonNeg(entry.input_tokens);
      const cacheRead = finiteNonNeg(entry.cache_read_tokens);
      const beforeUsed = (inp !== null || cacheRead !== null) ? ((inp ?? 0) + (cacheRead ?? 0)) : null;
      const stepIdx = Number.isFinite(entry.step_index) ? entry.step_index : checkpoints.length;
      const isCompaction = typeof entry.content === 'string' && /compaction|summary/i.test(entry.content);
      const ev = {
        event_id: `agy:checkpoint:${stepIdx}`,
        kind: 'compaction',
        trigger: 'native_auto',
        at,
        source: 'agy_transcript_checkpoint',
        confidence: isCompaction ? 'confirmed' : 'inferred',
        before_usage: beforeUsed !== null ? usageSnapshot({ used: beforeUsed, size: contextWindow }) : null,
        after_usage: null,
        ...(latestModel ? { model_before: latestModel } : {}),
        summary: 'AGY 原生上下文压缩（CHECKPOINT）',
      };
      checkpoints.push(ev);
      pendingCheckpoint = ev;
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (typeof entry.model === 'string' && entry.model) latestModel = entry.model;
      const metrics = extractCacheMetrics(entry, 'agy_transcript', at ?? st.mtimeMs);
      if (metrics) latestCache = metrics;
      if (pendingCheckpoint && !pendingCheckpoint.after_usage) {
        const inp = finiteNonNeg(entry.input_tokens);
        const cacheRead = finiteNonNeg(entry.cache_read_tokens);
        if (inp !== null || cacheRead !== null) {
          pendingCheckpoint.after_usage = usageSnapshot({ used: (inp ?? 0) + (cacheRead ?? 0), size: contextWindow });
          if (latestModel) pendingCheckpoint.model_after = latestModel;
        }
        pendingCheckpoint = null;
      }
    }
  }

  const value = {
    events: checkpoints.slice(-MAX_CONTEXT_EVENTS),
    cache: latestCache,
    model: latestModel,
  };
  AGY_LOG_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, value });
  if (AGY_LOG_CACHE.size > MAX_AGY_CACHE_ENTRIES) {
    const oldest = AGY_LOG_CACHE.keys().next().value;
    if (oldest !== undefined) AGY_LOG_CACHE.delete(oldest);
  }
  return value;
}

export function buildContextObservability(session, { agyAppDataDir, transcriptPath } = {}) {
  if (!session) return null;
  const byId = new Map();
  for (const ev of (session.contextEvents || [])) {
    if (ev?.event_id) byId.set(ev.event_id, { ...ev });
  }

  let transcriptInfo = null;
  if (session.agentId === 'agy' && session.native) {
    transcriptInfo = inspectAgyTranscriptObservability(session.native, {
      appDataDir: agyAppDataDir,
      transcriptPath,
      contextWindow: session.contextUsage?.size ?? null,
    });
    for (const ev of (transcriptInfo?.events || [])) {
      const existing = byId.get(ev.event_id);
      if (!existing) byId.set(ev.event_id, { ...ev });
      else {
        byId.set(ev.event_id, {
          ...existing,
          ...ev,
          before_usage: ev.before_usage ?? existing.before_usage,
          after_usage: ev.after_usage ?? existing.after_usage,
        });
      }
    }
  }

  let events = [...byId.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
  // If a confirmed compaction event exists within 5 minutes of an inferred drop, suppress the duplicate inferred drop.
  const confirmedTimes = events
    .filter(e => e.kind === 'compaction' && e.confidence === 'confirmed' && Number.isFinite(e.at))
    .map(e => e.at);
  events = events.filter(e => {
    if (e.confidence === 'confirmed' || !Number.isFinite(e.at)) return true;
    return !confirmedTimes.some(t => Math.abs(t - e.at) <= 5 * 60_000);
  }).slice(-MAX_CONTEXT_EVENTS);

  const confirmedCompactions = events.filter(e => e.kind === 'compaction' && e.confidence === 'confirmed').length;
  const sessionCache = session.cacheMetrics ?? null;
  const logCache = transcriptInfo?.cache ?? null;
  const cache = (sessionCache && logCache)
    ? ((sessionCache.updated_at ?? 0) >= (logCache.updated_at ?? 0) ? sessionCache : logCache)
    : (sessionCache ?? logCache ?? null);

  return {
    native_session_id: session.native ?? null,
    native_continuity: session.native ? (session.reconnected ? 'preserved' : 'active') : 'not_started',
    confirmed_compactions: confirmedCompactions,
    latest_event: events.at(-1) ?? null,
    events,
    cache,
  };
}
