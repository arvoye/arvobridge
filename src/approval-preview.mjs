import { isAbsolute } from 'node:path';
import { normalizeReportedPath } from './paths.mjs';

export function approvalText(value, limit = 16000) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.slice(0, limit).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,
    char => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')) + (value.length > limit ? '…' : '');
}

function files(changes, describe) {
  const entries = Array.isArray(changes) ? changes : [];
  return {
    files: entries.slice(0, 50).map(change => ({
      path: approvalText(normalizeReportedPath(change?.path), 4096),
      ...describe(change),
    })),
    complete: entries.length > 0 && entries.length <= 50 && entries.every(change => {
      const norm = normalizeReportedPath(change?.path);
      return typeof norm === 'string' && norm.length > 0 && norm.length <= 4096 && isAbsolute(norm);
    }),
  };
}

function normalizeCodexDecisions(raw = ['accept', 'decline'], { allowSession = false, allowRule = false } = {}) {
  const out = [];
  for (const item of raw) {
    if (item === 'accept' && !out.includes('approve')) out.push('approve');
    if (item === 'acceptForSession' && allowSession && !out.includes('approve_session')) out.push('approve_session');
    if (item && typeof item === 'object' && ('acceptWithExecpolicyAmendment' in item || 'applyNetworkPolicyAmendment' in item) && allowRule && !out.includes('approve_rule')) {
      out.push('approve_rule');
    }
    if ((item === 'decline' || item === 'cancel') && !out.includes('deny')) out.push('deny');
  }
  if (!out.includes('deny')) out.push('deny');
  return out;
}

export function codexApprovalPreview(method, params, cwd, item, { allowExpanded = false } = {}) {
  const preview = { cwd: approvalText(params.cwd ?? item?.cwd ?? cwd, 4096), reason: approvalText(params.reason, 4000) };
  if (method === 'item/permissions/requestApproval') {
    return {
      ...preview,
      category: 'permissions',
      can_approve: allowExpanded,
      available_decisions: allowExpanded ? ['approve', 'approve_session', 'deny'] : ['deny'],
      impact: allowExpanded ? '允许扩展本回合或本会话的沙箱/网络权限。' : '请求扩展本回合的执行权限。此页面支持单次操作审批。',
      permissions: approvalText(JSON.stringify(params.permissions ?? {})),
    };
  }
  if (method === 'item/fileChange/requestApproval') {
    const affected = files(item?.changes, change => ({
      action: approvalText(change?.kind?.type, 100),
      destination: approvalText(change?.kind?.move_path, 4096),
    }));
    const complete = affected.complete && item.changes.every(({ kind }) => ['add', 'delete', 'update'].includes(kind?.type) &&
      (kind.move_path == null || (typeof kind.move_path === 'string' && kind.move_path.length <= 4096 && isAbsolute(kind.move_path))));
    const decisions = normalizeCodexDecisions(params.availableDecisions ?? ['accept', 'decline'], { allowSession: allowExpanded });
    return {
      ...preview,
      category: 'file_change',
      files: affected.files,
      grant_root: approvalText(params.grantRoot, 4096),
      can_approve: complete && (allowExpanded || params.grantRoot == null),
      available_decisions: decisions,
      impact: complete ? '应用所列文件变更。' : '运行时提供的文件影响范围不完整。',
    };
  }
  if (params.networkApprovalContext != null) {
    const { host, protocol } = params.networkApprovalContext;
    const decisions = normalizeCodexDecisions(params.availableDecisions ?? ['accept', 'decline'], { allowSession: allowExpanded, allowRule: allowExpanded });
    return {
      ...preview,
      category: 'network',
      target: [approvalText(protocol, 100), approvalText(host, 1024)].filter(Boolean).join(' '),
      can_approve: typeof host === 'string' && host.length <= 1024 && !!host.trim() && typeof protocol === 'string' &&
        protocol.length <= 100 && !!protocol.trim() && (allowExpanded || params.additionalPermissions == null),
      available_decisions: decisions,
      proposed_network_amendments: params.proposedNetworkPolicyAmendments ?? null,
      impact: '允许访问所示目标。运行时可能同时放行同一目标的排队请求。',
    };
  }
  const command = params.command ?? item?.command;
  const commandCwd = params.cwd ?? item?.cwd;
  const decisions = normalizeCodexDecisions(params.availableDecisions ?? ['accept', 'decline'], { allowSession: allowExpanded, allowRule: allowExpanded });
  return {
    ...preview,
    category: 'command',
    command: approvalText(command),
    can_approve: typeof command === 'string' && command.length <= 16000 && !!command.trim() &&
      typeof commandCwd === 'string' && commandCwd.length <= 4096 && isAbsolute(commandCwd) && (allowExpanded || params.additionalPermissions == null),
    available_decisions: decisions,
    proposed_execpolicy_amendment: params.proposedExecpolicyAmendment ?? null,
    permissions: params.additionalPermissions == null ? null : approvalText(JSON.stringify(params.additionalPermissions)),
    impact: '运行所示命令。以显示的命令和工作目录判断操作影响。',
  };
}

export function acpApprovalPreview(params, cwd, priorToolCall = null, { allowExpanded = false } = {}) {
  const incoming = params?.toolCall ?? {};
  const merged = {
    ...(priorToolCall ?? {}),
    ...incoming,
    rawInput: incoming.rawInput ?? priorToolCall?.rawInput,
    locations: incoming.locations?.length ? incoming.locations : priorToolCall?.locations,
    title: incoming.title ?? priorToolCall?.title,
    kind: incoming.kind && incoming.kind !== 'other' ? incoming.kind : (priorToolCall?.kind ?? incoming.kind),
  };
  const { kind, rawInput, title, locations } = merged;
  const command = typeof rawInput === 'object' && rawInput !== null
    ? (rawInput.command ?? rawInput.CommandLine ?? rawInput.cmd ?? rawInput.script)
    : undefined;
  const toolCwd = (typeof rawInput === 'object' && rawInput !== null ? (rawInput.cwd ?? rawInput.Cwd) : undefined) ?? cwd;
  const rawPaths = [];
  if (Array.isArray(locations)) rawPaths.push(...locations);
  if (typeof rawInput === 'object' && rawInput !== null) {
    for (const key of ['path', 'file_path', 'Path', 'TargetFile', 'filePath', 'destination']) {
      if (typeof rawInput[key] === 'string') rawPaths.push({ path: rawInput[key] });
    }
  }
  const options = Array.isArray(params?.options) ? params.options : [];
  const available_decisions = [];
  if (options.some(o => o.kind === 'allow_once')) available_decisions.push('approve');
  if (allowExpanded && options.some(o => o.kind === 'allow_always')) available_decisions.push('approve_session');
  available_decisions.push('deny');
  return {
    category: command ? 'command' : 'tool',
    tool: approvalText(kind && kind !== 'other' ? kind : title, 100),
    cwd: approvalText(toolCwd, 4096),
    reason: approvalText(title, 4000),
    command: approvalText(command),
    files: files(rawPaths, () => ({})).files,
    can_approve: typeof toolCwd === 'string' && toolCwd.length <= 4096 && isAbsolute(toolCwd) &&
      (kind !== 'execute' || (typeof command === 'string' && command.length <= 16000 && !!command.trim())),
    available_decisions,
    impact: '允许 Agent 执行所示工具一次。',
  };
}

export function codexQuestionPreview(method, params, cwd) {
  if (method === 'mcpServer/elicitation/request') {
    // Only an explicit, fieldless form can be represented by a binary mobile decision.
    const schema = params.requestedSchema;
    const emptyMap = value => value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length;
    const confirmation = params.mode === 'form' && !params.url && approvalText(params.serverName, 200)
      && approvalText(params.message, 2000) && params.message.length <= 2000 && params.serverName.length <= 200
      && schema?.type === 'object' && emptyMap(schema.properties)
      && (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length))
      && (schema.additionalProperties === undefined || schema.additionalProperties === false)
      && Object.keys(schema).every(key => ['type', 'properties', 'required', 'additionalProperties', '$schema'].includes(key));
    return {
      type: 'question',
      category: 'elicitation',
      mobileConfirmation: Boolean(confirmation),
      cwd: approvalText(cwd, 4096),
      server_name: approvalText(params?.serverName, 200),
      mode: approvalText(params?.mode, 40) ?? 'form',
      message: approvalText(params?.message, 4000),
      url: approvalText(params?.url, 2048),
      requested_schema: params?.requestedSchema ?? null,
      questions: [{
        id: 'elicitation',
        header: approvalText(params?.serverName, 120) ?? 'MCP 输入请求',
        question: approvalText(params?.message, 2000) ?? 'MCP 工具需要你的确认或补充信息',
        is_other: !confirmation,
        is_secret: false,
        options: [
          { label: 'accept', description: '接受并提交' },
          { label: 'decline', description: '拒绝' },
        ],
      }],
    };
  }
  const questions = (Array.isArray(params?.questions) ? params.questions : []).slice(0, 10).map(q => ({
    id: approvalText(q?.id, 128) ?? 'q',
    header: approvalText(q?.header, 200),
    question: approvalText(q?.question, 2000),
    is_other: Boolean(q?.isOther),
    is_secret: Boolean(q?.isSecret),
    multi_select: q?.multiSelect === true || q?.multiple === true,
    options: Array.isArray(q?.options) ? q.options.slice(0, 20).map(opt => ({
      label: approvalText(opt?.label, 200),
      description: approvalText(opt?.description, 1000),
    })) : [],
  }));
  return {
    type: 'question',
    category: 'user_input',
    cwd: approvalText(cwd, 4096),
    is_blocking: params?.isBlocking !== false,
    questions,
  };
}
