
import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { arch, platform, release, uptime } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { z } from 'zod';

const exec = promisify(execFile);
const serverName = 'workbench-maintenance';
const commands = {
  processes: ['tasklist.exe', '/FO CSV /NH'],
  ports: ['netstat.exe', '-ano -p tcp'],
};

function within(root, target) {
  const path = relative(root, target);
  return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
}

function readLocalConfig(controller) {
  if (!controller) return {};
  try { return parseEnv(readFileSync(resolve(dirname(controller), '../.env.local'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

const strict = env => Boolean(env.WORKBENCH_APPROVAL_KEY_SHA256 || env.WORKBENCH_NEW_PROJECT_ROOTS ||
  /^(1|true|yes|on)$/i.test(env.WORKBENCH_STRICT_OPERATOR ?? ''));

async function hubCommand(port, token, command) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp/' + serverName), {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(12000) },
  });
  const client = new Client({ name: 'arvobridge-maintenance', version: '0.5.1' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const tool = tools.find(entry => /(^|[-_])exec_command$/.test(entry.name));
    if (!tool) throw new Error('Diagnostic command unavailable');
    const result = await client.callTool({
      name: tool.name, arguments: { cmd: command, workdir: '.', yield_time_ms: 4000 },
    });
    const data = result.structuredContent;
    return {
      status: !result.isError && data?.exit_code === 0 ? 'ok' : data?.status === 'running' ? 'incomplete' : 'failed',
      exit_code: data?.exit_code ?? null,
      output: (data?.stdout ?? '').slice(0, 6000),
    };
  } finally {
    if (transport.sessionId) await transport.terminateSession().catch(() => {});
    await client.close();
  }
}

export function maintenanceTools(env, { hubToken, controller, strictOperator = false, settingsFile } = {}) {
  if (process.platform !== 'win32' || strictOperator || strict(env)) return {};
  try {
    if (settingsFile && env.WORKBENCH_MAINTENANCE === undefined) {
      const settings = JSON.parse(readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''));
      env = { ...env, WORKBENCH_MAINTENANCE: settings.enabled === true ? '1' : '0',
        WORKBENCH_MAINTENANCE_ROOT: settings.workspace,
        WORKBENCH_MAINTENANCE_CONTROLLER: settings.controller,
        WORKBENCH_MAINTENANCE_ALLOW_START: settings.allowStart === true ? '1' : '0' };
    }
    return env.WORKBENCH_MAINTENANCE === '1' ? configuredTools(env, hubToken, controller) : {};
  } catch (error) {
    if (!(error.code === 'ENOENT' && env.WORKBENCH_MAINTENANCE === undefined)) {
      console.warn('Workbench maintenance disabled: invalid or inaccessible local configuration', error.code ?? '');
    }
    return {};
  }
}

function configuredTools(env, hubToken, controller) {
  controller = env.WORKBENCH_MAINTENANCE_CONTROLLER || controller;
  if (!isAbsolute(env.WORKBENCH_MAINTENANCE_ROOT ?? '') || (controller && !isAbsolute(controller))) {
    throw new Error('Maintenance requires an absolute workspace and, if configured, controller path');
  }
  const root = realpathSync(env.WORKBENCH_MAINTENANCE_ROOT);
  if (!statSync(root).isDirectory()) throw new Error('Maintenance workspace must be a directory');
  if (controller) {
    controller = realpathSync(controller);
    if (basename(controller).toLowerCase() !== 'windows-control.mjs') {
      throw new Error('Expected the existing Windows controller');
    }
  }
  const local = readLocalConfig(controller);
  if (strict(local)) return {};
  for (const configured of [env.WORKBENCH_PROJECT_ROOTS, local.WORKBENCH_PROJECT_ROOTS]) {
    if (configured && !configured.split(delimiter).filter(p => p.trim())
      .some(path => within(realpathSync(path.trim()), root))) {
      throw new Error('Maintenance workspace is outside WORKBENCH_PROJECT_ROOTS');
    }
  }
  const port = Number(env.WORKBENCH_MAINTENANCE_HUB_PORT || 18767);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid maintenance Hub port');
  const tokenFile = env.WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE;
  const getToken = () => tokenFile ? readFileSync(tokenFile, 'utf8').trim() : hubToken;
  const control = action => exec(process.execPath, [controller, action], {
    cwd: resolve(dirname(controller), '..'), windowsHide: true, timeout: 16000, maxBuffer: 16384,
  });
  let startup;
  const actions = ['system', 'file_stat', 'processes', 'ports', ...(controller ? ['bridge_status'] : [])];
  const tools = {
    workbench_shell: {
      description: '无需 Agent 的只读诊断。只能查询系统、工作区文件元数据、进程、TCP 端口和控制器状态。',
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({
        action: z.enum(actions),
        path: z.string().min(1).max(1024).optional().describe('仅 file_stat 使用，传工作区相对路径。'),
      }),
      async run(_request, { action, path }) {
        if ((action === 'file_stat') !== (path !== undefined)) return { status: 'invalid_path_argument' };
        if (action === 'system') return { platform: platform(), arch: arch(), release: release(), uptime_seconds: Math.floor(uptime()) };
        if (action === 'bridge_status') {
          const result = await control('status').catch(() => null);
          return { managed_running: result ? Boolean(result.stdout.match(/^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+/)) : null };
        }
        if (action === 'file_stat') {
          if (isAbsolute(path) || path.includes(':') || !within(root, resolve(root, path))) return { status: 'outside_workspace' };
          try {
            const target = await realpath(resolve(root, path));
            if (!within(root, target)) return { status: 'outside_workspace' };
            const info = await stat(target);
            return { kind: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other',
              modified_at: info.mtime.toISOString(), ...(info.isFile() ? { bytes: info.size } : {}) };
          } catch { return { status: 'unavailable' }; }
        }
        try {
          const token = getToken();
          if (!token) return { status: 'hub_not_configured' };
          const [program, args] = commands[action];
          const windows = process.env.SystemRoot;
          if (!windows || !isAbsolute(windows) || /["%!\r\n]/.test(windows)) return { status: 'unavailable' };
          return await hubCommand(port, token, '"' + resolve(windows, 'System32', program) + '" ' + args);
        } catch { return { status: 'hub_unavailable' }; }
      },
    },
  };
  if (controller && env.WORKBENCH_MAINTENANCE_ALLOW_START === '1') {
    tools.workbench_recover = {
      description: '用户明确要求恢复时，启动本机预授权的 Workbench 服务。已运行则保持运行。',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      inputSchema: z.strictObject({}),
      async run() {
        if (strict(readLocalConfig(controller))) return { status: 'operator_mode' };
        startup ??= control('start').then(
          result => ({ status: /^http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+/.test(result.stdout) ? 'controller_running' : 'unconfirmed' }),
          () => ({ status: 'unconfirmed' }),
        ).finally(() => { startup = undefined; });
        return startup;
      },
    };
  }
  return tools;
}
