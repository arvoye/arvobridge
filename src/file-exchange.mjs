import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { canonicalPathForCreate, isInside, isWithin, pathKey } from './paths.mjs';

const execFileAsync = promisify(execFile);
const EXTRACT_SCRIPT = fileURLToPath(new URL('../scripts/doc-extract.py', import.meta.url));

const DEFAULT_TICKET_TTL_MS = 10 * 60 * 1000;
const MAX_TICKET_TTL_MS = 60 * 60 * 1000;
const MAX_TICKETS = 200;
const MAX_SHARE_BYTES = 80 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024;
const MAX_DIRECT_IMAGE_BYTES = 1_500_000;

const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', 'dist', 'build', '.run']);

const RESERVED_WIN_NAMES = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const SECRET_FILENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /^api-token$/i,
  /(?:^|[-_.])(?:token|secret|credential|passphrase|cookie)s?(?:[-_.].*)?\.(?:txt|json|yml|yaml|ini|conf)$/i,
  /^ngrok\.yml$/i,
  /^oauth-.*\.json$/i,
  /^\.(?:npmrc|netrc|pypirc)$/i,
  /^windows-control\.json$/i,
];

const SECRET_PATH_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.run', '.workbench-oauth']);

const IMAGE_MIMES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
};

const PREVIEW_IMAGE_MIMES = {
  ...IMAGE_MIMES,
  '.svg': 'image/svg+xml',
};

const MAX_SVG_THUMB_BYTES = 512 * 1024;

function parseSvgDimensions(svgText) {
  const tagMatch = /<svg\b[^>]*>/i.exec(svgText);
  if (!tagMatch) return {};
  const tag = tagMatch[0];
  const numAttr = name => {
    const m = new RegExp(`\\b${name}\\s*=\\s*["']\\s*([0-9]+(?:\\.[0-9]+)?)(?:px)?\\s*["']`, 'i').exec(tag);
    return m ? Math.round(Number(m[1])) : null;
  };
  let width = numAttr('width');
  let height = numAttr('height');
  if (!width || !height) {
    const vb = /\bviewBox\s*=\s*["']\s*[-+]?[0-9.]+[\s,]+[-+]?[0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)\s*["']/i.exec(tag);
    if (vb) {
      const vw = Math.round(Number(vb[1]));
      const vh = Math.round(Number(vb[2]));
      if (vw > 0 && vh > 0) {
        if (width) {
          height = Math.round(width * vh / vw);
        } else if (height) {
          width = Math.round(height * vw / vh);
        } else {
          width = vw;
          height = vh;
        }
      }
    }
  }
  return (width > 0 && height > 0)
    ? { width, height, original_width: width, original_height: height }
    : {};
}

const DOC_MODES = {
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.xlsx': 'xlsx',
  '.pptx': 'pptx',
};

const MIME_BY_EXT = {
  ...IMAGE_MIMES,
  '.md': 'text/markdown; charset=utf-8',
  '.markdown': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
};

export function mimeForPath(filePath) {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] || 'application/octet-stream';
}

export function isSecretPath(absPath) {
  const normalized = String(absPath || '').replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  const name = parts.at(-1) || '';
  if (RESERVED_WIN_NAMES.test(name)) return true;
  if (parts.slice(0, -1).some(seg => SECRET_PATH_SEGMENTS.has(seg.toLowerCase()))) return true;
  if (parts.length >= 2 && parts.at(-2)?.toLowerCase() === '.git' && name.toLowerCase() === 'config') return true;
  return SECRET_FILENAME_PATTERNS.some(re => re.test(name));
}

export function redactSecrets(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_API_KEY]')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{20,})\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\b(AIza[0-9A-Za-z_-]{30,})\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{20,}/gi, '$1[REDACTED_TOKEN]');
}

export function sanitizeUploadFilename(rawName, fallback = 'upload.bin') {
  const base = basename(String(rawName || '').replace(/\\/g, '/')).trim();
  const cleaned = base
    .replace(/[\x00-\x1f<>:"/\\|?*]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 140)
    .trim();
  if (!cleaned || RESERVED_WIN_NAMES.test(cleaned)) return fallback;
  return cleaned;
}

export function uniqueTargetPath(dir, filename, { overwrite = false } = {}) {
  const safeName = sanitizeUploadFilename(filename);
  const candidate = join(dir, safeName);
  if (overwrite || !existsSync(candidate)) return { fullPath: candidate, filename: safeName };
  const ext = extname(safeName);
  const stem = ext ? safeName.slice(0, -ext.length) : safeName;
  for (let i = 1; i <= 500; i++) {
    const nextName = `${stem} (${i})${ext}`;
    const nextPath = join(dir, nextName);
    if (!existsSync(nextPath)) return { fullPath: nextPath, filename: nextName };
  }
  const fallbackName = `${stem}-${randomBytes(4).toString('hex')}${ext}`;
  return { fullPath: join(dir, fallbackName), filename: fallbackName };
}

function findPythonBinary() {
  const candidates = [
    process.env.WORKBENCH_PYTHON,
    resolve(fileURLToPath(new URL(process.platform === 'win32' ? '../.venv/Scripts/python.exe' : '../.venv/bin/python', import.meta.url))),
    process.platform === 'win32' ? 'python.exe' : 'python3',
    'python',
  ].filter(Boolean);
  for (const cand of candidates) {
    if (isAbsolute(cand) && existsSync(cand)) return cand;
  }
  return process.platform === 'win32' ? 'python.exe' : 'python3';
}

export function resolveAuthorizedFile(targetPath, { baseCwd, allowedRoots = [], mustExist = true, allowDir = false, allowSecrets = false } = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw Object.assign(new Error('请提供有效的文件路径'), { status: 400, code: 'INVALID_PATH' });
  }
  const trimmed = targetPath.trim();
  if (/^\\\\[.?]\\/.test(trimmed) || trimmed.includes('\0')) {
    throw Object.assign(new Error('禁止访问设备路径或非法路径'), { status: 400, code: 'INVALID_PATH' });
  }
  const candidate = isAbsolute(trimmed) ? trimmed : resolve(baseCwd, trimmed);
  // The caller supplies authorized, canonical roots. Do not follow a root that was replaced by a junction.
  const roots = [baseCwd, ...allowedRoots].filter(Boolean).map(root => resolve(root));
  const withinRoots = target => roots.some(root => isWithin(root, target));
  if (!mustExist) {
    const norm = resolve(candidate);
    let canonical;
    try { canonical = canonicalPathForCreate(norm); }
    catch { throw Object.assign(new Error('无法解析目标路径'), { status: 403, code: 'PATH_OUTSIDE_ROOT' }); }
    if (!withinRoots(canonical) || pathKey(canonical) !== pathKey(norm)) {
      throw Object.assign(new Error('目标路径超出已授权目录范围或经过目录联接'), { status: 403, code: 'PATH_OUTSIDE_ROOT' });
    }
    if (!allowSecrets && isSecretPath(canonical)) {
      throw Object.assign(new Error('拒绝访问敏感凭据或密钥文件'), { status: 403, code: 'SECRET_FILE_BLOCKED' });
    }
    return canonical;
  }

  let lstat;
  try { lstat = lstatSync(candidate); }
  catch { throw Object.assign(new Error('文件或目录不存在: ' + targetPath), { status: 404, code: 'FILE_NOT_FOUND' }); }
  if (lstat.isSymbolicLink()) {
    throw Object.assign(new Error('安全策略拒绝访问符号链接或重解析点'), { status: 403, code: 'SYMLINK_BLOCKED' });
  }
  let real;
  try { real = realpathSync.native(candidate); }
  catch { throw Object.assign(new Error('无法解析目标路径'), { status: 404, code: 'FILE_NOT_FOUND' }); }

  // Check scope before ancestor mismatch so outside paths (e.g. Windows 8.3 short paths under service accounts)
  // report PATH_OUTSIDE_ROOT rather than SYMLINK_BLOCKED, while junctions escaping or entering roots remain SYMLINK_BLOCKED.
  const resolvedCandidate = resolve(candidate);
  if (!withinRoots(real) && !withinRoots(resolvedCandidate)) {
    throw Object.assign(new Error('文件路径超出已授权项目根目录范围'), { status: 403, code: 'PATH_OUTSIDE_ROOT' });
  }
  // Detect Windows reparse points / directory junctions by checking realpath matches resolved candidate case-insensitively
  if (pathKey(real) !== pathKey(resolvedCandidate)) {
    throw Object.assign(new Error('安全策略拒绝访问符号链接或目录联接'), { status: 403, code: 'SYMLINK_BLOCKED' });
  }
  if (!withinRoots(real)) {
    throw Object.assign(new Error('文件路径超出已授权项目根目录范围'), { status: 403, code: 'PATH_OUTSIDE_ROOT' });
  }
  if (!allowSecrets && isSecretPath(real)) {
    throw Object.assign(new Error('安全策略拒绝读取或分享敏感凭据文件'), { status: 403, code: 'SECRET_FILE_BLOCKED' });
  }
  const stat = statSync(real);
  if (!allowDir && !stat.isFile()) {
    throw Object.assign(new Error('目标不是普通文件: ' + targetPath), { status: 400, code: 'NOT_A_FILE' });
  }
  if (stat.isFile() && Number.isSafeInteger(stat.nlink) && stat.nlink > 1) {
    throw Object.assign(new Error('安全策略拒绝访问多硬链接文件'), { status: 403, code: 'HARDLINK_BLOCKED' });
  }
  return { real, stat };
}

export async function sha256File(absPath) {
  return await new Promise((resolveHash, rejectHash) => {
    const h = createHash('sha256');
    const stream = createReadStream(absPath);
    stream.on('data', chunk => h.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(h.digest('hex')));
  });
}

export function listWorkspaceFiles(baseCwd, { subPath = '.', query = '', depth = 2, limit = 50, allowedRoots = [] } = {}) {
  const { real: top, stat } = resolveAuthorizedFile(subPath || '.', { baseCwd, allowedRoots, allowDir: true });
  if (!stat.isDirectory()) throw Object.assign(new Error('目标路径必须是目录'), { status: 400, code: 'NOT_A_DIRECTORY' });
  const maxDepth = Math.max(1, Math.min(6, Number(depth) || 2));
  const maxItems = Math.max(1, Math.min(200, Number(limit) || 50));
  const needle = String(query || '').trim().toLowerCase();
  const items = [];
  let scanned = 0;

  function walk(dir, level) {
    if (items.length >= maxItems || scanned > 5000) return;
    let ents;
    try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
    for (const ent of ents) {
      if (items.length >= maxItems || scanned > 5000) return;
      scanned++;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory() && SKIP_DIRS.has(ent.name.toLowerCase())) continue;
      const full = join(dir, ent.name);
      if (isSecretPath(full)) continue;
      const rel = relative(baseCwd, full).replace(/\\/g, '/');
      const isDir = ent.isDirectory();
      if (!needle || rel.toLowerCase().includes(needle)) {
        let size = null;
        let mtimeMs = null;
        if (!isDir) {
          try {
            const st = statSync(full);
            size = st.size;
            mtimeMs = Math.round(st.mtimeMs);
          } catch { continue; }
        }
        items.push({
          path: rel,
          name: ent.name,
          directory: isDir,
          ...(isDir ? {} : { size, mime_type: mimeForPath(full), mtime_ms: mtimeMs }),
        });
      }
      if (isDir && level < maxDepth) walk(full, level + 1);
    }
  }
  walk(top, 1);
  return {
    root: baseCwd,
    path: relative(baseCwd, top).replace(/\\/g, '/') || '.',
    items,
    truncated: items.length >= maxItems || scanned > 5000,
  };
}

export async function readImageVariant(targetPath, {
  baseCwd,
  allowedRoots = [],
  quality = 'view',
} = {}) {
  const { real, stat } = resolveAuthorizedFile(targetPath, { baseCwd, allowedRoots });
  const ext = extname(real).toLowerCase();
  if (!PREVIEW_IMAGE_MIMES[ext]) {
    throw Object.assign(new Error('目标文件不是受支持的图片格式'), { status: 415, code: 'NOT_AN_IMAGE' });
  }
  const relPath = isInside(baseCwd, real) ? relative(baseCwd, real).replace(/\\/g, '/') : basename(real);
  const sha256 = await sha256File(real);
  const mode = ['thumb', 'view', 'original'].includes(quality) ? quality : 'view';
  const MAX_ORIGINAL_INLINE_BYTES = 3 * 1024 * 1024;

  if (ext === '.svg') {
    const limit = mode === 'thumb' ? MAX_SVG_THUMB_BYTES : MAX_ORIGINAL_INLINE_BYTES;
    if (stat.size > limit) {
      throw Object.assign(new Error('SVG 文件过大，请改用原件下载链接。'), { status: 422, code: 'IMAGE_PREVIEW_FAILED' });
    }
    const buf = readFileSync(real);
    const probeLen = Math.min(buf.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        throw Object.assign(new Error('目标 SVG 文件内容无效，无法安全预览。'), { status: 422, code: 'INVALID_SVG_IMAGE' });
      }
    }
    const svgText = buf.toString('utf8');
    if (!/<svg\b/i.test(svgText)) {
      throw Object.assign(new Error('目标 SVG 文件缺少有效 <svg> 根节点。'), { status: 422, code: 'INVALID_SVG_IMAGE' });
    }
    const dims = parseSvgDimensions(svgText);
    return {
      kind: 'image',
      quality: 'original',
      path: relPath,
      name: basename(real),
      bytes: stat.size,
      delivered_bytes: buf.byteLength,
      mime_type: 'image/svg+xml',
      ...dims,
      sha256,
      data_url: `data:image/svg+xml;base64,${buf.toString('base64')}`,
    };
  }

  if (mode === 'original' && stat.size <= MAX_ORIGINAL_INLINE_BYTES && ext !== '.bmp') {
    const buf = readFileSync(real);
    const mime = IMAGE_MIMES[ext];
    return {
      kind: 'image',
      quality: 'original',
      path: relPath,
      name: basename(real),
      bytes: stat.size,
      delivered_bytes: buf.byteLength,
      mime_type: mime,
      sha256,
      data_url: `data:${mime};base64,${buf.toString('base64')}`,
    };
  }

  const py = findPythonBinary();
  const maxDim = mode === 'thumb' ? '480' : '1600';
  const q = mode === 'thumb' ? '78' : '86';
  try {
    const { stdout } = await execFileAsync(py, [EXTRACT_SCRIPT, 'image', real, maxDim, q, 'webp'], {
      encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 20000, windowsHide: true,
    });
    const parsed = JSON.parse(stdout);
    return {
      kind: 'image',
      quality: mode === 'original' ? 'view' : mode,
      ...(mode === 'original' ? { capped: true, hint: '原图超过 3 MB，已按 1600px 高清预览加载；完整原件请点下载按钮。' } : {}),
      path: relPath,
      name: basename(real),
      bytes: stat.size,
      delivered_bytes: parsed.bytes,
      mime_type: parsed.mime_type,
      width: parsed.width,
      height: parsed.height,
      original_width: parsed.original_width,
      original_height: parsed.original_height,
      sha256,
      data_url: `data:${parsed.mime_type};base64,${parsed.base64}`,
    };
  } catch {
    if (stat.size <= MAX_ORIGINAL_INLINE_BYTES && ext !== '.bmp') {
      const buf = readFileSync(real);
      const mime = IMAGE_MIMES[ext];
      return {
        kind: 'image',
        quality: 'original',
        path: relPath,
        name: basename(real),
        bytes: stat.size,
        delivered_bytes: buf.byteLength,
        mime_type: mime,
        sha256,
        data_url: `data:${mime};base64,${buf.toString('base64')}`,
      };
    }
    throw Object.assign(new Error('无法生成图片预览，请改用原件下载链接。'), { status: 422, code: 'IMAGE_PREVIEW_FAILED' });
  }
}

export async function readWorkspaceFile(targetPath, {
  baseCwd,
  allowedRoots = [],
  startLine = 1,
  maxLines = 220,
  maxChars = 16000,
  startPage = 1,
  maxPages = 10,
  maxImageDim = 1600,
} = {}) {
  const { real, stat } = resolveAuthorizedFile(targetPath, { baseCwd, allowedRoots });
  const ext = extname(real).toLowerCase();
  const relPath = isInside(baseCwd, real) ? relative(baseCwd, real).replace(/\\/g, '/') : basename(real);
  const sha256 = await sha256File(real);
  const baseMeta = {
    path: relPath,
    name: basename(real),
    bytes: stat.size,
    sha256,
    mime_type: mimeForPath(real),
  };

  // 1. Image path -> direct or PIL-optimized base64 for MCP ImageContent
  if (IMAGE_MIMES[ext]) {
    if (stat.size <= MAX_DIRECT_IMAGE_BYTES && ext !== '.bmp') {
      const buf = readFileSync(real);
      return {
        kind: 'image',
        ...baseMeta,
        image: {
          base64: buf.toString('base64'),
          mime_type: IMAGE_MIMES[ext],
          bytes: buf.byteLength,
          resized: false,
        },
      };
    }
    const py = findPythonBinary();
    const { stdout } = await execFileAsync(py, [EXTRACT_SCRIPT, 'image', real, String(Math.max(320, Math.min(2048, Number(maxImageDim) || 1600)))], {
      encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 20000, windowsHide: true,
    });
    const parsed = JSON.parse(stdout);
    return {
      kind: 'image',
      ...baseMeta,
      image: {
        base64: parsed.base64,
        mime_type: parsed.mime_type,
        bytes: parsed.bytes,
        width: parsed.width,
        height: parsed.height,
        original_width: parsed.original_width,
        original_height: parsed.original_height,
        resized: true,
      },
    };
  }

  // 2. PDF / DOCX / XLSX / PPTX deterministic local extraction (on-demand Python helper)
  if (DOC_MODES[ext]) {
    const mode = DOC_MODES[ext];
    const py = findPythonBinary();
    const args = mode === 'pdf'
      ? [EXTRACT_SCRIPT, 'pdf', real, String(Math.max(1, Number(startPage) || 1)), String(Math.max(1, Math.min(30, Number(maxPages) || 10)))]
      : [EXTRACT_SCRIPT, mode, real];
    let stdout;
    try {
      ({ stdout } = await execFileAsync(py, args, {
        encoding: 'utf8', maxBuffer: 12 * 1024 * 1024, timeout: 30000, windowsHide: true,
      }));
    } catch (err) {
      const msg = (err.stderr || err.message || '').trim();
      throw Object.assign(new Error(`解析 ${ext} 文档失败: ${msg.slice(0, 260)}`), { status: 422, code: 'DOC_EXTRACT_FAILED' });
    }
    const parsed = JSON.parse(stdout);
    const cleaned = redactSecrets(parsed.text || '');
    const charCap = Math.max(500, Math.min(40000, Number(maxChars) || 16000));
    const truncated = cleaned.length > charCap;
    return {
      kind: 'document',
      format: parsed.format || mode,
      ...baseMeta,
      ...(parsed.total_pages !== undefined ? {
        total_pages: parsed.total_pages,
        start_page: parsed.start_page,
        end_page: parsed.end_page,
        next_start_page: parsed.next_start_page ?? null,
        likely_scanned: Boolean(parsed.likely_scanned),
        ...(parsed.likely_scanned ? { hint: '该 PDF 提取文字极少，疑似扫描版/图片型 PDF；建议用 share 下载原件或委派给支持视觉的多模态模型处理。' } : {}),
      } : {}),
      ...(parsed.sheets !== undefined ? { sheets: parsed.sheets } : {}),
      ...(parsed.slides !== undefined ? { slides: parsed.slides } : {}),
      text: cleaned.slice(0, charCap),
      text_length: cleaned.length,
      truncated,
    };
  }

  // 3. Plain text / Markdown / Code direct UTF-8 read (zero subprocess, <1ms!)
  if (stat.size > MAX_TEXT_READ_BYTES) {
    throw Object.assign(new Error(`文本文件超过直读上限 (${Math.round(stat.size / 1024)} KB > 2048 KB)，请使用 share 获取原文件下载链接。`), {
      status: 413, code: 'FILE_TOO_LARGE_FOR_DIRECT_READ',
    });
  }
  const buf = readFileSync(real);
  // Reject binary blobs (NUL bytes in first 4 KB)
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i++) {
    if (buf[i] === 0) {
      throw Object.assign(new Error('该文件是二进制格式，不支持文本直读；请改用 action=share 获取原文件下载链接。'), {
        status: 415, code: 'BINARY_FILE_USE_SHARE',
      });
    }
  }
  const rawText = redactSecrets(buf.toString('utf8'));
  const allLines = rawText.split(/\r?\n/);
  const totalLines = allLines.length;
  const sLine = Math.max(1, Math.min(totalLines, Number(startLine) || 1));
  const lLimit = Math.max(1, Math.min(800, Number(maxLines) || 220));
  const charCap = Math.max(500, Math.min(48000, Number(maxChars) || 16000));

  const slice = [];
  let charCount = 0;
  let endLine = sLine - 1;
  for (let idx = sLine - 1; idx < Math.min(totalLines, sLine - 1 + lLimit); idx++) {
    const line = allLines[idx];
    if (slice.length > 0 && charCount + line.length + 1 > charCap) break;
    slice.push(line);
    charCount += line.length + 1;
    endLine = idx + 1;
  }
  const text = slice.join('\n');
  const truncated = endLine < totalLines;
  return {
    kind: 'text',
    ...baseMeta,
    total_lines: totalLines,
    start_line: sLine,
    end_line: endLine,
    next_start_line: truncated ? endLine + 1 : null,
    truncated,
    text,
  };
}

const ALLOWED_REMOTE_HOSTS = [
  /^files\.oaiusercontent\.com$/i,
  /^[a-z0-9-]+\.oaiusercontent\.com$/i,
  /^oaidalleapiprodscus\.blob\.core\.windows\.net$/i,
  /^[a-z0-9-]+\.blob\.core\.windows\.net$/i,
  /^storage\.googleapis\.com$/i,
];

function assertAllowedRemoteUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '')); }
  catch { throw Object.assign(new Error('远程文件 download_url 无效'), { status: 400, code: 'INVALID_REMOTE_URL' }); }
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('远程文件仅允许 HTTPS 下载地址'), { status: 400, code: 'INVALID_REMOTE_URL' });
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
    throw Object.assign(new Error('安全策略禁止从本机或 IP 地址拉取远程文件'), { status: 403, code: 'SSRF_BLOCKED' });
  }
  if (!ALLOWED_REMOTE_HOSTS.some(re => re.test(host))) {
    throw Object.assign(new Error(`远程文件主机不在允许清单内: ${host}`), { status: 403, code: 'REMOTE_HOST_NOT_ALLOWED' });
  }
  if (host.endsWith('.blob.core.windows.net') && !parsed.searchParams.has('sig')) {
    throw Object.assign(new Error('Azure Blob 远程链接必须携带有效签名参数'), { status: 403, code: 'REMOTE_HOST_NOT_ALLOWED' });
  }
  return parsed;
}

export async function receiveRemoteFile({
  downloadUrl,
  filename,
  projectCwd,
  targetDir = '.workbench-inbox',
  overwrite = false,
  fetchFn = fetch,
} = {}) {
  const parsedUrl = assertAllowedRemoteUrl(downloadUrl);
  const destDir = resolveAuthorizedFile(targetDir || '.workbench-inbox', {
    baseCwd: projectCwd,
    mustExist: false,
    allowDir: true,
  });
  mkdirSync(destDir, { recursive: true });

  const inferredName = filename
    || decodeURIComponent(basename(parsedUrl.pathname || '') || '')
    || 'received-file.bin';
  const { fullPath, filename: finalName } = uniqueTargetPath(destDir, inferredName, { overwrite });
  const tmpPath = fullPath + '.' + randomBytes(6).toString('hex') + '.tmp';

  let currentUrl = parsedUrl.href;
  let response;
  for (let hops = 0; hops < 4; hops++) {
    response = await fetchFn(currentUrl, { redirect: 'manual', signal: AbortSignal.timeout(45000) });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const loc = response.headers.get('location');
      void response.body?.cancel?.().catch(() => {});
      if (!loc) throw Object.assign(new Error('远程下载重定向缺少 Location'), { status: 502, code: 'REMOTE_DOWNLOAD_FAILED' });
      const next = assertAllowedRemoteUrl(new URL(loc, currentUrl).href);
      currentUrl = next.href;
      continue;
    }
    break;
  }
  if (!response?.ok || !response.body) {
    throw Object.assign(new Error(`远程文件下载失败 (HTTP ${response?.status ?? 'unknown'})`), { status: 502, code: 'REMOTE_DOWNLOAD_FAILED' });
  }
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_UPLOAD_BYTES) {
    void response.body.cancel().catch(() => {});
    throw Object.assign(new Error('远程文件超过 50 MB 落盘上限'), { status: 413, code: 'FILE_TOO_LARGE' });
  }

  try { resolveAuthorizedFile(destDir, { baseCwd: projectCwd, mustExist: false }); }
  catch (error) { void response.body.cancel().catch(() => {}); throw error; }
  const hash = createHash('sha256');
  let written = 0;
  const ws = createWriteStream(tmpPath, { flags: 'wx' });
  try {
    for await (const chunk of response.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      written += buf.byteLength;
      if (written > MAX_UPLOAD_BYTES) {
        throw Object.assign(new Error('远程文件流超过 50 MB 落盘上限'), { status: 413, code: 'FILE_TOO_LARGE' });
      }
      hash.update(buf);
      if (!ws.write(buf)) {
        await new Promise((res, rej) => {
          const onDrain = () => { ws.off('error', onErr); res(); };
          const onErr = e => { ws.off('drain', onDrain); rej(e); };
          ws.once('drain', onDrain);
          ws.once('error', onErr);
        });
      }
    }
    await new Promise((res, rej) => { ws.end(err => (err ? rej(err) : res())); });
    renameSync(tmpPath, fullPath);
  } catch (err) {
    ws.destroy();
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }

  const relPath = relative(projectCwd, fullPath).replace(/\\/g, '/');
  return {
    saved: true,
    filename: finalName,
    rel_path: relPath,
    bytes: written,
    sha256: hash.digest('hex'),
    mime_type: response.headers.get('content-type') || mimeForPath(fullPath),
  };
}

function escapeHtml(s) {
  return String(s ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatBytes(n) {
  const num = Number(n || 0);
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
  return `${(num / (1024 * 1024)).toFixed(2)} MB`;
}

export class FileTicketStore {
  #tickets = new Map();
  #publicBaseUrl;

  constructor({ publicBaseUrl = '' } = {}) {
    this.#publicBaseUrl = String(publicBaseUrl || '').trim().replace(/\/+$/, '');
  }

  #sweep(now = Date.now()) {
    for (const [token, entry] of this.#tickets) {
      if (now >= entry.expiresAt) this.#tickets.delete(token);
    }
    while (this.#tickets.size >= MAX_TICKETS) {
      const oldest = this.#tickets.keys().next().value;
      if (!oldest) break;
      this.#tickets.delete(oldest);
    }
  }

  #buildUrl(path) {
    return this.#publicBaseUrl ? this.#publicBaseUrl + path : null;
  }

  async createDownloadTicket(absPath, {
    displayName,
    projectId,
    relPath,
    ttlMs = DEFAULT_TICKET_TTL_MS,
    maxDownloads = 8,
  } = {}) {
    const stat = statSync(absPath);
    if (!stat.isFile()) throw Object.assign(new Error('只能为普通文件签发下载票据'), { status: 400, code: 'NOT_A_FILE' });
    if (stat.size > MAX_SHARE_BYTES) {
      throw Object.assign(new Error(`文件超过 80 MB 票据下载上限 (${formatBytes(stat.size)})`), { status: 413, code: 'FILE_TOO_LARGE' });
    }
    const sha256 = await sha256File(absPath);
    this.#sweep();
    const token = randomBytes(32).toString('hex');
    const safeName = sanitizeUploadFilename(displayName || basename(absPath), 'file.bin');
    const effTtl = Math.max(30_000, Math.min(MAX_TICKET_TTL_MS, Number(ttlMs) || DEFAULT_TICKET_TTL_MS));
    const expiresAt = Date.now() + effTtl;
    const entry = {
      kind: 'download',
      token,
      absPath,
      filename: safeName,
      relPath: relPath || safeName,
      projectId: projectId || 'local',
      bytes: stat.size,
      mimeType: mimeForPath(absPath),
      sha256,
      downloads: 0,
      maxDownloads: Math.max(1, Math.min(50, Number(maxDownloads) || 8)),
      createdAt: Date.now(),
      expiresAt,
    };
    this.#tickets.set(token, entry);
    const encodedName = encodeURIComponent(safeName);
    const downloadPath = `/f/${token}/${encodedName}`;
    const viewPath = `/f/${token}?view=1`;
    return {
      ticket_id: token.slice(0, 12),
      kind: 'download',
      filename: safeName,
      rel_path: entry.relPath,
      bytes: entry.bytes,
      mime_type: entry.mimeType,
      sha256,
      max_downloads: entry.maxDownloads,
      expires_at: expiresAt,
      ttl_seconds: Math.round(effTtl / 1000),
      download_path: downloadPath,
      download_url: this.#buildUrl(downloadPath),
      view_path: viewPath,
      view_url: this.#buildUrl(viewPath),
    };
  }

  createUploadTicket({
    projectId = 'local',
    projectName = 'local',
    projectCwd,
    targetDir = '.workbench-inbox',
    ttlMs = DEFAULT_TICKET_TTL_MS,
    maxFiles = 10,
  } = {}) {
    const destDir = resolveAuthorizedFile(targetDir || '.workbench-inbox', {
      baseCwd: projectCwd,
      mustExist: false,
      allowDir: true,
    });
    this.#sweep();
    const token = randomBytes(32).toString('hex');
    const effTtl = Math.max(60_000, Math.min(MAX_TICKET_TTL_MS, Number(ttlMs) || DEFAULT_TICKET_TTL_MS));
    const expiresAt = Date.now() + effTtl;
    const entry = {
      kind: 'upload',
      token,
      projectId,
      projectName,
      projectCwd,
      destDir,
      targetRelDir: relative(projectCwd, destDir).replace(/\\/g, '/') || '.',
      maxFiles: Math.max(1, Math.min(20, Number(maxFiles) || 10)),
      uploaded: [],
      createdAt: Date.now(),
      expiresAt,
    };
    this.#tickets.set(token, entry);
    const uploadPath = `/f/${token}`;
    return {
      ticket_id: token.slice(0, 12),
      token,
      kind: 'upload',
      project_id: projectId,
      project_name: projectName,
      target_dir: entry.targetRelDir,
      max_files: entry.maxFiles,
      max_file_bytes: MAX_UPLOAD_BYTES,
      expires_at: expiresAt,
      ttl_seconds: Math.round(effTtl / 1000),
      upload_path: uploadPath,
      upload_url: this.#buildUrl(uploadPath),
    };
  }

  get(token) {
    this.#sweep();
    return this.#tickets.get(token) || null;
  }

  statusByPrefix(ticketIdOrToken) {
    this.#sweep();
    const key = String(ticketIdOrToken || '').trim();
    if (!key) return null;
    for (const entry of this.#tickets.values()) {
      if (entry.token === key || entry.token.startsWith(key)) {
        return {
          ticket_id: entry.token.slice(0, 12),
          kind: entry.kind,
          expires_at: entry.expiresAt,
          ...(entry.kind === 'download'
            ? { filename: entry.filename, bytes: entry.bytes, sha256: entry.sha256, downloads: entry.downloads, max_downloads: entry.maxDownloads }
            : { project_id: entry.projectId, target_dir: entry.targetRelDir, uploaded: entry.uploaded, remaining_slots: Math.max(0, entry.maxFiles - entry.uploaded.length) }),
        };
      }
    }
    return null;
  }

  renderDownloadCardHtml(entry, reqPathBase) {
    const dlHref = `${reqPathBase}/${encodeURIComponent(entry.filename)}`;
    const inlineHref = `${dlHref}?inline=1`;
    const isPreviewable = entry.mimeType.startsWith('image/') || entry.mimeType === 'application/pdf' || entry.mimeType.startsWith('text/');
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(entry.filename)} · 文件下载</title>
<style>
  :root{color-scheme:light dark}
  body{font-family:system-ui,-apple-system,sans-serif;max-width:540px;margin:0 auto;padding:24px 16px;line-height:1.5;background:#f7f8fa;color:#111}
  .card{background:#fff;border:1px solid #e2e6ec;border-radius:14px;padding:20px;box-shadow:0 4px 16px rgba(0,0,0,.05)}
  h1{font-size:18px;margin:0 0 8px;word-break:break-all}
  .meta{font-size:13px;color:#57606a;margin:0 0 18px;word-break:break-all}
  .btn{display:block;text-align:center;padding:12px 16px;border-radius:10px;text-decoration:none;font-weight:600;margin-top:10px}
  .primary{background:#2563eb;color:#fff}.secondary{background:transparent;border:1px solid #6b7280;color:inherit}
  .preview{max-width:100%;border-radius:8px;margin:12px 0;border:1px solid #d0d7de}
  @media(prefers-color-scheme:dark){body{background:#111317;color:#eceff4}.card{background:#1b1f26;border-color:#2d333d;box-shadow:0 4px 16px rgba(0,0,0,.28)}.meta{color:#9aa4b2}.preview{border-color:#2d333d}}
</style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(entry.filename)}</h1>
    <p class="meta">大小：${escapeHtml(formatBytes(entry.bytes))}<br>类型：${escapeHtml(entry.mimeType)}<br>SHA-256：<code>${escapeHtml(entry.sha256.slice(0, 16))}…</code><br>有效期至：${escapeHtml(new Date(entry.expiresAt).toLocaleTimeString('zh-CN', { hour12: false }))}</p>
    ${entry.mimeType.startsWith('image/') ? `<img class="preview" src="${escapeHtml(inlineHref)}" alt="${escapeHtml(entry.filename)}">` : ''}
    <a class="btn primary" href="${escapeHtml(dlHref)}" download="${escapeHtml(entry.filename)}">下载原文件（逐字节保真）</a>
    ${isPreviewable ? `<a class="btn secondary" href="${escapeHtml(inlineHref)}" target="_blank" rel="noopener">浏览器内直接预览</a>` : ''}
  </div>
</body></html>`;
  }

  renderUploadPageHtml(entry) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>传文件到电脑 · ${escapeHtml(entry.projectName)}</title>
<style>
  :root{color-scheme:light dark}
  body{font-family:system-ui,-apple-system,sans-serif;max-width:540px;margin:0 auto;padding:24px 16px;line-height:1.5;background:#f7f8fa;color:#111}
  .card{background:#fff;border:1px solid #e2e6ec;border-radius:14px;padding:20px}
  h1{font-size:18px;margin:0 0 6px}.meta{font-size:13px;color:#57606a;margin:0 0 16px}
  .pick{display:block;width:100%;box-sizing:border-box;padding:14px;border:2px dashed #60a5fa;border-radius:12px;text-align:center;font-weight:600;cursor:pointer;margin-bottom:12px}
  input[type=file]{display:none}
  #status{font-size:14px;margin-top:12px}
  .row{padding:8px 0;border-top:1px solid #e5e7eb;font-size:13px;word-break:break-all}
  .ok{color:#16a34a}.err{color:#dc2626}.warn{color:#b45309}
  @media(prefers-color-scheme:dark){body{background:#111317;color:#eceff4}.card{background:#1b1f26;border-color:#2d333d}.meta{color:#9aa4b2}.row{border-color:#2d333d}.ok{color:#4ade80}.err{color:#f87171}.warn{color:#fbbf24}}
</style>
</head>
<body>
  <div class="card">
    <h1>上传文件到电脑项目</h1>
    <p class="meta">目标项目：<b>${escapeHtml(entry.projectName)}</b><br>保存目录：<code>${escapeHtml(entry.targetRelDir)}</code>（单文件 ≤ 50 MB，最多 ${entry.maxFiles} 个）</p>
    <label class="pick">选择照片、PDF 或其他文件<input id="fi" type="file" multiple></label>
    <p id="slots"></p><div id="status" role="status">等待选择文件…</div>
    <div id="list"></div>
  </div>
  <script>
    const fi = document.getElementById('fi');
    let left = ${entry.maxFiles - entry.uploaded.length};
    const slots = document.getElementById('slots');
    const showSlots = () => {
      slots.textContent = left ? '还可上传 ' + left + ' 个文件' : '名额已用完，请回到原对话核对回执。';
      fi.disabled = left === 0;
    };
    showSlots();
    const status = document.getElementById('status');
    const list = document.getElementById('list');
    fi.addEventListener('change', async () => {
      const files = [...fi.files];
      if (!files.length) return;
      if (files.length > left) {
        status.textContent = '已选 ' + files.length + ' 个，剩余 ' + left + ' 个名额。未上传，请重新选择。';
        fi.value = '';
        return;
      }
      fi.disabled = true;
      let okCount = 0;
      let failCount = 0;
      let unknownCount = 0;
      for (const f of files) {
        status.textContent = '正在上传 ' + f.name + ' (' + Math.ceil(f.size / 1024) + ' KB)...';
        let outcome = 'unknown';
        let rowClass = 'warn';
        let rowText = '';
        try {
          const res = await fetch(location.pathname, {
            method: 'POST',
            headers: {
              'Content-Type': f.type || 'application/octet-stream',
              'X-Filename': encodeURIComponent(f.name),
            },
            body: f,
          });
          const raw = await res.text();
          let data = null;
          if (raw) {
            try { data = JSON.parse(raw); } catch {}
          }
          if (res.status === 409 && data?.error?.code === 'MAX_FILES_REACHED') left = 0;
          if (res.ok) {
            if (data?.saved === true && typeof data.rel_path === 'string' && data.rel_path.trim()
              && data.bytes === f.size && typeof data.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(data.sha256)) {
              outcome = 'ok';
              rowClass = 'ok';
              rowText = '已保存：' + data.rel_path + ' (' + data.bytes + ' B, sha256:' + data.sha256.slice(0, 12) + ')';
            } else {
              outcome = 'unknown';
              rowClass = 'warn';
              rowText = '结果待核对（' + f.name + '）：服务端回执格式异常，请回到对话确认是否已保存';
            }
          } else if ([502, 503, 504, 520, 521, 522, 523, 524].includes(res.status)) {
            outcome = 'unknown';
            rowClass = 'warn';
            rowText = '结果待核对（' + f.name + '）：代理或网关异常（HTTP ' + res.status + '），请回到对话确认是否已保存';
          } else {
            const plain = raw && !/^\\s*</.test(raw) ? raw.trim().slice(0, 120) : '';
            const reason = data?.error?.message || plain || ('HTTP ' + res.status);
            outcome = 'fail';
            rowClass = 'err';
            rowText = '失败（' + f.name + '）：' + reason;
          }
        } catch (e) {
          outcome = 'unknown';
          rowClass = 'warn';
          rowText = '结果待核对（' + f.name + '）：连接中断（' + (e?.message || '网络异常') + '），请回到对话确认是否已保存';
        }
        if (outcome === 'ok') okCount++;
        else if (outcome === 'fail') failCount++;
        else unknownCount++;
        const div = document.createElement('div');
        div.className = 'row ' + rowClass;
        div.textContent = rowText;
        list.prepend(div);
      }
      if (failCount === 0 && unknownCount === 0) {
        status.textContent = '全部上传成功（' + okCount + ' 个文件），可回到对话让 AI 处理刚传的文件。';
      } else if (okCount === 0 && unknownCount === 0) {
        status.textContent = '上传失败（' + failCount + ' 个文件均未保存），请查看下方原因后重试。';
      } else if (okCount === 0 && failCount === 0) {
        status.textContent = '上传结果待核对（' + unknownCount + ' 个文件），请回到对话确认是否已保存。';
      } else {
        const parts = [];
        if (okCount > 0) parts.push('成功 ' + okCount + ' 个');
        if (failCount > 0) parts.push('失败 ' + failCount + ' 个');
        if (unknownCount > 0) parts.push('结果待核对 ' + unknownCount + ' 个');
        const suffix = unknownCount > 0
          ? '，请查看下方记录并回到对话核对。'
          : '，请查看下方记录后重试失败文件。';
        status.textContent = (okCount > 0 && unknownCount === 0 ? '部分上传成功（' : '上传结束（') + parts.join('，') + '）' + suffix;
      }
      fi.value = '';
      left = Math.max(0, left - okCount);
      if (unknownCount) {
        slots.textContent = '已暂停。先在原对话查询上传回执，避免重复提交。';
      } else showSlots();
    });
  </script>
</body></html>`;
  }

  async handleHttp(request, response, reqUrl) {
    const match = /^\/f\/([a-f0-9]{64})(?:\/([^/]{1,200}))?$/.exec(reqUrl.pathname);
    if (!match) return false;
    const token = match[1];
    const entry = this.get(token);
    if (!entry) {
      response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('文件票据不存在或已过期');
      return true;
    }

    const commonSecHeaders = {
      'Cache-Control': 'no-store, private, max-age=0',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    };

    if (entry.kind === 'download') {
      if (!['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(405, { ...commonSecHeaders, Allow: 'GET, HEAD' });
        response.end('Method Not Allowed');
        return true;
      }
      if (reqUrl.searchParams.get('view') === '1' && request.method === 'GET') {
        const html = this.renderDownloadCardHtml(entry, `/f/${token}`);
        response.writeHead(200, {
          ...commonSecHeaders,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        });
        response.end(html);
        return true;
      }
      const { stat } = resolveAuthorizedFile(entry.absPath, { baseCwd: dirname(entry.absPath) });
      if (request.method === 'GET') {
        if (entry.downloads >= entry.maxDownloads) {
          response.writeHead(410, { ...commonSecHeaders, 'Content-Type': 'text/plain; charset=utf-8' });
          response.end('该下载票据已达最大下载次数，请重新生成');
          return true;
        }
        entry.downloads++;
      }
      const inline = reqUrl.searchParams.get('inline') === '1';
      const fallbackName = entry.filename.replace(/[^\x20-\x7e]|["\\%]/g, '_');
      const encodedName = encodeURIComponent(entry.filename)
        .replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
      const disp = `${inline ? 'inline' : 'attachment'}; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`;
      const rangeHeader = request.headers.range;
      let start = 0;
      let end = stat.size - 1;
      let status = 200;
      const headers = {
        ...commonSecHeaders,
        'Content-Type': entry.mimeType,
        'Content-Disposition': disp,
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Accept-Ranges': 'bytes',
        'X-File-SHA256': entry.sha256,
        'ETag': `"${entry.sha256.slice(0, 32)}"`,
        ...(entry.mimeType === 'image/svg+xml' ? { 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" } : {}),
      };
      if (rangeHeader && stat.size > 0) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
        if (m) {
          start = m[1] ? Number(m[1]) : 0;
          end = m[2] ? Math.min(stat.size - 1, Number(m[2])) : stat.size - 1;
          if (start >= 0 && start <= end && end < stat.size) {
            status = 206;
            headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
          } else {
            response.writeHead(416, { ...commonSecHeaders, 'Content-Range': `bytes */${stat.size}` });
            response.end();
            return true;
          }
        }
      }
      headers['Content-Length'] = String(stat.size === 0 ? 0 : (end - start + 1));
      response.writeHead(status, headers);
      if (request.method === 'HEAD' || stat.size === 0) {
        response.end();
        return true;
      }
      await new Promise((done, fail) => {
        const stream = createReadStream(entry.absPath, { start, end });
        stream.on('error', fail);
        response.once('finish', done);
        response.once('close', done);
        stream.pipe(response);
      });
      return true;
    }

    // Upload ticket: GET -> mobile HTML page; POST -> streaming binary save
    if (entry.kind === 'upload') {
      if (request.method === 'GET') {
        const html = this.renderUploadPageHtml(entry);
        response.writeHead(200, {
          ...commonSecHeaders,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
        });
        response.end(html);
        return true;
      }
      if (request.method === 'POST') {
        if (entry.uploaded.length >= entry.maxFiles) {
          response.writeHead(409, { ...commonSecHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: { code: 'MAX_FILES_REACHED', message: '该上传票据已达最大文件数上限' } }));
          return true;
        }
        const declaredLen = Number(request.headers['content-length'] || 0);
        if (declaredLen > MAX_UPLOAD_BYTES) {
          response.writeHead(413, { ...commonSecHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: { code: 'FILE_TOO_LARGE', message: '文件超过 50 MB 上限' } }));
          return true;
        }
        let rawName = request.headers['x-filename'] || 'mobile-upload.bin';
        try { rawName = decodeURIComponent(String(rawName)); } catch {}
        resolveAuthorizedFile(entry.destDir, { baseCwd: entry.projectCwd, mustExist: false });
        mkdirSync(entry.destDir, { recursive: true });
        let { fullPath, filename: finalName } = uniqueTargetPath(entry.destDir, rawName, { overwrite: false });
        const tmpPath = fullPath + '.' + randomBytes(6).toString('hex') + '.tmp';
        const hash = createHash('sha256');
        let written = 0;
        const ws = createWriteStream(tmpPath, { flags: 'wx' });
        try {
          for await (const chunk of request) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            written += buf.byteLength;
            if (written > MAX_UPLOAD_BYTES) {
              throw Object.assign(new Error('上传流超过 50 MB 上限'), { status: 413, code: 'FILE_TOO_LARGE' });
            }
            hash.update(buf);
            if (!ws.write(buf)) {
        await new Promise((res, rej) => {
          const onDrain = () => { ws.off('error', onErr); res(); };
          const onErr = e => { ws.off('drain', onDrain); rej(e); };
          ws.once('drain', onDrain);
          ws.once('error', onErr);
        });
      }
          }
          await new Promise((res, rej) => { ws.end(err => (err ? rej(err) : res())); });
          // Reconcile simultaneous tabs after the last await, in this single writer.
          if (entry.uploaded.length >= entry.maxFiles) {
            throw Object.assign(new Error('上传名额已用完，请核对原对话回执'), { status: 409, code: 'MAX_FILES_REACHED' });
          }
          ({ fullPath, filename: finalName } = uniqueTargetPath(entry.destDir, rawName, { overwrite: false }));
          renameSync(tmpPath, fullPath);
        } catch (err) {
          ws.destroy();
          try { unlinkSync(tmpPath); } catch {}
          response.writeHead(err.status || 500, { ...commonSecHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: { code: err.code || 'UPLOAD_FAILED', message: err.message } }));
          return true;
        }
        const relPath = relative(entry.projectCwd, fullPath).replace(/\\/g, '/');
        const receipt = {
          filename: finalName,
          rel_path: relPath,
          bytes: written,
          sha256: hash.digest('hex'),
          uploaded_at: Date.now(),
        };
        entry.uploaded.push(receipt);
        response.writeHead(200, { ...commonSecHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ saved: true, ...receipt }));
        return true;
      }
      response.writeHead(405, { ...commonSecHeaders, Allow: 'GET, POST' });
      response.end('Method Not Allowed');
      return true;
    }
    return false;
  }
}
