
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod';

const serverName = 'workbench-maintenance';
const int = (min, max) => z.number().int().min(min).max(max).optional();
const outputOptions = {
  yield_time_ms: int(0, 30000), max_output_bytes: int(1, 1048576),
  verbosity: z.enum(['summary', 'preview', 'full']).optional(), preview_bytes: int(1, 1048576),
};

const operations = {
  workbench_shell: ['exec_command', '执行用户授权的命令，使用 Coding Tools MCP 的工作区、信任档位和原生回执。', {
    cmd: z.string().min(1), workdir: z.string().optional(), cwd: z.string().optional(),
    timeout_ms: int(1, 600000), ...outputOptions, stdin: z.string().optional(), tty: z.boolean().optional(),
  }, false],
  workbench_shell_io: ['write_stdin', '用 command_id 轮询现有命令，或向其发送输入。空 chars 只查询。', {
    command_id: z.string().min(1), chars: z.string().optional(), ...outputOptions,
  }, false],
  workbench_read_file: ['read_file', '读取工作区内的 UTF-8 文件正文，可按行和字节分页。', {
    path: z.string().min(1), start_line: int(1, Number.MAX_SAFE_INTEGER),
    end_line: int(1, Number.MAX_SAFE_INTEGER), max_lines: int(1, Number.MAX_SAFE_INTEGER), max_bytes: int(1, 1048576),
    encoding: z.literal('utf-8').optional(),
  }, true],
  workbench_list_dir: ['list_dir', '查看工作区内的目录内容。', {
    path: z.string().optional(), recursive: z.boolean().optional(), max_depth: int(1, 20),
    max_entries: int(1, 10000), include_hidden: z.boolean().optional(), include_ignored: z.boolean().optional(),
    sort: z.enum(['name', 'type', 'modified']).optional(),
  }, true],
  workbench_apply_patch: ['apply_patch', '对工作区文件应用 Coding Tools MCP 原生补丁，支持 dry_run。', {
    patch: z.string().min(1), dry_run: z.boolean().optional(), idempotency_key: z.string().min(1).max(128).optional(),
  }, false],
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

const failure = (code, message) => ({
  __mcpResult: { isError: true, content: [{ type: 'text', text: message }], structuredContent: { error: { code, message } } },
});

async function hubTool({ port, token, root, mode }, method, args) {
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const transport = new StreamableHTTPClientTransport(new URL('http://127.0.0.1:' + port + '/mcp/' + serverName), {
    requestInit: { headers: { authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(45000) },
  });
  const client = new Client({ name: 'arvobridge-maintenance', version: '0.6.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    const find = name => tools.find(entry => entry.name === name ||
      entry.name.endsWith('_' + name) || entry.name.endsWith('-' + name));
    const infoTool = find('server_info');
    const tool = find(method);
    if (!infoTool || !tool) return failure('TOOL_UNAVAILABLE', 'MCPHub 尚未提供所需的 Coding Tools MCP 工具。');
    const info = (await client.callTool({ name: infoTool.name, arguments: {} })).structuredContent;
    if (info?.server !== 'coding-tools-mcp' || info.version !== '0.5.0' ||
        info.permission_mode !== mode || info.annotation_override || !isAbsolute(info.workspace ?? '') ||
        relative(root, realpathSync(info.workspace)) !== '') {
      return failure('HUB_CONFIG_MISMATCH', 'Coding Tools MCP 的版本、工作区或权限配置与 Bridge 设置不一致。');
    }
    return { __mcpResult: await client.callTool({ name: tool.name, arguments: args }) };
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
        WORKBENCH_MAINTENANCE_PERMISSION_MODE: settings.permissionMode };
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
    if (basename(controller).toLowerCase() !== 'windows-control.mjs') throw new Error('Expected the existing Windows controller');
  }
  const local = readLocalConfig(controller);
  if (strict(local)) return {};
  for (const configured of [env.WORKBENCH_PROJECT_ROOTS, local.WORKBENCH_PROJECT_ROOTS]) {
    if (configured && !configured.split(delimiter).filter(p => p.trim())
      .some(path => within(realpathSync(path.trim()), root))) {
      throw new Error('Maintenance workspace is outside WORKBENCH_PROJECT_ROOTS');
    }
  }
  const mode = env.WORKBENCH_MAINTENANCE_PERMISSION_MODE ?? 'safe';
  if (!['safe', 'trusted'].includes(mode)) throw new Error('Maintenance permission mode must be safe or trusted');
  const port = Number(env.WORKBENCH_MAINTENANCE_HUB_PORT || 18767);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid maintenance Hub port');
  const tokenFile = env.WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE;
  return Object.fromEntries(Object.entries(operations).map(([name, [method, description, fields, readOnlyHint]]) => [name, {
    description, annotations: { readOnlyHint, destructiveHint: !readOnlyHint },
    inputSchema: z.strictObject(fields),
    async run(_request, args) {
      try {
        if (strict(readLocalConfig(controller))) return failure('OPERATOR_MODE', '严格人工审批模式停用维护工具。');
        const token = tokenFile ? readFileSync(tokenFile, 'utf8').trim() : hubToken;
        if (!token) return failure('HUB_NOT_CONFIGURED', '维护工具尚未配置内部 MCPHub 凭据。');
        return await hubTool({ port, token, root, mode }, method, args);
      } catch {
        return failure('HUB_UNAVAILABLE', '维护工具连接或调用失败。如涉及写操作，请先核对结果再重试。');
      }
    },
  }]));
}
