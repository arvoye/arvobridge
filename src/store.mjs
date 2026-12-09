import { addEvent, approvalStatus, taskStatus, terminalStatuses } from './tasks.mjs';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

let saveSeq = 0;
function syncWait(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RECENT_FULL_TERMINAL_JOBS = 40;
const MAX_RETAINED_TERMINAL_JOBS = 160;
const ARCHIVED_ANSWER_MAX_CHARS = 1200;
const ARCHIVED_ANSWER_SUFFIX = '\n…[历史任务正文已归档截断，完整上下文见原会话]';

export function pruneStoreHistory(data, {
  recentFull = RECENT_FULL_TERMINAL_JOBS,
  maxRetained = MAX_RETAINED_TERMINAL_JOBS,
  maxAnswerChars = ARCHIVED_ANSWER_MAX_CHARS,
} = {}) {
  if (!data || !Array.isArray(data.jobs) || data.jobs.length <= recentFull) return false;
  const protectedIds = new Set();
  for (const session of data.sessions ?? []) {
    if (session?.lastJobId) protectedIds.add(session.lastJobId);
    if (session?.activeJobId) protectedIds.add(session.activeJobId);
  }
  const terminal = [];
  for (const job of data.jobs) {
    if (!job) continue;
    if (terminalStatuses.has(taskStatus(job))) terminal.push(job);
    else protectedIds.add(job.id);
  }
  if (terminal.length <= recentFull) return false;

  terminal.sort((a, b) => (b.finishedAt ?? b.createdAt ?? 0) - (a.finishedAt ?? a.createdAt ?? 0));
  let mutated = false;
  const dropIds = new Set();

  for (let i = recentFull; i < terminal.length; i++) {
    const job = terminal[i];
    if (i >= maxRetained && !protectedIds.has(job.id)) {
      dropIds.add(job.id);
      mutated = true;
      continue;
    }
    if (Array.isArray(job.events) && job.events.length > 2) {
      job.events = [job.events[0], job.events[job.events.length - 1]];
      job.eventsArchived = true;
      mutated = true;
    }
    if (typeof job.answer === 'string' && job.answer.length > maxAnswerChars) {
      job.answer = job.answer.slice(0, maxAnswerChars) + ARCHIVED_ANSWER_SUFFIX;
      job.answerArchived = true;
      mutated = true;
    }
  }
  if (dropIds.size) {
    data.jobs = data.jobs.filter(job => !job || !dropIds.has(job.id));
  }
  return mutated;
}

export class Store {
  constructor(directory, initialProject) {
    mkdirSync(directory, { recursive: true });
    this.path = join(directory, 'workbench.json');
    this._lastPrunedJobCount = 0;
    try {
      this.data = JSON.parse(readFileSync(this.path, 'utf8'));
      if (this.data.schema !== 1) throw new Error('Unsupported workbench data version');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      this.data = { schema: 1, projects: [initialProject], sessions: [], jobs: [], disabled: [], defaults: {} };
    }
    this.data.defaults ??= {};
    this.recoveredUnknownJobs = [];
    for (const job of this.data.jobs) {
      for (const event of job.events ?? []) {
        if (event.input?.type === 'approval') event.input = approvalStatus(event.input);
        if (event.input?.type === 'question') event.input = approvalStatus(event.input);
      }
      const interrupted = !terminalStatuses.has(taskStatus(job));
      if (interrupted) {
        job.status = ['queued', 'connecting'].includes(job.status) || (job.status === 'input_required' && !job.startedAt)
          ? 'cancelled' : 'unknown';
        job.error = '工作台上次退出时结果未确认。请先查看原会话，避免重复发送。';
        job.finishedAt = Date.now();
        if (job.status === 'unknown') this.recoveredUnknownJobs.push(job);
      }
      delete job.prompt;
      if (interrupted || !job.events?.length) {
        const status = taskStatus(job);
        const summary = interrupted ? (status === 'cancelled' ? '任务在启动前取消' : job.error) :
          { completed: '任务已完成', failed: '任务执行失败', cancelled: '任务已取消' }[status];
        addEvent(job, status, summary, null, job.finishedAt ?? job.createdAt ?? Date.now());
      }
    }
    pruneStoreHistory(this.data);
    this._lastPrunedJobCount = this.data.jobs.length;
    this.save();
  }

  save() {
    if (this.data.jobs.length > RECENT_FULL_TERMINAL_JOBS + 8 && this.data.jobs.length >= this._lastPrunedJobCount + 8) {
      pruneStoreHistory(this.data);
      this._lastPrunedJobCount = this.data.jobs.length;
    }
    const tmp = `${this.path}.${process.pid}.${++saveSeq}.tmp`;
    const body = JSON.stringify(this.data);
    const delays = [25, 50, 100];
    try {
      writeFileSync(tmp, body, { mode: 0o600 });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmp, this.path);
          return;
        } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= delays.length) throw error;
          syncWait(delays[attempt]);
        }
      }
    } catch (error) {
      try { unlinkSync(tmp); } catch {}
      throw error;
    }
  }
}
