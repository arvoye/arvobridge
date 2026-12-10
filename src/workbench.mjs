import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { conversation, conversationUrl, listWebConversations as cdpListWebConversations, readWebConversation as cdpReadWebConversation } from '../adapters/browser.mjs';
import { supportedWebModes } from '../adapters/browser-options.mjs';
import { withUiMutex } from '../adapters/web-lock.mjs';
import { webSessions } from '../adapters/web-sessions.mjs';
import { AgentConnection, discover, samePath } from './agents.mjs';
import { ApprovalTicketStore } from './approval-tickets.mjs';
import { CodexRuntimeError, findCodex } from './codex-runtime.mjs';
import { AGY_APP_DATA_DIRS, normalizeResourceScope, resolveNotificationLayer, resolveResourceLock, resolveTaskConfig } from './config-inheritance.mjs';
import { buildContextObservability, extractCacheMetrics, observeUsageTransition, recordContextEvent } from './context-observability.mjs';
import { dshHistory } from './dsh-history.mjs';
import {
  FileTicketStore,
  listWorkspaceFiles,
  readImageVariant,
  readWorkspaceFile,
  redactSecrets,
  receiveRemoteFile,
  resolveAuthorizedFile,
} from './file-exchange.mjs';
import { cleanupHandoffFile, resolveExplicitHandoffFile, sweepStaleHandoffFiles, writeTempHandoffFile } from './handoff.mjs';
import { agyPermissionModeFromAcpMode, DELIVERY_MODES, harnessCapabilities, normalizePermissionMode, resolvePermissionProfile } from './harness-capabilities.mjs';
import { LEGACY_WEB_LIMIT, TEXT_LIMIT, useDirectBrowser } from './limits.mjs';
import { NotificationStore } from './notifications.mjs';
import { cleanReadableTitle, DEFAULT_NOTIFICATION_CONFIG, extractFinalConclusion, extractRecentActivities, extractStageUpdate, normalizeNotificationConfig, TaskProgressTracker } from './progress-notifier.mjs';
import { PushNotifier, WORKBENCH_EVENT_CATALOG } from './push-notifier.mjs';
import { canonicalPathForCreate, hasGit, isInside, isWithin, pathKey, projectDirectories, projectRoots } from './paths.mjs';
import { detectAgyNativeAppDataDir, listNativeSessions, parseNativeSessionId, readNativeSession } from './native-sessions.mjs';
import { createEmptyProject, existingProjectDirectory, projectDirectoryName } from './project-area.mjs';
import { createAgyQuotaReader, createDshQuotaReader } from './quotas.mjs';
import { detectTaskCacheAnomaly, QuotaAlertTracker } from './quota-alerts.mjs';
import { Store } from './store.mjs';
import { addEvent, approvalStatus, classifyTaskError, taskStatus, taskView, terminalStatuses } from './tasks.mjs';
import { createIsolatedWorktree, removeIsolatedWorktree, WorkspaceLockManager } from './worktree.mjs';

export class RequestError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; this.code = code; }
}

function directory(cwd) {
  try {
    if (typeof cwd === 'string' && isAbsolute(cwd)) {
      const real = realpathSync.native(cwd);
      if (statSync(real).isDirectory()) return real;
    }
  } catch {}
  throw new RequestError('请输入本机已存在的绝对目录');
}

function canonicalPathKey(path) {
  try { return pathKey(realpathSync.native(path)); }
  catch { return pathKey(path); }
}

function taskDirectory(input, roots) {
  if (!isAbsolute(input) || (process.platform === 'win32' && (!/^(?:[a-z]:[\\/]|[\\/]{2}[^?./\\])/i.test(input) ||
      /[:<>"|?*]/.test(input.slice(parse(input).root.length))))) throw new RequestError('cwd 需要本机绝对目录');
  const cwd = resolve(input);
  if (dirname(cwd) === cwd) throw new RequestError('cwd 不能指向卷根目录');
  try {
    const real = realpathSync.native(input);
    if (dirname(real) === real || !statSync(real).isDirectory()) throw new RequestError('cwd 需要本机绝对目录');
    return { cwd: real };
  } catch (error) {
    if (error.code !== 'ENOENT') throw new RequestError('cwd 无法访问或不是目录');
  }
  const outside = () => new RequestError('cwd 不存在，且无法在 WORKBENCH_PROJECT_ROOTS 内安全创建', 400, 'CWD_OUTSIDE_PROJECT_ROOTS');
  const parts = input.split(process.platform === 'win32' ? /[\\/]/ : '/');
  const root = roots.find(root => isInside(root, cwd));
  if (!root || parts.includes('..') || (process.platform === 'win32' && parts.some(part => part !== '.' && /[. ]$/.test(part)))) throw outside();
  try {
    if (pathKey(realpathSync.native(root)) !== pathKey(root)) throw outside();
    for (let parent = cwd; parent !== root && isInside(root, parent); parent = dirname(parent)) {
      let entry;
      try { entry = lstatSync(parent); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!entry.isDirectory() || pathKey(realpathSync.native(parent)) !== pathKey(parent)) throw outside();
      break;
    }
  } catch { throw outside(); }
  return { cwd, create: true };
}

export class Workbench {
  #running = new Map();
  #sessionQueues = new Map();
  #views = new Map();
  #connections = new Map();
  #approvals = new Map();
  #questions = new Map();
  #progressTrackers = new Map();
  #configuring = new Set();
  #nativeDsh = new Set();
  #locks = new WorkspaceLockManager();
  #usageTimer;
  #saveTimer;
  #warmupTimer;
  #quotaResetTimer;
  #closing = false;
  #startupNotifications;
  #processMetrics = new Map();
  events = new EventEmitter().setMaxListeners(0);
  globalEvents = new EventEmitter().setMaxListeners(0);
  #catalogs = new Map();
  #nativeCatalogs = new Map();
  #probes = new Map();
  #agyQuota = createAgyQuotaReader({ onAvailable: quota => {
    if (!this.#closing) this.observeQuotaSnapshot('agy', quota);
  } });
  #dshQuota = createDshQuotaReader();
  #creatingProjects = new Set();
  #restrictWorkspaces;
  #stateRoot;

  constructor(stateDir, cwd, custom = () => [], {
    manualApproval = process.env.WORKBENCH_TRUST_MODE !== 'full' || process.env.WORKBENCH_APPROVAL_MODE === 'manual',
    strictOperator = false,
    archivedFeatures = false,
    publicBaseUrl,
    pushEnv, pushFetch, pushRetryDelaysMs, deferStartupNotifications = false,
    projectRoots: configuredRoots = process.env.WORKBENCH_PROJECT_ROOTS, approvalTimeoutMs, idleTimeoutMs, newProjectRoots = [] } = {}) {
    this.stateDir = stateDir;
    this.custom = custom;
    this.archivedFeatures = archivedFeatures;
    this.manualApproval = manualApproval;
    this.strictOperator = Boolean(strictOperator);
    const testIsolatedPush = pushEnv === undefined && Boolean(process.env.NODE_TEST_CONTEXT || process.env.WORKBENCH_DISABLE_PUSH === '1');
    const urlEnv = pushEnv !== undefined ? pushEnv : (testIsolatedPush ? {} : process.env);
    let resolvedPublicBase = typeof publicBaseUrl === 'string'
      ? publicBaseUrl.trim()
      : (typeof urlEnv?.WORKBENCH_PUBLIC_BASE_URL === 'string' ? urlEnv.WORKBENCH_PUBLIC_BASE_URL.trim() : '');
    if (!resolvedPublicBase && urlEnv?.WORKBENCH_PUBLIC_BASE_URL_FILE?.trim() && existsSync(urlEnv.WORKBENCH_PUBLIC_BASE_URL_FILE.trim())) {
      try { resolvedPublicBase = readFileSync(urlEnv.WORKBENCH_PUBLIC_BASE_URL_FILE.trim(), 'utf8').replace(/^\uFEFF/, '').trim(); } catch {}
    }
    this.publicBaseUrl = /^https?:\/\/[^/\s]+/i.test(resolvedPublicBase)
      ? resolvedPublicBase.replace(/\/+$/, '') : '';
    const envTimeout = Number(process.env.WORKBENCH_APPROVAL_TIMEOUT_MS);
    this.approvalTimeoutMs = Number.isInteger(approvalTimeoutMs) && approvalTimeoutMs > 0
      ? approvalTimeoutMs
      : (Number.isInteger(envTimeout) && envTimeout >= 1000 ? envTimeout : (this.strictOperator ? 120000 : 900000));
    const envIdle = Number(process.env.WORKBENCH_IDLE_MS);
    this.idleTimeoutMs = Number.isInteger(idleTimeoutMs) && idleTimeoutMs >= 5000
      ? idleTimeoutMs
      : (Number.isInteger(envIdle) && envIdle >= 5000 ? envIdle : (this.strictOperator ? 120000 : 300000));
    const local = directory(cwd);
    this.#restrictWorkspaces = configuredRoots !== undefined;
    this.projectRoots = projectRoots(local, configuredRoots);
    this.store = new Store(stateDir, { id: 'local', name: '本机工作区', cwd: local, planner: 'dsh', executor: 'codex' });
    this.data = this.store.data;
    this.#stateRoot = realpathSync.native(stateDir);
    this.notifications = new NotificationStore(stateDir);
    this.quotaAlerts = new QuotaAlertTracker(stateDir);
    this.pushNotifier = new PushNotifier(stateDir, {
      ...(pushEnv ? { env: pushEnv } : {}),
      ...(pushFetch ? { fetchFn: pushFetch } : {}),
      ...(pushRetryDelaysMs ? { retryDelaysMs: pushRetryDelaysMs } : {}),
    });
    this.tickets = new ApprovalTicketStore();
    this.fileTickets = new FileTicketStore({ publicBaseUrl: this.publicBaseUrl });
    this.newProjectRoots = newProjectRoots;
    this.projectAreaReadOnly = Boolean(newProjectRoots.length || this.data.projects.some(project => project.managed));
    sweepStaleHandoffFiles(this.data.projects.filter(p => this.#workspaceAllowed(p.cwd)).map(p => p.cwd));
    const startupEvents = new Map();
    for (const recovered of this.store.recoveredUnknownJobs ?? []) {
      const entry = this.notifications.record({
        type: 'task.blocked',
        dedupe_key: `${recovered.id}:task.blocked:restart`,
        at: recovered.finishedAt ?? Date.now(),
        task_id: recovered.id,
        session_id: recovered.sessionId,
        project_id: recovered.projectId,
        agent: recovered.agentId,
        status: taskStatus(recovered),
        stage: 'unknown',
        summary: '服务重启导致运行中任务中断，请核对原会话状态',
        error: recovered.error,
      });
      this.globalEvents.emit('event', entry);
      startupEvents.set(entry.event_id, entry);
    }
    // Catch-up delivery for any recent (<5m) undelivered task.blocked event (e.g. hard crash before shutdown flush)
    if (!testIsolatedPush && !this.strictOperator) {
      const cutoff = Date.now() - 5 * 60 * 1000;
      const recentBlocked = this.notifications.list({ includeAcked: true, coalesce: false, limit: 20, types: ['task.blocked'] }).notifications || [];
      for (const ev of recentBlocked) {
        if ((ev.at || 0) >= cutoff) startupEvents.set(ev.event_id, ev);
      }
    }
    this.#startupNotifications = startupEvents;
    if (!deferStartupNotifications) this.deliverStartupNotifications();
    if (!process.env.NODE_TEST_CONTEXT && process.env.WORKBENCH_DISABLE_WARMUP !== '1' && !testIsolatedPush && !this.strictOperator && !this.projectAreaReadOnly) {
      this.#warmupTimer = setTimeout(() => {
        if (!this.#closing) void this.describeAgents({ refreshQuota: true, staleOk: true }).catch(() => {});
      }, 250).unref();
      this.#scheduleQuotaResetWakeup();
    }
  }

  deliverStartupNotifications() {
    this.pushNotifier.startNtfyRecovery({
      current: entry => this.#pushIsCurrent(entry),
      details: event => this.#mobileNtfyLink(event),
      stateChanged: type => {
        const summary = type === 'service.degraded' ? 'ntfy 连续未确认投递，重要通知将有限补投。'
          : 'ntfy 已再次确认接收。请查看通知详情或原对话核对最新状态。';
        const service = this.recordServiceNotification(type, summary);
        if (service.enabled) void this.pushNotifier.dispatch(service.event, { skipNtfy: type === 'service.degraded' }).catch(() => {});
      },
    });
    const events = this.#startupNotifications;
    this.#startupNotifications = undefined;
    for (const event of events?.values() ?? []) {
      const job = this.data.jobs.find(j => j.id === event.task_id);
      if (this.#notificationConfigFor(job).enabled_events.includes(event.type) && !this.pushNotifier.hasDeliveredDirect(event)) {
        void this.pushNotifier.dispatch(event).catch(() => {});
      }
    }
  }

  #pushIsCurrent(entry) {
    if (entry.type === 'notification.test') return true;
    if (!entry.task_id || entry.type.startsWith('quota.')) return this.#notificationConfigFor().enabled_events.includes(entry.type);
    const job = this.data.jobs.find(j => j.id === entry.task_id);
    if (!job || !this.#storedProjectAllowed(this.#jobProjectId(job))) return false;
    if (!this.#notificationConfigFor(job).enabled_events.includes(entry.type)) return false;
    if (entry.type === 'task.approval_required' || entry.type === 'task.question_required') {
      const queues = entry.type === 'task.approval_required' ? this.#approvals : this.#questions;
      const input = queues.get(job.id)?.[0];
      return Boolean(input && input.view.input_id === entry.input_id && !input.expired() && !job.cancelPending);
    }
    if (entry.type === 'task.queued') return job.status === 'queued';
    if (entry.type === 'task.progress' || entry.type === 'task.started') return job.status === 'running';
    return true;
  }

  #mobileNtfyLink(event) {
    if (!this.publicBaseUrl || this.strictOperator) return null;
    if (event.type === 'task.question_required') {
      const pending = this.#questions.get(event.task_id)?.[0];
      const view = pending?.view;
      if (view?.input_id === event.input?.input_id && view?.category === 'user_input'
        && view.questions?.length && view.questions.every(q => !q.is_secret)) {
        return this.publicBaseUrl + '/a/' + this.tickets.issue(view);
      }
      return null;
    }
    if (event.type === 'task.approval_required') return null;
    const job = this.data.jobs.find(j => j.id === event.task_id);
    if ((event.type !== 'notification.test' && !this.#notificationConfigFor(job).detail_enabled) || !Number.isSafeInteger(event.event_id)) return null;
    const proof = this.notifications.detailProof(event.event_id);
    return proof ? this.publicBaseUrl + '/n/' + event.event_id + '/' + proof : null;
  }

  recordServiceNotification(type, message) {
    if (!['service.maintenance', 'service.recovered', 'service.degraded'].includes(type)) throw new RequestError('无效服务事件');
    const event = this.notifications.record({
      type, agent: 'workbench', summary: String(message || '').slice(0, 480),
      dedupe_key: 'service:' + randomUUID(),
    });
    this.globalEvents.emit('event', event);
    return { event, enabled: this.#notificationConfigFor().enabled_events.includes(type), url: this.#mobileNtfyLink(event) };
  }

  notificationDetail(eventId, proof) {
    if (this.strictOperator) return null;
    const event = this.notifications.detail(eventId, proof);
    if (!event || ['task.approval_required', 'task.question_required'].includes(event.type)) return null;
    const job = this.data.jobs.find(j => j.id === event.task_id);
    if (event.type !== 'notification.test' && !this.#notificationConfigFor(job).detail_enabled) return null;
    if (!job) return event.task_id && !event.quota ? null : { event, task: null };
    if (!this.#storedProjectAllowed(this.#jobProjectId(job))) return null;
    const task = this.describeTask(job, 0);
    const session = this.data.sessions.find(item => item.id === job.sessionId);
    task.model ??= session?.model ?? null;
    const answer = task.finished_at ? job.answer || '' : '';
    const conclusion = answer && (extractFinalConclusion(answer, 2400, { explicitOnly: true }) ||
      (task.status === 'completed' ? extractFinalConclusion(answer, 2400) : extractStageUpdate(answer).stage_summary));
    return {
      event, task,
      stage_detail: !task.finished_at ? job.stageDetail : null,
      result: conclusion ? redactSecrets(conclusion) : null,
      output: answer ? redactSecrets(extractFinalConclusion(answer, 6000, { includeFullText: true })) : null,
      activities: (job.events || []).slice(-50).map(({ at, stage, summary }) => ({ at, stage, summary })),
    };
  }

  #scheduleQuotaResetWakeup() {
    if (this.#quotaResetTimer) {
      clearTimeout(this.#quotaResetTimer);
      this.#quotaResetTimer = undefined;
    }
    if (this.#closing || process.env.NODE_TEST_CONTEXT || process.env.WORKBENCH_DISABLE_WARMUP === '1' || this.strictOperator || this.projectAreaReadOnly) {
      return;
    }
    const targetMs = this.quotaAlerts.nextResetWakeupMs();
    if (!Number.isFinite(targetMs)) return;
    const delayMs = Math.max(60_000, Math.min(6 * 60 * 60_000, targetMs - Date.now()));
    this.#quotaResetTimer = setTimeout(() => {
      this.#quotaResetTimer = undefined;
      if (this.#closing) return;
      void Promise.allSettled(['agy', 'codex'].map(agentId =>
        this.describeAgents({ agentId, refreshQuota: true, staleOk: false }),
      )).finally(() => {
        if (!this.#closing) this.#scheduleQuotaResetWakeup();
      });
    }, delayMs).unref();
  }

  observeQuotaSnapshot(agentId, quota, now = Date.now()) {
    if (!quota || quota.status !== 'available') return [];
    const alerts = this.quotaAlerts.observe(agentId, quota, now);
    const cfg = this.#notificationConfigFor();
    const emitted = [];
    for (const raw of alerts) {
      const entry = this.notifications.record(raw);
      emitted.push(entry);
      this.globalEvents.emit('event', entry);
      if (cfg.enabled_events.includes(entry.type)) {
        void this.pushNotifier.dispatch(entry).catch(() => {});
      }
    }
    this.#scheduleQuotaResetWakeup();
    return emitted;
  }

  #observeTaskCompletionTelemetry(job, session) {
    if (!job || !['agy', 'codex'].includes(job.agentId)) return;
    if (job.status === 'completed') {
      const priorCompletedCount = this.data.jobs.filter(j =>
        j.sessionId === job.sessionId && j.id !== job.id && j.status === 'completed',
      ).length;
      const observability = this.#contextObservability(session);
      const anomaly = detectTaskCacheAnomaly({
        job,
        session,
        priorCompletedCount,
        observability,
        readable: this.#readableContext(job),
      });
      if (anomaly) {
        const entry = this.notifications.record(anomaly);
        this.globalEvents.emit('event', entry);
        const cfg = this.#notificationConfigFor(job);
        if (cfg.enabled_events.includes('cache.anomaly')) {
          void this.pushNotifier.dispatch(entry).catch(() => {});
        }
      }
    }
    if (!this.#closing && !process.env.NODE_TEST_CONTEXT && process.env.WORKBENCH_DISABLE_WARMUP !== '1' && !this.strictOperator && !this.projectAreaReadOnly) {
      void this.describeAgents({ agentId: job.agentId, refreshQuota: true, staleOk: false }).catch(() => {});
    }
  }

  #requireExecution() {
    if (this.projectAreaReadOnly) {
      throw new RequestError('此项目区的 Agent 写入边界尚未验证', 403, 'PROJECT_ISOLATION_UNVERIFIED');
    }
  }

  #readableContext(job) {
    const project = this.data.projects.find(p => p.id === job.projectId);
    const session = this.data.sessions.find(s => s.id === job.sessionId);
    const project_name = project?.name && project.name !== '本机工作区' ? project.name : (project?.cwd ? basename(project.cwd) : null);
    const rawSession = session?.title && session.title !== '新会话' ? session.title : null;
    const session_title = rawSession ? (cleanReadableTitle(rawSession, 48) || rawSession) : null;
    const rawTask = job.title || session_title || null;
    const task_title = rawTask ? (cleanReadableTitle(rawTask, 48) || rawTask) : null;
    return {
      ...(project_name ? { project_name } : {}),
      ...(session_title ? { session_title } : {}),
      ...(task_title ? { task_title } : {}),
    };
  }

  #notificationConfigFor(job = null) {
    const project = job?.projectId ? this.data.projects.find(p => p.id === job.projectId) : null;
    const session = job?.sessionId ? this.data.sessions.find(s => s.id === job.sessionId) : null;
    return resolveNotificationLayer({
      defaults: this.data.defaults,
      projectDefaults: project?.defaults,
      agentId: job?.agentId ?? session?.agentId ?? null,
      session,
      taskNotify: job?.notify,
    });
  }

  markTaskReadByUser(taskId) {
    const tracker = this.#progressTrackers.get(taskId);
    if (tracker) return tracker.markUserRead();
    const job = this.data.jobs.find(j => j.id === taskId);
    if (!job) return false;
    job.progress = { ...(job.progress || {}), last_user_read_at: Date.now() };
    this.#scheduleSave();
    return true;
  }

  #emitProgress(job, payload) {
    if (this.#closing || !job || job.status !== 'running') return;
    const cfg = this.#notificationConfigFor(job);
    const readable = this.#readableContext(job);
    const activeTool = payload.liveness?.active_tool || payload.latest_tool || '';
    const liveActivity = `${payload.liveness?.label || '执行中'}${activeTool ? `（${activeTool}）` : ''}${payload.changed_files_count ? ` · 已改动 ${payload.changed_files_count} 个文件` : ''}`;
    const hasFreshStage = Boolean(payload.stage_summary && !payload.unchanged_since_last && !payload.stage_unchanged);
    const summary = payload.progress_kind === 'silence_warning'
      ? `任务静默提醒：${liveActivity}`
      : (hasFreshStage ? payload.stage_summary : `任务运行中：${liveActivity}`);
    const entry = this.notifications.record({
      type: 'task.progress',
      dedupe_key: payload.dedupe_key,
      at: Date.now(),
      task_id: job.id,
      session_id: job.sessionId,
      project_id: job.projectId,
      ...readable,
      agent: job.agentId,
      status: taskStatus(job),
      stage: 'progress',
      summary,
      progress: payload,
      changed_files_count: payload.changed_files_count ?? 0,
    });
    this.globalEvents.emit('event', entry);
    if ((cfg.progress_enabled || payload.progress_kind === 'silence_warning') && cfg.enabled_events.includes('task.progress')) {
      void this.pushNotifier.dispatch(entry).catch(() => {});
    }
  }

  #resolveAgyAppDataDir(session) {
    if (session.agentId !== 'agy') return undefined;
    if (typeof session.appDataDir === 'string' && session.appDataDir.trim()) return session.appDataDir.trim();
    if (session.native) return detectAgyNativeAppDataDir(session.native);
    const configured = this.data.defaults?.agy?.agy_app_data_dir
      ?? this.data.defaults?.global?.agy_app_data_dir
      ?? process.env.WORKBENCH_AGY_APP_DATA_DIR?.trim();
    return configured || undefined;
  }

  #readLastRestartReceipt() {
    try {
      const p = join(this.stateDir, 'last-restart.json');
      if (!existsSync(p)) return null;
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch { return null; }
  }

  runtimeMetrics() {
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    let activeConnections = 0;
    for (const handle of this.#connections.values()) {
      if (handle?.connection && !handle.connection.rpc.closed) activeConnections++;
    }
    let queuedTasks = 0;
    for (const q of this.#sessionQueues.values()) queuedTasks += q.length;
    const lastRestart = this.#readLastRestartReceipt();
    return {
      pid: process.pid,
      uptime_s: Math.round(process.uptime()),
      archived_features_enabled: this.archivedFeatures,
      rss_mb: Math.round((mem.rss / 1048576) * 10) / 10,
      heap_used_mb: Math.round((mem.heapUsed / 1048576) * 10) / 10,
      cpu_user_ms: Math.round(cpu.user / 1000),
      cpu_system_ms: Math.round(cpu.system / 1000),
      active_connections: activeConnections,
      running_tasks: this.#running.size,
      queued_tasks: queuedTasks,
      idle_ttl_ms: this.idleTimeoutMs,
      ...(lastRestart ? { last_restart: lastRestart } : {}),
    };
  }

  #queuedNotices = new Map();

  #clearQueuedNotice(id) {
    clearTimeout(this.#queuedNotices.get(id));
    this.#queuedNotices.delete(id);
  }

  #emitGlobal(job, stage, summary, input) {
    const type = stage === 'input_required'
      ? (input?.type === 'question' ? 'task.question_required' : 'task.approval_required')
      : stage === 'queued_notice' ? 'task.queued'
      : stage === 'started' ? 'task.started'
      : stage === 'completed' ? 'task.completed'
      : stage === 'cancelled' ? 'task.cancelled'
      : stage === 'failed' ? (job.status === 'unknown' ? 'task.blocked' : 'task.failed')
      : null;
    if (!type) return;
    const cfg = this.#notificationConfigFor(job);
    if (stage === 'started' || terminalStatuses.has(taskStatus(job))) this.#clearQueuedNotice(job.id);
    if (['task.started', 'task.queued'].includes(type) && !cfg.enabled_events.includes(type)) return;
    const readable = this.#readableContext(job);
    const terminal = terminalStatuses.has(taskStatus(job));
    // Only permission approvals issue interactive /a/ quick-approve tickets; questions, progress, and results stay in chat.
    const isApproval = type === 'task.approval_required';
    const interactionPath = isApproval ? (input?.interaction_path ?? input?.approval_path ?? null) : null;
    const interactionUrl = isApproval ? (input?.interaction_url ?? input?.approval_url ?? null) : null;
    const finalConclusionShort = job.answer ? extractFinalConclusion(job.answer, 400) : '';
    const entry = this.notifications.record({
      type,
      at: Date.now(),
      task_id: job.id,
      session_id: job.sessionId,
      project_id: job.projectId,
      ...readable,
      agent: job.agentId,
      status: taskStatus(job),
      stage,
      summary,
      ...(input ? { input } : {}),
      ...(interactionPath ? { interaction_path: interactionPath } : {}),
      ...(interactionUrl ? { interaction_url: interactionUrl } : {}),
      ...(terminal ? {
        changed_files_count: (job.changedFiles || []).length,
        ...(finalConclusionShort ? { result_preview: finalConclusionShort } : {}),
        ...(job.startedAt && job.finishedAt ? { duration_ms: Math.max(0, job.finishedAt - job.startedAt) } : {}),
        ...(job.error ? { error: job.error } : {}),
      } : {}),
    });
    this.globalEvents.emit('event', entry);
    if (cfg.enabled_events.includes(type)) {
      void this.pushNotifier.dispatch(entry).catch(() => {});
    }
  }

  notificationStatus() {
    const agentOverrides = {};
    for (const key of ['agy', 'codex', 'dsh', 'chatgpt', 'gemini']) {
      if (this.data.defaults?.[key]?.notifications) {
        agentOverrides[key] = this.data.defaults[key].notifications;
      }
    }
    return {
      ...this.pushNotifier.status(),
      notification_config: this.#notificationConfigFor(),
      ...(Object.keys(agentOverrides).length ? { agent_notifications: agentOverrides } : {}),
      public_base_url_configured: Boolean(this.publicBaseUrl),
      pending_approvals_count: this.pendingApprovals().length,
      pending_questions_count: this.pendingQuestions().length,
      last_event_id: this.notifications.lastEventId,
    };
  }

  async sendTestNotification({ message } = {}) {
    const testEvent = this.notifications.record({
      dedupe_key: 'notification-test:' + randomUUID(),
      type: 'notification.test',
      at: Date.now(),
      project_name: 'ArvoBridge',
      task_title: '通知通路连通性测试',
      agent: 'workbench',
      summary: String(message || '请在手机查看推送并打开测试详情。').slice(0, 220),
    });
    return this.pushNotifier.sendTest(testEvent);
  }

  listEventCatalog() {
    return WORKBENCH_EVENT_CATALOG;
  }

  listEventSubscriptions() {
    return this.pushNotifier.listSubscriptions();
  }

  async subscribeEvents(input) {
    if (this.strictOperator) throw new RequestError('严格人工隔离模式下未启用外部事件回调订阅', 403, 'HUMAN_APPROVAL_REQUIRED');
    try {
      return await this.pushNotifier.subscribe({
        events: Array.isArray(input?.events) ? input.events : (typeof input?.event === 'string' ? [input.event] : ['*']),
        callbackUrl: input?.callbackUrl ?? input?.callback_url,
        secret: input?.secret,
        filters: input?.filters ?? input?.arguments ?? {},
        ttlMs: input?.ttlMs ?? input?.ttl_ms,
        verifyChallenge: input?.verifyChallenge !== false && input?.verify_challenge !== false,
      });
    } catch (error) {
      throw new RequestError(error.message || '事件订阅失败', 400, 'INVALID_SUBSCRIPTION');
    }
  }

  unsubscribeEvents(subscriptionId) {
    if (!subscriptionId) throw new RequestError('需要 subscription_id');
    return this.pushNotifier.unsubscribe(subscriptionId);
  }

  eventsSince(afterEventId = 0, limit = 50) {
    return this.notifications.eventsSince(afterEventId, limit);
  }

  listNotifications(options) {
    const page = this.notifications.list(options);
    return {
      ...page,
      pending_approvals_count: this.pendingApprovals().length,
      pending_questions_count: this.pendingQuestions().length,
    };
  }

  getNotificationDetail(eventId) {
    const event = this.notifications.get(eventId);
    if (!event) throw new RequestError('通知事件不存在', 404);
    const job = this.data.jobs.find(item => item.id === event.task_id);
    return {
      event,
      task: job ? this.describeTask(job, 4000) : null,
    };
  }

  ackNotifications(options) {
    return this.notifications.ack(options);
  }

  #record(job, stage, summary, input) {
    addEvent(job, stage, summary, input);
    if (stage === 'tool') this.#scheduleSave();
    else {
      this.#flushScheduledSave();
      this.store.save();
    }
    this.events.emit(job.id);
    this.#emitGlobal(job, stage, summary, input);
  }

  #scheduleSave() {
    if (this.#closing || this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = undefined;
      try { this.store.save(); }
      catch (error) { console.error('Failed to save debounced store:', error.code || 'WRITE_FAILED'); }
    }, 400).unref();
  }

  #flushScheduledSave() {
    if (!this.#saveTimer) return;
    clearTimeout(this.#saveTimer);
    this.#saveTimer = undefined;
  }

  #recordUsage(session, usage) {
    if (this.#closing) return;
    observeUsageTransition(session, usage, {
      justReconnected: Boolean(session._justReconnected),
      model: session.options?.model ?? null,
    });
    session._justReconnected = false;
    session.contextUsage = usage;
    this.#usageTimer ??= setTimeout(() => this.#saveUsage(), 500).unref();
  }

  #recordCompaction(session, event) {
    if (this.#closing || !session) return;
    const saved = recordContextEvent(session, {
      ...event,
      before_usage: event.before_usage ?? session.contextUsage ?? null,
      ...(session.options?.model ? { model_before: session.options.model } : {}),
    });
    if (saved && !saved.after_usage) session._pendingCompactionEventId = saved.event_id;
    this.#usageTimer ??= setTimeout(() => this.#saveUsage(), 500).unref();
  }

  #recordCacheMetrics(session, metrics) {
    if (this.#closing || !session || !metrics) return;
    session.cacheMetrics = metrics;
    this.#usageTimer ??= setTimeout(() => this.#saveUsage(), 500).unref();
  }

  #contextObservability(session) {
    if (!session) return null;
    return buildContextObservability(session, { agyAppDataDir: this.#resolveAgyAppDataDir(session) });
  }

  #saveUsage() {
    this.#flushScheduledSave();
    if (!this.#usageTimer) return;
    clearTimeout(this.#usageTimer);
    this.#usageTimer = undefined;
    try { this.store.save(); }
    catch (error) { console.error('Failed to save session context usage:', error.code || 'WRITE_FAILED'); }
  }

  #schedule(workspace, action, { sessionId = null, mode = 'write' } = {}) {
    return this.#locks.schedule({ workspace, sessionId, mode }, action);
  }

  #findLiveCodexConnection() {
    for (const handle of this.#connections.values()) {
      const conn = handle?.connection;
      if (conn?.codex && !conn.rpc.closed) return conn;
    }
    return null;
  }

  #probe(spec, cwd, operation, { staleOk = false } = {}) {
    if (this.#closing) throw new RequestError('工作台正在退出', 503);
    const key = JSON.stringify([operation, spec.command, spec.args, cwd]);
    const now = Date.now();
    const cached = this.#probes.get(key);
    if (cached) {
      if (cached.expires > now) return cached.result;
      if (staleOk && cached.value !== undefined && cached.staleUntil > now) {
        if (!cached.refreshing) {
          cached.refreshing = true;
          void this.#runProbe(spec, cwd, operation).then(val => {
            if (!val.error) {
              cached.value = val;
              cached.result = Promise.resolve(val);
              cached.expires = Date.now() + 60_000;
              cached.staleUntil = Date.now() + 1_800_000;
            }
          }).catch(() => {}).finally(() => { cached.refreshing = false; });
        }
        const { quota } = cached.value;
        return Promise.resolve(quota?.status === 'available'
          ? { ...cached.value, quota: { ...quota, stale: true } }
          : cached.value);
      }
    }
    const entry = { expires: now + 60_000, staleUntil: now + 1_800_000, result: null, value: undefined, refreshing: false };
    const result = this.#runProbe(spec, cwd, operation).then(val => {
      if (val.error) {
        entry.expires = Date.now() + 5000;
        entry.staleUntil = entry.expires;
      } else {
        entry.value = val;
        entry.expires = Date.now() + 60_000;
        entry.staleUntil = Date.now() + 1_800_000;
      }
      return val;
    });
    entry.result = result;
    this.#probes.set(key, entry);
    return result;
  }

  async #runProbe(spec, cwd, operation) {
    if (operation === 'catalog' && spec.protocol === 'codex') {
      const live = this.#findLiveCodexConnection();
      if (live) {
        try {
          const [models, quota, skills] = await Promise.all([live.models(), live.quota(), live.skills(cwd)]);
          if (skills?.length) {
            this.#nativeCatalogs.set(JSON.stringify(['codex:skills', cwd]), skills);
            this.#nativeCatalogs.set('codex:skills', skills);
          }
          return { models, quota, skills };
        } catch {}
      }
    }
    let connection;
    try {
      connection = new AgentConnection(spec, cwd);
      await connection.init();
      if (operation === 'health') return {};
      if (connection.codex) {
        const [models, quota, skills] = await Promise.all([connection.models(), connection.quota(), connection.skills(cwd)]);
        if (skills?.length) {
          this.#nativeCatalogs.set(JSON.stringify(['codex:skills', cwd]), skills);
          this.#nativeCatalogs.set('codex:skills', skills);
        }
        return { models, quota, skills };
      }
      const { native } = await connection.attach();
      const [options, commands] = await Promise.all([connection.options(native), connection.commands(native)]);
      if (commands?.length) {
        this.#nativeCatalogs.set(JSON.stringify([spec.id + ':commands', cwd]), commands);
        this.#nativeCatalogs.set(spec.id + ':commands', commands);
      }
      return { options, commands };
    } catch (error) {
      return { error: error.message };
    } finally { await connection?.close(); }
  }

  async describeAgents({ health = false, probe = false, refreshQuota = false, projectId = 'local', agentId, staleOk = false } = {}) {
    const { cwd } = this.project(projectId);
    const useSwr = staleOk && !probe;
    return Promise.all(this.agents().filter(spec => !agentId || spec.id === agentId).map(async spec => {
      const { id, name, enabled, installed, web = false, protocol } = spec;
      const found = enabled && installed;
      const entry = { id, name, enabled, installed, protocol, web,
        runtime_state: !enabled ? 'disabled' : !installed ? 'unavailable' : 'available' };
      const check = !this.projectAreaReadOnly && found && !web && (probe || (!health && protocol === 'codex'));
      const key = JSON.stringify([id, cwd]);
      const [observed, agyQuota, dshQuota] = await Promise.all([
        check ? this.#probe(spec, cwd, health ? 'health' : 'catalog', { staleOk: useSwr }) : {},
        !this.projectAreaReadOnly && !health && found && id === 'agy' ? this.#agyQuota(spec.command, cwd, refreshQuota || probe, { staleOk: useSwr }) : undefined,
        !this.projectAreaReadOnly && !health && enabled && id === 'dsh' ? this.#dshQuota(refreshQuota, { staleOk: useSwr }) : undefined,
      ]);
      if (check) entry.runtime_state = observed.error ? 'probe_failed' : 'ready';
      if (observed.error) entry.error = { code: 'PROBE_FAILED', message: observed.error };
      if (enabled && spec.diagnostic) entry.error = { code: 'AGENT_UNAVAILABLE', message: spec.diagnostic };
      if (!health) {
        entry.prompt_limit = web && !useDirectBrowser ? LEGACY_WEB_LIMIT : TEXT_LIMIT;
        entry.models = observed.models || [];
        entry.options = observed.options || (found ? this.#catalogs.get(key) ?? this.#catalogs.get(id) ?? [] : []);
        if (id === 'agy') {
          const cmds = observed.commands?.length ? observed.commands
            : (this.#nativeCatalogs.get(JSON.stringify(['agy:commands', cwd])) ?? this.#nativeCatalogs.get('agy:commands') ?? []);
          if (cmds.length) entry.native_commands = cmds;
        } else if (id === 'codex') {
          const skills = observed.skills?.length ? observed.skills
            : (this.#nativeCatalogs.get(JSON.stringify(['codex:skills', cwd])) ?? this.#nativeCatalogs.get('codex:skills') ?? []);
          if (skills.length) entry.native_skills = skills;
        }
        entry.capabilities = harnessCapabilities(id, protocol);
        entry.process_metrics = this.#agentMetricsSnapshot(id);
        const agentDefaults = this.data.defaults?.[id];
        if (agentDefaults && Object.keys(agentDefaults).length) entry.defaults = agentDefaults;
        const quota = observed.quota ?? agyQuota ?? dshQuota;
        if (quota) {
          entry.quota = quota;
          if (quota.status === 'available' && id === 'codex') {
            this.observeQuotaSnapshot(id, quota);
          }
        }
        if (id === 'agy') {
          entry.quota_meta = { source: 'official_cli', accuracy: 'official', cache_ttl_s: 60, note: '通过 agy usage --json 读取官方 5 小时/每周额度窗口' };
        } else if (id === 'codex') {
          entry.quota_meta = { source: 'official_app_server', accuracy: 'official', cache_ttl_s: 60, note: '通过 Codex App Server account/rateLimits/read 读取官方 5 小时/每周额度窗口' };
          const info = findCodex();
          entry.installation = {
            source: info.source ?? null,
            ...(info.extension ? { extension: info.extension } : {}),
            codex_home: info.codex_home,
            auth_detected: Boolean(info.auth_detected),
            candidates_count: info.candidates_count ?? 0,
          };
        } else if (id === 'dsh') {
          entry.quota_meta = {
            source: 'hybrid',
            balance_source: 'official_api',
            cost_source: 'local_ledger',
            accuracy: quota?.balance?.status === 'available' ? 'official_plus_local_ledger' : 'local_ledger_estimated',
            cache_ttl_s: 60,
            note: '费用来自本地估算账本(ledger.json)；官方实时余额需配置 WORKBENCH_DSH_BALANCE_API_KEY',
          };
        }
      } else {
        entry.process_metrics = this.#agentMetricsSnapshot(id);
      }
      return entry;
    }));
  }

  async overview({ projectId = 'local', probe = false, refreshQuota = true, includeInbox = false } = {}) {
    const agents = await this.describeAgents({
      health: false,
      probe,
      refreshQuota,
      projectId,
      staleOk: !probe,
    });
    return {
      status: 'ok',
      runtime_metrics: this.runtimeMetrics(),
      agents,
      projects: this.projects(),
      ...(includeInbox ? { inbox: this.inbox() } : {}),
    };
  }

  agents() {
    const agents = discover(this.custom(), this.data.disabled, this.stateDir);
    return this.archivedFeatures ? agents : agents.filter(agent => !agent.web);
  }

  agent(id, ready = true) {
    if (ready) this.#requireExecution();
    const spec = this.agents().find(agent => agent.id === id);
    if (!spec || (ready && (!spec.installed || !spec.enabled))) {
      throw new RequestError((spec?.enabled && spec.diagnostic) || '该 Agent 当前不可用', ready ? 409 : 404, 'AGENT_UNAVAILABLE');
    }
    return spec;
  }

  #internalDirectory(name) {
    const dir = join(this.#stateRoot, name);
    try {
      if (pathKey(canonicalPathForCreate(dir)) === pathKey(dir)) return dir;
    } catch {}
    throw new RequestError('工作台内部目录已改变或无法解析', 403, 'PATH_OUTSIDE_ROOT');
  }

  #workspaceAllowed(cwd) {
    if (!this.#restrictWorkspaces) return true;
    if (!cwd || !isAbsolute(cwd)) return false;
    try {
      const canonical = canonicalPathForCreate(cwd);
      if (this.projectRoots.some(root => isWithin(root, canonical))) return true;
      return isWithin(this.#internalDirectory('scratch'), canonical);
    } catch { return false; }
  }

  #assertWorkspace(cwd) {
    if (!this.#workspaceAllowed(cwd)) {
      throw new RequestError('工作区超出 WORKBENCH_PROJECT_ROOTS 范围', 403, 'CWD_OUTSIDE_PROJECT_ROOTS');
    }
  }

  #storedProjectAllowed(id) {
    const project = this.data.projects.find(item => item.id === id);
    return !this.#restrictWorkspaces || Boolean(project && this.#workspaceAllowed(project.cwd));
  }

  #jobProjectId(job) {
    return job.projectId ?? this.data.sessions.find(item => item.id === job.sessionId)?.projectId ?? 'local';
  }

  #readNativeSession(id, projects) {
    const result = readNativeSession(id, { projects, inferProject: !this.#restrictWorkspaces });
    if (this.#restrictWorkspaces && !this.#workspaceAllowed(result?.session?.cwd)) {
      throw new RequestError('无法确认原生会话位于已授权工作区', 403, 'CWD_OUTSIDE_PROJECT_ROOTS');
    }
    return result;
  }

  project(id) {
    const existing = this.data.projects.find(p => p.id === id);
    if (existing) {
      this.#assertWorkspace(existing.cwd);
      return existing;
    }
    if (id === 'scratch') {
      const scratchDir = this.#internalDirectory('scratch');
      mkdirSync(scratchDir, { recursive: true });
      return { id: 'scratch', name: '独立临时工作区', cwd: scratchDir, planner: 'dsh', executor: 'codex' };
    }
    const result = id?.startsWith('discovered-') ? this.#discoveredProjects().find(p => p.id === id) : undefined;
    if (!result) throw new RequestError('项目不存在', 404);
    return result;
  }

  session(id) {
    const result = this.data.sessions.find(s => s.id === id);
    if (!result) throw new RequestError('会话不存在', 404);
    if (this.#restrictWorkspaces) this.project(result.projectId);
    return result;
  }

  #discoveredProjects() {
    const seen = new Set(this.data.projects.map(project => canonicalPathKey(project.cwd)));
    const projects = [];
    for (const path of projectDirectories(this.projectRoots)) {
      if (this.newProjectRoots.some(root => pathKey(root) === pathKey(path) || isInside(root, path))) continue;
      let cwd;
      try { cwd = realpathSync.native(path); } catch { continue; }
      const key = pathKey(cwd);
      if (key !== pathKey(path) || seen.has(key)) continue;
      seen.add(key);
      projects.push({ id: 'discovered-' + createHash('sha256').update(key).digest('hex'), name: basename(cwd), cwd,
        planner: 'dsh', executor: 'codex' });
    }
    return projects;
  }

  #recordProcessMetric(agentId, kind, startupMs = 0) {
    const m = this.#processMetrics.get(agentId) ?? { spawns: 0, reuses: 0, totalStartupMs: 0, lastStartupMs: null };
    if (kind === 'spawn') {
      m.spawns++;
      m.totalStartupMs += startupMs;
      m.lastStartupMs = startupMs;
    } else if (kind === 'reuse') {
      m.reuses++;
    }
    this.#processMetrics.set(agentId, m);
  }

  #agentMetricsSnapshot(agentId) {
    const m = this.#processMetrics.get(agentId) ?? { spawns: 0, reuses: 0, totalStartupMs: 0, lastStartupMs: null };
    let active = 0;
    for (const [sid, handle] of this.#connections) {
      if (handle?.connection?.spec?.id === agentId && !handle.connection.rpc.closed) {
        const s = this.data.sessions.find(item => item.id === sid);
        if (s) active++;
      }
    }
    return {
      spawns: m.spawns,
      reuses: m.reuses,
      active_connections: active,
      idle_ttl_ms: this.idleTimeoutMs,
      avg_startup_ms: m.spawns ? Math.round(m.totalStartupMs / m.spawns) : null,
      last_startup_ms: m.lastStartupMs,
    };
  }

  #latestSessionsForProject(project) {
    const out = {};
    for (const agentId of ['agy', 'dsh', 'codex']) {
      const preferredId = project.lastSessions?.[agentId];
      let found = preferredId ? this.data.sessions.find(s => s.id === preferredId && s.projectId === project.id && s.agentId === agentId) : null;
      if (!found) {
        for (let i = this.data.sessions.length - 1; i >= 0; i--) {
          const s = this.data.sessions[i];
          if (s.projectId === project.id && s.agentId === agentId) { found = s; break; }
        }
      }
      if (found) {
        const active = this.#running.get(found.id)?.id ?? null;
        out[agentId] = {
          session_id: found.id,
          title: found.title,
          run_state: active ? 'running' : ((this.#sessionQueues.get(found.id)?.length ?? 0) ? 'queued' : 'idle'),
          ...(found.permissionMode ? { permission_mode: found.permissionMode } : {}),
        };
      } else {
        out[agentId] = null;
      }
    }
    return out;
  }

  setProjectDefaults(projectId, input) {
    if (this.strictOperator) throw new RequestError('修改项目默认配置需要关闭严格人工审批隔离模式', 403, 'HUMAN_APPROVAL_REQUIRED');
    const project = this.project(projectId);
    if (!this.data.projects.includes(project)) this.data.projects.push(project);
    const current = { ...(project.defaults ?? {}) };
    if ('default_agent' in input) {
      if (input.default_agent === null || input.default_agent === '') delete current.default_agent;
      else current.default_agent = this.agent(input.default_agent, false).id;
    }
    const scopedAgent = typeof input.agent === 'string' && input.agent.trim() ? this.agent(input.agent.trim(), false).id : null;
    const target = scopedAgent
      ? { ...(current.agents?.[scopedAgent] ?? {}) }
      : current;
    if ('model' in input) {
      if (input.model === null || input.model === '') delete target.model;
      else if (typeof input.model === 'string' && input.model.trim().length <= 256) target.model = input.model.trim();
      else throw new RequestError('默认 model 无效');
    }
    if ('reasoning_effort' in input) {
      if (input.reasoning_effort === null) delete target.reasoning_effort;
      else if (typeof input.reasoning_effort === 'string' && input.reasoning_effort.length <= 64) target.reasoning_effort = input.reasoning_effort;
      else throw new RequestError('默认 reasoning_effort 无效');
    }
    if ('permission_mode' in input) {
      if (input.permission_mode === null || input.permission_mode === '') delete target.permission_mode;
      else {
        const agentId = scopedAgent ?? current.default_agent ?? 'codex';
        const spec = this.agent(agentId, false);
        const normalized = normalizePermissionMode(spec.id, input.permission_mode, spec.protocol);
        if (!normalized) throw new RequestError('权限模式无效: ' + input.permission_mode, 400, 'INVALID_PERMISSION_MODE');
        target.permission_mode = normalized;
      }
    }
    if ('delivery' in input) {
      if (input.delivery === null || input.delivery === '') delete target.delivery;
      else if (DELIVERY_MODES.has(input.delivery)) target.delivery = input.delivery;
      else throw new RequestError('默认 delivery 无效: ' + input.delivery);
    }
    if ('sandbox' in input) {
      if (input.sandbox === null) delete target.sandbox;
      else if (typeof input.sandbox === 'boolean') target.sandbox = input.sandbox;
      else throw new RequestError('默认 sandbox 无效');
    }
    if ('resource_scope' in input) {
      if (input.resource_scope === null || input.resource_scope === '') delete target.resource_scope;
      else {
        const normalized = normalizeResourceScope(input.resource_scope);
        if (!normalized) throw new RequestError('默认 resource_scope 无效');
        target.resource_scope = normalized;
      }
    }
    if ('agy_app_data_dir' in input) {
      if (input.agy_app_data_dir === null || input.agy_app_data_dir === '') delete target.agy_app_data_dir;
      else if (AGY_APP_DATA_DIRS.has(input.agy_app_data_dir)) target.agy_app_data_dir = input.agy_app_data_dir;
      else throw new RequestError('agy_app_data_dir 仅支持 antigravity 或 antigravity-cli');
    }
    if ('notifications' in input) {
      if (input.notifications === null) delete target.notifications;
      else target.notifications = normalizeNotificationConfig(input.notifications, target.notifications ?? current.notifications ?? DEFAULT_NOTIFICATION_CONFIG);
    }
    if (scopedAgent) {
      const agentsMap = { ...(current.agents ?? {}) };
      if (Object.keys(target).length) agentsMap[scopedAgent] = target;
      else delete agentsMap[scopedAgent];
      if (Object.keys(agentsMap).length) current.agents = agentsMap;
      else delete current.agents;
    }
    if (Object.keys(current).length) project.defaults = current;
    else delete project.defaults;
    this.store.save();
    return { project_id: project.id, defaults: project.defaults ?? {} };
  }

  projects() {
    return [...this.data.projects, ...this.#discoveredProjects()]
      .filter(project => this.#workspaceAllowed(project.cwd)).map(project => ({
      ...project,
      has_git: hasGit(project.cwd),
      latest_sessions: this.#latestSessionsForProject(project),
    }));
  }

  defaults() {
    return { ...(this.data.defaults ?? {}) };
  }

  setDefaults(input) {
    if (this.strictOperator) throw new RequestError('修改默认配置需要关闭严格人工审批隔离模式', 403, 'HUMAN_APPROVAL_REQUIRED');
    this.data.defaults ??= {};
    const agentId = typeof input?.agent === 'string' ? input.agent.trim() : '';
    const isGlobalOnly = !agentId;
    if (isGlobalOnly && input && 'notifications' in input) {
      if (input.notifications === null) delete this.data.defaults.notifications;
      else this.data.defaults.notifications = normalizeNotificationConfig(input.notifications, this.data.defaults.notifications ?? DEFAULT_NOTIFICATION_CONFIG);
    }
    if (isGlobalOnly) {
      const globalKeys = ['permission_mode', 'delivery', 'sandbox', 'resource_scope', 'agy_app_data_dir'];
      const hasGlobalChange = globalKeys.some(k => input && k in input);
      if (!hasGlobalChange && !('notifications' in (input || {}))) {
        throw new RequestError('setDefaults 需要指定 agent 或全局配置项');
      }
      if (hasGlobalChange) {
        const globalCfg = { ...(this.data.defaults.global ?? {}) };
        if ('permission_mode' in input) {
          if (input.permission_mode === null || input.permission_mode === '') delete globalCfg.permission_mode;
          else if (['read_only', 'plan', 'normal', 'accept_edits', 'guardian', 'full'].includes(input.permission_mode)) {
            globalCfg.permission_mode = input.permission_mode;
          } else throw new RequestError('全局 permission_mode 无效: ' + input.permission_mode);
        }
        if ('delivery' in input) {
          if (input.delivery === null || input.delivery === '') delete globalCfg.delivery;
          else if (DELIVERY_MODES.has(input.delivery)) globalCfg.delivery = input.delivery;
          else throw new RequestError('全局 delivery 无效: ' + input.delivery);
        }
        if ('sandbox' in input) {
          if (input.sandbox === null) delete globalCfg.sandbox;
          else if (typeof input.sandbox === 'boolean') globalCfg.sandbox = input.sandbox;
          else throw new RequestError('全局 sandbox 无效');
        }
        if ('resource_scope' in input) {
          if (input.resource_scope === null || input.resource_scope === '') delete globalCfg.resource_scope;
          else {
            const normalized = normalizeResourceScope(input.resource_scope);
            if (!normalized) throw new RequestError('全局 resource_scope 无效');
            globalCfg.resource_scope = normalized;
          }
        }
        if ('agy_app_data_dir' in input) {
          if (input.agy_app_data_dir === null || input.agy_app_data_dir === '') delete globalCfg.agy_app_data_dir;
          else if (AGY_APP_DATA_DIRS.has(input.agy_app_data_dir)) globalCfg.agy_app_data_dir = input.agy_app_data_dir;
          else throw new RequestError('agy_app_data_dir 仅支持 antigravity 或 antigravity-cli');
        }
        if (Object.keys(globalCfg).length) this.data.defaults.global = globalCfg;
        else delete this.data.defaults.global;
      }
      this.store.save();
      return {
        ...(this.data.defaults.notifications ? { notifications: this.data.defaults.notifications } : {}),
        ...(this.data.defaults.global ? { global: this.data.defaults.global } : {}),
        defaults: this.defaults(),
      };
    }
    const spec = this.agent(agentId, false);
    const current = { ...(this.data.defaults[spec.id] ?? {}) };
    if ('project_id' in input) {
      if (input.project_id === null || input.project_id === '') delete current.project_id;
      else {
        const proj = this.project(input.project_id);
        current.project_id = proj.id;
        delete current.cwd;
      }
    }
    if ('cwd' in input) {
      if (input.cwd === null || input.cwd === '') delete current.cwd;
      else {
        const cwd = directory(input.cwd);
        this.#assertWorkspace(cwd);
        current.cwd = cwd;
        delete current.project_id;
      }
    }
    if ('model' in input) {
      if (input.model === null || input.model === '') delete current.model;
      else if (typeof input.model === 'string' && input.model.trim().length <= 256) current.model = input.model.trim();
      else throw new RequestError('默认 model 无效');
    }
    if ('reasoning_effort' in input) {
      if (input.reasoning_effort === null) delete current.reasoning_effort;
      else if (typeof input.reasoning_effort === 'string' && input.reasoning_effort.length <= 64) current.reasoning_effort = input.reasoning_effort;
      else throw new RequestError('默认 reasoning_effort 无效');
    }
    if ('permission_mode' in input) {
      if (input.permission_mode === null || input.permission_mode === '') delete current.permission_mode;
      else {
        const normalized = normalizePermissionMode(spec.id, input.permission_mode, spec.protocol);
        if (!normalized) throw new RequestError('该 Agent 不支持此权限模式: ' + input.permission_mode, 400, 'INVALID_PERMISSION_MODE');
        current.permission_mode = normalized;
      }
    }
    if ('delivery' in input) {
      if (input.delivery === null || input.delivery === '') delete current.delivery;
      else if (DELIVERY_MODES.has(input.delivery)) current.delivery = input.delivery;
      else throw new RequestError('默认 delivery 无效: ' + input.delivery);
    }
    if ('sandbox' in input) {
      if (input.sandbox === null) delete current.sandbox;
      else if (typeof input.sandbox === 'boolean') current.sandbox = input.sandbox;
      else throw new RequestError('默认 sandbox 无效');
    }
    if ('resource_scope' in input) {
      if (input.resource_scope === null || input.resource_scope === '') delete current.resource_scope;
      else {
        const normalized = normalizeResourceScope(input.resource_scope);
        if (!normalized) throw new RequestError('默认 resource_scope 无效');
        current.resource_scope = normalized;
      }
    }
    if ('agy_app_data_dir' in input) {
      if (input.agy_app_data_dir === null || input.agy_app_data_dir === '') delete current.agy_app_data_dir;
      else if (AGY_APP_DATA_DIRS.has(input.agy_app_data_dir)) current.agy_app_data_dir = input.agy_app_data_dir;
      else throw new RequestError('agy_app_data_dir 仅支持 antigravity 或 antigravity-cli');
    }
    if ('notifications' in input) {
      if (input.notifications === null) delete current.notifications;
      else current.notifications = normalizeNotificationConfig(input.notifications, current.notifications ?? this.data.defaults.notifications ?? DEFAULT_NOTIFICATION_CONFIG);
    }
    if (Object.keys(current).length) this.data.defaults[spec.id] = current;
    else delete this.data.defaults[spec.id];
    this.store.save();
    return { agent: spec.id, defaults: current, all_defaults: this.defaults() };
  }

  #effectivePermissionsForSession(session) {
    const handle = this.#connections.get(session.id);
    if (handle && !handle.connection.rpc.closed) {
      const live = handle.connection.liveEffectivePermissions?.() ?? handle.connection.effectivePermissions;
      if (live) return { ...live };
    }
    try {
      const spec = this.agent(session.agentId, false);
      const fallbackMode = session.permissionMode
        ?? (spec.id === 'agy' && session.options?.mode ? agyPermissionModeFromAcpMode(session.options.mode) : undefined);
      const profile = resolvePermissionProfile(spec, fallbackMode, {
        manualApproval: this.manualApproval,
        sandbox: Boolean(session.sandbox),
        inheritNative: Boolean(session.inheritNativePermission && !fallbackMode),
        appDataDir: session.appDataDir,
      });
      return profile.effective ? { ...profile.effective } : null;
    } catch {
      return null;
    }
  }

  sessionSummary(session, lastTaskAt) {
    const active = this.#running.get(session.id)?.id ?? null;
    const queued = (this.#sessionQueues.get(session.id) ?? []).map(job => job.id);
    const effective = this.#effectivePermissionsForSession(session);
    const appDataDir = this.#resolveAgyAppDataDir(session);
    const resumeCmd = session.agentId === 'agy' && session.native
      ? (appDataDir && appDataDir !== 'antigravity-cli'
        ? `agy --app-data-dir ${appDataDir} -r ${session.native}`
        : `agy -r ${session.native}`)
      : null;
    const displayTitle = session.title && session.title !== '新会话'
      ? (cleanReadableTitle(session.title, 44) || session.title)
      : session.title;
    return { session_id: session.id, project_id: session.projectId, agent: session.agentId, title: displayTitle,
      cwd: this.project(session.projectId).cwd, active_task_id: active,
      native_session_id: session.native ?? null,
      ...this.#webSessionLink(session),
      ...(resumeCmd ? { resume_command: resumeCmd } : {}),
      ...(session.agentId === 'agy' ? { app_data_dir: appDataDir ?? 'antigravity-cli', ide_visible: appDataDir === 'antigravity' } : {}),
      ...(queued.length ? { queued_task_ids: queued, queued_count: queued.length } : {}),
      run_state: active ? 'running' : (queued.length ? 'queued' : 'idle'),
      context_usage: session.contextUsage ?? null,
      context_observability: this.#contextObservability(session),
      ...(session.options?.model ? { model: session.options.model } : {}),
      ...(session.options?.effort ? { reasoning_effort: session.options.effort } : {}),
      ...(session.permissionMode ? { permission_mode: session.permissionMode } : {}),
      ...(effective ? { effective_permissions: effective } : {}),
      ...(session.pendingConfig && Object.keys(session.pendingConfig).length ? { pending_config: { ...session.pendingConfig } } : {}),
      ...(session.continuedFrom ? { continued_from: session.continuedFrom } : {}),
      ...(lastTaskAt !== undefined ? { last_task_at: lastTaskAt } : {}) };
  }

  sessions(projectId, agentId, { includeNative = false } = {}) {
    if (projectId) this.project(projectId);
    const lastTaskAt = new Map();
    for (const job of this.data.jobs) {
      const prev = lastTaskAt.get(job.sessionId);
      if (prev === undefined || job.createdAt > prev) lastTaskAt.set(job.sessionId, job.createdAt);
    }
    const tracked = this.data.sessions
      .filter(session => (!projectId || session.projectId === projectId) && (!agentId || session.agentId === agentId)
        && this.#storedProjectAllowed(session.projectId))
      .map(s => this.sessionSummary(s, lastTaskAt.get(s.id) ?? null));
    if (!includeNative) return tracked;
    const existingNatives = new Set(this.data.sessions.map(s => s.native).filter(Boolean));
    const native = listNativeSessions({
      agent: agentId || undefined,
      existingNatives,
      projects: this.projects(),
      inferProject: !this.#restrictWorkspaces,
    }).filter(item => (!projectId || item.project_id === projectId) && this.#workspaceAllowed(item.cwd));
    return [...tracked, ...native].sort((a, b) => (b.last_task_at ?? 0) - (a.last_task_at ?? 0));
  }

  editProject(input) {
    if (this.projectAreaReadOnly) throw new RequestError('请使用人工项目入口登记目录', 403);
    const name = typeof input.name === 'string' && input.name.trim().slice(0, 70);
    if (!name) throw new RequestError('请输入项目名称');
    const planner = this.agent(input.planner ?? 'dsh', false).id;
    const executor = this.agent(input.executor ?? 'codex', false).id;
    const cwd = directory(input.cwd);
    this.#assertWorkspace(cwd);
    const existing = input.id ? this.project(input.id) : undefined;
    if (existing && !samePath(cwd, existing.cwd) && this.data.sessions.some(s => s.projectId === existing.id)) {
      throw new RequestError('项目已有会话。请为新的目录创建项目。');
    }
    const project = { id: existing?.id ?? randomUUID(), cwd, name, planner, executor };
    if (existing && this.data.projects.includes(existing)) Object.assign(existing, project);
    else this.data.projects.push(project);
    this.store.save();
    return project;
  }

  #registerManagedProject(project) {
    this.data.projects.push(project);
    try { this.store.save(); }
    catch {
      this.data.projects.pop();
      throw new RequestError('无法保存项目登记', 503, 'PROJECT_REGISTRATION_FAILED');
    }
    return { project, reused: false };
  }

  openExistingProject(input) {
    if (Object.keys(input).some(key => key !== 'cwd' && key !== 'name')) throw new RequestError('打开项目只接受 cwd 和 name');
    const cwd = existingProjectDirectory(input.cwd);
    this.#assertWorkspace(cwd);
    const existing = this.data.projects.find(project => pathKey(project.cwd) === pathKey(cwd));
    if (existing) return { project: existing, reused: true };
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 70)) {
      throw new RequestError('项目显示名称无效');
    }
    return this.#registerManagedProject({ id: randomUUID(), cwd, name: input.name?.trim() ?? basename(cwd),
      planner: 'dsh', executor: 'codex', managed: true });
  }

  async createProject(input) {
    if (Object.keys(input).some(key => key !== 'name' && key !== 'root_index')) throw new RequestError('新建项目只接受 name 和 root_index');
    const name = projectDirectoryName(input.name);
    const index = input.root_index === undefined ? 0 : input.root_index;
    if (!Number.isInteger(index) || !this.newProjectRoots[index]) throw new RequestError('请选择已批准的项目根');
    const root = this.newProjectRoots[index];
    const cwd = join(root, name);
    this.#assertWorkspace(cwd);
    const key = pathKey(cwd);
    if (this.#creatingProjects.has(key) || this.data.projects.some(project => pathKey(project.cwd) === key)) {
      throw new RequestError('项目目录名称已占用', 409, 'PROJECT_DIRECTORY_EXISTS');
    }
    this.#creatingProjects.add(key);
    const project = { id: randomUUID(), cwd, name, planner: 'dsh', executor: 'codex', managed: true };
    try {
      return await createEmptyProject(root, name, { stateFile: this.store.path, id: project.id,
        register: () => this.#registerManagedProject(project) });
    } finally { this.#creatingProjects.delete(key); }
  }

  toggleAgent(id, enabled) {
    this.agent(id, false);
    if (typeof enabled !== 'boolean') throw new RequestError('Agent 状态无效');
    if (!enabled && this.data.jobs.some(job => job.agentId === id && this.#running.has(job.sessionId))) {
      throw new RequestError('该 Agent 正在处理任务', 409);
    }
    this.data.disabled = this.data.disabled.filter(value => value !== id);
    if (!enabled) {
      this.data.disabled.push(id);
      for (const s of this.data.sessions.filter(s => s.agentId === id)) this.#release(s.id);
    }
    this.store.save();
  }

  createSession(projectId, agentId, external = {}) {
    const project = this.project(projectId);
    this.agent(agentId);
    const session = { id: randomUUID(), projectId, agentId, title: external.title || '新会话', native: external.native,
      replay: null };
    if (!this.data.projects.includes(project)) this.data.projects.push(project);
    this.data.sessions.push(session);
    this.store.save();
    return session;
  }

  #webSessionLink(session) {
    if (!session?.native || !['gemini', 'chatgpt'].includes(session.agentId)) return {};
    try {
      const { url } = webSessions(this.stateDir, session.agentId).read(session.native);
      const link = conversationUrl(url, session.agentId);
      return link ? { conversation_url: link } : {};
    } catch { return {}; }
  }

  #webLockContext() {
    const port = process.env.WEBASK_PORT || '9222';
    const lockPath = process.env.WEBASK_LOCK || join(homedir(), '.ai-browser-bridge', 'workbench-' + port + '.lock');
    return { port, lockDir: dirname(lockPath) };
  }

  #resolveAttachments(projectCwd, rawAttachments) {
    if (rawAttachments === undefined || rawAttachments === null) return [];
    if (!Array.isArray(rawAttachments)) throw new RequestError('attachments 必须是文件路径数组', 400, 'INVALID_ATTACHMENTS');
    if (rawAttachments.length > 10) throw new RequestError('单次最多附带 10 个本地文件', 400, 'INVALID_ATTACHMENTS');
    const allowedRoots = this.#restrictWorkspaces
      ? this.#fileAllowedRoots({ cwd: realpathSync.native(projectCwd) })
      : [projectCwd, ...this.projectRoots, this.stateDir].map(r => {
        try { return realpathSync.native(r); } catch { return resolve(r); }
      });
    const seen = new Set();
    const resolved = [];
    for (const item of rawAttachments) {
      if (typeof item !== 'string' || !item.trim()) throw new RequestError('attachments 包含无效路径', 400, 'INVALID_ATTACHMENTS');
      const candidate = isAbsolute(item.trim()) ? item.trim() : resolve(projectCwd, item.trim());
      let real;
      try { real = realpathSync.native(candidate); }
      catch { throw new RequestError('附件文件不存在: ' + item, 400, 'INVALID_ATTACHMENTS'); }
      if (!allowedRoots.some(root => isInside(root, real))) {
        throw new RequestError('附件文件必须在工作区或工作台目录内: ' + item, 400, 'INVALID_ATTACHMENTS');
      }
      const stat = statSync(real);
      if (!stat.isFile()) throw new RequestError('附件必须是普通文件: ' + item, 400, 'INVALID_ATTACHMENTS');
      if (stat.size > 25 * 1024 * 1024) throw new RequestError('单个附件不能超过 25 MB: ' + basename(real), 400, 'INVALID_ATTACHMENTS');
      const key = pathKey(real);
      if (seen.has(key)) continue;
      seen.add(key);
      resolved.push(real);
    }
    return resolved;
  }

  #resolveFileProject({ projectId, cwd } = {}) {
    if (projectId) return this.project(projectId);
    if (cwd) {
      const workDir = taskDirectory(cwd, this.projectRoots);
      this.#assertWorkspace(workDir.cwd);
      const existing = this.data.projects.find(p => canonicalPathKey(p.cwd) === pathKey(workDir.cwd))
        || this.#discoveredProjects().find(p => samePath(p.cwd, workDir.cwd));
      if (existing) return existing;
      return { id: 'cwd', name: basename(workDir.cwd) || workDir.cwd, cwd: workDir.cwd };
    }
    return this.project('local');
  }

  #fileAllowedRoots(project) {
    return [project.cwd, ...this.projectRoots, this.#internalDirectory('artifacts')];
  }

  listProjectFiles({ projectId, cwd, path = '.', query = '', depth = 2, limit = 50 } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    try {
      const result = listWorkspaceFiles(project.cwd, {
        subPath: path || '.',
        query,
        depth,
        limit,
        allowedRoots: this.#fileAllowedRoots(project),
      });
      return { project_id: project.id, project_name: project.name, ...result };
    } catch (error) {
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  async readProjectFile({
    projectId,
    cwd,
    path,
    startLine = 1,
    maxLines = 220,
    maxChars = 16000,
    startPage = 1,
    maxPages = 10,
    maxImageDim = 1600,
    includeDownloadLink = false,
  } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    const allowedRoots = this.#fileAllowedRoots(project);
    try {
      const result = await readWorkspaceFile(path, {
        baseCwd: project.cwd,
        allowedRoots,
        startLine,
        maxLines,
        maxChars,
        startPage,
        maxPages,
        maxImageDim,
      });
      let download = null;
      if (includeDownloadLink || result.kind === 'image') {
        const { real } = resolveAuthorizedFile(path, { baseCwd: project.cwd, allowedRoots });
        download = await this.fileTickets.createDownloadTicket(real, {
          displayName: result.name,
          projectId: project.id,
          relPath: result.path,
          ttlMs: result.kind === 'image' && !includeDownloadLink ? 5 * 60 * 1000 : 10 * 60 * 1000,
        });
      }
      return {
        project_id: project.id,
        project_name: project.name,
        ...result,
        ...(download ? { download } : {}),
      };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  async shareProjectFile({ projectId, cwd, path, ttlSeconds, maxDownloads, pushToPhone = false } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    const allowedRoots = this.#fileAllowedRoots(project);
    try {
      const { real } = resolveAuthorizedFile(path, { baseCwd: project.cwd, allowedRoots });
      const relPath = isInside(project.cwd, real) ? relative(project.cwd, real).replace(/\\/g, '/') : basename(real);
      const ticket = await this.fileTickets.createDownloadTicket(real, {
        displayName: basename(real),
        projectId: project.id,
        relPath,
        ttlMs: ttlSeconds ? Number(ttlSeconds) * 1000 : undefined,
        maxDownloads,
      });
      let phonePush = null;
      if (pushToPhone) {
        const attachUrl = ticket.download_url;
        const clickUrl = ticket.view_url || ticket.download_url;
        if (!attachUrl) {
          phonePush = { sent: false, reason: 'public_base_url_unconfigured' };
        } else {
          phonePush = await this.pushNotifier.sendFileNotice({
            title: `[文件] ${ticket.filename}`,
            body: `项目 ${project.name} · ${relPath}（${Math.max(1, Math.round(ticket.bytes / 1024))} KB，${Math.round(ticket.ttl_seconds / 60)} 分钟有效）`,
            url: clickUrl,
            attach: attachUrl,
            filename: ticket.filename,
            attachType: ticket.mime_type.split(';')[0].trim(),
            attachSize: ticket.bytes,
            attachExpires: Math.floor(ticket.expires_at / 1000),
            tags: [ticket.mime_type.startsWith('image/') ? 'frame_photo' : 'page_facing_up'],
          });
        }
      }
      return {
        project_id: project.id,
        project_name: project.name,
        ...ticket,
        ...(phonePush ? { phone_push: phonePush } : {}),
      };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  async receiveProjectFile({ projectId, cwd, downloadUrl, filename, targetDir = '.workbench-inbox', overwrite = false } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    try {
      const saved = await receiveRemoteFile({
        downloadUrl,
        filename,
        projectCwd: project.cwd,
        targetDir,
        overwrite: Boolean(overwrite),
      });
      return { project_id: project.id, project_name: project.name, ...saved };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  async createProjectUploadTicket({ projectId, cwd, targetDir = '.workbench-inbox', ttlSeconds, maxFiles, pushToPhone = false } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    try {
      const ticket = this.fileTickets.createUploadTicket({
        projectId: project.id,
        projectName: project.name,
        projectCwd: project.cwd,
        targetDir,
        ttlMs: ttlSeconds ? Number(ttlSeconds) * 1000 : undefined,
        maxFiles,
      });
      let phonePush = null;
      if (pushToPhone) {
        if (!ticket.upload_url) {
          phonePush = { sent: false, reason: 'public_base_url_unconfigured' };
        } else {
          phonePush = await this.pushNotifier.sendFileNotice({
            title: `[上传到电脑] ${project.name}`,
            body: `点击打开手机传文件页面 → 落盘到 ${ticket.target_dir}（${Math.round(ticket.ttl_seconds / 60)} 分钟有效）`,
            url: ticket.upload_url,
            tags: ['outbox_tray'],
          });
        }
      }
      const { token: _omitToken, ...publicTicket } = ticket;
      return { ...publicTicket, ...(phonePush ? { phone_push: phonePush } : {}) };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  async previewProjectAsset({
    projectId,
    cwd,
    path,
    quality = 'view',
    startLine = 1,
    maxLines = 240,
    maxChars = 24000,
    startPage = 1,
    maxPages = 10,
  } = {}) {
    const project = this.#resolveFileProject({ projectId, cwd });
    const allowedRoots = this.#fileAllowedRoots(project);
    try {
      const { real } = resolveAuthorizedFile(path, { baseCwd: project.cwd, allowedRoots });
      const ext = basename(real).toLowerCase();
      if (/\.(png|jpe?g|webp|gif|bmp|svg)$/.test(ext)) {
        const res = await readImageVariant(path, { baseCwd: project.cwd, allowedRoots, quality });
        return { project_id: project.id, project_name: project.name, ...res };
      }
      const res = await readWorkspaceFile(path, {
        baseCwd: project.cwd,
        allowedRoots,
        startLine,
        maxLines,
        maxChars,
        startPage,
        maxPages,
      });
      return { project_id: project.id, project_name: project.name, ...res };
    } catch (error) {
      if (error instanceof RequestError) throw error;
      throw new RequestError(error.message, error.status || 400, error.code);
    }
  }

  getFileTicketStatus(ticketId) {
    const st = this.fileTickets.statusByPrefix(ticketId);
    if (!st) throw new RequestError('文件票据不存在或已过期', 404, 'TICKET_NOT_FOUND');
    return st;
  }

  async listWebConversations({ provider = 'all', limit = 25 } = {}) {
    this.#requireExecution();
    if (!useDirectBrowser) throw new RequestError('列举网页会话需要 Playwright CDP 模式', 409, 'WEB_CDP_REQUIRED');
    const providers = provider === 'all' ? ['chatgpt', 'gemini'] : [provider];
    if (!providers.every(p => ['chatgpt', 'gemini'].includes(p))) {
      throw new RequestError('provider 仅支持 chatgpt、gemini 或 all', 400, 'INVALID_PROVIDER');
    }
    const { port, lockDir } = this.#webLockContext();
    const withUiLock = fn => withUiMutex(lockDir, port, fn);
    const settled = await Promise.all(providers.map(async p => {
      try {
        return { provider: p, conversations: await cdpListWebConversations({ provider: p, limit, withUiLock }), error: null };
      } catch (error) {
        return { provider: p, conversations: [], error: error.message };
      }
    }));
    const conversations = settled.flatMap(s => s.conversations);
    const errors = Object.fromEntries(settled.filter(s => s.error).map(s => [s.provider, s.error]));
    return { conversations, ...(Object.keys(errors).length ? { errors } : {}) };
  }

  async readWebConversation({ provider, url, conversationId, projectId, saveToWorkspace = false, downloadArtifacts = false } = {}) {
    this.#requireExecution();
    if (!useDirectBrowser) throw new RequestError('读取网页会话需要 Playwright CDP 模式', 409, 'WEB_CDP_REQUIRED');
    let resolvedProvider = provider;
    if (!resolvedProvider && url) {
      if (conversation(url, 'chatgpt')) resolvedProvider = 'chatgpt';
      else if (conversation(url, 'gemini')) resolvedProvider = 'gemini';
    }
    if (!['chatgpt', 'gemini'].includes(resolvedProvider)) {
      throw new RequestError('请提供有效的 provider (chatgpt|gemini) 或匹配的原生网页会话 URL', 400, 'INVALID_CONVERSATION_URL');
    }
    const { port, lockDir } = this.#webLockContext();
    const withUiLock = fn => withUiMutex(lockDir, port, fn);
    const project = projectId ? this.project(projectId) : this.project('local');
    const artifactDir = downloadArtifacts ? join(this.#internalDirectory('artifacts'), `read-${resolvedProvider}-${Date.now()}`) : undefined;
    const harvested = await cdpReadWebConversation({
      provider: resolvedProvider,
      url,
      conversationId,
      artifactDir,
      withUiLock,
    });
    let saved = null;
    if (saveToWorkspace) {
      const importDir = join(project.cwd, '.workbench-imports');
      const safeId = String(harvested.conversation_id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'session';
      const filename = `${resolvedProvider}-${safeId}.md`;
      const fullPath = resolveAuthorizedFile(join(importDir, filename), { baseCwd: project.cwd, mustExist: false });
      mkdirSync(dirname(fullPath), { recursive: true });
      const mdLines = [
        '---',
        `source: ${resolvedProvider}`,
        `conversation_id: ${harvested.conversation_id}`,
        `url: ${harvested.url}`,
        `title: ${JSON.stringify(harvested.title)}`,
        `harvested_at: ${new Date().toISOString()}`,
        `citations_count: ${harvested.citations?.length || 0}`,
        '---',
        '',
        `# ${harvested.title}`,
        '',
      ];
      if (harvested.research_report) {
        mdLines.push('## Deep Research 完整报告', '', harvested.research_report, '');
      }
      if (harvested.canvas) {
        mdLines.push('## Canvas 内容', '', harvested.canvas, '');
      }
      if (harvested.messages?.length) {
        mdLines.push('## 对话记录', '');
        for (const m of harvested.messages) {
          mdLines.push(`### ${m.role === 'user' ? 'User' : 'Assistant'}`, '', m.text, '');
        }
      }
      if (harvested.citations?.length) {
        mdLines.push('## 引用来源', '');
        for (const c of harvested.citations) mdLines.push(`- [${c.title}](${c.url})`);
        mdLines.push('');
      }
      writeFileSync(fullPath, mdLines.join('\n'), 'utf8');
      saved = { full_path: fullPath, rel_path: relative(project.cwd, fullPath).replace(/\\/g, '/') };
    }
    return { ...harvested, ...(saved ? { saved } : {}) };
  }

  async importSessions(projectId, agentId, url, { hydrate = true } = {}) {
    this.#requireExecution();
    const { cwd } = this.project(projectId);
    if (url !== undefined) {
      if (!this.archivedFeatures) throw new RequestError('网页 Agent 已归档', 403, 'ARCHIVED_FEATURE');
      const link = conversationUrl(url, agentId);
      if (!link) throw new RequestError('请输入与 Agent 匹配的原生网页会话 URL', 400, 'INVALID_CONVERSATION_URL');
      const spec = this.agent(agentId);
      if (!useDirectBrowser) throw new RequestError('导入网页 URL 需要 Playwright CDP 模式', 409, 'WEB_CDP_REQUIRED');
      const files = webSessions(this.stateDir, agentId);
      const conversationId = conversation(link, agentId);
      const matches = files.list().flatMap(id => {
        const session = files.read(id);
        return session.conversationId === conversationId ? [{ id, ...session }] : [];
      });
      const tracked = this.data.sessions.find(s => s.agentId === agentId && matches.some(match => match.id === s.native));
      const existing = matches.find(match => match.id === tracked?.native) ?? matches[0];
      if ((tracked && tracked.projectId !== projectId) || (existing && !samePath(existing.cwd, cwd))) {
        throw new RequestError('网页会话已关联其他工作区', 409, 'WEB_SESSION_PROJECT_MISMATCH');
      }
      let harvested = null;
      const shouldHydrate = hydrate !== false && !(tracked && this.#running.has(tracked.id)) && (!existing || !existing.messages?.length);
      if (shouldHydrate && !process.env.NODE_TEST_CONTEXT) {
        try {
          const { port, lockDir } = this.#webLockContext();
          harvested = await cdpReadWebConversation({
            provider: agentId,
            url: link,
            conversationId,
            withUiLock: fn => withUiMutex(lockDir, port, fn),
          });
        } catch {}
      }
      const hydratedMessages = harvested
        ? [
          ...(harvested.messages || []),
          ...(harvested.research_report && !harvested.messages?.some(m => m.text?.includes(harvested.research_report.slice(0, 80)))
            ? [{ role: 'assistant', text: harvested.research_report }] : []),
        ]
        : null;
      if (existing && !existing.pending && !(tracked && this.#running.has(tracked.id))) {
        const current = files.read(existing.id);
        const changed = !current.url || (hydratedMessages?.length && !current.messages?.length);
        if (changed) {
          files.save(existing.id, {
            ...current,
            url: link,
            ...(harvested?.title ? { title: harvested.title } : {}),
            ...(hydratedMessages?.length ? { messages: hydratedMessages, updatedAt: new Date().toISOString() } : {}),
            ...(harvested?.citations?.length ? { lastArtifacts: { citations: harvested.citations, ...(harvested.canvas ? { canvas: harvested.canvas } : {}) } } : {}),
          });
        }
      }
      if (tracked) {
        if (harvested?.title && tracked.title.endsWith('· 已有会话')) {
          tracked.title = cleanReadableTitle(harvested.title, 60) || tracked.title;
          this.store.save();
        }
        return {
          imported: 0,
          hydrated: Boolean(hydratedMessages?.length),
          messages_count: hydratedMessages?.length ?? existing?.messages?.length ?? 0,
          citations_count: harvested?.citations?.length ?? 0,
          session: this.sessionSummary(tracked),
        };
      }
      const native = existing?.id ?? randomUUID();
      if (!existing) {
        files.save(native, {
          cwd: resolve(cwd),
          conversationId,
          url: link,
          ...(harvested?.title ? { title: harvested.title } : {}),
          messages: hydratedMessages ?? [],
          ...(hydratedMessages?.length ? { updatedAt: new Date().toISOString() } : {}),
          ...(harvested?.citations?.length ? { lastArtifacts: { citations: harvested.citations, ...(harvested.canvas ? { canvas: harvested.canvas } : {}) } } : {}),
        });
      }
      const title = harvested?.title ? (cleanReadableTitle(harvested.title, 60) || (spec.name + ' · 已有会话')) : (spec.name + ' · 已有会话');
      const session = this.createSession(projectId, agentId, { native, title });
      return {
        imported: 1,
        hydrated: Boolean(hydratedMessages?.length),
        messages_count: hydratedMessages?.length ?? existing?.messages?.length ?? 0,
        citations_count: harvested?.citations?.length ?? 0,
        session: this.sessionSummary(session),
      };
    }
    const connection = new AgentConnection(this.agent(agentId), cwd);
    let imported = 0;
    try {
      await connection.init();
      for (const item of await connection.list()) {
        const matched = this.data.sessions.find(s => s.projectId === projectId && s.agentId === agentId && s.native === item.id);
        if (matched) {
          if (!this.#running.has(matched.id)) this.#views.delete(matched.id);
          continue;
        }
        this.createSession(projectId, agentId, { title: item.title.slice(0, 100), native: item.id });
        imported++;
      }
      return { imported };
    } finally { await connection.close(); }
  }

  async #load(session) {
    if (!session.native) return [];
    this.#requireExecution();
    const { cwd } = this.project(session.projectId);
    if (session.agentId === 'dsh') {
      const history = await dshHistory(session.native, cwd);
      if (history) { this.#nativeDsh.add(session.id); return history; }
      this.#nativeDsh.delete(session.id);
      return [...(session.replay || [])];
    }
    if (session.replay) return [...session.replay];
    const spec = this.agent(session.agentId, false);
    if (!spec.installed) throw new Error(spec.diagnostic || '请恢复 Agent 可执行程序以读取历史');
    const appDataDir = this.#resolveAgyAppDataDir(session);
    const loadProfile = appDataDir
      ? resolvePermissionProfile(spec, session.permissionMode, { manualApproval: this.manualApproval, sandbox: Boolean(session.sandbox), appDataDir })
      : undefined;
    const connection = new AgentConnection(spec, cwd, undefined, loadProfile ? { permissionProfile: loadProfile } : undefined);
    try {
      await connection.init();
      const result = await connection.attach(session.native, { read: true });
      return result.messages ?? [];
    } finally { await connection.close(); }
  }

  async open(id) {
    const parsedNative = parseNativeSessionId(id);
    if (parsedNative) {
      if (!['agy-ide', 'agy-cli'].includes(parsedNative.source)) {
        const existing = this.data.sessions.find(s => s.native?.toLowerCase() === parsedNative.native);
        if (existing) return this.open(existing.id);
      }
      const direct = this.#readNativeSession(id, this.projects());
      if (direct) return direct;
      if (['agy-ide', 'agy-cli'].includes(parsedNative.source)) throw new RequestError('会话不存在', 404);
      const spec = this.agent(parsedNative.agent, false);
      const project = this.project('local');
      let messages = [];
      let historyError;
      try {
        if (parsedNative.agent === 'dsh') {
          messages = (await dshHistory(parsedNative.native, project.cwd)) ?? [];
        } else if (spec.installed) {
          const connection = new AgentConnection(spec, project.cwd);
          try {
            await connection.init();
            messages = (await connection.attach(parsedNative.native, { read: true })).messages ?? [];
          } finally { await connection.close(); }
        }
      } catch (error) { historyError = error.message; }
      return {
        session: { session_id: id, project_id: null, agent: parsedNative.agent, title: `${parsedNative.agent.toUpperCase()} 原生会话`,
          cwd: null, active_task_id: null, context_usage: null, source: parsedNative.source, native_only: true },
        native_session_id: parsedNative.native,
        messages,
        history_error: historyError ?? null,
        history_scope: 'native',
      };
    }
    const session = this.session(id);
    if (!this.#running.has(id) && (session.agentId === 'dsh' || session.agentId === 'agy')) {
      this.#views.delete(id);
    }
    let messages = this.#views.get(id);
    let historyError;
    if (!messages) {
      try {
        const pending = this.#load(session);
        messages = await pending;
        if (this.#views.has(id)) messages = this.#views.get(id);
        else this.#views.set(id, messages);
      } catch (error) {
        historyError = error.message;
        messages = this.#views.get(id) || [];
      }
    }
    return { session: this.sessionSummary(session), messages, history_error: historyError ?? null,
      history_scope: ['gemini', 'chatgpt'].includes(session.agentId) ||
        ((session.replay || session.agentId === 'dsh') && !this.#nativeDsh.has(id)) ? 'workbench' : 'native' };
  }

  #approval(job, preview, signal) {
    return new Promise(resolve => {
      if (this.#closing || signal.aborted || job.cancelPending || !['running', 'input_required'].includes(job.status)) {
        resolve(null);
        return;
      }
      const queue = this.#approvals.get(job.id) ?? [];
      const created_at = Date.now();
      const expires_at = created_at + this.approvalTimeoutMs;
      const deadline = performance.now() + this.approvalTimeoutMs;
      const readable = this.#readableContext(job);
      const view = { ...preview, ...readable, input_id: randomUUID(), type: 'approval', task_id: job.id, session_id: job.sessionId,
        project_id: job.projectId, agent: job.agentId, created_at, expires_at };
      if (!this.strictOperator) {
        const ticket = this.tickets.issue(view);
        view.approval_ticket = ticket;
        view.approval_path = '/a/' + ticket;
        view.interaction_path = view.approval_path;
        if (this.publicBaseUrl) {
          view.approval_url = this.publicBaseUrl + view.approval_path;
          view.interaction_url = view.approval_url;
        }
      }
      const expired = () => Date.now() >= expires_at || performance.now() >= deadline;
      const finish = (decision, outcome = decision) => {
        const index = queue.indexOf(entry);
        if (index < 0) return false;
        const audit = { input_id: view.input_id, category: view.category, decision: outcome,
          actor: decision ? 'local-operator' : 'system', at: Date.now() };
        (job.approvalAudit ??= []).push(audit);
        if (decision) {
          try { this.store.save(); }
          catch { job.approvalAudit.pop(); return false; }
        }
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.tickets.revokeByInputId(view.input_id);
        this.notifications.resolveInput(view.input_id, { outcome: outcome || (decision ? 'approved' : 'ended') });
        queue.splice(index, 1);
        if (!queue.length) this.#approvals.delete(job.id);
        try {
          if (index === 0 && !this.#closing && !job.cancelPending && job.status === 'input_required') {
            if (queue.length) this.#record(job, 'input_required', '等待人工审批', approvalStatus(queue[0].view, { includeDetail: !this.strictOperator }));
            else {
              job.status = 'running';
              this.#progressTrackers.get(job.id)?.resume();
              this.#record(job, 'running', decision ? '人工审批已处理' : '审批已结束，未获允许');
            }
          } else this.store.save();
        } catch (error) {
          console.error('Failed to persist post-approval task state:', error.code || 'WRITE_FAILED');
          if (!decision) audit.decision = 'storage_error';
        }
        resolve(decision);
        return true;
      };
      const onAbort = () => finish(null, this.#closing ? 'shutdown' : job.cancelPending ? 'cancelled' : 'runtime_closed');
      const timer = setTimeout(() => finish(null, 'expired'), this.approvalTimeoutMs).unref();
      const entry = { view, finish, expired, job };
      signal.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      this.#approvals.set(job.id, queue);
      if (queue.length === 1) {
        job.status = 'input_required';
        this.#progressTrackers.get(job.id)?.pause();
        try { this.#record(job, 'input_required', '等待人工审批', approvalStatus(view, { includeDetail: !this.strictOperator })); }
        catch { finish(null, 'storage_error'); }
      }
    });
  }

  #question(job, preview, signal) {
    return new Promise(resolve => {
      if (this.#closing || signal.aborted || job.cancelPending || !['running', 'input_required'].includes(job.status)) {
        resolve(null);
        return;
      }
      const queue = this.#questions.get(job.id) ?? [];
      const created_at = Date.now();
      const expires_at = created_at + this.approvalTimeoutMs;
      const deadline = performance.now() + this.approvalTimeoutMs;
      const readable = this.#readableContext(job);
      const view = { ...preview, ...readable, input_id: randomUUID(), type: 'question', task_id: job.id, session_id: job.sessionId,
        project_id: job.projectId, agent: job.agentId, created_at, expires_at };
      // Only the current, supported question may be answered through a short-lived mobile ticket.
      const expired = () => Date.now() >= expires_at || performance.now() >= deadline;
      const finish = (reply, outcome = reply ? 'answered' : 'cancelled') => {
        const index = queue.indexOf(entry);
        if (index < 0) return false;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.tickets.revokeByInputId(view.input_id);
        this.notifications.resolveInput(view.input_id, { outcome });
        queue.splice(index, 1);
        if (!queue.length) this.#questions.delete(job.id);
        try {
          if (index === 0 && !this.#closing && !job.cancelPending && job.status === 'input_required') {
            if (queue.length) this.#record(job, 'input_required', '等待用户补充信息', approvalStatus(queue[0].view, { includeDetail: !this.strictOperator }));
            else if (this.#approvals.get(job.id)?.length) {
              this.#record(job, 'input_required', '等待人工审批', approvalStatus(this.#approvals.get(job.id)[0].view, { includeDetail: !this.strictOperator }));
            } else {
              job.status = 'running';
              this.#progressTrackers.get(job.id)?.resume();
              this.#record(job, 'running', reply ? '已收到用户补充信息' : '补充信息请求已结束（' + outcome + '）');
            }
          } else this.store.save();
        } catch {
          resolve(null);
          return false;
        }
        resolve(reply);
        return true;
      };
      const onAbort = () => finish(null, this.#closing ? 'shutdown' : job.cancelPending ? 'cancelled' : 'runtime_closed');
      const timer = setTimeout(() => finish(null, 'expired'), this.approvalTimeoutMs).unref();
      const entry = { view, finish, expired, job };
      signal.addEventListener('abort', onAbort, { once: true });
      queue.push(entry);
      this.#questions.set(job.id, queue);
      if (queue.length === 1 && !this.#approvals.get(job.id)?.length) {
        job.status = 'input_required';
        this.#progressTrackers.get(job.id)?.pause();
        try { this.#record(job, 'input_required', '等待用户补充信息', approvalStatus(view, { includeDetail: !this.strictOperator })); }
        catch { finish(null, 'storage_error'); }
      }
    });
  }

  pendingApprovals() {
    return [...this.#approvals.values()].map(queue => queue[0]).filter(entry => !entry.expired() && !entry.job.cancelPending)
      .map(entry => entry.view);
  }

  pendingQuestions() {
    return [...this.#questions.values()].map(queue => queue[0]).filter(entry => !entry.expired() && !entry.job.cancelPending)
      .map(entry => entry.view);
  }

  approve(id, sessionId, inputId, decision, { allowExpanded = false } = {}) {
    const approval = this.#approvals.get(id)?.[0];
    if (!approval || (sessionId && approval.view.session_id !== sessionId) || approval.view.input_id !== inputId ||
      this.#closing || approval.job.cancelPending || approval.expired()) {
      throw new RequestError('该审批已失效', 409, 'INPUT_EXPIRED');
    }
    const allowed = allowExpanded ? ['approve', 'approve_session', 'approve_rule', 'deny', 'cancel'] : ['approve', 'deny'];
    if (!allowed.includes(decision)) throw new RequestError('审批决策不受支持: ' + decision);
    if (['approve', 'approve_session', 'approve_rule'].includes(decision) && !approval.view.can_approve) {
      throw new RequestError('该请求仅支持拒绝', 403, 'APPROVAL_UNAVAILABLE');
    }
    if (!approval.finish(decision)) throw new RequestError('审批记录保存失败，未获允许', 503);
  }

  answer(id, inputId, reply) {
    const question = this.#questions.get(id)?.[0];
    if (!question || question.view.input_id !== inputId || this.#closing || question.job.cancelPending || question.expired()) {
      throw new RequestError('该提问已失效', 409, 'INPUT_EXPIRED');
    }
    if (!question.finish(reply, 'answered')) throw new RequestError('回答提交失败', 503);
  }

  getApprovalTicket(token) {
    if (this.strictOperator) return null;
    const record = this.tickets.get(token);
    if (!record) return null;
    const queue = record.kind === 'question' ? this.#questions : this.#approvals;
    const active = queue.get(record.task_id)?.[0];
    if (!active || active.view.input_id !== record.input_id || active.expired()) {
      this.tickets.revokeByToken(token);
      return null;
    }
    return record;
  }

  async resolveApprovalTicket(token, payload) {
    if (this.strictOperator) throw new RequestError('接口不存在', 404);
    const record = this.getApprovalTicket(token);
    if (!record) throw new RequestError('该审批链接已失效或已使用', 409, 'INPUT_EXPIRED');
    if (record.kind === 'question') {
      const submitted = payload?.answers;
      if (!submitted || typeof submitted !== 'object' || Array.isArray(submitted)) throw new RequestError('需要回答问题');
      const answers = Object.create(null);
      const questions = record.view.questions;
      for (const q of questions) {
        const value = submitted[q.id];
        const values = Array.isArray(value) ? value : [value];
        const options = q.options?.map(o => o.label) ?? [];
        if (!values.length || values.length > (q.multi_select ? options.length || 20 : 1)
          || values.some(v => typeof v !== 'string' || !v.trim() || v.length > 4000
            || (options.length && !q.is_other && !options.includes(v)))) throw new RequestError('请填写有效选项或答案');
        answers[q.id] = values;
      }
      this.answer(record.task_id, record.input_id, { answers });
      return { decision: 'answered', task_id: record.task_id };
    }
    const decision = typeof payload === 'string' ? payload : payload?.decision;
    if (!decision) throw new RequestError('需要 decision 参数');
    this.approve(record.task_id, record.session_id, record.input_id, decision, { allowExpanded: true });
    return { decision, task_id: record.task_id, session_id: record.session_id };
  }

  inbox({ limit = 10 } = {}) {
    const pending_approvals = this.strictOperator
      ? this.pendingApprovals().map(view => ({
        task_id: view.task_id, session_id: view.session_id, project_id: view.project_id,
        agent: view.agent, category: view.category, expires_at: view.expires_at,
        requires_operator_ui: true,
      }))
      : this.pendingApprovals();
    const pending_questions = this.pendingQuestions();
    const running = [...this.#running.values()].map(job => this.describeTask(job, 0));
    const queued = [...this.#sessionQueues.values()].flat().map(job => this.describeTask(job, 0));
    const recent_completed = this.data.jobs
      .filter(job => terminalStatuses.has(taskStatus(job)) && this.#storedProjectAllowed(this.#jobProjectId(job)))
      .slice(-limit)
      .reverse()
      .map(job => this.describeTask(job, 400));
    return {
      pending_approvals,
      pending_questions,
      running,
      queued,
      recent_completed,
      defaults: this.defaults(),
      last_event_id: this.notifications.lastEventId,
    };
  }

  async waitForTask(id, waitMs = 0) {
    const ms = Math.min(Math.max(0, Number(waitMs) || 0), 25000);
    const job = this.getJob(id);
    const isSettled = () => {
      const s = taskStatus(job);
      return terminalStatuses.has(s) || s === 'input_required';
    };
    if (ms <= 0 || isSettled()) return this.describeTask(job, 8000);
    await new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.events.off(job.id, check);
        resolve();
      };
      const check = () => { if (isSettled()) done(); };
      const timer = setTimeout(done, ms).unref();
      this.events.on(job.id, check);
      check();
    });
    return this.describeTask(job, 8000);
  }

  #nativeHandoffPrefix(sourceId, projects) {
    const handoff = this.#readNativeSession(sourceId, projects);
    return this.#handoffPrefix(sourceId, handoff?.messages);
  }

  #handoffPrefix(sourceId, messages) {
    const turns = messages?.slice(-6) ?? [];
    if (!turns.length) return '';
    let budget = 6000;
    const lines = [];
    for (let i = turns.length - 1; i >= 0 && budget > 0; i--) {
      const piece = `[${turns[i].role}] ${turns[i].text.slice(0, 1200)}`;
      lines.unshift(piece.slice(0, budget));
      budget -= lines[0].length + 1;
    }
    return `[来自会话 ${sourceId} 的最近上下文]\n${lines.join('\n')}\n\n[当前新指令]\n`;
  }

  #dequeueSessionJob(sessionId, job) {
    const list = this.#sessionQueues.get(sessionId);
    if (!list) return;
    const idx = list.indexOf(job);
    if (idx >= 0) list.splice(idx, 1);
    if (!list.length) this.#sessionQueues.delete(sessionId);
  }

  #queuePosition(job) {
    const list = this.#sessionQueues.get(job.sessionId);
    if (!list) return null;
    const idx = list.indexOf(job);
    return idx >= 0 ? idx + 1 : null;
  }

  async dispatch(input) {
    const delivery = input.delivery ?? (this.strictOperator ? 'reject' : 'auto');
    if (!DELIVERY_MODES.has(delivery)) throw new RequestError('delivery 无效: ' + delivery);
    if (delivery === 'steer' && input.sessionId) {
      const parsed = parseNativeSessionId(input.sessionId);
      const target = parsed
        ? this.data.sessions.find(s => (parsed.source === 'agy-ide' ? s.continuedFrom === input.sessionId : s.native?.toLowerCase() === parsed.native))
        : this.data.sessions.find(s => s.id === input.sessionId);
      const active = target && this.#running.get(target.id);
      if (active && ['running', 'input_required', 'starting'].includes(active.status)) {
        const connection = this.#connections.get(target.id)?.connection;
        if (active.status === 'running' && connection?.canSteer) {
          await this.steer({ jobId: active.id, requestId: input.requestId ?? randomUUID(), text: input.text });
          const snapshot = input.waitMs ? await this.waitForTask(active.id, input.waitMs) : this.describeTask(active, 0);
          return {
            ...snapshot,
            task_id: active.id,
            session_id: target.id,
            reused: false,
            steered: true,
            delivery_applied: 'native_steer',
          };
        }
        if (input.fallback === 'reject' || this.strictOperator) {
          throw new RequestError('该 Agent 当前不支持执行中原地插入，请改用 delivery=queue 顺延排队或 delivery=interrupt 中断改向', 409, 'STEER_UNAVAILABLE');
        }
        const queued = this.send({ ...input, delivery: 'queue' });
        return {
          ...queued,
          queued: true,
          delivery_applied: 'queued_fallback',
          reason: '该 Agent 不支持回合中原地插入，已自动顺延排队，当前回合结束后立即执行',
        };
      }
    }
    const accepted = this.send({ ...input, delivery });
    if (input.waitMs > 0) {
      const snapshot = await this.waitForTask(accepted.task_id, input.waitMs);
      return { ...accepted, ...snapshot };
    }
    return accepted;
  }

  #buildTrackedHandoffData(localFrom, fromJobId) {
    const sourceJob = fromJobId ? this.data.jobs.find(j => j.id === fromJobId) : null;
    const cached = this.#views.get(localFrom.id) ?? localFrom.replay ?? [];
    const jobMessages = !cached.length
      ? this.data.jobs.filter(j => j.sessionId === localFrom.id && j.answer).slice(-4).map(j => ({ role: 'assistant', text: j.answer }))
      : [];
    return {
      sourceAgent: localFrom.agentId,
      title: localFrom.title,
      messages: cached.length ? cached : jobMessages,
      changedFiles: sourceJob?.changedFiles ?? [],
    };
  }

  send(input) {
    const { requestId, agentId, sessionId, fromSessionId, fromJobId, sandbox, sessionMode, newSession, handoffMode, handoffFile } = input;
    if (this.#closing) throw new RequestError('工作台正在退出', 503);
    const delivery = input.delivery ?? (this.strictOperator ? 'reject' : 'auto');
    if (!DELIVERY_MODES.has(delivery)) throw new RequestError('delivery 无效: ' + delivery);
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = requestId && this.data.jobs.find(job => job.requestId === requestId);
    if (prior) {
      if (prior.fingerprint && prior.fingerprint !== fingerprint) {
        throw new RequestError('幂等键已用于不同请求', 409, 'IDEMPOTENCY_CONFLICT');
      }
      if (this.#restrictWorkspaces) this.project(this.#jobProjectId(prior));
      return { task_id: prior.id, session_id: prior.sessionId, status: taskStatus(prior), reused: true };
    }

    const parsedTarget = parseNativeSessionId(sessionId);
    const ideStoreExists = parsedTarget?.source === 'agy-ide'
      && detectAgyNativeAppDataDir(parsedTarget.native) === 'antigravity';
    const nativeIdeResume = parsedTarget?.source === 'agy-ide'
      && process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME !== '0'
      && (process.env.WORKBENCH_AGY_IDE_NATIVE_RESUME === '1' || ideStoreExists)
      && (!agentId || agentId === 'agy');
    const isIdeTarget = parsedTarget?.source === 'agy-ide' && !nativeIdeResume;
    const knownProjects = parsedTarget ? this.projects() : [];
    const targetInfo = parsedTarget
      ? readNativeSession(sessionId, { projects: knownProjects, inferProject: !this.#restrictWorkspaces })
      : null;
    if (parsedTarget?.source === 'agy-ide' && !targetInfo) throw new RequestError('会话不存在', 404);

    const resolvedAgentId = isIdeTarget ? (agentId || parsedTarget.agent) : undefined;
    let target = isIdeTarget
      ? this.data.sessions.find(s => s.continuedFrom === sessionId && s.agentId === resolvedAgentId && (!input.projectId || s.projectId === input.projectId))
      : (parsedTarget
        ? this.data.sessions.find(s => s.native?.toLowerCase() === parsedTarget.native)
        : (sessionId ? this.session(sessionId) : undefined));
    if (this.#restrictWorkspaces && parsedTarget && (targetInfo || !target)) this.#assertWorkspace(targetInfo?.session?.cwd);
    if (this.#restrictWorkspaces && target) this.project(target.projectId);
    if (this.#restrictWorkspaces && parseNativeSessionId(fromSessionId)) this.#readNativeSession(fromSessionId, this.projects());
    const spec = this.agent(target?.agentId || resolvedAgentId || parsedTarget?.agent || agentId);
    if (input.webMode !== undefined) {
      const allowedModes = supportedWebModes(spec.id);
      if (!spec.web || !useDirectBrowser || !allowedModes.includes(input.webMode)) {
        throw new RequestError(`web_mode=${input.webMode} 不受该 Agent 或当前模式支持（可用：${allowedModes.join(', ') || '无'}）`, 400, 'WEB_MODE');
      }
    }
    if (input.researchPlanApproval !== undefined) {
      if (!['auto', 'manual'].includes(input.researchPlanApproval)) {
        throw new RequestError('research_plan_approval 仅支持 auto 或 manual', 400, 'WEB_MODE');
      }
      if (input.webMode !== 'deep_research') {
        throw new RequestError('research_plan_approval 仅适用于 Gemini deep_research 模式', 400, 'WEB_MODE');
      }
    }
    if (spec.web && !useDirectBrowser && (handoffFile || handoffMode === 'file')) {
      throw new RequestError('非 CDP 模式的网页 Agent 仅支持内联文本交接，请使用 handoff_mode=inline', 400, 'WEB_HANDOFF_INLINE_REQUIRED');
    }
    const agentDefaults = this.data.defaults?.[spec.id] ?? {};
    let explicitPermission;
    if (input.permissionMode !== undefined) {
      explicitPermission = normalizePermissionMode(spec.id, input.permissionMode, spec.protocol);
      if (!explicitPermission) throw new RequestError('该 Agent 不支持此权限模式: ' + input.permissionMode, 400, 'INVALID_PERMISSION_MODE');
      if (this.strictOperator && ['full', 'accept_edits'].includes(explicitPermission)) {
        throw new RequestError('提升权限模式需要独立的人工认证', 403, 'HUMAN_APPROVAL_REQUIRED');
      }
    }

    // Validate & normalize native harness options (AGY command, Codex service_tier / skills / review)
    let nativeCommand;
    if (input.command !== undefined && input.command !== null && input.command !== '') {
      if (spec.id !== 'agy') throw new RequestError('command 参数仅适用于 AGY 原生斜杠命令', 400, 'NATIVE_OPTION_UNSUPPORTED');
      const cleanCmd = String(input.command).trim().replace(/^\/+/, '');
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(cleanCmd)) {
        throw new RequestError('command 名称无效: ' + input.command, 400, 'INVALID_NATIVE_COMMAND');
      }
      nativeCommand = cleanCmd;
    }

    let serviceTier;
    if (input.serviceTier !== undefined && input.serviceTier !== null && input.serviceTier !== '') {
      if (spec.protocol !== 'codex') throw new RequestError('service_tier 仅适用于 Codex', 400, 'NATIVE_OPTION_UNSUPPORTED');
      const normTier = String(input.serviceTier).trim().toLowerCase();
      if (!['default', 'fast'].includes(normTier)) {
        throw new RequestError('service_tier 仅支持 default 或 fast', 400, 'INVALID_SERVICE_TIER');
      }
      serviceTier = normTier;
    }

    let codexSkills;
    if (input.skills !== undefined && input.skills !== null) {
      if (spec.protocol !== 'codex') throw new RequestError('skills 参数仅适用于 Codex', 400, 'NATIVE_OPTION_UNSUPPORTED');
      if (!Array.isArray(input.skills) || input.skills.length > 8) {
        throw new RequestError('skills 必须是最多 8 项的技能名数组', 400, 'INVALID_SKILLS');
      }
      codexSkills = [...new Set(input.skills.map(s => String(s || '').trim().replace(/^\$/, '')).filter(Boolean))];
    }

    let codexReview;
    if (input.review !== undefined && input.review !== null) {
      if (spec.protocol !== 'codex') throw new RequestError('review 参数仅适用于 Codex 原生代码评审', 400, 'NATIVE_OPTION_UNSUPPORTED');
      if (typeof input.review !== 'object' || Array.isArray(input.review)) {
        throw new RequestError('review 参数必须是对象', 400, 'INVALID_REVIEW_TARGET');
      }
      const rtype = String(input.review.type || '').trim();
      if (rtype === 'uncommittedChanges') {
        codexReview = { type: 'uncommittedChanges' };
      } else if (rtype === 'baseBranch') {
        const branch = String(input.review.branch || '').trim();
        if (!branch) throw new RequestError('review(baseBranch) 需要 branch', 400, 'INVALID_REVIEW_TARGET');
        codexReview = { type: 'baseBranch', branch };
      } else if (rtype === 'commit') {
        const sha = String(input.review.sha || '').trim();
        if (!sha) throw new RequestError('review(commit) 需要 sha', 400, 'INVALID_REVIEW_TARGET');
        codexReview = { type: 'commit', sha, ...(input.review.title ? { title: String(input.review.title) } : {}) };
      } else if (rtype === 'custom') {
        const instructions = String(input.review.instructions || input.text || '').trim();
        if (!instructions) throw new RequestError('review(custom) 需要 instructions 或 text', 400, 'INVALID_REVIEW_TARGET');
        codexReview = { type: 'custom', instructions };
      } else {
        throw new RequestError('review.type 仅支持 uncommittedChanges/baseBranch/commit/custom', 400, 'INVALID_REVIEW_TARGET');
      }
    }

    const limit = spec.web && !useDirectBrowser ? LEGACY_WEB_LIMIT : TEXT_LIMIT;
    let prompt = typeof input.text === 'string' ? input.text : '';
    if (!prompt.trim() && codexReview) {
      prompt = codexReview.type === 'uncommittedChanges' ? 'Codex 原生评审：当前未提交改动'
        : codexReview.type === 'baseBranch' ? `Codex 原生评审：对比分支 ${codexReview.branch}`
        : codexReview.type === 'commit' ? `Codex 原生评审：提交 ${codexReview.sha.slice(0, 12)}`
        : codexReview.instructions;
    }
    if (nativeCommand) {
      const prefix = '/' + nativeCommand;
      if (!prompt.trim().toLowerCase().startsWith(prefix.toLowerCase())) {
        prompt = prompt.trim() ? `${prefix} ${prompt}` : prefix;
      }
    }
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > limit) throw new RequestError('请输入 1–' + limit + ' 字符');
    const explicitTitle = typeof input.title === 'string' && input.title.trim() ? cleanReadableTitle(input.title.trim(), 52) : '';
    const promptTitle = explicitTitle || cleanReadableTitle(prompt, 52) || prompt.split('\n')[0].slice(0, 52);
    const effectiveCwdInput = input.cwd !== undefined
      ? input.cwd
      : (!input.projectId && !target && !parsedTarget && !fromSessionId && agentDefaults.cwd ? agentDefaults.cwd : undefined);
    const workDir = effectiveCwdInput === undefined ? {} : taskDirectory(effectiveCwdInput, this.projectRoots);
    const { cwd } = workDir;
    if (cwd) this.#assertWorkspace(cwd);
    const parsedFrom = parseNativeSessionId(fromSessionId);
    const localFrom = fromSessionId && !parsedFrom ? this.session(fromSessionId) : undefined;
    const projectId = input.projectId ?? target?.projectId ?? localFrom?.projectId ?? targetInfo?.session?.project_id
      ?? (!cwd && !target && !parsedTarget ? agentDefaults.project_id : undefined) ?? undefined;
    let project;
    if (projectId) project = this.project(projectId);
    else if (!cwd && targetInfo?.session?.cwd) {
      project = this.data.projects.find(item => canonicalPathKey(item.cwd) === pathKey(targetInfo.session.cwd))
        || this.#discoveredProjects().find(item => samePath(item.cwd, targetInfo.session.cwd));
    }
    if (!project) {
      if (!cwd) project = this.project('local');
      else {
        project = this.data.projects.find(item => canonicalPathKey(item.cwd) === pathKey(cwd));
        if (!project && !workDir.create) project = this.#discoveredProjects().find(item => samePath(item.cwd, cwd));
      }
    }
    if (project && cwd && canonicalPathKey(project.cwd) !== pathKey(cwd)) throw new RequestError('工作目录与项目不匹配', 409);
    if (project) this.#assertWorkspace(project.cwd);
    let newProject = !this.data.projects.includes(project);
    project ??= { id: randomUUID(), name: basename(cwd) || cwd, cwd, planner: 'dsh', executor: 'codex' };
    let worktreeInfo = null;
    if (input.worktree) {
      if (target) throw new RequestError('worktree 隔离仅支持新会话（请勿传入已有 session_id）', 400, 'WORKTREE_REQUIRES_NEW_SESSION');
      try {
        worktreeInfo = createIsolatedWorktree(project.cwd, typeof input.worktree === 'string' ? input.worktree : spec.id,
          this.#restrictWorkspaces ? {
            baseRoot: join(project.cwd, '.workbench-worktrees'),
            validatePath: path => this.#assertWorkspace(path),
          } : undefined);
      } catch (err) {
        throw new RequestError(err.message, err.status || 500, err.code || 'WORKTREE_CREATE_FAILED');
      }
      project = {
        id: randomUUID(),
        name: `${project.name || basename(project.cwd)} [wt]`,
        cwd: worktreeInfo.worktree_path,
        planner: project.planner || 'dsh',
        executor: project.executor || 'codex',
        worktreeOf: project.id,
        repoRoot: worktreeInfo.repo_root,
        baseCommit: worktreeInfo.base_commit,
      };
      newProject = true;
    }
    const projectDefaults = project.defaults ?? {};
    if (localFrom && localFrom.projectId !== project.id) throw new RequestError('来源会话不属于所选项目');
    if (fromJobId && !this.data.jobs.some(j => j.id === fromJobId && j.projectId === project.id &&
      (j.sessionId === fromSessionId || j.sourceSessionId === fromSessionId))) {
      throw new RequestError('来源任务不属于所选会话');
    }

    // Project-scoped default latest session continuation (personal mode, unless new_session / session_mode='new').
    let sessionContinued = false;
    const wantContinue = !target && !sessionId && !newSession && !worktreeInfo && sessionMode !== 'new' && (
      sessionMode === 'continue' ||
      (!this.strictOperator && (input.projectId !== undefined || input.cwd !== undefined) && !fromSessionId)
    );
    if (wantContinue) {
      const preferredId = project.lastSessions?.[spec.id];
      let candidate = preferredId ? this.data.sessions.find(s => s.id === preferredId && s.projectId === project.id && s.agentId === spec.id) : null;
      if (!candidate) {
        for (let i = this.data.sessions.length - 1; i >= 0; i--) {
          const s = this.data.sessions[i];
          if (s.projectId === project.id && s.agentId === spec.id) { candidate = s; break; }
        }
      }
      if (candidate) {
        target = candidate;
        sessionContinued = true;
      }
    }

    const inheritedPermission = !explicitPermission && !target && parsedTarget && !isIdeTarget && spec.protocol === 'codex';
    if (input.resourceScope !== undefined && normalizeResourceScope(input.resourceScope) === null) {
      throw new RequestError('resource_scope 无效', 400, 'INVALID_RESOURCE_SCOPE');
    }
    if (input.appDataDir !== undefined && !AGY_APP_DATA_DIRS.has(input.appDataDir)) {
      throw new RequestError('app_data_dir 仅支持 antigravity 或 antigravity-cli', 400, 'INVALID_APP_DATA_DIR');
    }
    const resolvedCfg = resolveTaskConfig({
      defaults: this.data.defaults,
      projectDefaults,
      session: target,
      parsedTarget,
      taskInput: {
        model: input.model,
        effort: input.effort,
        explicitPermission,
        sandbox,
        delivery: input.delivery,
        resourceScope: input.resourceScope,
        appDataDir: input.appDataDir,
      },
      spec,
      strictOperator: this.strictOperator,
      inheritNativePermission: inheritedPermission,
      fallbackDelivery: delivery,
    });
    const model = resolvedCfg.model;
    const effort = resolvedCfg.effort;
    const resolvedPermissionMode = resolvedCfg.permissionMode;
    const resolvedSandbox = resolvedCfg.sandbox;
    const effectiveInputDelivery = resolvedCfg.delivery;
    const resolvedAgyAppDataDir = nativeIdeResume ? 'antigravity' : resolvedCfg.agyAppDataDir;
    const configSources = resolvedCfg.sources;

    if (target && (target.projectId !== project.id || (agentId && target.agentId !== agentId))) {
      throw new RequestError('目标会话不匹配', 409);
    }
    if (target && this.#configuring.has(target.id)) {
      throw new RequestError('目标会话正在修改配置', 409, 'SESSION_BUSY');
    }
    const activeJob = target ? this.#running.get(target.id) : undefined;
    const isBusy = Boolean(activeJob);
    if (isBusy && effectiveInputDelivery === 'reject') {
      throw new RequestError('目标会话正在运行或修改配置', 409, 'SESSION_BUSY');
    }
    if (workDir.create) {
      try {
        mkdirSync(cwd, { recursive: true });
        if (!samePath(realpathSync.native(cwd), cwd)) throw new Error('cwd changed');
        this.#assertWorkspace(cwd);
      } catch { throw new RequestError('无法创建 cwd 目录', 400, 'CWD_CREATE_FAILED'); }
    }

    // Validate local file attachments (natively uploaded on web CDP agents; referenced cleanly on local agents).
    const resolvedAttachments = this.#resolveAttachments(project.cwd, input.attachments);
    if (resolvedAttachments.length && spec.web && !useDirectBrowser) {
      throw new RequestError('网页原生文件附件需要 Playwright CDP 模式', 409, 'WEB_CDP_REQUIRED');
    }
    if (resolvedAttachments.length && !spec.web) {
      const refs = resolvedAttachments.map(p => `- ${relative(project.cwd, p).replace(/\\/g, '/') || basename(p)}`).join('\n');
      const note = `[附带参考文件]\n${refs}\n\n`;
      if (note.length + prompt.length <= limit) prompt = note + prompt;
    }

    // Cross-agent handoff: prefer temporary Markdown file in project.cwd (and native upload on web CDP!), with inline fallback.
    let handoffMeta = null;
    if (handoffFile) {
      const resolvedFile = resolveExplicitHandoffFile(project.cwd, handoffFile);
      if (!resolvedFile) throw new RequestError('handoff_file 不存在或不在目标项目目录内', 400, 'INVALID_HANDOFF_FILE');
      handoffMeta = resolvedFile;
      if (spec.web && useDirectBrowser) {
        if (!resolvedAttachments.includes(resolvedFile.fullPath)) resolvedAttachments.unshift(resolvedFile.fullPath);
        const pointer = `[跨 Agent 文件交接] 已原生上传交接文档 ${basename(resolvedFile.fullPath)}，请先阅读附件内容再执行下方指令。\n\n[当前新指令]\n`;
        if (pointer.length + prompt.length <= limit) prompt = pointer + prompt;
      } else {
        const pointer = `[跨 Agent 临时交接] 请先读取当前工作区中的交接文档 ${resolvedFile.relPath}，确认上下文后执行下方指令；完成后可清理该临时文件。\n\n[当前新指令]\n`;
        if (pointer.length + prompt.length <= limit) prompt = pointer + prompt;
      }
    } else if (parsedFrom || localFrom) {
      const sourceAgent = parsedFrom ? parsedFrom.agent : localFrom.agentId;
      const isCrossAgent = sourceAgent !== spec.id;
      const useWebFileHandoff = spec.web && useDirectBrowser && handoffMode === 'file';
      const useTempMd = useWebFileHandoff || (!spec.web && (handoffMode === 'file' || (handoffMode !== 'inline' && !this.strictOperator && Boolean(parsedFrom) && isCrossAgent)));
      if (useTempMd) {
        try {
          let payload;
          if (parsedFrom) {
            const read = this.#readNativeSession(fromSessionId, knownProjects.length ? knownProjects : this.projects());
            payload = {
              sourceSessionId: fromSessionId,
              sourceAgent,
              targetAgent: spec.id,
              projectName: project.name,
              title: read?.session?.title,
              messages: read?.messages ?? [],
              changedFiles: [],
              sourceTaskId: fromJobId,
            };
          } else {
            const tracked = this.#buildTrackedHandoffData(localFrom, fromJobId);
            payload = {
              sourceSessionId: fromSessionId,
              sourceAgent: tracked.sourceAgent,
              targetAgent: spec.id,
              projectName: project.name,
              title: tracked.title,
              messages: tracked.messages,
              changedFiles: tracked.changedFiles,
              sourceTaskId: fromJobId,
            };
          }
          if (payload.messages.length || payload.changedFiles.length) {
            const written = writeTempHandoffFile(project.cwd, payload);
            handoffMeta = { ...written, autoClean: true };
            if (spec.web && useDirectBrowser) {
              if (!resolvedAttachments.includes(written.fullPath)) resolvedAttachments.unshift(written.fullPath);
              const pointer = `[跨 Agent 原生附件交接] 已随本条消息原生上传交接文档 ${basename(written.fullPath)}（来源: ${sourceAgent} / ${fromSessionId}），请完整阅读附件上下文后执行下方指令。\n\n[当前新指令]\n`;
              if (pointer.length + prompt.length <= limit) prompt = pointer + prompt;
            } else {
              const pointer = `[跨 Agent 临时交接] 请先读取当前工作区中的临时交接文档 ${written.relPath}（来源: ${sourceAgent} / ${fromSessionId}），确认上下文后执行下方指令；完成后可删除该临时文件（若未删除，工作台会在任务完成后自动清理）。\n\n[当前新指令]\n`;
              if (pointer.length + prompt.length <= limit) prompt = pointer + prompt;
            }
          }
        } catch {
          if (parsedFrom) {
            const prefix = this.#nativeHandoffPrefix(fromSessionId, knownProjects.length ? knownProjects : this.projects());
            if (prefix && prefix.length + prompt.length <= limit) prompt = prefix + prompt;
          }
        }
      } else if (parsedFrom) {
        const prefix = this.#nativeHandoffPrefix(fromSessionId, knownProjects.length ? knownProjects : this.projects());
        if (prefix && prefix.length + prompt.length <= limit) prompt = prefix + prompt;
      } else if (spec.web || ['gemini', 'chatgpt'].includes(sourceAgent) || handoffMode === 'inline') {
        const sourceJob = fromJobId ? this.data.jobs.find(j => j.id === fromJobId) : null;
        const messages = sourceJob?.answer ? [{ role: 'assistant', text: sourceJob.answer }]
          : this.#buildTrackedHandoffData(localFrom, fromJobId).messages;
        const prefix = this.#handoffPrefix(fromSessionId, messages);
        if (prefix && prefix.length + prompt.length <= limit) prompt = prefix + prompt;
      }
    } else if (isIdeTarget && (!target || (targetInfo.session.last_task_at && targetInfo.session.last_task_at > (target.continuedAt || 0)))) {
      const prefix = this.#nativeHandoffPrefix(sessionId, knownProjects);
      if (prefix && prefix.length + prompt.length <= limit) prompt = prefix + prompt;
    }

    const session = target ?? {
      id: randomUUID(), projectId: project.id, agentId: spec.id,
      title: targetInfo?.session?.title || '新会话',
      ...(isIdeTarget
        ? { continuedFrom: sessionId, continuedAt: Date.now() }
        : { native: parsedTarget?.native, ...(resolvedAgyAppDataDir ? { appDataDir: resolvedAgyAppDataDir } : {}) }),
      ...(resolvedPermissionMode ? { permissionMode: resolvedPermissionMode } : {}),
      ...(inheritedPermission ? { inheritNativePermission: true } : {}),
      ...(resolvedSandbox !== undefined ? { sandbox: Boolean(resolvedSandbox) } : {}),
      replay: null,
    };
    if (target && explicitPermission) {
      session.permissionMode = explicitPermission;
      delete session.inheritNativePermission;
      if (spec.id === 'agy') {
        const syncedProfile = resolvePermissionProfile(spec, explicitPermission, {
          manualApproval: this.manualApproval,
          sandbox: Boolean(session.sandbox),
          appDataDir: session.appDataDir,
        });
        if (syncedProfile.acpMode) session.options = { ...(session.options ?? {}), mode: syncedProfile.acpMode };
      }
    }
    if (target && sandbox !== undefined) session.sandbox = Boolean(sandbox);
    const title = session.title;
    if (title === '新会话') session.title = promptTitle;
    if (isIdeTarget && target) target.continuedAt = Date.now();
    const effectiveDelivery = isBusy ? (effectiveInputDelivery === 'interrupt' ? 'interrupt' : 'queue') : 'direct';
    const workspace = canonicalPathKey(project.cwd);
    const { lockKey, lockMode, lockScope } = resolveResourceLock({
      workspaceKey: workspace,
      projectCwd: project.cwd,
      sessionId: session.id,
      permissionMode: resolvedPermissionMode,
      isWeb: spec.web,
      resourceScope: resolvedCfg.resourceScope,
    });
    const job = {
      id: randomUUID(), requestId, fingerprint, projectId: project.id, agentId: spec.id, sessionId: session.id,
      title: promptTitle,
      prompt, model, effort,
      ...(nativeCommand ? { nativeCommand } : {}),
      ...(serviceTier ? { serviceTier } : {}),
      ...(codexSkills?.length ? { skills: codexSkills } : {}),
      ...(codexReview ? { review: codexReview } : {}),
      ...(input.webMode ? { webMode: input.webMode } : {}),
      ...(input.researchPlanApproval ? { researchPlanApproval: input.researchPlanApproval } : {}),
      ...(resolvedAttachments.length ? { attachments: resolvedAttachments } : {}),
      ...(input.notify !== undefined ? { notify: input.notify } : {}),
      ...(resolvedPermissionMode ? { permissionMode: resolvedPermissionMode } : {}),
      ...(lockScope !== 'workspace' ? { lockScope } : {}),
      ...(Object.keys(configSources).length ? { configSources } : {}),
      delivery: effectiveDelivery,
      ...(isBusy ? { queuedBehindTaskId: activeJob.id } : {}),
      ...(handoffMeta ? { handoffFile: handoffMeta.fullPath, handoffRelPath: handoffMeta.relPath, handoffAutoClean: handoffMeta.autoClean } : {}),
      fromJobId, sourceSessionId: fromSessionId ?? (isIdeTarget ? sessionId : undefined),
      status: 'queued', createdAt: Date.now(),
    };
    const prevLastSession = project.lastSessions?.[spec.id];
    project.lastSessions ??= {};
    project.lastSessions[spec.id] = session.id;
    if (newProject) this.data.projects.push(project);
    if (!target) this.data.sessions.push(session);
    this.data.jobs.push(job);
    let queuePosition = null;
    if (isBusy) {
      const list = this.#sessionQueues.get(session.id) ?? [];
      list.push(job);
      this.#sessionQueues.set(session.id, list);
      queuePosition = list.length;
    } else {
      this.#running.set(session.id, job);
    }
    const queueReason = isBusy
      ? (effectiveDelivery === 'interrupt' ? '已请求中断当前回合，新指令将立即接续' : '会话运行中，已顺延排队等待前序回合完成')
      : (this.#locks.hasContention(lockKey, lockMode) ? (lockScope === 'workspace' ? '等待同一工作区的前序操作完成' : '等待同一资源范围的前序操作完成') : '任务已接受');
    try { this.#record(job, 'queued', queueReason); }
    catch (error) {
      if (isBusy) this.#dequeueSessionJob(session.id, job);
      else if (this.#running.get(session.id) === job) this.#running.delete(session.id);
      if (prevLastSession === undefined) delete project.lastSessions[spec.id];
      else project.lastSessions[spec.id] = prevLastSession;
      this.data.jobs.pop();
      if (!target) this.data.sessions.pop();
      if (newProject) this.data.projects.pop();
      session.title = title;
      if (handoffMeta?.autoClean) cleanupHandoffFile(handoffMeta.fullPath, project.cwd);
      throw error;
    }
    if (this.#notificationConfigFor(job).enabled_events.includes('task.queued')) {
      this.#queuedNotices.set(job.id, setTimeout(() => {
        this.#clearQueuedNotice(job.id);
        if (!this.#closing && job.status === 'queued') this.#emitGlobal(job, 'queued_notice', queueReason);
      }, 6000).unref());
    }
    if (isBusy && effectiveDelivery === 'interrupt') {
      void this.cancel(activeJob.id).catch(() => {});
    }
    void this.#schedule(lockKey, () => {
      this.#dequeueSessionJob(session.id, job);
      if (job.status === 'cancelled') return;
      this.#running.set(session.id, job);
      return this.#run(session, job);
    }, { sessionId: session.id, mode: lockMode }).catch(error => {
      console.error('Failed to record completed job:', error.message);
    });
    return {
      task_id: job.id, session_id: session.id, status: 'queued', reused: false,
      workspace_lock_mode: lockMode,
      ...(lockScope !== 'workspace' ? { lock_scope: lockScope } : {}),
      ...(Object.keys(configSources).length ? { config_sources: configSources } : {}),
      ...(worktreeInfo ? { worktree_path: worktreeInfo.worktree_path, worktree_base_commit: worktreeInfo.base_commit, project_id: project.id } : {}),
      ...(resolvedPermissionMode ? { permission_mode: resolvedPermissionMode } : {}),
      ...(session.agentId === 'agy' && session.appDataDir ? { app_data_dir: session.appDataDir, ide_visible: session.appDataDir === 'antigravity' } : {}),
      ...(sessionContinued ? { session_continued: true, session_binding: 'project_latest' } : {}),
      ...(handoffMeta ? { handoff_file: handoffMeta.relPath } : {}),
      ...(isBusy ? {
        delivery_applied: effectiveDelivery === 'interrupt' ? 'interrupt_and_queue' : 'queued',
        queue_position: queuePosition,
        queued_behind_task_id: activeJob.id,
        ...(effectiveDelivery === 'interrupt' ? { interrupted_task_id: activeJob.id } : {}),
      } : {}),
      ...(isIdeTarget ? { continued_from: sessionId, handoff_mode: 'linked_continuation' } : {}),
    };
  }

  async #release(id) {
    const handle = this.#connections.get(id);
    if (!handle) return;
    clearTimeout(handle.timer);
    await handle.connection.close();
    if (this.#connections.get(id) === handle) this.#connections.delete(id);
  }

  #idle(id, handle) {
    if (handle.connection.spec.web) return this.#release(id);
    clearTimeout(handle.timer);
    handle.timer = setTimeout(() => this.#release(id), this.idleTimeoutMs).unref();
  }

  async #configureWhileRunning(session, spec, runningJob, id, value) {
    if (spec.protocol === 'codex' && id === 'reasoning_effort') id = 'effort';
    const handle = this.#connections.get(session.id);
    const liveConn = handle && !handle.connection.rpc.closed ? handle.connection : null;
    const cwd = this.project(session.projectId).cwd;
    const readOptions = async () => {
      if (liveConn && !spec.web) {
        try { return await liveConn.options(session.native, session.options); } catch {}
      }
      return this.#catalogs.get(JSON.stringify([spec.id, cwd])) ?? this.#catalogs.get(spec.id) ?? [];
    };

    if (id === undefined) {
      return {
        options: await readOptions(),
        run_state: 'running',
        active_task_id: runningJob.id,
        ...(session.permissionMode ? { permission_mode: session.permissionMode } : {}),
        effective_permissions: this.#effectivePermissionsForSession(session),
        ...(session.pendingConfig && Object.keys(session.pendingConfig).length ? { pending_config: { ...session.pendingConfig } } : {}),
      };
    }

    if (id === 'permission_mode' || (spec.id === 'agy' && id === 'mode')) {
      let normalized;
      let targetAcpMode;
      if (id === 'permission_mode') {
        normalized = normalizePermissionMode(spec.id, value, spec.protocol);
        if (!normalized) throw new RequestError('该 Agent 不支持此权限模式: ' + value, 400, 'INVALID_PERMISSION_MODE');
      } else {
        const currentRows = await readOptions();
        const modeRow = currentRows.find(option => option.id === 'mode');
        if (modeRow && !modeRow.choices.some(choice => choice.value === value)) {
          throw new RequestError('该会话选项当前不可用');
        }
        targetAcpMode = value;
        if (['plan', 'accept-edits', 'default'].includes(value)) {
          normalized = agyPermissionModeFromAcpMode(value, { skipPermissions: session.permissionMode === 'full' && value === 'default' });
        } else {
          normalized = session.permissionMode;
        }
      }
      const profile = resolvePermissionProfile(spec, normalized, {
        manualApproval: this.manualApproval,
        sandbox: Boolean(session.sandbox),
        appDataDir: session.appDataDir,
      });
      targetAcpMode ??= profile.acpMode;

      // AGY supports live mid-turn mode switching on the same native session when launch flags match.
      if (spec.id === 'agy' && liveConn && session.native && liveConn.launchKey === profile.launchKey && targetAcpMode) {
        const currentRows = await liveConn.options(session.native, session.options);
        const modeRow = currentRows.find(option => option.id === 'mode');
        if (modeRow?.choices.some(choice => choice.value === targetAcpMode)) {
          this.#configuring.add(session.id);
          try {
            await liveConn.setOption(session.native, 'mode', targetAcpMode);
          } catch (error) {
            if (error.code === 'INVALID_AGENT_OPTION') throw new RequestError(error.message, 409, error.code);
            throw error;
          } finally {
            this.#configuring.delete(session.id);
          }
          if (normalized) {
            session.permissionMode = normalized;
            delete session.inheritNativePermission;
          }
          session.options = { ...(session.options ?? {}), mode: targetAcpMode };
          if (session.pendingConfig) {
            delete session.pendingConfig.permission_mode;
            delete session.pendingConfig.mode;
            if (!Object.keys(session.pendingConfig).length) delete session.pendingConfig;
          }
          liveConn.permissionProfile = profile;
          const liveEff = liveConn.liveEffectivePermissions();
          if (liveEff) {
            runningJob.effectivePermissions = { ...liveEff };
            runningJob.permissionMode = liveEff.permission_mode;
          }
          this.store.save();
          return {
            applied: 'hot',
            apply_mode: 'hot',
            process_restarted: false,
            session_preserved: true,
            native_session_preserved: true,
            cache_impact: 'may_rebuild_once',
            active_task_id: runningJob.id,
            permission_mode: liveEff?.permission_mode ?? normalized ?? session.permissionMode ?? null,
            effective_permissions: liveEff ?? profile.effective,
            options: await liveConn.options(session.native, session.options),
          };
        }
      }

      // Otherwise defer cleanly to the next turn on the same native session without disrupting the active turn.
      if (normalized) {
        session.permissionMode = normalized;
        delete session.inheritNativePermission;
      }
      if (spec.id === 'agy' && targetAcpMode) {
        session.options = { ...(session.options ?? {}), mode: targetAcpMode };
      }
      session.pendingConfig = {
        ...(session.pendingConfig ?? {}),
        ...(normalized ? { permission_mode: normalized } : {}),
        ...(spec.id === 'agy' && targetAcpMode ? { mode: targetAcpMode } : {}),
      };
      this.store.save();
      const needsRestart = Boolean(liveConn && profile.launchKey && liveConn.launchKey !== profile.launchKey);
      return {
        applied: 'deferred_next_turn',
        apply_mode: needsRestart ? 'requires_restart' : 'next_turn',
        deferred: true,
        process_restarted: false,
        session_preserved: true,
        native_session_preserved: true,
        cache_impact: needsRestart ? 'may_rebuild_once' : 'preserved',
        active_task_id: runningJob.id,
        permission_mode: normalized ?? session.permissionMode ?? null,
        effective_permissions: this.#effectivePermissionsForSession(session),
        pending_effective_permissions: profile.effective,
        pending_config: { ...session.pendingConfig },
      };
    }

    const currentRows = await readOptions();
    const row = currentRows.find(option => option.id === id);
    if (currentRows.length && (!row || !row.choices.some(choice => choice.value === value))) {
      throw new RequestError('该会话选项当前不可用');
    }
    const mode = spec.id === 'agy' ? session.options?.mode : undefined;
    session.options = row?.category === 'model'
      ? { ...(mode === undefined ? {} : { mode }), [id]: value }
      : { ...session.options, [id]: value };
    session.pendingConfig = { ...(session.pendingConfig ?? {}), [id]: value };
    this.store.save();
    return {
      applied: 'deferred_next_turn',
      apply_mode: 'next_turn',
      deferred: true,
      process_restarted: false,
      session_preserved: true,
      native_session_preserved: true,
      cache_impact: row?.category === 'model' ? 'may_rebuild_once' : 'preserved',
      active_task_id: runningJob.id,
      effective_permissions: this.#effectivePermissionsForSession(session),
      pending_config: { ...session.pendingConfig },
      options: currentRows,
    };
  }

  async configure(sessionId, id, value, { operatorAgyMode = false } = {}) {
    if (this.#closing || this.#configuring.has(sessionId)) {
      throw new RequestError('会话暂不可配置，请等待当前操作完成', 409);
    }
    const session = this.session(sessionId);
    if (operatorAgyMode && session.agentId !== 'agy') throw new RequestError('权限模式仅适用于 AGY 会话');
    if (session.agentId === 'agy' && id === 'mode' && !operatorAgyMode && this.strictOperator) {
      throw new RequestError('AGY 权限模式需要独立的人工认证', 403, 'HUMAN_APPROVAL_REQUIRED');
    }
    if (id === 'permission_mode' && this.strictOperator) {
      throw new RequestError('权限模式需要独立的人工认证', 403, 'HUMAN_APPROVAL_REQUIRED');
    }
    const runningJob = this.#running.get(sessionId);
    if (runningJob && this.strictOperator) {
      throw new RequestError('会话暂不可配置，请等待当前操作完成', 409);
    }
    const spec = this.agent(session.agentId);
    if (spec.protocol === 'codex' && id === 'reasoning_effort') id = 'effort';
    if (runningJob) {
      return this.#configureWhileRunning(session, spec, runningJob, id, value);
    }
    if (id === 'permission_mode') {
      const normalized = normalizePermissionMode(spec.id, value, spec.protocol);
      if (!normalized) throw new RequestError('该 Agent 不支持此权限模式: ' + value, 400, 'INVALID_PERMISSION_MODE');
      session.permissionMode = normalized;
      delete session.inheritNativePermission;
      const profile = resolvePermissionProfile(spec, normalized, {
        manualApproval: this.manualApproval,
        sandbox: Boolean(session.sandbox),
        appDataDir: session.appDataDir,
      });
      if (spec.id === 'agy' && profile.acpMode) {
        session.options = { ...(session.options ?? {}), mode: profile.acpMode };
      }
      if (session.pendingConfig) {
        delete session.pendingConfig.permission_mode;
        delete session.pendingConfig.mode;
        if (!Object.keys(session.pendingConfig).length) delete session.pendingConfig;
      }
      let liveEff = null;
      let processRestarted = false;
      let applyMode = spec.protocol === 'codex' ? 'next_turn' : 'hot';
      const existing = this.#connections.get(sessionId);
      if (existing && (existing.connection.rpc.closed || existing.connection.launchKey !== profile.launchKey)) {
        processRestarted = existing.connection.launchKey !== profile.launchKey;
        if (processRestarted) applyMode = 'requires_restart';
        await this.#release(sessionId);
      } else if (existing) {
        existing.connection.permissionProfile = profile;
        if (spec.id === 'agy' && session.native && profile.acpMode) {
          const rows = await existing.connection.options(session.native, session.options);
          const modeRow = rows.find(option => option.id === 'mode');
          if (modeRow?.choices.some(choice => choice.value === profile.acpMode)) {
            this.#configuring.add(sessionId);
            try { await existing.connection.setOption(session.native, 'mode', profile.acpMode); }
            finally { this.#configuring.delete(sessionId); }
          }
          liveEff = existing.connection.liveEffectivePermissions();
          applyMode = 'hot';
        } else if (existing.connection.codex && profile.effective) {
          existing.connection.effectivePermissions = { ...profile.effective };
          liveEff = { ...profile.effective };
          applyMode = 'next_turn';
        }
      } else if (spec.id === 'dsh') {
        applyMode = 'requires_restart';
      }
      this.store.save();
      return {
        applied: 'immediate',
        apply_mode: applyMode,
        process_restarted: processRestarted,
        session_preserved: true,
        native_session_preserved: true,
        cache_impact: spec.id === 'agy' && applyMode === 'hot' ? 'may_rebuild_once' : 'preserved',
        permission_mode: normalized,
        effective_permissions: liveEff ?? profile.effective,
      };
    }
    let handle = this.#connections.get(sessionId);
    let connection;
    this.#configuring.add(sessionId);
    try {
      if (handle?.connection.rpc.closed) { await this.#release(sessionId); handle = undefined; }
      const profile = resolvePermissionProfile(spec, session.permissionMode, {
        manualApproval: this.manualApproval,
        sandbox: Boolean(session.sandbox),
        inheritNative: Boolean(session.inheritNativePermission && !session.permissionMode),
        appDataDir: this.#resolveAgyAppDataDir(session),
      });
      connection = handle?.connection || new AgentConnection(spec, this.project(session.projectId).cwd, undefined,
        { permissionProfile: profile, onUsage: usage => this.#recordUsage(session, usage) });
      clearTimeout(handle?.timer);
      let native = session.native;
      if (!handle) {
        await connection.init();
        if (!spec.web && (native || !connection.codex)) {
          native = (await connection.attach(native)).native;
          if (!session.native) {
            session.native = native;
            if (!connection.canRead) session.replay ??= [];
            this.store.save();
          }
        }
        if (!spec.web && !connection.codex) {
          const prefs = { ...session.options };
          if (spec.id === 'agy' && profile.acpMode && !operatorAgyMode && !this.strictOperator && session.permissionMode) {
            prefs.mode = profile.acpMode;
          }
          if (operatorAgyMode) delete prefs.mode;
          await connection.applyOptions(native, prefs);
        }
      }
      let current = await connection.options(native, session.options);
      if (id === undefined) {
        return {
          options: current,
          ...(session.permissionMode ? { permission_mode: session.permissionMode } : {}),
          effective_permissions: connection.liveEffectivePermissions?.() ?? this.#effectivePermissionsForSession(session),
        };
      }
      const row = current.find(option => option.id === id);
      if (row?.category === 'web_mode') throw new RequestError('网页工具模式按任务选择，请使用 web_mode');
      if (!row?.choices.some(choice => choice.value === value)) throw new RequestError('该会话选项当前不可用');
      if (!spec.web) {
        try { await connection.setOption(native, id, value); }
        catch (error) {
          if (error.code === 'INVALID_AGENT_OPTION') throw new RequestError(error.message, 409, error.code);
          throw error;
        }
      }
      const mode = session.agentId === 'agy' ? session.options?.mode : undefined;
      session.options = row.category === 'model' ? { ...(mode === undefined ? {} : { mode }), [id]: value } : { ...session.options, [id]: value };
      if (session.agentId === 'agy' && id === 'mode' && ['plan', 'accept-edits', 'default'].includes(value)) {
        session.permissionMode = agyPermissionModeFromAcpMode(value, { skipPermissions: Boolean(connection.spawnSkipPermissions) && value === 'default' });
        delete session.inheritNativePermission;
      }
      if (session.pendingConfig) {
        delete session.pendingConfig[id];
        if (session.agentId === 'agy' && id === 'mode') delete session.pendingConfig.permission_mode;
        if (!Object.keys(session.pendingConfig).length) delete session.pendingConfig;
      }
      this.store.save();
      current = spec.web ? current.map(item => item.id === id ? { ...item, current: value } : item) :
        await connection.options(native, session.options);
      return {
        applied: 'immediate',
        apply_mode: connection.codex ? 'next_turn' : 'hot',
        process_restarted: false,
        session_preserved: true,
        native_session_preserved: true,
        cache_impact: row.category === 'model' || (session.agentId === 'agy' && id === 'mode') ? 'may_rebuild_once' : 'preserved',
        ...(session.permissionMode ? { permission_mode: session.permissionMode } : {}),
        effective_permissions: connection.liveEffectivePermissions?.() ?? this.#effectivePermissionsForSession(session),
        options: current,
      };
    } finally {
      this.#configuring.delete(sessionId);
      if (handle) await this.#idle(sessionId, handle);
      else await connection?.close();
    }
  }

  async forkSession(sessionId, { title } = {}) {
    if (this.#closing) throw new RequestError('工作台正在退出', 503);
    this.#requireExecution();
    const session = this.session(sessionId);
    const spec = this.agent(session.agentId, false);
    if (spec.web || !['agy', 'codex'].includes(spec.id)) {
      throw new RequestError('原生会话分支仅支持 AGY 与 Codex', 400, 'FORK_UNSUPPORTED');
    }
    if (this.#running.has(sessionId) || this.#configuring.has(sessionId)) {
      throw new RequestError('源会话正在运行或配置中，请稍后再分支', 409, 'SESSION_BUSY');
    }
    if (!session.native) {
      throw new RequestError('源会话尚未建立原生记录，请先完成一轮对话', 409, 'SESSION_NOT_STARTED');
    }
    const workspace = canonicalPathKey(this.project(session.projectId).cwd);
    this.#configuring.add(sessionId);
    try {
      return await this.#schedule(workspace, async () => {
        let handle;
        try {
          handle = await this.#connect(session);
          const forked = await handle.connection.fork(session.native);
          const cleanTitle = typeof title === 'string' && title.trim()
            ? cleanReadableTitle(title.trim(), 52)
            : `${cleanReadableTitle(session.title || '会话', 40) || '会话'} [分支]`;
          const child = {
            id: randomUUID(),
            projectId: session.projectId,
            agentId: session.agentId,
            title: cleanTitle,
            native: forked.native,
            parentSessionId: session.id,
            ...(session.appDataDir ? { appDataDir: session.appDataDir } : {}),
            ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
            ...(session.sandbox !== undefined ? { sandbox: session.sandbox } : {}),
            ...(session.options ? { options: { ...session.options } } : {}),
            replay: null,
          };
          this.data.sessions.push(child);
          this.store.save();
          return {
            forked: true,
            parent_session_id: session.id,
            session: this.sessionSummary(child),
            native_session_id: forked.native,
          };
        } catch (error) {
          if (error instanceof RequestError || error instanceof CodexRuntimeError) throw error;
          if (error?.code === 'FORK_UNSUPPORTED') throw new RequestError(error.message, 400, 'FORK_UNSUPPORTED');
          throw new RequestError('原生会话分支失败: ' + (error?.message || 'FORK_FAILED'), 502, 'FORK_FAILED');
        } finally {
          if (handle && this.#connections.get(sessionId) === handle && !this.#closing) await this.#idle(sessionId, handle);
        }
      }, { sessionId, mode: 'read' });
    } finally {
      this.#configuring.delete(sessionId);
    }
  }

  async compact(sessionId) {
    if (this.#closing) throw new RequestError('工作台正在退出', 503);
    this.#requireExecution();
    const session = this.session(sessionId);
    const spec = this.agent(session.agentId, false);
    if (spec.web) return { supported: false, status: 'unsupported', message: '该 Agent 可通过交接开启新会话。',
      context_usage: session.contextUsage ?? null };
    if (this.#running.has(sessionId) || this.#configuring.has(sessionId)) {
      throw new RequestError('会话正在执行其他操作', 409, 'SESSION_BUSY');
    }
    if (!session.native) return { supported: false, status: 'not_started', message: '会话尚未建立，请先完成一轮对话。', context_usage: null };
    const workspace = canonicalPathKey(this.project(session.projectId).cwd);
    if (this.#locks.hasContention(workspace, 'read')) throw new RequestError('请等待同一工作区的任务完成', 409, 'WORKSPACE_BUSY');

    this.#configuring.add(sessionId);
    try {
      return await this.#schedule(workspace, async () => {
        let handle;
        try {
          handle = await this.#connect(session);
          await handle.connection.applyOptions(session.native, session.options);
          const result = await handle.connection.compact(session.native);
          if (result.status === 'completed') {
            const recentConfirmed = (session.contextEvents || []).some(e => e.kind === 'compaction' && e.confidence === 'confirmed' && (Date.now() - (e.at ?? 0)) < 15_000);
            if (!recentConfirmed) {
              this.#recordCompaction(session, {
                event_id: 'manual:compact:' + Date.now(),
                kind: 'compaction',
                trigger: 'manual',
                at: Date.now(),
                source: 'manual_compact_api',
                confidence: 'confirmed',
                summary: '手动触发上下文压缩完成',
              });
            }
          }
          if (result.status === 'failed' || result.status === 'timeout') await this.#release(sessionId);
          return { ...result, context_usage: session.contextUsage ?? null, context_observability: this.#contextObservability(session) };
        } catch (error) {
          await this.#release(sessionId);
          if (error instanceof RequestError || error instanceof CodexRuntimeError) throw error;
          if (this.#closing) throw new RequestError('工作台正在退出', 503);
          throw new RequestError('无法连接 Agent 进行压缩', 502, 'COMPACTION_FAILED');
        } finally {
          if (handle && this.#connections.get(sessionId) === handle && !this.#closing) await this.#idle(sessionId, handle);
        }
      }, { sessionId, mode: 'read' });
    } finally { this.#configuring.delete(sessionId); }
  }

  listTodos(projectId, { status } = {}) {
    const proj = this.project(projectId);
    const validStatuses = new Set(['to_discuss', 'confirmed', 'in_progress', 'verifying', 'done', 'deferred']);
    if (status && !validStatuses.has(status)) throw new RequestError('待办状态无效: ' + status);
    const items = (this.data.todos ?? [])
      .filter(t => t.project_id === proj.id && (!status || t.status === status))
      .sort((a, b) => (b.updated_at ?? 0) - (a.updated_at ?? 0));
    return { project_id: proj.id, todos: items };
  }

  upsertTodo(projectId, input = {}) {
    const proj = this.project(projectId);
    const validStatuses = new Set(['to_discuss', 'confirmed', 'in_progress', 'verifying', 'done', 'deferred']);
    this.data.todos ??= [];
    const now = Date.now();
    const todoId = typeof input.todo_id === 'string' && input.todo_id.trim() ? input.todo_id.trim() : null;
    const existing = todoId ? this.data.todos.find(t => t.todo_id === todoId && t.project_id === proj.id) : null;
    if (todoId && !existing) throw new RequestError('待办不存在', 404);
    const status = input.status !== undefined ? String(input.status).trim() : (existing?.status ?? 'to_discuss');
    if (!validStatuses.has(status)) throw new RequestError('待办状态无效: ' + status);
    const title = input.title !== undefined ? String(input.title).trim().slice(0, 160) : existing?.title;
    if (!title) throw new RequestError('待办标题不能为空');
    const note = input.note !== undefined ? (input.note === null ? null : String(input.note).trim().slice(0, 1000)) : (existing?.note ?? null);
    const linkedSessionId = input.session_id !== undefined ? (input.session_id || null) : (existing?.linked_session_id ?? null);
    const linkedTaskId = input.task_id !== undefined ? (input.task_id || null) : (existing?.linked_task_id ?? null);
    if (existing) {
      existing.title = title;
      existing.status = status;
      existing.note = note;
      existing.linked_session_id = linkedSessionId;
      existing.linked_task_id = linkedTaskId;
      existing.updated_at = now;
      this.store.save();
      return { todo: { ...existing } };
    }
    const created = {
      todo_id: 'td_' + randomUUID().slice(0, 12),
      project_id: proj.id,
      title,
      status,
      ...(note ? { note } : {}),
      ...(linkedSessionId ? { linked_session_id: linkedSessionId } : {}),
      ...(linkedTaskId ? { linked_task_id: linkedTaskId } : {}),
      created_at: now,
      updated_at: now,
    };
    this.data.todos.push(created);
    if (this.data.todos.length > 500) this.data.todos.splice(0, this.data.todos.length - 500);
    this.store.save();
    return { todo: { ...created } };
  }

  deleteTodo(projectId, todoId) {
    const proj = this.project(projectId);
    const list = this.data.todos ?? [];
    const idx = list.findIndex(t => t.todo_id === todoId && t.project_id === proj.id);
    if (idx < 0) throw new RequestError('待办不存在', 404);
    list.splice(idx, 1);
    this.store.save();
    return { deleted: true, todo_id: todoId };
  }

  async cleanupWorktree(projectId, { force = false } = {}) {
    const proj = this.project(projectId);
    if (!proj.repoRoot) throw new RequestError('该项目不是隔离 worktree', 400, 'NOT_A_WORKTREE');
    this.#assertWorkspace(proj.repoRoot);
    const sessions = this.data.sessions.filter(s => s.projectId === proj.id);
    if (sessions.some(s => this.#running.has(s.id))) {
      throw new RequestError('该 worktree 中仍有运行中的任务，无法清理', 409, 'WORKTREE_BUSY');
    }
    await Promise.all(sessions.map(s => this.#release(s.id)));
    const res = removeIsolatedWorktree(proj.repoRoot, proj.cwd, { force });
    return { project_id: proj.id, worktree_path: proj.cwd, ...res };
  }

  async #connect(session, profile) {
    if (this.#closing) throw new Error('工作台正在退出');
    const spec = this.agent(session.agentId);
    const resolvedAppDataDir = this.#resolveAgyAppDataDir(session);
    if (resolvedAppDataDir && !session.appDataDir) session.appDataDir = resolvedAppDataDir;
    const effectiveProfile = profile ?? resolvePermissionProfile(spec, session.permissionMode, {
      manualApproval: this.manualApproval,
      sandbox: Boolean(session.sandbox),
      inheritNative: Boolean(session.inheritNativePermission && !session.permissionMode),
      appDataDir: resolvedAppDataDir,
    });
    let handle = this.#connections.get(session.id);
    if (handle && (handle.connection.rpc.closed || (effectiveProfile.launchKey && handle.connection.launchKey !== effectiveProfile.launchKey))) {
      await this.#release(session.id);
      handle = undefined;
    }
    if (!handle) {
      const startedAt = Date.now();
      const connection = new AgentConnection(spec, this.project(session.projectId).cwd,
        (preview, signal) => {
          const current = this.#running.get(session.id);
          return current && this.#connections.get(session.id)?.connection === connection ? this.#approval(current, preview, signal) : null;
        }, {
          autoApprove: !this.manualApproval,
          permissionProfile: effectiveProfile,
          allowExpandedApproval: !this.strictOperator,
          onUsage: usage => this.#recordUsage(session, usage),
          onCompaction: ev => this.#recordCompaction(session, ev),
          onCacheMetrics: metrics => this.#recordCacheMetrics(session, metrics),
          onQuestion: (preview, signal) => {
            const current = this.#running.get(session.id);
            return current && this.#connections.get(session.id)?.connection === connection ? this.#question(current, preview, signal) : null;
          },
        });
      handle = { connection };
      this.#connections.set(session.id, handle);
      try {
        await connection.init();
        const hadNative = Boolean(session.native);
        session.native = (await connection.attach(session.native)).native;
        if (hadNative && session.native) {
          session._justReconnected = true;
          session.reconnected = true;
        }
        this.#recordProcessMetric(spec.id, 'spawn', Date.now() - startedAt);
        if (!connection.canRead && !session.replay) session.replay = [];
        this.store.save();
      } catch (error) {
        await this.#release(session.id);
        throw error;
      }
    } else {
      this.#recordProcessMetric(spec.id, 'reuse');
      handle.connection.permissionProfile = effectiveProfile;
      if (handle.connection.codex) {
        if (effectiveProfile.effective) handle.connection.effectivePermissions = { ...effectiveProfile.effective };
      } else {
        handle.connection.syncEffectivePermissions?.();
      }
    }
    clearTimeout(handle.timer);
    return handle;
  }

  async #run(session, job) {
    let messages;
    let handle;
    let reply;
    let status = 'failed';
    let errorMessage;
    try {
      if (this.#closing || job.status === 'cancelled') { status = 'cancelled'; return; }
      this.#clearQueuedNotice(job.id);
      job.status = 'starting';
      this.#record(job, 'connecting', '正在建立 Agent 会话');
      ({ messages } = await this.open(session.id));
      if (this.#closing || job.status === 'cancelled') { status = 'cancelled'; return; }
      const spec = this.agent(session.agentId);
      const effectiveRequestedPermission = job.permissionMode ?? session.permissionMode;
      const resolvedAppDataDir = this.#resolveAgyAppDataDir(session);
      if (resolvedAppDataDir && !session.appDataDir) session.appDataDir = resolvedAppDataDir;
      const profile = resolvePermissionProfile(spec, effectiveRequestedPermission, {
        manualApproval: this.manualApproval,
        sandbox: Boolean(session.sandbox),
        inheritNative: Boolean(session.inheritNativePermission && !effectiveRequestedPermission),
        appDataDir: resolvedAppDataDir,
      });
      if (session.pendingConfig) delete session.pendingConfig;
      handle = await this.#connect(session, profile);
      const connection = handle.connection;
      const applyPrefs = { ...session.options };
      if (spec.id === 'agy' && profile.acpMode && !this.strictOperator) {
        if (effectiveRequestedPermission || !applyPrefs.mode) {
          applyPrefs.mode = profile.acpMode;
        }
      }
      await connection.applyOptions(session.native, applyPrefs);
      const rawPrefs = spec.web ? {
        ...applyPrefs,
        model: job.model ?? applyPrefs.model,
        effort: job.effort ?? applyPrefs.effort,
        webMode: job.webMode,
        researchPlanApproval: job.researchPlanApproval,
        attachments: job.attachments,
        artifactDir: join(this.stateDir, 'artifacts', job.id),
      }
        : await connection.taskOptions(session.native, applyPrefs, job.model, job.effort);
      const prefs = rawPrefs ? { ...rawPrefs } : {};
      if (!spec.web && job.attachments?.length) prefs.attachments = job.attachments;
      if (connection.codex) {
        if (job.serviceTier) prefs.serviceTier = job.serviceTier;
        if (job.skills?.length) prefs.skills = job.skills;
        if (job.review) prefs.review = job.review;
        if (job.permissionMode && !profile.codex?.inherit) {
          prefs.turnOverride = true;
        }
      }
      const liveEffective = connection.liveEffectivePermissions?.() ?? (connection.effectivePermissions ? { ...connection.effectivePermissions } : null);
      if (liveEffective) {
        job.effectivePermissions = liveEffective;
        if (spec.id === 'agy' || !job.permissionMode) job.permissionMode = liveEffective.permission_mode;
      }
      if (!connection.codex && !connection.spec.web) {
        const key = JSON.stringify([session.agentId, connection.cwd]);
        const observed = await connection.options(session.native);
        this.#catalogs.set(key, observed);
        this.#catalogs.set(session.agentId, observed);
        if (spec.id === 'agy') {
          const cmds = await connection.commands(session.native).catch(() => []);
          if (cmds?.length) {
            this.#nativeCatalogs.set(JSON.stringify(['agy:commands', connection.cwd]), cmds);
            this.#nativeCatalogs.set('agy:commands', cmds);
          }
        }
      }
      if (this.#closing || job.status === 'cancelled') { status = 'cancelled'; return; }
      const prompt = job.prompt;
      messages.push({ role: 'user', text: prompt, jobId: job.id });
      reply = { role: 'assistant', text: '', jobId: job.id };
      messages.push(reply);
      job.status = 'running';
      job.startedAt = Date.now();
      delete job.prompt;
      const startSummary = 'Agent 开始执行';
      this.#record(job, 'running', startSummary);
      this.#emitGlobal(job, 'started', startSummary);
      const progressTracker = new TaskProgressTracker(job, this.#notificationConfigFor(job), payload => this.#emitProgress(job, payload));
      this.#progressTrackers.set(job.id, progressTracker);
      let reportedOutput = false;
      let lastToolAt = -Infinity;
      let lastToolSummary;
      const reportedTools = new Set();
      const result = await connection.prompt(session.native, prompt, answer => {
        reply.text = answer;
        progressTracker.recordAnswerText(answer);
        if (answer && !reportedOutput && job.status === 'running' && !job.cancelPending) {
          reportedOutput = true;
          this.#record(job, 'responding', 'Agent 已开始返回文本');
        }
      }, prefs, paths => {
        job.changedFiles ??= [];
        for (const path of paths) if (!job.changedFiles.includes(path)) job.changedFiles.push(path);
      }, activity => {
        if (activity?.summary) progressTracker.recordHeartbeat({ kind: 'tool_activity', summary: activity.summary, at: Date.now() });
        if (!activity || job.status !== 'running' || job.cancelPending || reportedTools.size >= 120) return;
        const key = activity.id ?? activity.summary;
        const now = Date.now();
        const interval = activity.summary === lastToolSummary ? 10000 : 2000;
        if (reportedTools.has(key) || now - lastToolAt < interval) return;
        reportedTools.add(key);
        lastToolAt = now;
        lastToolSummary = activity.summary;
        this.#record(job, 'tool', activity.summary);
      }, {
        onDiff: diff => {
          if (typeof diff === 'string' && diff.trim()) job.diffSummary = diff.slice(0, 4000);
        },
        onToolAccess: hint => {
          if (job.handoffRelPath && hint.includes(job.handoffRelPath)) {
            job.handoffReadConfirmed = true;
          }
        },
        onHeartbeat: evt => {
          if (evt.kind === 'web_status' && evt.web) {
            const changed = evt.web.state !== job.web?.state || evt.web.summary !== job.web?.summary;
            job.web = { ...job.web, ...evt.web };
            if (evt.web.partial_preview) progressTracker.recordAnswerText(evt.web.partial_preview);
            if (changed) this.#record(job, 'web_' + evt.web.state, evt.web.summary);
          }
          progressTracker.recordHeartbeat(evt);
        },
      });
      reply.text = result.answer || reply.text;
      if (result.web) job.web = { ...job.web, ...result.web };
      if (result.artifacts) job.webArtifacts = result.artifacts;
      if (result.usage) {
        job.usage = result.usage;
        this.#recordCacheMetrics(session, extractCacheMetrics(result.usage, session.agentId + '_prompt_usage'));
      }
      status = result.status;
      errorMessage = result.error;
      if (result.reconciled) this.#views.delete(session.id);
    } catch (error) {
      const kind = error.rpcData?.kind;
      if (kind === 'WEB_RECOVERED') this.#views.delete(session.id);
      const confirmedLock = error.code === 'CODEX_LOCKED' && error.rpcCode != null;
      status = job.startedAt && (!kind || kind === 'WEB_SEND_UNKNOWN') && !confirmedLock ? 'unknown' : 'failed';
      errorMessage = error.message;
      if (error.code === 'INVALID_AGENT_OPTION' || error instanceof CodexRuntimeError) job.errorCode = error.code;
      if (typeof kind === 'string' && kind.startsWith('WEB_')) job.errorCode = kind;
      await this.#release(session.id);
    } finally {
      const tracker = this.#progressTrackers.get(job.id);
      delete job.prompt;
      delete job.cancelPending;
      if (reply?.text) job.answer = reply.text;
      if (reply && !reply.text) messages.splice(messages.indexOf(reply), 1);
      if (session.replay && messages) session.replay = (this.#nativeDsh.has(session.id)
        ? [...session.replay, ...messages.filter(message => message.jobId === job.id)] : messages).slice(-100);
      this.#clearApprovals(job.id, 'runtime_closed');
      if (handle && this.#connections.get(session.id) === handle) {
        if (handle.connection.rpc.closed || (handle.connection.codex && ['unknown', 'failed'].includes(status))) {
          await this.#release(session.id);
        } else await this.#idle(session.id, handle);
      }
      if (this.#running.get(session.id) === job) this.#running.delete(session.id);
      const alreadyCancelled = job.status === 'cancelled';
      if (!alreadyCancelled) {
        job.status = status;
        job.finishedAt = Date.now();
      }
      tracker?.stop();
      this.#progressTrackers.delete(job.id);
      if (!alreadyCancelled) {
        job.error = errorMessage;
        if (status === 'completed' && job.handoffFile && job.handoffAutoClean) {
          if (this.agent(job.agentId, false)?.web && job.attachments?.includes(job.handoffFile)) {
            job.handoffReadConfirmed = true;
          }
          if (!job.handoffReadConfirmed && job.handoffRelPath && job.answer?.includes(job.handoffRelPath)) {
            job.handoffReadConfirmed = true;
          }
          if (job.handoffReadConfirmed) {
            job.handoffCleaned = cleanupHandoffFile(job.handoffFile, this.project(session.projectId).cwd);
          }
        }
        this.#record(job, taskStatus(job), { completed: '任务已完成', failed: '任务执行失败', cancelled: '任务已取消',
          unknown: '任务结果待核对' }[status]);
        this.#observeTaskCompletionTelemetry(job, session);
      }
    }
  }

  #clearApprovals(id, outcome) {
    for (const approval of [...(this.#approvals.get(id) ?? [])]) approval.finish(null, outcome);
    for (const question of [...(this.#questions.get(id) ?? [])]) question.finish(null, outcome);
  }

  getJob(id) {
    const job = this.data.jobs.find(item => item.id === id);
    if (!job) throw new RequestError('任务不存在', 404);
    if (this.#restrictWorkspaces) this.project(this.#jobProjectId(job));
    return job;
  }

  describeTask(job, outputLimit, outputOffset) {
    const session = this.data.sessions.find(item => item.id === job.sessionId);
    const pendingInput = this.#approvals.get(job.id)?.[0]?.view ?? this.#questions.get(job.id)?.[0]?.view ?? null;
    const queuePosition = this.#queuePosition(job);
    return {
      ...taskView(job, outputLimit, approvalStatus(pendingInput, { includeDetail: !this.strictOperator }), outputOffset),
      ...(job.web?.conversation_url ? { conversation_url: job.web.conversation_url } : {}),
      ...this.#webSessionLink(session),
      ...(queuePosition ? { queue_position: queuePosition } : {}),
      context_usage: session?.contextUsage ?? null,
      context_observability: this.#contextObservability(session),
    };
  }

  listTasks({ limit, offset, outputLimit, sessionId, status }) {
    if (sessionId) this.session(sessionId);
    const jobs = this.data.jobs.filter(job => (!sessionId || job.sessionId === sessionId)
      && (!status || taskStatus(job) === status) && this.#storedProjectAllowed(this.#jobProjectId(job)));
    const page = jobs.reverse().slice(offset, offset + limit);
    return { tasks: page.map(job => this.describeTask(job, outputLimit)),
      next_offset: offset + page.length < jobs.length ? offset + page.length : null };
  }

  async cancel(id) {
    const job = this.getJob(id);
    if (job.status === 'cancelled' || job.cancelPending) return this.describeTask(job);
    if (terminalStatuses.has(taskStatus(job))) throw new RequestError('任务已结束', 409, 'TASK_FINISHED');
    if (!job.startedAt) {
      const waiting = job.status === 'queued';
      job.status = 'cancelled';
      job.finishedAt = Date.now();
      delete job.prompt;
      this.#dequeueSessionJob(job.sessionId, job);
      this.#clearApprovals(id, 'cancelled');
      this.#record(job, 'cancelled', '任务在启动前取消');
      if (waiting) {
        if (this.#running.get(job.sessionId) === job) this.#running.delete(job.sessionId);
      } else if (this.#running.get(job.sessionId) === job && this.#connections.has(job.sessionId)) {
        await this.#release(job.sessionId);
      }
      return this.describeTask(job);
    }
    const handle = this.#connections.get(job.sessionId);
    if (handle?.connection.spec.web) throw new RequestError('网页桥的发送可能已经提交，请在网页检查状态', 409, 'CANCEL_UNSUPPORTED');
    if (!handle || (handle.connection.codex && !handle.connection.turn)) {
      throw new RequestError('Agent 尚不能取消回合，请稍后重试', 409, 'TASK_NOT_INTERRUPTIBLE');
    }
    job.cancelPending = true;
    try {
      await handle.connection.cancel(this.session(job.sessionId).native);
      if (!terminalStatuses.has(taskStatus(job))) {
        this.#clearApprovals(id, 'cancelled');
        job.status = 'running';
        this.#record(job, 'cancelling', '已请求 Agent 取消回合');
      }
    } catch (error) {
      delete job.cancelPending;
      throw new RequestError(error.message, 409, 'TASK_NOT_INTERRUPTIBLE');
    }
    return this.describeTask(job);
  }

  ackHandoff(jobId) {
    const job = this.getJob(jobId);
    if (!job.handoffFile) return { cleaned: false, handoff_read_confirmed: false };
    job.handoffReadConfirmed = true;
    const cwd = this.project(job.projectId).cwd;
    job.handoffCleaned = job.handoffAutoClean ? cleanupHandoffFile(job.handoffFile, cwd) : false;
    this.store.save();
    return { cleaned: Boolean(job.handoffCleaned), handoff_read_confirmed: true, handoff_file: job.handoffRelPath };
  }

  async steer({ jobId, requestId, text, fallback }) {
    if (typeof text !== 'string' || !text.trim() || text.length > TEXT_LIMIT) throw new RequestError('追加指令无效');
    const job = this.getJob(jobId);
    const fingerprint = createHash('sha256').update(text).digest('hex');
    const previous = job.steers?.find(item => item.id === requestId);
    if (previous) {
      if (previous.fingerprint && previous.fingerprint !== fingerprint) {
        throw new RequestError('幂等键已用于不同追加指令', 409, 'IDEMPOTENCY_CONFLICT');
      }
      if (previous.status === 'accepted') return { steered: true, delivery_applied: 'native_steer' };
      throw new RequestError('这条追加指令的结果待核对', 409);
    }
    const connection = job && this.#connections.get(job.sessionId)?.connection;
    if (job.status !== 'running' || job.cancelPending || !connection?.canSteer) {
      if (['running', 'input_required', 'starting'].includes(job.status) && !job.cancelPending && !connection?.canSteer && fallback !== 'reject' && !this.strictOperator) {
        const queued = this.send({ sessionId: job.sessionId, text, delivery: 'queue', requestId });
        return {
          ...queued,
          queued: true,
          delivery_applied: 'queued_fallback',
          reason: '当前阶段或该 Agent 不支持回合中原地插入，已自动顺延排队，当前回合结束后立即执行',
        };
      }
      throw new RequestError('当前回合不能追加指令', 409, 'STEER_UNAVAILABLE');
    }
    const record = { id: requestId, fingerprint, status: 'pending' };
    (job.steers ??= []).push(record);
    this.store.save();
    try { await connection.steer(this.session(job.sessionId).native, text); }
    catch (error) { throw new RequestError(error.message, 409, 'STEER_UNCONFIRMED'); }
    record.status = 'accepted';
    this.#views.get(job.sessionId)?.push({ role: 'user', text, jobId });
    this.#record(job, 'steered', '已向运行中回合原地追加补充指令');
    return { steered: true, delivery_applied: 'native_steer' };
  }

  async close() {
    for (const id of this.#queuedNotices.keys()) this.#clearQueuedNotice(id);
    this.#closing = true;
    if (this.#warmupTimer) { clearTimeout(this.#warmupTimer); this.#warmupTimer = undefined; }
    if (this.#quotaResetTimer) { clearTimeout(this.#quotaResetTimer); this.#quotaResetTimer = undefined; }
    for (const tracker of this.#progressTrackers.values()) tracker.stop();
    this.#progressTrackers.clear();
    for (const id of [...new Set([...this.#approvals.keys(), ...this.#questions.keys()])]) this.#clearApprovals(id, 'shutdown');
    // Drain agent connections and running jobs BEFORE closing pushNotifier so shutdown task.blocked alerts still deliver!
    await Promise.allSettled([...Array.from(this.#connections.keys(), id => this.#release(id)), this.#locks.drainAll()]);
    await this.pushNotifier.flush(3000);
    this.pushNotifier.close();
    this.tickets.clear();
    if (this.#saveTimer) {
      this.#flushScheduledSave();
      try { this.store.save(); } catch {}
    }
    this.#saveUsage();
  }
}
