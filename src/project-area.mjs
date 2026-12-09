import { lstatSync, readdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join, normalize, win32 } from 'node:path';
import { isInside, pathKey } from './paths.mjs';

export class ProjectAreaError extends Error {
  constructor(message, status = 400, code = 'INVALID_PROJECT_PATH') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function projectDirectoryName(value) {
  if (typeof value !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,63}$/u.test(value) ||
    /^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])$/i.test(value) || value !== value.normalize('NFC')) {
    throw new ProjectAreaError('项目名称需为单个有效的 Windows 目录名');
  }
  return value;
}

export function existingProjectDirectory(input) {
  if (typeof input === 'string' && /^[a-z]:[\\/]/i.test(input) &&
    !input.slice(3).split(/[\\/]/).some(part => /[:<>"|?*\u0000-\u001f]|[. ]$/.test(part))) {
    const path = win32.normalize(input).replace(/\\$/, '');
    if (/^[a-z]:\\.+/i.test(path)) {
      try {
        const real = realpathSync.native(path);
        if (pathKey(real) === pathKey(path) && statSync(real).isDirectory()) return real;
      } catch {}
    }
  }
  throw new ProjectAreaError('请选择已存在、无路径别名的本机 Windows 目录');
}

function existingAncestorPath(path) {
  let current = path;
  for (;;) {
    try { return join(realpathSync.native(current), path.slice(current.length)); }
    catch (error) {
      if (error.code !== 'ENOENT' || dirname(current) === current) throw error;
      current = dirname(current);
    }
  }
}

export function creationRoots(configured, stateDir) {
  if (configured === undefined) return [];
  const input = Array.isArray(configured) ? configured : configured.split(';').map(path => path.trim());
  if (!input.length) return [];
  if (process.platform !== 'win32') throw new Error('显式项目区需要 Windows');
  const roots = new Map();
  const state = existingAncestorPath(stateDir);
  for (const entry of input) {
    const root = existingProjectDirectory(entry);
    for (const path of [state, normalize(stateDir), ...roots.values()]) {
      if (pathKey(root) === pathKey(path) || isInside(root, path) || isInside(path, root)) {
        throw new Error('项目创建根、其他创建根和状态目录须互相独立');
      }
    }
    roots.set(pathKey(root), root);
  }
  return [...roots.values()];
}

function verifySafeWindowsAncestors(rootPath) {
  if (typeof rootPath !== 'string' || !/^[A-Za-z]:\\.+/.test(rootPath)) return null;
  const normalized = win32.normalize(rootPath).replace(/\\+$/, '');
  const parts = normalized.slice(3).split('\\');
  if (parts.some(part => !part || /[:<>"|?*\u0000-\u001f]|[. ]$/.test(part))) return null;
  let current = normalized.slice(0, 3);
  for (const part of parts) {
    current = join(current, part);
    let st;
    try { st = lstatSync(current); } catch { return null; }
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  }
  let realRoot;
  try { realRoot = realpathSync.native(normalized); } catch { return null; }
  if (pathKey(realRoot) !== pathKey(normalized)) return null;
  return realRoot;
}

export async function createEmptyProject(root, name, { register }) {
  const unavailable = () => new ProjectAreaError('无法确认 Windows 项目目录安全边界', 503, 'PROJECT_CREATION_UNAVAILABLE');
  if (process.platform !== 'win32') throw unavailable();
  const safeName = projectDirectoryName(name);
  const realRoot = verifySafeWindowsAncestors(root);
  if (!realRoot) throw unavailable();
  const target = join(realRoot, safeName);

  try {
    lstatSync(target);
    throw new ProjectAreaError('项目目录名称已占用', 409, 'PROJECT_DIRECTORY_EXISTS');
  } catch (error) {
    if (error instanceof ProjectAreaError) throw error;
    if (error?.code !== 'ENOENT') throw unavailable();
  }

  try {
    await mkdir(target);
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'EISDIR') {
      throw new ProjectAreaError('项目目录名称已占用', 409, 'PROJECT_DIRECTORY_EXISTS');
    }
    throw unavailable();
  }

  let verified = false;
  try {
    const st = lstatSync(target);
    const realTarget = realpathSync.native(target);
    verified = st.isDirectory() && !st.isSymbolicLink()
      && pathKey(realTarget) === pathKey(target)
      && readdirSync(target).length === 0;
  } catch { verified = false; }

  if (!verified) {
    try { rmdirSync(target); } catch {}
    throw unavailable();
  }

  try {
    const saved = register();
    if (!saved) throw new Error('empty registration');
    return saved;
  } catch {
    try {
      rmdirSync(target);
    } catch {
      throw new ProjectAreaError('项目登记未完成，临时目录需要人工核查', 503, 'PROJECT_ROLLBACK_FAILED');
    }
    throw new ProjectAreaError('项目登记未保存，已清理本次新建目录', 503, 'PROJECT_REGISTRATION_FAILED');
  }
}
