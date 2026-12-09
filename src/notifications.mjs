import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_EVENTS = 400;
const TERMINAL_TYPES = new Set(['task.completed', 'task.failed', 'task.cancelled', 'task.blocked']);
const PENDING_TYPES = new Set(['task.approval_required', 'task.question_required']);

let tmpSeq = 0;

function resolutionSummary(type, outcome) {
  const isQuestion = type === 'task.question_required';
  if (outcome === 'expired') return isQuestion ? '提问已超时失效' : '审批已超时失效';
  if (outcome === 'answered') return '提问已回答';
  if (outcome === 'approve' || outcome === 'approve_session' || outcome === 'approve_rule' || outcome === 'approved') return '审批已允许';
  if (outcome === 'deny' || outcome === 'denied') return '审批已拒绝';
  if (outcome === 'cancelled' || outcome === 'shutdown' || outcome === 'runtime_closed') return isQuestion ? '提问已取消' : '审批已取消';
  return isQuestion ? '提问已结束' : '审批已结束';
}

function hydrateEvent(event, now = Date.now()) {
  if (!event || !PENDING_TYPES.has(event.type)) return event;
  const expired = Number.isFinite(event.input?.expires_at) && now >= event.input.expires_at;
  if (event.actionable === false) return event;
  if (expired) {
    return {
      ...event,
      actionable: false,
      input_resolution: event.input_resolution ?? 'expired',
      summary: resolutionSummary(event.type, 'expired'),
      interaction_path: undefined,
      interaction_url: undefined,
    };
  }
  return { ...event, actionable: true };
}

export class NotificationStore {
  constructor(stateDir) {
    mkdirSync(stateDir, { recursive: true });
    this.path = join(stateDir, 'notifications.json');
    try {
      const raw = JSON.parse(readFileSync(this.path, 'utf8'));
      if (raw?.schema !== 1 || !Array.isArray(raw.events)) throw new Error('invalid');
      this.data = {
        schema: 1,
        next_event_id: Number.isSafeInteger(raw.next_event_id) && raw.next_event_id >= 1 ? raw.next_event_id : 1,
        events: raw.events.slice(-MAX_EVENTS),
        detail_key: raw.detail_key,
        consumers: raw.consumers && typeof raw.consumers === 'object' ? raw.consumers : {},
      };
    } catch {
      this.data = { schema: 1, next_event_id: 1, events: [], consumers: {} };
    }
  }

  detailProof(eventId) {
    if (!this.data.detail_key) {
      this.data.detail_key = randomBytes(32).toString('hex');
      try { this.save(); } catch { delete this.data.detail_key; return null; }
    }
    return createHmac('sha256', this.data.detail_key).update(String(eventId)).digest('hex');
  }

  detail(eventId, proof) {
    if (!this.data.detail_key || !/^[a-f0-9]{64}$/.test(proof)) return null;
    const expected = this.detailProof(eventId);
    if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(proof, 'hex'))) return null;
    const event = this.get(eventId);
    return event && Date.now() - event.at < 12 * 3600_000 ? event : null;
  }

  get lastEventId() {
    return this.data.next_event_id - 1;
  }

  save() {
    const tmp = `${this.path}.${process.pid}.${++tmpSeq}.tmp`;
    const body = JSON.stringify(this.data);
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
  }

  record(payload) {
    const dedupeKey = payload.dedupe_key ?? `${payload.task_id}:${payload.type}:${payload.input?.input_id ?? ''}`;
    const existing = this.data.events.find(e => e.dedupe_key === dedupeKey);
    if (existing) return existing;
    const entry = {
      event_id: this.data.next_event_id++,
      type: payload.type,
      at: payload.at ?? Date.now(),
      task_id: payload.task_id,
      session_id: payload.session_id,
      project_id: payload.project_id,
      ...(payload.project_name ? { project_name: payload.project_name } : {}),
      ...(payload.session_title ? { session_title: payload.session_title } : {}),
      ...(payload.task_title ? { task_title: payload.task_title } : {}),
      agent: payload.agent,
      status: payload.status,
      stage: payload.stage,
      summary: payload.summary,
      dedupe_key: dedupeKey,
      coalesce_key: payload.coalesce_key ?? payload.task_id,
      ...(payload.input ? { input: payload.input } : {}),
      ...(payload.progress ? { progress: payload.progress } : {}),
      ...(payload.quota ? { quota: payload.quota } : {}),
      ...(payload.cache_anomaly ? { cache_anomaly: payload.cache_anomaly } : {}),
      ...(payload.interaction_path ? { interaction_path: payload.interaction_path } : {}),
      ...(payload.interaction_url ? { interaction_url: payload.interaction_url } : {}),
      ...(payload.result_preview ? { result_preview: payload.result_preview } : {}),
      ...(payload.changed_files_count !== undefined ? { changed_files_count: payload.changed_files_count } : {}),
      ...(payload.duration_ms !== undefined ? { duration_ms: payload.duration_ms } : {}),
      ...(payload.error ? { error: payload.error } : {}),
    };
    this.data.events.push(entry);
    if (this.data.events.length > MAX_EVENTS) {
      this.data.events.splice(0, this.data.events.length - MAX_EVENTS);
    }
    try { this.save(); } catch (error) { console.error('Failed to persist notifications:', error.code || 'WRITE_FAILED'); }
    return entry;
  }

  eventsSince(afterEventId = 0, limit = 50) {
    const filtered = this.data.events.filter(e => e.event_id > afterEventId);
    const page = filtered.slice(0, limit);
    return {
      events: page,
      last_event_id: page.at(-1)?.event_id ?? Math.max(afterEventId, this.lastEventId),
      has_more: filtered.length > page.length,
    };
  }

  #consumerState(consumer) {
    const id = typeof consumer === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(consumer) ? consumer : 'default';
    return {
      id,
      state: this.data.consumers[id] ?? { last_acked_id: 0, acked_ids: [], updated_at: null },
    };
  }

  resolveInput(inputId, { outcome = 'resolved', at = Date.now() } = {}) {
    if (!inputId) return false;
    let changed = false;
    for (const entry of this.data.events) {
      if (!PENDING_TYPES.has(entry.type) || entry.input?.input_id !== inputId) continue;
      entry.actionable = false;
      entry.input_resolution = outcome;
      entry.resolved_at = at;
      entry.summary = resolutionSummary(entry.type, outcome);
      delete entry.interaction_path;
      delete entry.interaction_url;
      if (entry.input && typeof entry.input === 'object') {
        entry.input = { ...entry.input, resolved: true, resolution: outcome };
        delete entry.input.approval_path;
        delete entry.input.approval_url;
        delete entry.input.interaction_path;
        delete entry.input.interaction_url;
      }
      changed = true;
    }
    if (changed) {
      try { this.save(); } catch (error) { console.error('Failed to persist resolved notification:', error.code || 'WRITE_FAILED'); }
    }
    return changed;
  }

  list({ consumer = 'default', afterEventId, limit = 20, coalesce = true, includeAcked = false, types = null } = {}) {
    const { id, state } = this.#consumerState(consumer);
    const ackedSet = new Set(state.acked_ids ?? []);
    const floor = afterEventId !== undefined ? afterEventId : (includeAcked ? 0 : (state.last_acked_id ?? 0));
    const now = Date.now();

    let items = this.data.events.filter(e => {
      if (e.event_id <= floor) return false;
      if (!includeAcked && ackedSet.has(e.event_id)) return false;
      if (types?.length && !types.includes(e.type)) return false;
      return true;
    }).map(e => hydrateEvent(e, now));

    if (coalesce && items.length) {
      const terminalTasks = new Set(items.filter(e => TERMINAL_TYPES.has(e.type)).map(e => e.task_id));
      const latestByCoalesce = new Map();
      for (const item of items) {
        if (!includeAcked && PENDING_TYPES.has(item.type) && item.actionable === false) continue;
        if (terminalTasks.has(item.task_id) && !TERMINAL_TYPES.has(item.type)) continue;
        const key = TERMINAL_TYPES.has(item.type)
          ? `${item.task_id}:terminal`
          : PENDING_TYPES.has(item.type)
            ? `${item.task_id}:${item.type}:${item.input?.input_id ?? 'latest'}`
            : `${item.coalesce_key ?? item.task_id}:${item.type}`;
        latestByCoalesce.set(key, item);
      }
      items = [...latestByCoalesce.values()].sort((a, b) => a.event_id - b.event_id);
    }

    const page = items.slice(0, limit);
    return {
      consumer: id,
      notifications: page,
      unread_count: items.length,
      last_acked_id: state.last_acked_id ?? 0,
      last_event_id: this.lastEventId,
      next_cursor: page.at(-1)?.event_id ?? Math.max(floor, state.last_acked_id ?? 0),
      has_more: items.length > page.length,
    };
  }

  get(eventId) {
    const found = this.data.events.find(e => e.event_id === eventId) ?? null;
    return found ? hydrateEvent(found) : null;
  }

  ack({ consumer = 'default', upToEventId, eventIds } = {}) {
    const { id, state } = this.#consumerState(consumer);
    const next = {
      last_acked_id: state.last_acked_id ?? 0,
      acked_ids: [...(state.acked_ids ?? [])],
      updated_at: Date.now(),
    };
    if (Number.isSafeInteger(upToEventId) && upToEventId > next.last_acked_id) {
      next.last_acked_id = Math.min(upToEventId, this.lastEventId || upToEventId);
    }
    if (Array.isArray(eventIds)) {
      const set = new Set(next.acked_ids);
      for (const eid of eventIds) {
        if (Number.isSafeInteger(eid) && eid > next.last_acked_id) set.add(eid);
      }
      next.acked_ids = [...set].filter(eid => eid > next.last_acked_id).slice(-200);
    } else {
      next.acked_ids = next.acked_ids.filter(eid => eid > next.last_acked_id);
    }
    this.data.consumers[id] = next;
    try { this.save(); } catch (error) { console.error('Failed to persist notification ack:', error.code || 'WRITE_FAILED'); }
    return { consumer: id, ...next };
  }
}
