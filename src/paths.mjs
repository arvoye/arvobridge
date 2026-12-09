import { accessSync, constants, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('../', import.meta.url));

export const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;

export function normalizeReportedPath(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim();
  if (!p) return '';
  if (/^file:\/\//i.test(p)) {
    p = p.replace(/^file:\/\/localhost/i, '').replace(/^file:\/\//i, '');
    if (p.includes('%')) {
      try { p = decodeURIComponent(p); } catch {}
    }
  }
  if (platform === 'win32') {
    p = p.replace(/^[/\\]+([a-z]:[\\/])/i, '$1');
    p = p.replace(/^([a-z]:)[\\/]+\1([\\/])/i, '$1$2');
  }
  return p;
}

export function resolveReportedPath(cwd, rawPath, platform = process.platform) {
  const cleaned = normalizeReportedPath(rawPath, platform);
  if (!cleaned) return '';
  return resolve(cwd, cleaned);
}

export function executable(name, env = process.env, platform = process.platform) {
  const envPath = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  const candidates = /[\\/]/.test(name) ? [resolve(name)] :
    envPath.split(platform === 'win32' ? ';' : ':').filter(Boolean).map(dir => resolve(dir, name));
  const suffixes = platform === 'win32' && !/\.[^\\/]+$/.test(name) ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const candidate of candidates) for (const suffix of suffixes) {
    const path = candidate + suffix;
    try {
      accessSync(path, platform === 'win32' ? constants.F_OK : constants.X_OK);
      if (statSync(path).isFile()) return path;
    } catch {}
  }
}

export function projectRoots(cwd, configured = process.env.WORKBENCH_PROJECT_ROOTS) {
  const parent = dirname(cwd);
  const paths = configured === undefined ? [dirname(parent) === parent ? cwd : parent] :
    Array.isArray(configured) ? configured : configured.split(delimiter).map(value => value.trim()).filter(Boolean);
  const roots = new Map();
  for (const path of paths) {
    let real;
    try {
      if (isAbsolute(path)) {
        real = realpathSync.native(path);
        if (dirname(real) === real || !statSync(real).isDirectory()) real = undefined;
      }
    } catch {}
    if (real) roots.set(pathKey(real), real);
    else if (configured !== undefined) throw new Error('WORKBENCH_PROJECT_ROOTS 需要已存在的绝对目录，且不能是卷根目录: ' + path);
  }
  return [...roots.values()];
}

export function isInside(root, path) {
  const child = relative(root, path);
  return Boolean(child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child));
}

export function isWithin(root, path) {
  return pathKey(root) === pathKey(path) || isInside(root, path);
}

// Resolve the existing part first. lstat distinguishes missing entries from dangling links.
export function canonicalPathForCreate(path) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(canonicalPathForCreate(dirname(path)), basename(path));
  }
  return realpathSync.native(path);
}

export function projectDirectories(roots) {
  const dirs = [];
  for (const root of roots) {
    try {
      if (pathKey(realpathSync.native(root)) !== pathKey(root)) continue;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) dirs.push(join(root, entry.name));
      }
    } catch {}
  }
  return dirs;
}

export function hasGit(cwd) {
  try {
    const marker = lstatSync(join(cwd, '.git'));
    return marker.isDirectory() || marker.isFile();
  } catch { return false; }
}

export function stateDirectory(explicit, env = process.env) {
  return resolve(explicit || env.WORKBENCH_DATA || env.WORKBENCH_STATE_DIR || join(root, '.workbench'));
}
