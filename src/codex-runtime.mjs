import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { executable } from './paths.mjs';

function expandHome(path, home) {
  if (path === '~') return home;
  return /^~[\\/]/.test(path) ? join(home, path.slice(2)) : path;
}

function directories(path) {
  try {
    return readdirSync(path, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name);
  } catch { return []; }
}

function* desktopBinaries(platform, env, home) {
  if (platform === 'darwin') {
    for (const directory of [join(home, 'Applications'), '/Applications']) {
      for (const app of ['Codex.app', 'ChatGPT.app']) {
        yield join(directory, app, 'Contents', 'Resources', 'codex');
      }
    }
  }
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const cache = join(local, 'OpenAI', 'Codex', 'bin');
    yield join(cache, 'codex.exe');
    for (const name of directories(cache)) yield join(cache, name, 'codex.exe');
    yield join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe');
    const programFiles = [...new Set([env.ProgramW6432, env.ProgramFiles].filter(Boolean))];
    for (const root of [join(local, 'Programs'), ...programFiles]) {
      yield join(root, 'Codex', 'resources', 'codex.exe');
      yield join(root, 'OpenAI', 'Codex', 'resources', 'codex.exe');
    }
    for (const root of programFiles) {
      const apps = join(root, 'WindowsApps');
      const packages = directories(apps).filter(name => /^OpenAI\.(Codex|ChatGPT)_/i.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const name of packages) yield join(apps, name, 'app', 'resources', 'codex.exe');
    }
  }
}

function installHint(platform) {
  const cli = '安装独立 Codex CLI（npm install -g @openai/codex）后，用 codex --version 验证，或将 WORKBENCH_CODEX_BIN 指向可执行文件。';
  return platform === 'win32'
    ? 'Windows 商店/MSIX 的 WindowsApps 目录或内置程序可能限制外部进程访问。可先用 Get-Command codex -All 检查命令来源。' + cli
    : cli;
}

function* extensionBinaries(platform, env, home) {
  const roots = [
    ['vscode_extension', join(home, '.vscode', 'extensions')],
    ['vscode_insiders_extension', join(home, '.vscode-insiders', 'extensions')],
    ['cursor_extension', join(home, '.cursor', 'extensions')],
    ['windsurf_extension', join(home, '.windsurf', 'extensions')],
    ['antigravity_extension', join(home, '.antigravity', 'extensions')],
  ];
  const rels = platform === 'win32'
    ? [
        join('bin', 'windows-x86_64', 'codex.exe'),
        join('bin', 'windows-arm64', 'codex.exe'),
        join('bin', 'win32-x64', 'codex.exe'),
        join('resources', 'codex.exe'),
      ]
    : platform === 'darwin'
      ? [
          join('bin', 'macos-aarch64', 'codex'),
          join('bin', 'macos-x86_64', 'codex'),
          join('bin', 'darwin-arm64', 'codex'),
          join('bin', 'darwin-x64', 'codex'),
        ]
      : [
          join('bin', 'linux-x86_64', 'codex'),
          join('bin', 'linux-aarch64', 'codex'),
        ];
  for (const [source, root] of roots) {
    const packages = directories(root)
      .filter(name => /^openai\.chatgpt-/i.test(name))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    for (const pkg of packages) {
      for (const rel of rels) yield { source, path: join(root, pkg, rel), extension: pkg };
    }
  }
}

export function resolveCodexHome({ env = process.env, home = homedir() } = {}) {
  const override = env.WORKBENCH_CODEX_HOME?.trim() || env.CODEX_HOME?.trim();
  return override ? resolve(expandHome(override, home)) : join(home, '.codex');
}

export function findCodex({ env = process.env, platform = process.platform, home = homedir() } = {}) {
  const codexHome = resolveCodexHome({ env, home });
  const authDetected = existsSync(join(codexHome, 'auth.json'));
  const candidates = [];
  const seen = new Set();
  const addCandidate = (source, rawPath, extra = {}) => {
    const resolved = executable(rawPath, env, platform);
    if (!resolved) return null;
    const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push({ source, command: resolved, ...extra });
    }
    return resolved;
  };

  const override = env.WORKBENCH_CODEX_BIN?.trim();
  if (override) addCandidate('override', resolve(expandHome(override, home)));
  addCandidate('cli_path', 'codex');
  for (const ext of extensionBinaries(platform, env, home)) {
    addCandidate(ext.source, ext.path, { extension: ext.extension });
  }
  for (const candidate of desktopBinaries(platform, env, home)) {
    addCandidate('desktop_app', candidate);
  }

  if (candidates.length) {
    const primary = candidates[0];
    return {
      command: primary.command,
      source: primary.source,
      ...(primary.extension ? { extension: primary.extension } : {}),
      codex_home: codexHome,
      auth_detected: authDetected,
      candidates_count: candidates.length,
    };
  }
  const diagnostic = override ? 'WORKBENCH_CODEX_BIN 指定的文件不可用，备用位置也未找到 Codex。' :
    '在 PATH、VS Code/编辑器插件目录及常见桌面端安装目录中未找到 Codex 可执行文件。';
  return { diagnostic: diagnostic + installHint(platform), codex_home: codexHome, auth_detected: authDetected, candidates_count: 0 };
}

export class CodexRuntimeError extends Error {
  constructor(message, code, status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function codexEnvironment() {
  const override = process.env.WORKBENCH_CODEX_HOME?.trim();
  if (!override) return process.env;
  const home = resolve(expandHome(override, homedir()));
  try { mkdirSync(home, { recursive: true }); }
  catch {
    throw new CodexRuntimeError('无法使用 WORKBENCH_CODEX_HOME。请指定当前用户可写的目录。', 'CODEX_HOME_UNAVAILABLE');
  }
  return { ...process.env, CODEX_HOME: home };
}

export function codexStartupError() {
  return new CodexRuntimeError('无法启动 Codex App Server。请在运行 Workbench 的终端确认 Codex CLI 有执行权限。' +
    installHint(process.platform), 'CODEX_START_FAILED');
}

export function codexLockError(message = '') {
  const locked = /\b(?:active writer|write[ -]lock|SQLITE_(?:BUSY|LOCKED))\b/i.test(message) ||
    /\b(?:thread|rollout|session|file|database(?: table)?) (?:is )?(?:already )?locked\b/i.test(message) ||
    /\b(?:failed|unable) to (?:acquire|obtain) (?:the |a )?(?:(?:thread|rollout|session|file|database) )?lock\b/i.test(message);
  if (!locked) return;
  return new CodexRuntimeError('Codex 会话或存储正在被占用。请检查 Codex 桌面端是否在写入同一线程，结束该回合后再续接。独立自动化任务可设置 WORKBENCH_CODEX_HOME 并新建会话。',
    'CODEX_LOCKED', 409);
}
