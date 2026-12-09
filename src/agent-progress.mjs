import { basename } from 'node:path';
import { resolveReportedPath } from './paths.mjs';

export function contextUsage(used, size) {
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return undefined;
  const percent = used / size * 100;
  return { used, size, percent, warning: percent >= 75, updated_at: Date.now() };
}

function fileLabel(path) {
  if (typeof path !== 'string') return '';
  const name = basename(path.replaceAll('\\', '/'));
  if (!/^[\p{L}\p{N}_. -]+$/u.test(name) || /(?:^\.env|secret|credential|token|id_rsa|id_ed25519|\.(?:pem|key|pfx)$)/i.test(name)) return '';
  return name.length > 64 ? name.slice(0, 63) + '…' : name;
}

const commandNames = new Set(['git', 'rg', 'ls', 'cat', 'node', 'npm', 'pnpm', 'yarn', 'python', 'python3', 'pytest',
  'pwsh', 'powershell', 'bash', 'cmd', 'cargo', 'go', 'make', 'docker', 'get-content', 'get-childitem', 'select-string']);

function commandLabel(command) {
  const first = typeof command === 'string' ? /^[a-z][a-z0-9-]*(?:\.(?:exe|cmd))?(?=\s|$)/i.exec(command.trimStart())?.[0] : undefined;
  const name = first?.replace(/\.(?:exe|cmd)$/i, '').toLowerCase();
  return commandNames.has(name) ? name : '';
}

function activity(id, action, detail = '') {
  return { id, summary: detail ? action + ' ' + detail : action };
}

export function codexActivity(item) {
  switch (item?.type) {
    case 'commandExecution': {
      const actions = item.commandActions;
      const read = Array.isArray(actions) && actions.find(action => action?.type === 'read');
      if (read) return activity(item.id, '读取文件', item.status === 'completed' ? fileLabel(read.path ?? read.name) : '');
      return activity(item.id, '执行命令', commandLabel(item.command));
    }
    case 'fileChange': return activity(item.id, '编辑文件', item.status === 'completed' ? fileLabel(item.changes?.[0]?.path) : '');
    case 'mcpToolCall':
    case 'dynamicToolCall': return activity(item.id, '调用工具');
    case 'webSearch': return activity(item.id, '搜索网页');
    default: return undefined;
  }
}

const acpActions = new Map([
  ['read', '读取文件'], ['edit', '编辑文件'], ['delete', '删除文件'], ['move', '移动文件'], ['search', '搜索'],
]);

function inferDshAction(title, rawInput) {
  const name = String(title || '').toLowerCase();
  if (!name) return null;
  if (/^(?:pwsh|bash|shell|run_command|exec|terminal)/.test(name)) {
    const cmd = typeof rawInput === 'object' && rawInput ? (rawInput.command ?? rawInput.script ?? rawInput.CommandLine) : '';
    return { action: '执行命令', detail: commandLabel(cmd) || (name === 'pwsh' || name === 'bash' ? name : '') };
  }
  if (/(?:write|edit|patch|replace|create_file|multi_replace)/.test(name)) {
    const p = typeof rawInput === 'object' && rawInput ? (rawInput.path ?? rawInput.file_path ?? rawInput.filePath ?? rawInput.TargetFile) : '';
    return { action: '编辑文件', detail: fileLabel(p), mutating: true, path: p };
  }
  if (/(?:delete|remove|unlink)/.test(name)) {
    const p = typeof rawInput === 'object' && rawInput ? (rawInput.path ?? rawInput.file_path) : '';
    return { action: '删除文件', detail: fileLabel(p), mutating: true, path: p };
  }
  if (/(?:read|view|open|cat)/.test(name)) {
    const p = typeof rawInput === 'object' && rawInput ? (rawInput.path ?? rawInput.file_path ?? rawInput.Path) : '';
    return { action: '读取文件', detail: fileLabel(p) };
  }
  if (/(?:search|grep|glob|find|list)/.test(name)) {
    return { action: '搜索', detail: '' };
  }
  return null;
}

export function extractAcpChangedPaths(update, priorTool = null) {
  const paths = [];
  const locations = update?.locations ?? priorTool?.locations ?? [];
  if (['edit', 'delete', 'move'].includes(update?.kind) || ['edit', 'delete', 'move'].includes(priorTool?.kind)) {
    for (const loc of locations) if (typeof loc?.path === 'string' && loc.path) paths.push(loc.path);
  }
  const title = update?.title ?? priorTool?.title;
  const rawInput = update?.rawInput ?? priorTool?.rawInput;
  const inferred = inferDshAction(title, rawInput);
  if (inferred?.mutating && typeof inferred.path === 'string' && inferred.path) {
    paths.push(inferred.path);
  }
  return paths;
}

export function extractDiffChangedFiles(diffText, cwd) {
  if (typeof diffText !== 'string' || !diffText) return [];
  const paths = new Set();
  for (const line of diffText.split(/\r?\n/)) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m && m[1] && m[1] !== '/dev/null') {
      const resolved = resolveReportedPath(cwd, m[1].trim());
      if (resolved) paths.add(resolved);
    }
  }
  return [...paths];
}

export function acpActivity(update, priorTool = null) {
  if (update.kind === 'execute') return activity(update.toolCallId, '执行命令', commandLabel(update.rawInput?.command));
  const action = acpActions.get(update.kind);
  if (action) return activity(update.toolCallId, action, update.status === 'completed' ? fileLabel(update.locations?.[0]?.path) : '');
  const inferred = inferDshAction(update.title ?? priorTool?.title, update.rawInput ?? priorTool?.rawInput);
  if (inferred) return activity(update.toolCallId, inferred.action, update.status === 'completed' || inferred.action === '执行命令' ? inferred.detail : '');
  if (update.sessionUpdate === 'tool_call') return activity(update.toolCallId, '调用工具');
}
