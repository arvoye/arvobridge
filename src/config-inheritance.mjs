import { isAbsolute, resolve } from 'node:path';
import { normalizePermissionMode } from './harness-capabilities.mjs';
import { pathKey } from './paths.mjs';
import { DEFAULT_NOTIFICATION_CONFIG, normalizeNotificationConfig } from './progress-notifier.mjs';

export const AGY_APP_DATA_DIRS = new Set(['antigravity', 'antigravity-cli']);
const READ_LOCK_SCOPES = new Set(['read', 'none']);
const ISOLATED_LOCK_SCOPES = new Set(['session', 'isolated']);

/**
 * Normalize explicit resource_scope for workspace/session decoupling.
 * - undefined / 'workspace': canonical project.cwd lock (RW based on permission_mode)
 * - 'read' / 'none': shared reader lock on project.cwd even under normal/full permissions
 * - 'session' / 'isolated': lock scoped solely to sessionId (no cross-session workspace mutex)
 * - custom string / 'path:<relOrAbs>': explicit named or sub-path scope so disjoint writers run concurrently
 */
export function normalizeResourceScope(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  return trimmed;
}

export function resolveResourceLock({
  workspaceKey,
  projectCwd,
  sessionId,
  permissionMode,
  isWeb = false,
  resourceScope,
}) {
  const baseRead = Boolean(isWeb || permissionMode === 'read_only' || permissionMode === 'plan');
  const scope = normalizeResourceScope(resourceScope);
  if (!scope || scope === 'workspace') {
    return {
      lockKey: workspaceKey,
      lockMode: baseRead ? 'read' : 'write',
      lockScope: 'workspace',
    };
  }
  const lower = scope.toLowerCase();
  if (READ_LOCK_SCOPES.has(lower)) {
    return {
      lockKey: workspaceKey,
      lockMode: 'read',
      lockScope: lower,
    };
  }
  if (ISOLATED_LOCK_SCOPES.has(lower)) {
    return {
      lockKey: 'session:' + sessionId,
      lockMode: 'write',
      lockScope: lower,
    };
  }
  let normalizedKey;
  if (lower.startsWith('path:')) {
    const rawPath = scope.slice(5).trim();
    const abs = rawPath ? (isAbsolute(rawPath) ? resolve(rawPath) : resolve(projectCwd || '.', rawPath)) : projectCwd;
    normalizedKey = 'path:' + pathKey(abs || '');
  } else {
    normalizedKey = 'scope:' + lower.replace(/\\/g, '/').replace(/\/+/g, '/');
  }
  return {
    lockKey: normalizedKey,
    lockMode: baseRead ? 'read' : 'write',
    lockScope: scope,
  };
}

/**
 * Resolve 4-layer config inheritance:
 *   task > session > project.agents[agent] > project > defaults[agent] > defaults.global
 *
 * Project-level model / reasoning_effort only applies cross-agent when
 * projectDefaults.default_agent is unset or matches spec.id (prevents Codex model leaking into AGY).
 */
export function resolveTaskConfig({
  defaults = {},
  projectDefaults = {},
  session = null,
  parsedTarget = null,
  taskInput = {},
  spec,
  strictOperator = false,
  inheritNativePermission = false,
  fallbackDelivery = 'auto',
}) {
  const globalLayer = defaults.global ?? {};
  const agentLayer = defaults[spec.id] ?? {};
  const projectAgentLayer = projectDefaults.agents?.[spec.id] ?? {};
  const projectMatchesAgent = !projectDefaults.default_agent || projectDefaults.default_agent === spec.id;
  const isNewSession = !session && !parsedTarget;
  const sources = {};

  const pick = (key, layers) => {
    for (const [source, value] of layers) {
      if (value !== undefined && value !== null && value !== '') {
        sources[key] = source;
        return value;
      }
    }
    return undefined;
  };

  // model & reasoning_effort: for existing sessions, only override when explicitly passed on task
  const model = taskInput.model !== undefined
    ? (sources.model = 'task', taskInput.model)
    : (isNewSession
      ? pick('model', [
          ['project_agent', projectAgentLayer.model],
          ['project', projectMatchesAgent ? projectDefaults.model : undefined],
          ['agent_default', agentLayer.model],
        ])
      : undefined);

  const effort = taskInput.effort !== undefined
    ? (sources.reasoning_effort = 'task', taskInput.effort)
    : (isNewSession && taskInput.model === undefined
      ? pick('reasoning_effort', [
          ['project_agent', projectAgentLayer.reasoning_effort],
          ['project', projectMatchesAgent ? projectDefaults.reasoning_effort : undefined],
          ['agent_default', agentLayer.reasoning_effort],
        ])
      : undefined);

  // permission_mode: normalize per-agent at each layer so incompatible modes never break another agent
  const normPerm = raw => (raw ? normalizePermissionMode(spec.id, raw, spec.protocol) : undefined);
  let permissionMode;
  if (taskInput.explicitPermission) {
    permissionMode = taskInput.explicitPermission;
    sources.permission_mode = 'task';
  } else if (session?.permissionMode) {
    permissionMode = session.permissionMode;
    sources.permission_mode = 'session';
  } else if (!inheritNativePermission && !strictOperator) {
    permissionMode = pick('permission_mode', [
      ['project_agent', normPerm(projectAgentLayer.permission_mode)],
      ['project', normPerm(projectDefaults.permission_mode)],
      ['agent_default', normPerm(agentLayer.permission_mode)],
      ['global', normPerm(globalLayer.permission_mode)],
    ]);
  }

  // sandbox (boolean)
  let sandbox;
  const sandboxLayers = [
    ['task', taskInput.sandbox],
    ['session', session?.sandbox],
    ['project_agent', projectAgentLayer.sandbox],
    ['project', projectDefaults.sandbox],
    ['agent_default', agentLayer.sandbox],
    ['global', globalLayer.sandbox],
  ];
  for (const [source, val] of sandboxLayers) {
    if (typeof val === 'boolean') {
      sandbox = val;
      sources.sandbox = source;
      break;
    }
  }

  // delivery
  const delivery = pick('delivery', [
    ['task', taskInput.delivery],
    ['session', session?.delivery],
    ['project_agent', projectAgentLayer.delivery],
    ['project', projectDefaults.delivery],
    ['agent_default', agentLayer.delivery],
    ['global', globalLayer.delivery],
  ]) ?? fallbackDelivery;

  // resource_scope
  const resourceScope = pick('resource_scope', [
    ['task', taskInput.resourceScope],
    ['session', session?.resourceScope],
    ['project_agent', projectAgentLayer.resource_scope],
    ['project', projectDefaults.resource_scope],
    ['agent_default', agentLayer.resource_scope],
    ['global', globalLayer.resource_scope],
  ]);

  // agy_app_data_dir (for new AGY sessions)
  const agyAppDataDir = spec.id === 'agy'
    ? pick('agy_app_data_dir', [
        ['task', taskInput.appDataDir],
        ['session', session?.appDataDir],
        ['project_agent', projectAgentLayer.agy_app_data_dir],
        ['project', projectDefaults.agy_app_data_dir],
        ['agent_default', agentLayer.agy_app_data_dir],
        ['global', globalLayer.agy_app_data_dir],
      ])
    : undefined;

  return {
    model,
    effort,
    permissionMode,
    sandbox,
    delivery,
    resourceScope,
    agyAppDataDir,
    sources,
  };
}

export function resolveNotificationLayer({ defaults = {}, projectDefaults = {}, agentId = null, session = null, taskNotify } = {}) {
  let cfg = normalizeNotificationConfig(defaults.notifications ?? defaults.global?.notifications, DEFAULT_NOTIFICATION_CONFIG);
  const resolvedAgent = agentId || session?.agentId || null;
  if (resolvedAgent && defaults?.[resolvedAgent]?.notifications !== undefined) {
    cfg = normalizeNotificationConfig(defaults[resolvedAgent].notifications, cfg);
  }
  if (projectDefaults?.notifications !== undefined) {
    cfg = normalizeNotificationConfig(projectDefaults.notifications, cfg);
  }
  if (resolvedAgent && projectDefaults?.agents?.[resolvedAgent]?.notifications !== undefined) {
    cfg = normalizeNotificationConfig(projectDefaults.agents[resolvedAgent].notifications, cfg);
  }
  if (session?.notify !== undefined) {
    cfg = normalizeNotificationConfig(session.notify, cfg);
  }
  if (taskNotify !== undefined) {
    cfg = normalizeNotificationConfig(taskNotify, cfg);
  }
  return cfg;
}
