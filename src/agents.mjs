import { readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { acpActivity, codexActivity, contextUsage, extractAcpChangedPaths, extractDiffChangedFiles } from './agent-progress.mjs';
import { extractCacheMetrics } from './context-observability.mjs';
import { acpApprovalPreview, codexApprovalPreview, codexQuestionPreview } from './approval-preview.mjs';
import { CodexRuntimeError, codexLockError, findCodex } from './codex-runtime.mjs';
import { agyEffectivePermissions } from './harness-capabilities.mjs';
import { executable, resolveReportedPath } from './paths.mjs';
import { codexQuota, quotaUnavailable } from './quotas.mjs';
import { Rpc } from './rpc.mjs';

const isWindows = process.platform === 'win32';
const agy = { id: 'agy', name: 'Antigravity', protocol: 'acp', command: isWindows ? 'agy.exe' : 'agy', args: ['acp'] };
const builtIns = [
  { id: 'dsh', name: 'DeepSeek Harness', protocol: 'acp', command: isWindows ? 'dsh.cmd' : 'dsh', args: ['acp'] },
  agy,
  { id: 'codex', name: 'Codex', protocol: 'codex', args: ['app-server'] },
];

const discoverCache = new Map();
const DISCOVER_CACHE_TTL_MS = 30_000;

export function discover(custom, disabled, stateDir) {
  const cacheKey = JSON.stringify([
    custom,
    disabled,
    stateDir,
    process.env.WORKBENCH_AGY_SKIP_PERMISSIONS || '',
    process.env.WORKBENCH_CODEX_BIN || '',
    process.env.PATH || process.env.Path || '',
  ]);
  const cached = discoverCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) return cached.value;

  const value = [...builtIns, ...custom.filter(spec => !['gemini', 'chatgpt'].includes(spec.id))].map(spec => {
    const { command, diagnostic } = spec.command ? { command: executable(spec.command) } : findCodex();
    const installed = Boolean(command);
    let args = spec.args;
    if (spec === agy && process.env.WORKBENCH_AGY_SKIP_PERMISSIONS === '1') args = [...args, '--dangerously-skip-permissions'];
    return { ...spec, command, diagnostic, installed, enabled: !disabled.includes(spec.id), args };
  });
  if (discoverCache.size > 32) discoverCache.clear();
  discoverCache.set(cacheKey, { expires: Date.now() + DISCOVER_CACHE_TTL_MS, value });
  return value;
}

const HIGH_COST_AGY_COMMANDS = new Set(['goal', 'boost', 'teamwork', 'swarm']);
const NATIVE_IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
]);
const MAX_INLINE_IMAGE_BYTES = 8 * 1024 * 1024;

function normalizeAcpCommandEntry(raw) {
  const name = typeof raw?.name === 'string' ? raw.name.trim().replace(/^\/+/, '') : '';
  if (!name) return null;
  const description = typeof raw?.description === 'string' ? raw.description.replace(/\s+/g, ' ').trim().slice(0, 140) : '';
  const hint = typeof raw?.input?.hint === 'string' ? raw.input.hint.trim().slice(0, 80) : '';
  const lower = name.toLowerCase();
  const costTier = HIGH_COST_AGY_COMMANDS.has(lower) || /quota[\s-]*heavy|multi[- ]agent/i.test(description) ? 'high' : 'standard';
  return { name, description, ...(hint ? { hint } : {}), cost_tier: costTier };
}

function buildNativeImageInputs(attachments, mode) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  const blocks = [];
  for (const filePath of attachments) {
    if (typeof filePath !== 'string' || !filePath.trim()) continue;
    const mime = NATIVE_IMAGE_MIME.get(extname(filePath).toLowerCase());
    if (!mime) continue;
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_INLINE_IMAGE_BYTES) continue;
      if (mode === 'codex') {
        blocks.push({ type: 'localImage', path: filePath });
      } else if (mode === 'acp') {
        blocks.push({ type: 'image', mimeType: mime, data: readFileSync(filePath).toString('base64') });
      }
    } catch {}
  }
  return blocks;
}

const client = { name: 'personal-ai-workbench', version: '0.2.0' };
const text = values => values?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';

function replayMessages(events) {
  const messages = [];
  for (const update of events) {
    const role = { user_message_chunk: 'user', agent_message_chunk: 'assistant' }[update.sessionUpdate];
    if (!role || update.content?.type !== 'text') continue;
    if (messages.at(-1)?.role === role) messages.at(-1).text += update.content.text;
    else messages.push({ role, text: update.content.text });
  }
  return messages;
}

function selectOptions(config, models) {
  const rows = (config || []).filter(item => item.type === 'select' &&
    ['model', 'thought_level', 'reasoning_effort', 'thinking_level', 'reasoning'].some(id => item.category === id || item.id === id));
  if (!rows.some(item => item.category === 'model' || item.id === 'model') && models?.availableModels?.length) {
    rows.unshift({ id: 'model', category: 'model', name: '模型', currentValue: models.currentModelId,
      options: models.availableModels.map(model => ({ value: model.modelId, name: model.name })) });
  }
  return rows.map(item => ({ id: item.id, category: item.category || item.id, name: item.name || item.id,
    current: item.currentValue,
    choices: (item.options || []).flatMap(option => option.options || [option])
      .filter(option => typeof option.value === 'string')
      .map(option => ({ value: option.value, name: option.name || option.value })) }));
}

function agyMode(config) {
  const keys = ['mode', 'permission_mode', 'approval_mode'];
  const entry = config?.configOptions?.find(item => item.type === 'select' &&
    (keys.includes(item.id) || keys.includes(item.category)));
  if (entry) {
    return { configId: entry.id, current: entry.currentValue, name: entry.name,
      choices: (entry.options ?? []).flatMap(item => item.options ?? [item])
        .filter(item => typeof item.value === 'string').map(item => ({ value: item.value, name: item.name ?? item.value })) };
  }
  if (!config?.modes?.availableModes?.length) return;
  return { current: config.modes.currentModeId, choices: config.modes.availableModes
    .filter(item => typeof item.id === 'string').map(item => ({ value: item.id, name: item.name ?? item.id })) };
}

function acpOptions(spec, config) {
  const rows = selectOptions(config?.configOptions, config?.models);
  const mode = spec.id === 'agy' ? agyMode(config) : undefined;
  if (mode?.choices.length) rows.push({ id: 'mode', category: 'mode', name: mode.name ?? '权限模式',
    current: mode.current, choices: mode.choices });
  return rows;
}

export class AgentConnection {
  #approvalContext;
  #activePrompt;
  #metadata = new Map();
  #native;
  #manualCompacting = false;

  constructor(spec, cwd, onApproval, { autoApprove = false, onUsage, onCompaction, onCacheMetrics, onQuestion, permissionProfile, allowExpandedApproval = false } = {}) {
    this.spec = spec;
    this.cwd = cwd;
    this.permissionProfile = permissionProfile ?? null;
    this.launchKey = permissionProfile?.launchKey ?? null;
    this.allowExpandedApproval = Boolean(allowExpandedApproval);
    this.autoApprove = (permissionProfile ? permissionProfile.autoApprove : autoApprove);
    this.onQuestion = onQuestion;
    this.onCompaction = onCompaction;
    this.onCacheMetrics = onCacheMetrics;
    const extraArgs = permissionProfile?.extraArgs ?? [];
    const stripArgs = permissionProfile?.stripArgs ?? [];
    const baseArgs = (spec.args ?? []).filter(arg => !stripArgs.includes(arg));
    const effectiveArgs = [...baseArgs, ...extraArgs];
    this.spawnSkipPermissions = effectiveArgs.includes('--dangerously-skip-permissions');
    this.spawnSandbox = effectiveArgs.includes('--sandbox');
    this.effectivePermissions = permissionProfile?.effective ? { ...permissionProfile.effective } : null;
    this.rpc = new Rpc(spec, cwd, (method, params, signal) => this.#answer(method, params, signal, onApproval), {
      extraArgs,
      stripArgs,
      extraEnv: permissionProfile?.extraEnv ?? {},
    });
    this.onUsage = onUsage;
    this.rpc.on('notification', (method, params) => this.#observeSession(method, params));
  }

  syncEffectivePermissions() {
    if (this.spec.id === 'agy') {
      const observedMode = agyMode(this.acpOptions)?.current ?? this.permissionProfile?.acpMode ?? 'default';
      this.effectivePermissions = agyEffectivePermissions({
        acpMode: observedMode,
        skipPermissions: this.spawnSkipPermissions,
        sandbox: this.spawnSandbox,
      });
    }
    return this.effectivePermissions ? { ...this.effectivePermissions } : null;
  }

  liveEffectivePermissions() {
    return this.syncEffectivePermissions();
  }

  #observeSession(method, params) {
    const update = params.update;
    const id = this.codex ? params.threadId : params.sessionId;
    if (typeof id !== 'string' || (this.#native && id !== this.#native)) return;
    if (this.spec.id === 'agy' && method === 'session/update' && id === this.#native) {
      if (update?.sessionUpdate === 'current_mode_update' && this.acpOptions) {
        if (this.acpOptions.modes) this.acpOptions.modes.currentModeId = update.currentModeId;
        const entry = this.acpOptions.configOptions?.find(item => item.type === 'select' &&
          ['mode', 'permission_mode', 'approval_mode'].includes(item.id || item.category));
        if (entry && typeof update.currentModeId === 'string') entry.currentValue = update.currentModeId;
        this.syncEffectivePermissions();
      }
      if (update?.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions) && this.acpOptions) {
        this.acpOptions.configOptions = update.configOptions;
        const observed = agyMode(this.acpOptions)?.current;
        if (this.acpOptions.modes && typeof observed === 'string') this.acpOptions.modes.currentModeId = observed;
        this.syncEffectivePermissions();
      }
    }
    let usage;
    let commands;
    let commandList;
    if (this.codex && method === 'thread/tokenUsage/updated') {
      usage = contextUsage(params.tokenUsage?.last?.totalTokens, params.tokenUsage?.modelContextWindow);
      if (id === this.#native && params.tokenUsage?.total) {
        this.lastCodexThreadTotal = {
          inputTokens: Number(params.tokenUsage.total.inputTokens) || 0,
          cachedInputTokens: Number(params.tokenUsage.total.cachedInputTokens) || 0,
          outputTokens: Number(params.tokenUsage.total.outputTokens) || 0,
          totalTokens: Number(params.tokenUsage.total.totalTokens) || 0,
        };
      }
      if (id === this.#native && params.tokenUsage?.last) {
        const metrics = extractCacheMetrics(params.tokenUsage.last, 'codex_token_usage');
        if (metrics) this.onCacheMetrics?.(metrics);
      }
    } else if (this.codex && id === this.#native && (method === 'thread/compacted' || (method === 'item/completed' && params.item?.type === 'contextCompaction'))) {
      const key = params.item?.id || params.turnId || Math.floor(Date.now() / 5000);
      this.onCompaction?.({
        event_id: 'codex:compact:' + key,
        kind: 'compaction',
        trigger: this.#manualCompacting ? 'manual' : 'native_auto',
        at: Date.now(),
        source: 'codex_native_event',
        confidence: 'confirmed',
        summary: this.#manualCompacting ? 'Codex 手动上下文压缩完成' : 'Codex 原生自动上下文压缩完成',
      });
    } else if (!this.codex && method === 'session/update') {
      if (update?.sessionUpdate === 'usage_update') usage = contextUsage(update.used, update.size);
      if (update?.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
        commands = new Set(update.availableCommands.map(command => command?.name).filter(name => typeof name === 'string'));
        commandList = update.availableCommands.map(normalizeAcpCommandEntry).filter(Boolean);
      }
      if (id === this.#native && update?.sessionUpdate === 'compaction_update' && update.status === 'completed') {
        this.onCompaction?.({
          event_id: 'acp:compact:' + (update.compactionId || Math.floor(Date.now() / 5000)),
          kind: 'compaction',
          trigger: this.#manualCompacting ? 'manual' : 'native_auto',
          at: Date.now(),
          source: this.spec.id === 'agy' ? 'agy_acp_compaction' : 'acp_compaction',
          confidence: 'confirmed',
          summary: this.#manualCompacting ? 'ACP 手动上下文压缩完成' : 'ACP 原生自动上下文压缩完成',
        });
      }
    }
    if (!usage && !commands) return;
    const metadata = this.#metadata.get(id) ?? {};
    if (commands) metadata.commands = commands;
    if (commandList) metadata.commandList = commandList;
    if (usage) {
      metadata.usage = usage;
      if (id === this.#native) this.onUsage?.(usage);
    }
    this.#metadata.set(id, metadata);
  }

  async #answer(method, params, requestSignal, approve) {
    const context = this.#approvalContext;
    const matches = context && (this.codex ? context.turn && params.threadId === context.native && params.turnId === context.turn
      : params.sessionId === context.native);
    const withPausedTimers = async fn => {
      this.rpc.pauseTimers();
      context?.pauseTurnTimer?.();
      try { return await fn(); }
      finally {
        context?.resumeTurnTimer?.();
        this.rpc.resumeTimers();
      }
    };
    const ask = async (preview, canApprove) => {
      if (!matches || !approve) return null;
      const signal = AbortSignal.any([context.controller.signal, requestSignal]);
      return withPausedTimers(() => approve({ ...preview, can_approve: preview.can_approve && canApprove }, signal));
    };
    if (!this.codex && method === 'session/request_permission') {
      const options = params.options ?? [];
      let choice;
      if (this.autoApprove) {
        choice = (options.find(o => o.kind === 'allow_once') ?? options.find(o => o.kind === 'allow_always'))?.optionId;
      } else {
        const once = options.find(o => o.kind === 'allow_once' && typeof o.optionId === 'string');
        const always = options.find(o => o.kind === 'allow_always' && typeof o.optionId === 'string');
        const priorTool = context?.toolCalls?.get(params?.toolCall?.toolCallId) ?? null;
        const preview = acpApprovalPreview(params, this.cwd, priorTool, { allowExpanded: this.allowExpandedApproval });
        const decision = await ask(preview, Boolean(once || (this.allowExpandedApproval && always)));
        if (decision === 'approve') choice = once?.optionId;
        if (decision === 'approve_session') choice = (this.allowExpandedApproval ? always?.optionId : undefined) ?? once?.optionId;
        if (decision === 'deny') choice = (options.find(o => o.kind === 'reject_once') ?? options.find(o => o.kind === 'reject_always'))?.optionId;
      }
      return { outcome: choice != null ? { outcome: 'selected', optionId: choice } : { outcome: 'cancelled' } };
    }
    if (this.codex && ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
      const options = params.availableDecisions ?? ['accept', 'decline'];
      if (this.autoApprove) return { decision: ['accept', 'acceptForSession', 'decline', 'cancel'].find(o => options.includes(o)) ?? 'decline' };
      const preview = codexApprovalPreview(method, params, this.cwd, context?.items.get(params.itemId), { allowExpanded: this.allowExpandedApproval });
      const canApprove = options.includes('accept') || (this.allowExpandedApproval && options.includes('acceptForSession'));
      const choice = await ask(preview, canApprove);
      if (choice === 'approve') return { decision: options.includes('accept') ? 'accept' : 'decline' };
      if (choice === 'approve_session') {
        return { decision: this.allowExpandedApproval && options.includes('acceptForSession') ? 'acceptForSession' : (options.includes('accept') ? 'accept' : 'decline') };
      }
      if (choice === 'approve_rule' && this.allowExpandedApproval) {
        if (Array.isArray(params.proposedExecpolicyAmendment) && params.proposedExecpolicyAmendment.length) {
          return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } } };
        }
        if (Array.isArray(params.proposedNetworkPolicyAmendments) && params.proposedNetworkPolicyAmendments.length) {
          return { decision: { applyNetworkPolicyAmendment: { network_policy_amendment: params.proposedNetworkPolicyAmendments[0] } } };
        }
        return { decision: options.includes('accept') ? 'accept' : 'decline' };
      }
      const refusal = choice === 'deny' ? ['decline', 'cancel'] : ['cancel', 'decline'];
      return { decision: refusal.find(option => options.includes(option)) ?? 'decline' };
    }
    if (this.codex && method === 'item/permissions/requestApproval') {
      if (this.autoApprove) return { permissions: params.permissions ?? {}, scope: 'turn' };
      const preview = codexApprovalPreview(method, params, this.cwd, undefined, { allowExpanded: this.allowExpandedApproval });
      const choice = await ask(preview, this.allowExpandedApproval);
      if (this.allowExpandedApproval && (choice === 'approve' || choice === 'approve_session')) {
        return { permissions: params.permissions ?? {}, scope: choice === 'approve_session' ? 'session' : 'turn' };
      }
      return { permissions: {}, scope: 'turn' };
    }
    if (this.codex && ['item/tool/requestUserInput', 'mcpServer/elicitation/request'].includes(method)) {
      const matched = context && (params.threadId === context.native && (!params.turnId || !context.turn || params.turnId === context.turn));
      if (!matched || !this.onQuestion) {
        return method === 'mcpServer/elicitation/request' ? { action: 'decline' } : { answers: {} };
      }
      const preview = codexQuestionPreview(method, params, this.cwd);
      const signal = AbortSignal.any([context.controller.signal, requestSignal]);
      const reply = await withPausedTimers(() => this.onQuestion(preview, signal));
      if (method === 'mcpServer/elicitation/request') {
        if (!reply || reply.decision === 'deny' || !['accept', 'cancel'].includes(reply.action)) return { action: 'decline' };
        if (reply.action === 'cancel') return { action: 'cancel' };
        return { action: 'accept', content: reply.content ?? reply.answers ?? {} };
      }
      const formatted = {};
      const rawAnswers = reply?.answers ?? {};
      for (const q of preview.questions) {
        const val = rawAnswers[q.id];
        if (val === undefined || val === null) continue;
        formatted[q.id] = { answers: Array.isArray(val) ? val.map(String) : [String(val)] };
      }
      return { answers: formatted };
    }
    throw new Error('Unsupported request');
  }

  get codex() { return this.spec.protocol === 'codex'; }

  get canSteer() {
    if (this.rpc.closed) return false;
    if (this.codex) return Boolean(this.turn);
    if (this.spec.id === 'agy') return Boolean(this.#activePrompt);
    return false;
  }

  async init() {
    if (this.codex) {
      try {
        await this.rpc.call('initialize', { clientInfo: client, capabilities: { experimentalApi: true } });
      } catch (error) {
        if (error.rpcCode !== -32602) throw error;
        await this.rpc.call('initialize', { clientInfo: client });
      }
      this.rpc.send({ method: 'initialized' });
    } else {
      const clientCapabilities = { session: { compaction: {} } };
      const info = await this.rpc.call('initialize', { protocolVersion: 1, clientInfo: client, clientCapabilities });
      if (info.protocolVersion !== 1) throw new Error('Agent requires a different ACP protocol version');
      this.capabilities = info.agentCapabilities || {};
    }
  }

  get canRead() {
    return this.codex || Boolean(this.capabilities?.loadSession || this.capabilities?.sessionCapabilities?.load);
  }

  async list() {
    const result = [];
    let cursor;
    for (let page = 0; page < 3; page++) {
      let data;
      if (this.codex) data = await this.rpc.call('thread/list', { cwd: this.cwd, limit: 50, cursor });
      else {
        if (!this.capabilities.sessionCapabilities?.list && !this.capabilities.listSessions) return result;
        data = await this.rpc.call('session/list', { cwd: this.cwd, cursor });
      }
      if (!(this.codex ? Array.isArray(data.data) : Array.isArray(data.sessions))) throw new Error('Agent returned an invalid session list');
      for (const session of this.codex ? data.data : data.sessions) {
        if (typeof session.cwd !== 'string' || !samePath(session.cwd, this.cwd)) continue;
        const id = this.codex ? session.id : session.sessionId;
        const title = [session.title, session.name, session.preview].find(value => typeof value === 'string' && value.trim());
        if (typeof id === 'string') result.push({ id, title: title || id });
      }
      if (!data.nextCursor || data.nextCursor === cursor) break;
      cursor = data.nextCursor;
    }
    return result;
  }

  async attach(native, options) {
    const result = await this.#attach(native, options);
    this.#native = result.native;
    const metadata = this.#metadata.get(result.native);
    this.#metadata.clear();
    if (metadata) this.#metadata.set(result.native, metadata);
    if (metadata?.usage && !options?.read) this.onUsage?.(metadata.usage);
    return result;
  }

  async #attach(native, { read = false } = {}) {
    if (this.codex) {
      const cfg = this.permissionProfile?.codex;
      const settings = cfg && !cfg.inherit
        ? {
          approvalPolicy: cfg.approvalPolicy,
          sandbox: cfg.sandbox,
          ...(cfg.approvalsReviewer && cfg.approvalsReviewer !== 'user' ? { approvalsReviewer: cfg.approvalsReviewer } : {}),
        }
        : (this.autoApprove ? { approvalPolicy: 'never', sandbox: 'danger-full-access' } :
          { approvalPolicy: 'on-request', sandbox: 'workspace-write' });
      const observeCodexEffective = res => {
        if (!res) return;
        const sb = typeof res.sandbox === 'string' ? res.sandbox : (res.sandbox?.type ?? null);
        this.effectivePermissions = {
          permission_mode: this.permissionProfile?.mode ?? (this.autoApprove ? 'full' : 'normal'),
          sandbox: sb ?? settings.sandbox ?? null,
          approval_policy: res.approvalPolicy ?? settings.approvalPolicy ?? null,
          approvals_reviewer: res.approvalsReviewer ?? cfg?.approvalsReviewer ?? 'user',
          collaboration_mode: cfg?.collaborationMode ?? null,
        };
      };
      if (!native) {
        const result = await this.rpc.call('thread/start', { cwd: this.cwd, ...settings });
        this.codexDefaults = result;
        observeCodexEffective(result);
        return { native: result.thread.id };
      }
      if (read) {
        let result;
        try {
          result = await this.rpc.call('thread/read', { threadId: native, includeTurns: true });
        } catch (error) {
          if (!/not materialized|thread.*not found/i.test(error.message)) throw error;
          return { native, messages: [] };
        }
        const messages = result.thread.turns.flatMap(turn => turn.items.flatMap(item =>
          item.type === 'userMessage' ? [{ role: 'user', text: text(item.content) }] :
          item.type === 'agentMessage' ? [{ role: 'assistant', text: item.text }] : []));
        return { native, messages };
      }
      const resumeParams = cfg?.inherit ? { threadId: native, cwd: this.cwd } : { threadId: native, cwd: this.cwd, ...settings };
      this.codexDefaults = await this.rpc.call('thread/resume', resumeParams);
      observeCodexEffective(this.codexDefaults);
      return { native };
    }

    if (!native) {
      const result = await this.rpc.call('session/new', { cwd: this.cwd, mcpServers: [] });
      const { sessionId } = result;
      this.acpOptions = result;
      this.syncEffectivePermissions();
      if (!sessionId) throw new Error('ACP agent did not return a session ID');
      return { native: sessionId };
    }
    const params = { cwd: this.cwd, mcpServers: [], sessionId: native };
    if (read) {
      if (!this.canRead) return { native, messages: null };
      const events = [];
      const record = (method, update) => {
        if (method === 'session/update' && update.sessionId === native) events.push(update.update);
      };
      this.rpc.on('notification', record);
      try { await this.rpc.call('session/load', params, 45000); }
      finally { this.rpc.off('notification', record); }
      return { native, messages: replayMessages(events) };
    }
    if (this.capabilities.sessionCapabilities?.resume) this.acpOptions = await this.rpc.call('session/resume', params, 45000);
    else if (this.canRead) this.acpOptions = await this.rpc.call('session/load', params, 45000);
    else throw new Error('This ACP agent cannot restore an existing session');
    this.syncEffectivePermissions();
    return { native };
  }

  async options(native, prefs = {}) {
    if (!this.codex) return acpOptions(this.spec, this.acpOptions);
    const data = await this.#modelRows();
    const model = data.find(row => row.model === prefs.model) || data.find(row => row.model === this.codexDefaults?.model) ||
      data.find(row => row.isDefault) || data[0];
    if (!model) return [];
    const effort = model.supportedReasoningEfforts || [];
    const availableEffort = [prefs.effort, this.codexDefaults?.reasoningEffort, model.defaultReasoningEffort]
      .find(value => effort.some(row => row.reasoningEffort === value));
    return [{ id: 'model', category: 'model', name: '模型', current: model.model,
      choices: data.map(row => ({ value: row.model, name: row.displayName || row.model })) },
    ...(effort.length ? [{ id: 'effort', category: 'thought_level', name: '推理强度',
      current: availableEffort || effort[0].reasoningEffort,
      choices: effort.map(row => ({ value: row.reasoningEffort, name: row.reasoningEffort })) }] : [])];
  }

  async #modelRows() {
    if (this.codexCatalog) return this.codexCatalog;
    const models = [];
    let cursor;
    do {
      const page = await this.rpc.call('model/list', { limit: 100, cursor });
      models.push(...(page.data || []));
      if (cursor === page.nextCursor) break;
      cursor = page.nextCursor;
    } while (cursor);
    return this.codexCatalog = models;
  }

  async models() {
    return (await this.#modelRows()).map(row => ({ id: row.model, name: row.displayName || row.model,
      default: Boolean(row.isDefault), default_reasoning_effort: row.defaultReasoningEffort ?? null,
      reasoning_efforts: (row.supportedReasoningEfforts || []).map(option => option.reasoningEffort) }));
  }

  async skills(cwd = this.cwd) {
    if (!this.codex) return [];
    if (this.codexSkills) return this.codexSkills;
    try {
      const res = await this.rpc.call('skills/list', { cwds: [cwd] }, 5000);
      const raw = (res?.data || []).flatMap(bucket => Array.isArray(bucket?.skills) ? bucket.skills : []);
      const seen = new Set();
      const out = [];
      for (const s of raw) {
        if (!s || s.enabled === false || typeof s.name !== 'string' || !s.name.trim()) continue;
        const name = s.name.trim();
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({
          name,
          description: typeof s.description === 'string' ? s.description.replace(/\s+/g, ' ').trim().slice(0, 140) : '',
          ...(typeof s.path === 'string' && s.path ? { path: s.path } : {}),
          ...(s.pluginId ? { plugin: s.pluginId } : {}),
        });
      }
      return (this.codexSkills = out);
    } catch {
      return [];
    }
  }

  async commands(native = this.#native) {
    if (this.codex || !native) return [];
    await this.#waitForCommands(native);
    return this.#metadata.get(native)?.commandList ?? [];
  }

  async fork(native) {
    if (this.codex) {
      const cfg = this.permissionProfile?.codex;
      const settings = cfg && !cfg.inherit
        ? {
          approvalPolicy: cfg.approvalPolicy,
          sandbox: cfg.sandbox,
          ...(cfg.approvalsReviewer && cfg.approvalsReviewer !== 'user' ? { approvalsReviewer: cfg.approvalsReviewer } : {}),
        }
        : {};
      const result = await this.rpc.call('thread/fork', { threadId: native, cwd: this.cwd, ...settings }, 15000);
      const forkedId = result?.thread?.id;
      if (!forkedId) throw new Error('Codex thread/fork 未返回新会话 ID');
      return {
        native: forkedId,
        model: result.model ?? null,
        effort: result.reasoningEffort ?? null,
      };
    }
    if (!this.capabilities?.sessionCapabilities?.fork) {
      throw Object.assign(new Error('当前 ACP Agent 不支持原生会话分支 (session/fork)'), { code: 'FORK_UNSUPPORTED' });
    }
    const result = await this.rpc.call('session/fork', { sessionId: native, cwd: this.cwd, mcpServers: [] }, 15000);
    const forkedId = result?.sessionId;
    if (!forkedId) throw new Error('ACP session/fork 未返回新会话 ID');
    this.acpOptions = result;
    this.syncEffectivePermissions();
    return { native: forkedId };
  }

  async quota() {
    try { return codexQuota(await this.rpc.call('account/rateLimits/read', undefined, 5000)); }
    catch (error) {
      return error.rpcCode === -32601 ? quotaUnavailable('当前 Codex App Server 不支持额度查询', 'QUOTA_UNSUPPORTED') :
        quotaUnavailable();
    }
  }

  async taskOptions(native, prefs, model, effort) {
    if (model === undefined && effort === undefined) return prefs;
    const invalid = (name, value) => Object.assign(new Error(name + ' 当前不可用: ' + value), { code: 'INVALID_AGENT_OPTION' });
    let rows = await this.options(native, this.codex ? { ...prefs, model: model ?? prefs?.model } : prefs);
    // Normalize AGY CLI compound model IDs (e.g. "gemini-4-neon-high" -> model="gemini-4-neon", effort="high")
    // when ACP exposes separate model and thought_level select options.
    if (!this.codex && typeof model === 'string') {
      const modelRow = rows.find(item => [item.category, item.id].includes('model'));
      const effortRow = rows.find(item => ['thought_level', 'reasoning_effort', 'thinking_level', 'reasoning', 'effort'].includes(item.id) || ['thought_level', 'reasoning_effort', 'thinking_level', 'reasoning', 'effort'].includes(item.category));
      if (modelRow && !modelRow.choices.some(c => c.value === model) && effortRow) {
        const m = /^(.+)-(low|medium|high|xhigh|max)$/i.exec(model.trim());
        if (m && modelRow.choices.some(c => c.value === m[1]) && effortRow.choices.some(c => c.value === m[2].toLowerCase())) {
          model = m[1];
          if (effort === undefined) effort = m[2].toLowerCase();
        }
      }
    }
    if (model !== undefined) {
      const row = rows.find(item => [item.category, item.id].includes('model'));
      if (!row?.choices.some(choice => choice.value === model)) throw invalid('model', model);
      if (!this.codex) {
        await this.setOption(native, row.id, model);
        if (effort !== undefined) rows = await this.options(native);
      }
    }
    if (effort !== undefined) {
      const kinds = ['thought_level', 'reasoning_effort', 'thinking_level', 'reasoning', 'effort'];
      const row = rows.find(item => kinds.includes(item.id) || kinds.includes(item.category));
      if (!row?.choices.some(choice => choice.value === effort)) throw invalid('reasoning_effort', effort);
      if (!this.codex) await this.setOption(native, row.id, effort);
    }
    if (this.spec.id === 'agy' && prefs?.mode !== undefined) await this.applyOptions(native, { mode: prefs.mode });
    if (!this.codex) return prefs;
    return { model: model ?? prefs?.model, effort: effort ?? (model === undefined ? prefs?.effort : undefined) };
  }

  async setOption(native, id, value) {
    if (this.codex) return;
    const props = { sessionId: native };
    if (this.spec.id === 'agy' && id === 'mode') {
      const mode = agyMode(this.acpOptions);
      const invalid = () => Object.assign(new Error('AGY 未公布或未确认该权限模式'), { code: 'INVALID_AGENT_OPTION' });
      if (!mode?.choices.some(choice => choice.value === value)) throw invalid();
      try {
        if (mode.configId === undefined) {
          await this.rpc.call('session/set_mode', { ...props, modeId: value });
          this.acpOptions.modes.currentModeId = value;
        } else {
          const reply = await this.rpc.call('session/set_config_option', { ...props, configId: mode.configId, value });
          this.acpOptions = { ...this.acpOptions, ...reply };
          if (agyMode(this.acpOptions)?.current !== value) throw invalid();
          if (this.acpOptions.modes) this.acpOptions.modes.currentModeId = value;
        }
        this.syncEffectivePermissions?.();
      } catch (error) {
        if (error.rpcCode === -32601) throw invalid();
        throw error;
      }
      return;
    }
    if (!this.acpOptions?.configOptions?.some(item => item.id === id) && id === 'model' && this.acpOptions?.models) {
      await this.rpc.call('session/set_model', { ...props, modelId: value });
      this.acpOptions.models.currentModelId = value;
      return;
    }
    this.acpOptions = { ...this.acpOptions, ...await this.rpc.call('session/set_config_option', { ...props, configId: id, value }) };
  }

  async applyOptions(native, prefs) {
    if (this.codex || !prefs) return;
    const agy = this.spec.id === 'agy';
    for (const [id, value] of Object.entries(prefs)) {
      if (agy && id === 'mode') continue;
      const selected = acpOptions(this.spec, this.acpOptions).find(option => option.id === id);
      if (selected?.current !== value) await this.setOption(native, id, value);
    }
    if (agy && prefs.mode !== undefined && agyMode(this.acpOptions)?.current !== prefs.mode) {
      await this.setOption(native, 'mode', prefs.mode);
    }
  }

  async prompt(native, prompt, onChunk, prefs = {}, onFiles = () => {}, onActivity = () => {}, { onDiff, onToolAccess, onHeartbeat } = {}) {
    let answer = '';
    const codexMessages = new Map();
    let notice;
    let settled;
    let turn;
    let turnTimer;
    let turnDeadline = 0;
    const promptIdleMs = Math.max(50, Number(prefs.idleTimeoutMs) || Number(process.env.WORKBENCH_ACP_IDLE_TIMEOUT_MS) || 600000);
    let turnRemaining = promptIdleMs;
    let turnPaused = 0;
    let turnPauseStartedAt = 0;
    let onTurnTimeout;
    const startedAt = Date.now();
    let lastActivityAt = startedAt;
    let lastEventKind = 'prompt_sent';
    let lastToolSummary = null;
    let toolCallCount = 0;
    const activeTools = new Map();
    const maxTurnMs = Math.max(promptIdleMs, Number(prefs.maxTurnMs) || Number(process.env.WORKBENCH_TURN_MAX_MS) || 3_600_000);
    let maxTurnDeadline = startedAt + maxTurnMs;
    let lastTouchAt = 0;
    const armTurnTimer = ms => {
      clearTimeout(turnTimer);
      turnDeadline = Date.now() + ms;
      turnTimer = setTimeout(() => onTurnTimeout?.(), ms);
    };
    const touchActivity = (eventKind) => {
      const now = Date.now();
      lastActivityAt = now;
      if (eventKind) lastEventKind = eventKind;
      if (turnPaused > 0) return;
      const throttleMs = Math.min(5000, Math.floor(promptIdleMs / 4));
      if (now - lastTouchAt < throttleMs) return;
      lastTouchAt = now;
      if (turnTimer && onTurnTimeout) {
        const nextDeadline = Math.min(now + promptIdleMs, maxTurnDeadline);
        if (nextDeadline > turnDeadline + Math.min(1000, Math.floor(promptIdleMs / 4))) {
          armTurnTimer(Math.max(50, nextDeadline - now));
        }
      }
      if (!this.codex) {
        this.rpc.touchCall('session/prompt', promptIdleMs + 30000, maxTurnDeadline + 30000);
      }
    };
    const pauseTurnTimer = () => {
      turnPaused++;
      if (turnPaused !== 1) return;
      turnPauseStartedAt = Date.now();
      if (!turnTimer) return;
      clearTimeout(turnTimer);
      turnTimer = undefined;
      turnRemaining = Math.max(1000, turnDeadline - turnPauseStartedAt);
    };
    const resumeTurnTimer = () => {
      if (turnPaused <= 0) return;
      turnPaused--;
      if (turnPaused !== 0) return;
      if (turnPauseStartedAt > 0) {
        maxTurnDeadline += Math.max(0, Date.now() - turnPauseStartedAt);
        turnPauseStartedAt = 0;
      }
      if (!onTurnTimeout) return;
      armTurnTimer(turnRemaining);
    };
    const approval = { native, items: new Map(), toolCalls: new Map(), controller: new AbortController(), pauseTurnTimer, resumeTurnTimer };
    this.#approvalContext = approval;
    const edits = new Map();
    const reportFiles = paths => onFiles(paths
      .map(path => resolveReportedPath(this.cwd, path))
      .filter(Boolean));
    const completion = new Promise(resolve => { settled = resolve; });
    const update = (method, value) => {
      if (this.codex && value.threadId === native) {
        if (method !== 'turn/completed') touchActivity();
        if (method === 'turn/started') { this.turn = approval.turn = value.turn.id; }
        const itemEvent = method === 'item/started' || method === 'item/completed';
        if ((!value.turnId || value.turnId === approval.turn) &&
            (method === 'item/agentMessage/delta' || (itemEvent && value.item?.type === 'agentMessage'))) {
          const item = itemEvent ? value.item : null;
          const id = item?.id ?? value.itemId ?? 'legacy';
          const message = codexMessages.get(id) ?? { text: '', phase: null };
          if (item?.phase) message.phase = item.phase;
          if (method === 'item/agentMessage/delta') message.text += value.delta;
          else if (typeof item.text === 'string' && (item.text || method === 'item/completed')) message.text = item.text;
          codexMessages.set(id, message);
          answer = [...codexMessages.values()].filter(entry => entry.text).map(entry => entry.text).join('\n\n');
          const progress = [...codexMessages.values()].filter(entry => entry.phase !== 'final_answer' && entry.text)
            .map(entry => entry.text).join('\n\n');
          if (progress) onChunk(progress);
        }
        if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
          onHeartbeat?.({ kind: 'thought', at: Date.now() });
        }
        if (method === 'turn/diff/updated' && typeof value.diff === 'string') {
          reportFiles(extractDiffChangedFiles(value.diff, this.cwd));
          onDiff?.(value.diff);
        }
        if (method === 'item/started' && value.turnId === approval.turn && ['commandExecution', 'fileChange'].includes(value.item?.type)) {
          approval.items.set(value.item.id, value.item);
        }
        if (method === 'item/completed') approval.items.delete(value.item?.id);
        if (method === 'item/started' || method === 'item/completed') {
          const act = codexActivity(value.item);
          onActivity(act);
          if (value.item && ['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch'].includes(value.item.type)) {
            onHeartbeat?.({
              kind: method === 'item/started' ? 'tool_start' : 'tool_end',
              tool_id: value.item.id,
              name: value.item.type,
              summary: act?.summary,
              at: Date.now(),
            });
          }
          if (onToolAccess && value.item) {
            const raw = [value.item.command, value.item.path, ...(value.item.changes || []).map(c => c.path)].filter(Boolean).join(' ');
            if (raw) onToolAccess(raw);
          }
        }
        if (method === 'item/completed' && value.item?.type === 'fileChange' && value.item.status === 'completed') {
          reportFiles((value.item.changes || []).map(change => change.path));
        }
        if (method === 'turn/completed' && (!value.turn.id || value.turn.id === approval.turn)) {
          approval.controller.abort();
          settled(value.turn);
        }
      }
      if (!this.codex && method === 'session/update' && value.sessionId === native) {
        const event = value.update;
        if (!event) return;
        touchActivity(event.sessionUpdate || 'session_update');
        if (event.sessionUpdate === 'tool_call' || event.sessionUpdate === 'tool_call_update') {
          if (event.sessionUpdate === 'tool_call') toolCallCount += 1;
          const prior = approval.toolCalls.get(event.toolCallId) ?? null;
          const merged = {
            ...(prior ?? {}),
            ...event,
            rawInput: event.rawInput ?? prior?.rawInput,
            locations: event.locations?.length ? event.locations : prior?.locations,
            title: event.title ?? prior?.title,
            kind: event.kind && event.kind !== 'other' ? event.kind : (prior?.kind ?? event.kind),
          };
          if (event.toolCallId) approval.toolCalls.set(event.toolCallId, merged);
          const act = acpActivity(event, prior);
          if (act) onActivity(act);
          const doneTool = ['completed', 'failed', 'cancelled'].includes(event.status);
          const toolLabel = act?.summary || merged.title || merged.kind || 'tool';
          lastToolSummary = toolLabel;
          if (event.toolCallId) {
            if (doneTool) activeTools.delete(event.toolCallId);
            else activeTools.set(event.toolCallId, toolLabel);
          }
          onHeartbeat?.({
            kind: doneTool ? 'tool_end' : 'tool_start',
            tool_id: event.toolCallId,
            name: merged.title || merged.kind || 'tool',
            summary: act?.summary || merged.title,
            at: Date.now(),
          });
          if (onToolAccess) {
            const locs = (merged.locations || []).map(l => l?.path ?? l).filter(Boolean).join(' ');
            const rawIn = merged.rawInput && typeof merged.rawInput === 'object'
              ? [merged.rawInput.Path, merged.rawInput.path, merged.rawInput.AbsolutePath, merged.rawInput.CommandLine, merged.rawInput.command].filter(Boolean).join(' ')
              : (typeof merged.rawInput === 'string' ? merged.rawInput : '');
            const hint = [merged.title, locs, rawIn].filter(Boolean).join(' ');
            if (hint) onToolAccess(hint);
          }
          const previous = edits.get(event.toolCallId);
          const changed = extractAcpChangedPaths(event, prior);
          if (changed.length || ['edit', 'delete', 'move'].includes(event.kind) || previous) {
            const paths = changed.length ? changed : (event.locations ?? previous ?? []).map(loc => loc?.path ?? loc);
            edits.set(event.toolCallId, paths);
            if (event.status === 'completed') reportFiles(paths);
          }
        }
        if (event.sessionUpdate === 'agent_thought_chunk') {
          onHeartbeat?.({ kind: 'thought', at: Date.now() });
        }
        if (event.sessionUpdate === 'agent_message_chunk' && event.content?.type === 'text') {
          answer += event.content.text;
          onChunk(answer);
        }
        if (event.sessionUpdate === 'prompt_failed' || event.sessionUpdate === 'error') notice = event.message || event.code || 'Agent error';
      }
    };
    const disconnected = error => {
      onHeartbeat?.({ kind: 'disconnected', at: Date.now() });
      settled({ status: 'unknown', error: { message: error.message } });
    };
    this.rpc.on('notification', update);
    this.rpc.once('disconnected', disconnected);
    let graceTimer;
    try {
      if (this.codex) {
        const codexTotalBefore = this.lastCodexThreadTotal ? { ...this.lastCodexThreadTotal } : null;
        const codexCfg = this.permissionProfile?.codex;
        let result;
        if (prefs.review && typeof prefs.review === 'object') {
          result = await this.rpc.call('review/start', {
            threadId: native,
            target: prefs.review,
            delivery: 'inline',
          });
        } else {
          const inputBlocks = [];
          if (Array.isArray(prefs.skills) && prefs.skills.length) {
            const installed = await this.skills(this.cwd);
            const byName = new Map(installed.map(s => [s.name.toLowerCase(), s]));
            for (const rawSkill of prefs.skills) {
              const name = String(rawSkill || '').trim().replace(/^\$/, '');
              if (!name) continue;
              const match = byName.get(name.toLowerCase());
              if (match?.path) inputBlocks.push({ type: 'skill', name: match.name, path: match.path });
            }
          }
          inputBlocks.push({ type: 'text', text: prompt });
          for (const img of buildNativeImageInputs(prefs.attachments, 'codex')) {
            inputBlocks.push(img);
          }
          const startParams = {
            threadId: native,
            input: inputBlocks,
            model: prefs.model,
            effort: prefs.effort,
            ...(prefs.serviceTier ? { serviceTierForTurn: prefs.serviceTier } : {}),
          };
          if (prefs.turnOverride && codexCfg && !codexCfg.inherit) {
            if (codexCfg.approvalPolicy) startParams.approvalPolicy = codexCfg.approvalPolicy;
            if (codexCfg.sandboxPolicy) startParams.sandboxPolicy = codexCfg.sandboxPolicy;
            if (codexCfg.approvalsReviewer) startParams.approvalsReviewer = codexCfg.approvalsReviewer;
            if (codexCfg.collaborationMode) {
              startParams.collaborationMode = {
                mode: codexCfg.collaborationMode,
                settings: {
                  model: prefs.model || this.codexDefaults?.model || '',
                  reasoning_effort: prefs.effort || this.codexDefaults?.reasoningEffort || null,
                  developer_instructions: null,
                },
              };
            }
          }
          result = await this.rpc.call('turn/start', startParams);
        }
        this.turn = approval.turn = result.turn?.id ?? result.turnId ?? approval.turn;
        turn = await Promise.race([completion, new Promise(resolve => {
          onTurnTimeout = () => resolve(undefined);
          armTurnTimer(600000);
        })]);
        onTurnTimeout = undefined;
        clearTimeout(turnTimer);
        if (!turn) {
          approval.controller.abort();
          const grace = new Promise(resolve => { graceTimer = setTimeout(resolve, 5000); });
          await Promise.race([Promise.all([this.cancel(native, 5000), completion]), grace]).catch(() => {});
          return { answer, status: 'unknown', error: 'Codex turn timed out' };
        }
        let deltaUsage;
        if (this.lastCodexThreadTotal) {
          const after = this.lastCodexThreadTotal;
          const b = codexTotalBefore || { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 };
          const dInput = Math.max(0, after.inputTokens - b.inputTokens);
          const dCached = Math.max(0, after.cachedInputTokens - b.cachedInputTokens);
          const dOutput = Math.max(0, after.outputTokens - b.outputTokens);
          const dTotal = Math.max(0, after.totalTokens - b.totalTokens);
          if (dTotal > 0 || dInput > 0 || dOutput > 0) {
            deltaUsage = {
              inputTokens: dInput,
              cachedReadTokens: dCached,
              outputTokens: dOutput,
              totalTokens: dTotal,
              source: 'codex_thread_delta',
              accuracy: 'real',
            };
          }
        }
        const messages = [...codexMessages.values()].filter(entry => entry.text.trim());
        const final = messages.findLast(entry => entry.phase === 'final_answer') ??
          (turn.status === 'completed' ? messages.findLast(entry => !entry.phase) : null);
        return { answer: final?.text ?? (turn.status === 'completed' ? '' : answer),
          executionOutput: answer, nativeTurnId: turn.id ?? approval.turn,
          rolloutPath: this.codexDefaults?.thread?.path,
          status: { completed: 'completed', interrupted: 'cancelled', unknown: 'unknown' }[turn.status] || 'failed',
          ...(deltaUsage ? { usage: deltaUsage } : {}),
          error: codexLockError(turn.error?.message)?.message ?? turn.error?.message };
      }
      const relay = this.spec.id === 'agy' ? { native, queued: [] } : null;
      if (relay) this.#activePrompt = relay;
      const acpPromptBlocks = [{ type: 'text', text: prompt }];
      if (this.capabilities?.promptCapabilities?.image && prefs.attachments?.length) {
        for (const img of buildNativeImageInputs(prefs.attachments, 'acp')) {
          acpPromptBlocks.push(img);
        }
      }
      const rpcSafetyTimeoutMs = Math.max(promptIdleMs + 30000, maxTurnMs + 30000);
      let activeCall = this.rpc.call('session/prompt', { sessionId: native, prompt: acpPromptBlocks }, rpcSafetyTimeoutMs);
      let result;
      const timeoutSignal = new Promise(resolve => {
        onTurnTimeout = () => resolve(undefined);
        armTurnTimer(promptIdleMs);
      });
      try {
        while (activeCall) {
          const raceOutcome = await Promise.race([
            activeCall.then(value => ({ kind: 'settled', value })),
            timeoutSignal.then(() => ({ kind: 'timeout' })),
          ]);
          if (raceOutcome.kind === 'timeout') {
            onTurnTimeout = undefined;
            clearTimeout(turnTimer);
            approval.controller.abort();
            const timedOutAt = Date.now();
            const elapsedMs = Math.max(0, timedOutAt - startedAt);
            const idleMs = Math.max(0, timedOutAt - lastActivityAt);
            const reason = timedOutAt >= maxTurnDeadline ? 'max_turn_timeout' : 'idle_timeout';
            let cancelRequested = false;
            let settledAfterCancel = false;
            const cancelGraceMs = Math.min(5000, Math.max(50, Number(prefs.cancelGraceMs) || 5000));
            try {
              cancelRequested = true;
              const grace = new Promise(resolve => { graceTimer = setTimeout(() => resolve(false), cancelGraceMs); });
              const settledClean = activeCall.then(() => true, () => false);
              void this.cancel(native, cancelGraceMs).catch(() => {});
              settledAfterCancel = Boolean(await Promise.race([settledClean, grace]));
            } catch {
              cancelRequested = false;
            }
            if (!settledAfterCancel) {
              void activeCall.catch(() => {});
              void this.rpc.close();
            }
            const pendingTools = [...activeTools.values()];
            const timeoutDiagnostics = {
              reason,
              agent: this.spec.id,
              native_session_id: native,
              elapsed_ms: elapsedMs,
              idle_ms: idleMs,
              last_event_kind: lastEventKind,
              last_tool: lastToolSummary,
              pending_tools: pendingTools,
              tool_calls_observed: toolCallCount,
              changed_files_count: edits.size,
              has_partial_answer: Boolean(answer),
              cancel_requested: cancelRequested,
              settled_after_cancel: settledAfterCancel,
              session_resumable: true,
              retry_safe: false,
              recovery_action: 'inspect_session_and_workspace_before_resume',
            };
            const summaryParts = [
              `${reason === 'max_turn_timeout' ? '达到单轮上限' : '无活动静默'} ${Math.round(idleMs / 1000)}s / 总耗时 ${Math.round(elapsedMs / 1000)}s`,
              ...(lastToolSummary ? [`最后活动：${lastToolSummary}`] : []),
              ...(pendingTools.length ? [`挂起工具：${pendingTools.join(', ')}`] : []),
            ];
            return {
              answer,
              status: 'unknown',
              errorCode: 'ACP_PROMPT_TIMEOUT',
              error: `ACP ${this.spec.id} 会话响应超时（${summaryParts.join('；')}）。已请求 session/cancel，请先核查会话与工作区状态后再决定是否续接，切勿盲目重跑。`,
              timeoutDiagnostics,
            };
          }
          result = raceOutcome.value;
          activeCall = relay?.queued.shift() ?? null;
          if (activeCall) {
            lastActivityAt = Date.now();
            armTurnTimer(Math.max(50, Math.min(promptIdleMs, maxTurnDeadline - Date.now())));
          }
        }
      } finally {
        onTurnTimeout = undefined;
        clearTimeout(turnTimer);
        if (relay) {
          for (const pending of relay.queued) void pending.catch(() => {});
          relay.queued.length = 0;
          if (this.#activePrompt === relay) this.#activePrompt = undefined;
        }
      }
      return { answer, status: result.stopReason === 'cancelled' ? 'cancelled' :
        result.stopReason === 'end_turn' && answer && !notice ? 'completed' : 'failed',
        reconciled: result._meta?.workbenchReconciled === true,
        ...(result.usage ? { usage: result.usage } : {}),
        error: notice || (!answer && result.stopReason !== 'cancelled' ? 'Agent 未返回可用文本（' + result.stopReason + '）' : undefined) };
    } finally {
      onTurnTimeout = undefined;
      approval.controller.abort();
      this.#approvalContext = undefined;
      this.#activePrompt = undefined;
      clearTimeout(turnTimer);
      clearTimeout(graceTimer);
      this.turn = undefined;
      this.rpc.off('notification', update);
      this.rpc.off('disconnected', disconnected);
    }
  }

  async steer(native, text) {
    if (this.codex) {
      if (!this.turn) throw new Error('当前回合还不能追加指令');
      const turn = this.turn;
      await this.rpc.call('turn/steer', { threadId: native, expectedTurnId: turn, input: [{ type: 'text', text }] });
      return;
    }
    if (this.spec.id === 'agy' && this.#activePrompt?.native === native && !this.rpc.closed) {
      const nextCall = this.rpc.call('session/prompt', {
        sessionId: native,
        prompt: [{ type: 'text', text }],
      }, 600000);
      this.#activePrompt.queued.push(nextCall);
      return;
    }
    throw new Error('当前回合还不能追加指令');
  }

  async #waitForCommands(native) {
    if (!this.#metadata.get(native)?.commands && !this.rpc.closed) {
      await new Promise(resolve => {
        const finish = () => {
          clearTimeout(timer);
          this.rpc.off('notification', observe);
          this.rpc.off('disconnected', finish);
          resolve();
        };
        const observe = (method, params) => {
          if (method === 'session/update' && params.sessionId === native && this.#metadata.get(native)?.commands) finish();
        };
        const timer = setTimeout(finish, 1500);
        this.rpc.on('notification', observe);
        this.rpc.once('disconnected', finish);
      });
    }
    return this.#metadata.get(native)?.commands;
  }

  async compact(native) {
    const unsupported = { supported: false, status: 'unsupported', message: 'Agent 未声明可用的压缩命令，可通过交接开启新会话。' };
    if (!this.codex) {
      const commands = await this.#waitForCommands(native);
      if (this.rpc.closed) return { supported: true, status: 'failed', message: 'Agent 连接已断开。' };
      if (!commands?.has('compact') && !commands?.has('/compact')) return unsupported;
    }

    let turnId;
    let compactionId;
    let progress = false;
    let finish;
    let timer;
    const completed = new Promise(resolve => { finish = resolve; });
    const disconnected = () => finish('failed');
    const observe = (method, params) => {
      if (this.codex && params.threadId === native) {
        if (method === 'turn/started') turnId ??= params.turn?.id;
        if (params.item?.type === 'contextCompaction') turnId ??= params.turnId;
        if (method === 'turn/completed' && turnId && params.turn?.id === turnId) {
          finish({ completed: 'completed', interrupted: 'cancelled' }[params.turn.status] ?? 'failed');
        }
      } else if (!this.codex && method === 'session/update' && params.sessionId === native) {
        const update = params.update;
        if (update?.sessionUpdate !== 'compaction_update') return;
        compactionId ??= update.compactionId;
        if (compactionId !== update.compactionId) return;
        if (update.status === 'in_progress') progress = true;
        if (['completed', 'failed', 'cancelled'].includes(update.status)) finish(update.status);
      }
    };
    this.rpc.on('notification', observe);
    this.rpc.once('disconnected', disconnected);
    this.#manualCompacting = true;
    const deadline = Date.now() + 120000;
    let status;
    try {
      if (this.codex) await this.rpc.call('thread/compact/start', { threadId: native }, 15000);
      else {
        const ack = await this.rpc.call('session/prompt', { sessionId: native,
          prompt: [{ type: 'text', text: '/compact' }] }, 120000);
        if (ack.stopReason !== 'end_turn') finish(ack.stopReason === 'cancelled' ? 'cancelled' : 'failed');
      }
      const remaining = Math.max(0, deadline - Date.now());
      status = await Promise.race([completed, new Promise(resolve => {
        timer = setTimeout(() => resolve(this.codex || progress ? 'timeout' : 'unconfirmed'),
          this.codex || progress ? remaining : Math.min(remaining, 1500));
      })]);
      if (status === 'timeout' && this.codex && turnId && !this.rpc.closed) {
        await this.rpc.call('turn/interrupt', { threadId: native, turnId }, 5000).catch(() => {});
      }
    } catch (error) {
      if (error instanceof CodexRuntimeError) throw error;
      if (error.rpcCode === -32601) return unsupported;
      status = /response timeout$/.test(error.message) ? 'timeout' : 'failed';
    } finally {
      this.#manualCompacting = false;
      clearTimeout(timer);
      this.rpc.off('notification', observe);
      this.rpc.off('disconnected', disconnected);
    }
    const messages = { completed: '上下文压缩完成。', cancelled: '上下文压缩已取消。', failed: 'Agent 未能完成上下文压缩。',
      timeout: '等待 Agent 压缩结果超时。', unconfirmed: 'Agent 已结束压缩请求，但未报告压缩结果。' };
    return { supported: true, status, message: messages[status] };
  }

  async cancel(native, timeout) {
    if (!this.codex) this.rpc.send({ method: 'session/cancel', params: { sessionId: native } });
    else if (this.turn) await this.rpc.call('turn/interrupt', { threadId: native, turnId: this.turn }, timeout);
    else throw new Error('Codex 回合尚未返回 ID，请稍后再试');
  }

  async close() {
    if (!this.codex && this.#native && this.capabilities?.sessionCapabilities?.close && !this.rpc.closed) {
      await this.rpc.call('session/close', { sessionId: this.#native }, 1500).catch(() => {});
    }
    return this.rpc.close();
  }
}

export function normalizePath(p) {
  if (typeof p !== 'string') return '';
  let s = p.replaceAll('\\', '/');
  if (isWindows) {
    if (s.includes('%')) {
      try { s = decodeURIComponent(s); } catch {}
    }
    s = s.replace(/^\/([a-z]:\/)/i, '$1').toLowerCase();
  }
  return s.length > 1 && !/^[a-z]:\/$/i.test(s) ? s.replace(/\/+$/, '') : s;
}

export function samePath(a, b) {
  return normalizePath(a) === normalizePath(b);
}
