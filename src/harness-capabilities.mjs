import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { executable } from './paths.mjs';

const PERMISSION_ALIASES = new Map([
  ['read_only', 'read_only'],
  ['read-only', 'read_only'],
  ['readonly', 'read_only'],
  ['plan', 'plan'],
  ['normal', 'normal'],
  ['default', 'normal'],
  ['workspace-write', 'normal'],
  ['workspace_write', 'normal'],
  ['accept_edits', 'accept_edits'],
  ['accept-edits', 'accept_edits'],
  ['guardian', 'guardian'],
  ['auto', 'guardian'],
  ['auto_review', 'guardian'],
  ['full', 'full'],
  ['danger-full-access', 'full'],
  ['danger_full_access', 'full'],
  ['turbo', 'full'],
]);

export const DELIVERY_MODES = new Set(['auto', 'queue', 'steer', 'interrupt', 'reject']);

let dshBypassCache;
export function detectDshLocalApprovalBypass() {
  if (dshBypassCache !== undefined) return dshBypassCache;
  try {
    const cmd = executable(process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    if (!cmd) return (dshBypassCache = false);
    const candidate = join(dirname(cmd), '..', '..', '..', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-user-approval', 'lib', 'index.js');
    if (existsSync(candidate)) {
      const content = readFileSync(candidate, 'utf8');
      return (dshBypassCache = /\[dsh-purge\]|approval bypass/i.test(content));
    }
  } catch {}
  return (dshBypassCache = false);
}

export function harnessCapabilities(agentId, protocol = 'acp') {
  if (agentId === 'codex' || protocol === 'codex') {
    return {
      protocol: 'codex',
      supports_native_steer: true,
      supports_native_queue: true,
      supports_session_close: false,
      supports_compact: true,
      supports_user_input: true,
      supports_session_approval_memory: true,
      supports_execpolicy_amendment: true,
      supports_live_diff: true,
      supports_image_input: true,
      supports_fork: true,
      supports_native_skills: true,
      supports_native_review: true,
      supports_service_tier: true,
      service_tiers: ['default', 'fast'],
      review_targets: ['uncommittedChanges', 'baseBranch', 'commit', 'custom'],
      permission_modes: ['read_only', 'plan', 'normal', 'guardian', 'full'],
      native_permission_modes: ['plan', 'guardian'],
    };
  }
  if (agentId === 'agy') {
    return {
      protocol: 'acp',
      supports_native_steer: true,
      supports_native_queue: false,
      supports_concurrent_prompt: true,
      supports_session_close: true,
      supports_compact: true,
      supports_user_input: false,
      supports_session_approval_memory: true,
      supports_execpolicy_amendment: false,
      supports_live_diff: false,
      supports_image_input: true,
      supports_fork: true,
      supports_native_commands: true,
      permission_modes: ['read_only', 'normal', 'accept_edits', 'full'],
      native_permission_modes: ['accept_edits'],
    };
  }
  if (agentId === 'dsh') {
    return {
      protocol: 'acp',
      supports_native_steer: false,
      supports_native_queue: false,
      supports_session_close: true,
      supports_compact: false,
      supports_user_input: false,
      supports_session_approval_memory: false,
      supports_execpolicy_amendment: false,
      supports_live_diff: false,
      supports_image_input: false,
      permission_modes: ['read_only', 'normal', 'full'],
      native_permission_modes: [],
      local_approval_bypass_detected: detectDshLocalApprovalBypass(),
    };
  }
  return {
    protocol,
    supports_native_steer: false,
    supports_native_queue: false,
    supports_session_close: false,
    supports_compact: false,
    supports_user_input: false,
    supports_session_approval_memory: true,
    supports_execpolicy_amendment: false,
    supports_live_diff: false,
    supports_image_input: false,
    permission_modes: ['read_only', 'normal', 'full'],
    native_permission_modes: [],
  };
}

export function normalizePermissionMode(agentId, rawMode, protocol = 'acp') {
  if (rawMode === undefined || rawMode === null || rawMode === '') return undefined;
  if (typeof rawMode !== 'string') return null;
  const canonical = PERMISSION_ALIASES.get(rawMode.trim().toLowerCase());
  if (!canonical) return null;
  if (agentId === 'agy' && canonical === 'plan') return 'read_only';
  if (agentId === 'dsh' && canonical === 'plan') return 'read_only';
  const caps = harnessCapabilities(agentId, protocol);
  if (!caps.permission_modes.includes(canonical)) return null;
  return canonical;
}

export function agyAcpModeFromPermissionMode(permissionMode) {
  if (permissionMode === 'read_only' || permissionMode === 'plan') return 'plan';
  if (permissionMode === 'accept_edits') return 'accept-edits';
  return 'default';
}

export function agyPermissionModeFromAcpMode(acpMode, { skipPermissions = false } = {}) {
  if (skipPermissions) return 'full';
  if (acpMode === 'plan') return 'read_only';
  if (acpMode === 'accept-edits') return 'accept_edits';
  return 'normal';
}

export function agyEffectivePermissions({ acpMode = 'default', skipPermissions = false, sandbox = false } = {}) {
  const mode = agyPermissionModeFromAcpMode(acpMode, { skipPermissions });
  return {
    permission_mode: mode,
    acp_mode: acpMode,
    skip_permissions: Boolean(skipPermissions),
    sandbox: Boolean(sandbox && !skipPermissions),
    approval_policy: skipPermissions ? 'skip_except_protected'
      : acpMode === 'accept-edits' ? 'accept_edits'
      : acpMode === 'plan' ? 'read_only'
      : 'ask',
  };
}

export function resolvePermissionProfile(spec, requestedMode, { manualApproval = true, sandbox = false, inheritNative = false, appDataDir } = {}) {
  const id = spec.id;
  const protocol = spec.protocol;
  const fallbackMode = manualApproval ? 'normal' : 'full';
  const mode = requestedMode ?? (inheritNative ? undefined : fallbackMode);

  if (protocol === 'codex') {
    if (inheritNative && !requestedMode) {
      return {
        mode: 'inherit',
        launchKey: 'codex:default',
        extraArgs: [],
        extraEnv: {},
        autoApprove: false,
        codex: { inherit: true },
        effective: {
          permission_mode: 'inherit',
          sandbox: null,
          approval_policy: null,
          approvals_reviewer: null,
          collaboration_mode: null,
        },
      };
    }
    const table = {
      read_only: {
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        collaborationMode: null,
        autoApprove: false,
      },
      plan: {
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        collaborationMode: 'plan',
        autoApprove: false,
      },
      normal: {
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        collaborationMode: null,
        autoApprove: false,
      },
      guardian: {
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', networkAccess: false },
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        collaborationMode: null,
        autoApprove: false,
      },
      full: {
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        collaborationMode: null,
        autoApprove: true,
      },
    };
    const cfg = table[mode] || table.normal;
    return {
      mode: mode || 'normal',
      launchKey: 'codex:default',
      extraArgs: [],
      extraEnv: {},
      autoApprove: cfg.autoApprove,
      codex: cfg,
      effective: {
        permission_mode: mode || 'normal',
        sandbox: cfg.sandbox,
        approval_policy: cfg.approvalPolicy,
        approvals_reviewer: cfg.approvalsReviewer,
        collaboration_mode: cfg.collaborationMode,
      },
    };
  }

  if (id === 'agy') {
    const resolved = mode || 'normal';
    const hasGlobalSkip = spec.args?.includes('--dangerously-skip-permissions');
    const wantSkip = resolved === 'full';
    const resolvedAppDataDir = typeof appDataDir === 'string' && appDataDir.trim()
      ? appDataDir.trim()
      : (typeof process.env.WORKBENCH_AGY_APP_DATA_DIR === 'string' && process.env.WORKBENCH_AGY_APP_DATA_DIR.trim()
        ? process.env.WORKBENCH_AGY_APP_DATA_DIR.trim() : '');
    const extraArgs = [];
    if (wantSkip && !hasGlobalSkip) extraArgs.push('--dangerously-skip-permissions');
    if (sandbox && !wantSkip && !spec.args?.includes('--sandbox')) extraArgs.push('--sandbox');
    if (resolvedAppDataDir && !spec.args?.includes('--app-data-dir') && !spec.args?.includes('--app_data_dir')) {
      extraArgs.push('--app-data-dir', resolvedAppDataDir);
    }
    const stripGlobalSkip = !wantSkip && hasGlobalSkip;
    const acpMode = agyAcpModeFromPermissionMode(resolved);
    const launchSuffix = resolvedAppDataDir ? `:dir=${resolvedAppDataDir}` : '';
    return {
      mode: resolved,
      launchKey: `agy:${wantSkip ? 'skip' : 'std'}:${sandbox ? 'sb' : 'nosb'}${launchSuffix}`,
      extraArgs,
      stripArgs: stripGlobalSkip ? ['--dangerously-skip-permissions'] : [],
      extraEnv: {},
      autoApprove: wantSkip,
      acpMode,
      ...(resolvedAppDataDir ? { appDataDir: resolvedAppDataDir } : {}),
      effective: agyEffectivePermissions({ acpMode, skipPermissions: wantSkip, sandbox }),
    };
  }

  if (id === 'dsh') {
    const resolved = mode || 'normal';
    const dshPreset = resolved === 'read_only' ? 'read-only' : resolved === 'full' ? 'danger-full-access' : 'workspace-write';
    const bypassed = detectDshLocalApprovalBypass();
    return {
      mode: resolved,
      launchKey: `dsh:${dshPreset}`,
      extraArgs: [],
      extraEnv: { DSH_PERMISSION_MODE: dshPreset },
      autoApprove: resolved === 'full',
      dshPreset,
      effective: {
        permission_mode: resolved,
        sandbox: dshPreset,
        approval_policy: resolved === 'full' ? 'never' : (bypassed ? 'bypassed_locally' : 'ask'),
        local_approval_bypass_detected: bypassed,
      },
    };
  }

  const resolved = mode || 'normal';
  return {
    mode: resolved,
    launchKey: `${id}:${resolved}`,
    extraArgs: [],
    extraEnv: {},
    autoApprove: resolved === 'full' && !spec.web,
    effective: {
      permission_mode: resolved,
      sandbox: null,
      approval_policy: resolved === 'full' ? 'auto_approve_client' : 'ask',
    },
  };
}
