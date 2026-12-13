import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { samePath } from './agents.mjs';
import { inspectDshSessionFileSync } from './dsh-history.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DSH_ID_RE = /^(?:session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[a-z0-9][a-z0-9_-]{7,79}$/i;
const NATIVE_ID_RE = /^(agy-ide|agy-cli|codex-native|dsh-native)-([a-z0-9][a-z0-9-]{7,79})$/i;
const MAX_READ_BYTES = 16 * 1024 * 1024;
const HEAD_PROBE_BYTES = 32 * 1024;
const TAIL_PROBE_BYTES = 32 * 1024;

let codexRolloutCache = { home: '', expires: 0, map: new Map() };
const fileMetaCache = new Map();
const MAX_FILE_META_CACHE = 400;

function getCachedFileMeta(filePath, mtimeMs, size, compute) {
  const cached = fileMetaCache.get(filePath);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached.value;
  const value = compute();
  if (fileMetaCache.size >= MAX_FILE_META_CACHE) fileMetaCache.clear();
  fileMetaCache.set(filePath, { mtimeMs, size, value });
  return value;
}

/**
 * Determine which official AGY app-data-dir owns a given native conversation UUID.
 * When a UUID exists in both antigravity and antigravity-cli (e.g., older shadow summary),
 * picks the directory whose conversation .db/.pb file has the newest mtimeMs so live
 * history and prompt cache are never downgraded to a stale copy.
 */
export function detectAgyNativeAppDataDir(nativeId, env = process.env) {
  if (!nativeId || typeof nativeId !== 'string') return undefined;
  const home = env.USERPROFILE || env.HOME || homedir();
  let best = null;
  for (const appDataDir of ['antigravity-cli', 'antigravity']) {
    const base = join(home, '.gemini', appDataDir, 'conversations', nativeId);
    for (const ext of ['.db', '.pb']) {
      try {
        const st = statSync(base + ext);
        if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) {
          best = { appDataDir, mtimeMs: st.mtimeMs };
        }
      } catch {}
    }
  }
  return best?.appDataDir;
}

function decodeWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let uris = [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) uris = parsed;
  } catch {
    if (raw.startsWith('file://')) uris = [raw];
  }
  for (const uri of uris) {
    if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
    try {
      const localPath = fileURLToPath(uri).replace(/[\\/]+$/, '');
      if (localPath && existsSync(localPath) && statSync(localPath).isDirectory()) return localPath;
    } catch {}
  }
  return null;
}

function parseSqliteTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return 0;
  // Normalize "2026-12-07 15:29:20.123456+00:00" -> ISO 8601 for reliable Date.parse
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const trimmed = normalized.replace(/(\.\d{3})\d+/, '$1');
  const ts = Date.parse(trimmed);
  return Number.isFinite(ts) ? ts : 0;
}

function scanAgySummaryDb(appRootDir, source, existingNatives, projects, limit) {
  const dbPath = join(appRootDir, 'conversation_summaries.db');
  if (!existsSync(dbPath)) return null;
  const convDir = join(appRootDir, 'conversations');
  let db;
  try {
    db = new DatabaseSync(dbPath, { open: true, readOnly: true, readBigInts: true });
    const rows = db.prepare(`
      SELECT conversation_id, title, workspace_uris, status, project_id,
             step_count, last_modified_time, app_data_dir
      FROM conversation_summaries
      WHERE nesting_depth = 0 AND killed = 0
      ORDER BY last_modified_time DESC
      LIMIT ?
    `).all(BigInt(Math.max(limit * 2, 40)));
    const out = [];
    for (const row of rows) {
      const uuid = String(row.conversation_id || '').toLowerCase();
      if (!UUID_RE.test(uuid) || existingNatives.has(uuid)) continue;
      const hasStore = existsSync(join(convDir, uuid + '.db')) || existsSync(join(convDir, uuid + '.pb'));
      const brainTarget = agyTranscriptPath(join(appRootDir, 'brain'), uuid);
      if (!hasStore && !brainTarget) continue;
      const inferredCwd = decodeWorkspaceUris(row.workspace_uris);
      const matchedProject = matchProject(inferredCwd, projects);
      const statusStr = String(row.status || '').toUpperCase();
      const runState = statusStr.includes('RUNNING') || statusStr.includes('IN_PROGRESS') ? 'running' : 'idle';
      const lastTaskAt = parseSqliteTimestampMs(row.last_modified_time) || (brainTarget ? Math.round(brainTarget.stat.mtimeMs) : null);
      const title = extractTitle(String(row.title || ''))
        || `${source === 'agy-ide' ? 'AGY IDE' : 'AGY CLI'} 对话 (${uuid.slice(0, 8)})`;
      const appDataDir = String(row.app_data_dir || (source === 'agy-ide' ? 'antigravity' : 'antigravity-cli'));
      out.push({
        session_id: `${source}-${uuid}`,
        project_id: matchedProject?.id ?? null,
        agent: 'agy',
        title,
        cwd: matchedProject?.cwd ?? inferredCwd ?? null,
        active_task_id: null,
        context_usage: null,
        model: null,
        run_state: runState,
        last_task_at: lastTaskAt,
        native_session_id: uuid,
        source,
        app_data_dir: appDataDir,
        ide_visible: appDataDir === 'antigravity',
        step_count: Number(row.step_count || 0),
        native_only: true,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch {}
  }
}

export function parseNativeSessionId(id) {
  const match = typeof id === 'string' ? NATIVE_ID_RE.exec(id) : null;
  if (!match) return null;
  const source = match[1].toLowerCase();
  const native = match[2].toLowerCase();
  const agent = source.startsWith('agy-') ? 'agy' : source === 'codex-native' ? 'codex' : 'dsh';
  if (agent !== 'dsh' && !UUID_RE.test(native)) return null;
  if (agent === 'dsh' && !DSH_ID_RE.test(native)) return null;
  return { source, agent, native };
}

export function extractTitle(text) {
  if (typeof text !== 'string') return '';
  const cleaned = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<\/?(?:USER_REQUEST|USER_SETTINGS_CHANGE|ADDITIONAL_METADATA|SYSTEM_MESSAGE)[^>]*>/gi, '')
    .replace(/^\s*<[A-Za-z0-9_:-]+>\s*$/gm, '')
    .replace(/^\s*<\/[A-Za-z0-9_:-]+>\s*$/gm, '');
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.replace(/^\s*[#>*\-]+\s*/, '').replace(/\s+/g, ' ').trim();
    if (line) return line.slice(0, 80);
  }
  return '';
}

function cleanAgyUserContent(text) {
  return String(text || '')
    .replace(/^\s*<USER_REQUEST>\s*/i, '')
    .replace(/\s*<\/USER_REQUEST>\s*$/i, '')
    .trim();
}

export function parseAgyTranscript(text, mtimeMs = 0) {
  const messages = [];
  let title = '';
  let updatedAt = 0;
  let model = null;
  let contextUsage = null;
  let lastType = '';
  let lastStatus = '';

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    lastType = entry.type || lastType;
    lastStatus = entry.status || lastStatus;
    const ts = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : NaN;
    if (Number.isFinite(ts) && ts > updatedAt) updatedAt = ts;
    if (entry.type === 'USER_INPUT' && typeof entry.content === 'string' && entry.content.trim()) {
      const cleaned = cleanAgyUserContent(entry.content);
      if (cleaned) {
        messages.push({ role: 'user', text: cleaned });
        if (!title) title = extractTitle(cleaned);
      }
    } else if (entry.type === 'PLANNER_RESPONSE') {
      if (typeof entry.model === 'string' && entry.model) model = entry.model;
      const used = (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
      if (used > 0) {
        contextUsage = { used, size: null, percent: null, warning: false, updated_at: (Number.isFinite(ts) ? ts : updatedAt) || mtimeMs || null };
      }
      if (typeof entry.content === 'string' && entry.content.trim()) {
        messages.push({ role: 'assistant', text: entry.content });
      }
    }
  }
  const activeStatus = ['RUNNING', 'IN_PROGRESS', 'PENDING'].includes(String(lastStatus).toUpperCase());
  const recentTurn = mtimeMs > 0 && (Date.now() - mtimeMs) < 10_000 && lastType === 'USER_INPUT';
  const runState = activeStatus || recentTurn ? 'running' : 'idle';
  return { messages, title, updatedAt: updatedAt || null, model, contextUsage, runState };
}

function readSliceUtf8(file, offset, length) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    if (!size) return { text: '', size: 0 };
    const start = Math.max(0, Math.min(offset, size));
    const len = Math.min(length, size - start);
    if (!len) return { text: '', size };
    const buf = Buffer.allocUnsafe(len);
    const read = readSync(fd, buf, 0, len, start);
    return { text: buf.subarray(0, read).toString('utf8'), size };
  } finally { closeSync(fd); }
}

function readTailUtf8(file, maxBytes = MAX_READ_BYTES) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    if (!size) return '';
    if (size <= maxBytes) return readFileSync(fd, 'utf8');
    const buf = Buffer.allocUnsafe(maxBytes);
    const read = readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const chunk = buf.subarray(0, read).toString('utf8');
    const nl = chunk.indexOf('\n');
    return nl >= 0 ? chunk.slice(nl + 1) : chunk;
  } finally { closeSync(fd); }
}

function matchProject(cwd, projects = []) {
  if (!cwd || !projects?.length) return null;
  return projects.find(p => p?.cwd && samePath(p.cwd, cwd)) || null;
}

function inferCwdFromAgyText(text) {
  if (!text) return null;
  const patterns = [
    /Command Working Directory:\s*([A-Za-z]:[\\/][^\r\n"`<>|]+|\/[^\r\n"`<>|]+)/i,
    /Active Workspaces:\s*(?:\r?\n)+\s*-\s*([A-Za-z]:[\\/][^\r\n"`<>|]+|\/[^\r\n"`<>|]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m?.[1]) {
      const candidate = m[1].trim().replace(/[\\/]+$/, '');
      try { if (existsSync(candidate) && statSync(candidate).isDirectory()) return candidate; } catch {}
    }
  }
  return null;
}

function inferProjectFromText(text, projects = []) {
  if (!text || !projects?.length) return null;
  const normalized = text.replaceAll('\\\\', '\\').replaceAll('\\', '/').toLowerCase();
  let best = null;
  for (const project of projects) {
    if (!project?.cwd) continue;
    const needle = project.cwd.replaceAll('\\', '/').toLowerCase();
    if (normalized.includes(needle) && (!best || needle.length > best.cwd.length)) {
      best = project;
    }
  }
  return best;
}

function agyTranscriptPath(brainDir, uuid) {
  const logsDir = join(brainDir, uuid, '.system_generated', 'logs');
  const full = join(logsDir, 'transcript_full.jsonl');
  try {
    const st = statSync(full);
    if (st.isFile() && st.size > 0) return { path: full, stat: st };
  } catch {}
  const compact = join(logsDir, 'transcript.jsonl');
  try {
    const st = statSync(compact);
    if (st.isFile() && st.size > 0) return { path: compact, stat: st };
  } catch {}
  return null;
}

function scanAgyBrain(brainDir, source, existingNatives, projects, limit, inferProject) {
  if (!existsSync(brainDir)) return [];
  const entries = [];
  for (const dirent of readdirSync(brainDir, { withFileTypes: true })) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink() || !UUID_RE.test(dirent.name)) continue;
    const uuid = dirent.name.toLowerCase();
    if (existingNatives.has(uuid)) continue;
    const target = agyTranscriptPath(brainDir, dirent.name);
    if (!target) continue;
    entries.push({ uuid, transcript: target.path, mtimeMs: Math.round(target.stat.mtimeMs), size: target.stat.size });
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = [];
  for (const item of entries.slice(0, limit)) {
    const parsed = getCachedFileMeta(item.transcript, item.mtimeMs, item.size, () => {
      let head = '';
      let tail = '';
      try {
        head = readSliceUtf8(item.transcript, 0, HEAD_PROBE_BYTES).text;
        if (item.size > HEAD_PROBE_BYTES) {
          const rawTail = readSliceUtf8(item.transcript, Math.max(0, item.size - TAIL_PROBE_BYTES), TAIL_PROBE_BYTES).text;
          const nl = rawTail.indexOf('\n');
          tail = nl >= 0 ? rawTail.slice(nl + 1) : rawTail;
        }
      } catch {}
      const parsedHead = parseAgyTranscript(head, item.mtimeMs);
      const parsedTail = tail ? parseAgyTranscript(tail, item.mtimeMs) : parsedHead;
      return {
        title: parsedHead.title,
        contextUsage: parsedTail.contextUsage ?? parsedHead.contextUsage,
        model: parsedTail.model ?? parsedHead.model ?? null,
        runState: parsedTail.runState,
        inferredCwd: inferCwdFromAgyText(head),
        headSample: head.slice(0, 4096),
      };
    });
    const matchedProject = matchProject(parsed.inferredCwd, projects) ?? (inferProject ? inferProjectFromText(parsed.headSample, projects) : null);
    const appDataDir = source === 'agy-ide' ? 'antigravity' : 'antigravity-cli';
    out.push({
      session_id: `${source}-${item.uuid}`,
      project_id: matchedProject?.id ?? null,
      agent: 'agy',
      title: parsed.title || `${source === 'agy-ide' ? 'AGY IDE' : 'AGY CLI'} 对话 (${item.uuid.slice(0, 8)})`,
      cwd: matchedProject?.cwd ?? parsed.inferredCwd ?? null,
      active_task_id: null,
      context_usage: parsed.contextUsage,
      model: parsed.model,
      run_state: parsed.runState,
      last_task_at: item.mtimeMs,
      native_session_id: item.uuid,
      source,
      app_data_dir: appDataDir,
      ide_visible: appDataDir === 'antigravity',
      native_only: true,
    });
  }
  return out;
}

function getCodexRolloutMap(codexHome, requested) {
  const now = Date.now();
  if (codexRolloutCache.home === codexHome && codexRolloutCache.expires > now &&
      (!requested || codexRolloutCache.map.has(requested))) {
    return codexRolloutCache.map;
  }
  const sessionsRoot = join(codexHome, 'sessions');
  const map = new Map();
  if (existsSync(sessionsRoot)) {
    const files = [];
    const walk = (dir, depth) => {
      let items = [];
      try { items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => b.name.localeCompare(a.name)); } catch { return; }
      for (const item of items) {
        if (files.length >= 120) return;
        const full = join(dir, item.name);
        if (item.isDirectory() && !item.isSymbolicLink() && depth < 3) walk(full, depth + 1);
        else if (item.isFile() && item.name.endsWith('.jsonl')) {
          const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(item.name);
          if (match) files.push({ uuid: match[1].toLowerCase(), path: full });
        }
      }
    };
    walk(sessionsRoot, 0);
    for (const file of files) {
      if (!map.has(file.uuid)) map.set(file.uuid, file.path);
    }
  }
  codexRolloutCache = { home: codexHome, expires: now + 15_000, map };
  return map;
}

export function parseCodexTurnEvidence(content, { turnId, startedAt, finishedAt } = {}) {
  // A legacy task has no stored turn id. Only use a single completed turn within its execution window.
  if (!turnId && !(Number.isFinite(startedAt) && Number.isFinite(finishedAt))) return null;
  let current;
  const matches = [];
  for (const line of content.split(/\r?\n/)) {
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const p = row?.payload;
    if (!p) continue;
    if (row.type === 'event_msg' && p.type === 'task_started') {
      current = { id: p.turn_id, messages: [] };
    } else if (row.type === 'turn_context' && typeof p.turn_id === 'string') {
      if (current?.id !== p.turn_id) current = { id: p.turn_id, messages: [] };
      current.at ??= Date.parse(row.timestamp);
      const effort = p.reasoning_effort ?? p.effort ?? p.collaboration_mode?.settings?.reasoning_effort;
      current.runtime = {
        model: typeof p.model === 'string' && p.model ? p.model : null,
        reasoning_effort: typeof effort === 'string' && effort ? effort : null,
        source: 'codex_turn_context',
      };
    } else if (current && row.type === 'response_item' && p.type === 'message' && p.role === 'assistant') {
      const text = (p.content ?? []).filter(item => item.type === 'output_text' && typeof item.text === 'string')
        .map(item => item.text).join('');
      if (text.trim()) current.messages.push({ phase: p.phase, text });
    } else if (current && row.type === 'event_msg' && p.type === 'task_complete' && p.turn_id === current.id) {
      if (turnId ? turnId === current.id
        : current.at >= startedAt && Date.parse(row.timestamp) <= finishedAt) matches.push(current);
      current = null;
    }
  }
  if (matches.length !== 1) return null;
  const { runtime, messages } = matches[0];
  return {
    ...(runtime?.model || runtime?.reasoning_effort ? { runtime } : {}),
    final: messages.findLast(item => item.phase === 'final_answer')?.text ?? null,
    output: messages.map(item => item.text).join('\n\n'),
  };
}

export function readCodexTurnEvidence(native, { rolloutPath, env = process.env, ...match } = {}) {
  if (typeof native !== 'string' || !UUID_RE.test(native)) return null;
  try {
    const home = env.USERPROFILE || env.HOME || homedir();
    const codexHome = env.WORKBENCH_CODEX_HOME || env.CODEX_HOME || join(home, '.codex');
    const file = rolloutPath || getCodexRolloutMap(codexHome, native.toLowerCase()).get(native.toLowerCase());
    if (!file) return null;
    return parseCodexTurnEvidence(readTailUtf8(file, 2 * 1024 * 1024), match);
  } catch { return null; }
}

function parseCodexRollout(text, mtimeMs = 0) {
  const messages = [];
  let cwd = null;
  let model = null;
  let reasoningEffort = null;
  let approvalPolicy = null;
  let sandboxPolicy = null;
  let contextWindow = null;
  let contextUsage = null;
  let lastTaskEvent = '';
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'session_meta' && entry.payload) {
      if (typeof entry.payload.cwd === 'string') cwd = entry.payload.cwd;
      if (Number.isFinite(entry.payload.context_window)) contextWindow = entry.payload.context_window;
      if (typeof entry.payload.model === 'string') model = entry.payload.model;
    } else if (entry.type === 'turn_context' && entry.payload) {
      if (typeof entry.payload.cwd === 'string') cwd = entry.payload.cwd;
      if (typeof entry.payload.model === 'string') model = entry.payload.model;
      const eff = entry.payload.reasoning_effort ?? entry.payload.effort ?? entry.payload.collaboration_mode?.settings?.reasoning_effort;
      if (typeof eff === 'string' && eff) reasoningEffort = eff;
      if (typeof entry.payload.approval_policy === 'string') approvalPolicy = entry.payload.approval_policy;
      const sb = typeof entry.payload.sandbox_policy === 'string'
        ? entry.payload.sandbox_policy : entry.payload.sandbox_policy?.type;
      if (typeof sb === 'string') sandboxPolicy = sb;
    } else if (entry.type === 'event_msg' && entry.payload) {
      if (entry.payload.type === 'task_started' || entry.payload.type === 'task_complete') lastTaskEvent = entry.payload.type;
      if (entry.payload.type === 'user_message' && typeof entry.payload.message === 'string' && entry.payload.message.trim()) {
        messages.push({ role: 'user', text: entry.payload.message });
      } else if (entry.payload.type === 'agent_message' && typeof entry.payload.message === 'string' && entry.payload.message.trim()) {
        messages.push({ role: 'assistant', text: entry.payload.message });
      } else if (entry.payload.type === 'token_count' && entry.payload.info) {
        const used = entry.payload.info.last_token_usage?.total_tokens ?? entry.payload.info.total_token_usage?.total_tokens;
        const size = entry.payload.info.model_context_window ?? contextWindow;
        if (Number.isFinite(used)) {
          contextUsage = { used, size: Number.isFinite(size) ? size : null,
            percent: size ? Math.round((used / size) * 100) : null, warning: Boolean(size && used / size >= 0.75),
            updated_at: Date.parse(entry.timestamp || '') || mtimeMs || null };
        }
      }
    } else if (entry.type === 'response_item' && entry.payload?.type === 'message') {
      const role = entry.payload.role;
      if (role === 'user' || role === 'assistant') {
        const textOut = (entry.payload.content || [])
          .filter(part => typeof part?.text === 'string' && part.text.trim())
          .map(part => part.text).join('\n');
        if (textOut) messages.push({ role, text: textOut });
      }
    }
  }
  const runState = lastTaskEvent === 'task_started' || (mtimeMs > 0 && Date.now() - mtimeMs < 10_000) ? 'running' : 'idle';
  return { cwd, model, reasoningEffort, approvalPolicy, sandboxPolicy, contextUsage, messages, runState };
}

function scanCodexIndex(codexHome, existingNatives, projects, limit) {
  const indexFile = join(codexHome, 'session_index.jsonl');
  if (!existsSync(indexFile)) return [];
  const latest = new Map();
  let text = '';
  try { text = readTailUtf8(indexFile, 2 * 1024 * 1024); } catch { return []; }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let item;
    try { item = JSON.parse(line); } catch { continue; }
    if (typeof item?.id !== 'string' || !UUID_RE.test(item.id)) continue;
    const uuid = item.id.toLowerCase();
    if (existingNatives.has(uuid)) continue;
    const ts = Date.parse(item.updated_at || '') || 0;
    const prev = latest.get(uuid);
    if (!prev || ts >= prev.last_task_at) {
      latest.set(uuid, {
        session_id: `codex-native-${uuid}`,
        project_id: null,
        agent: 'codex',
        title: extractTitle(item.thread_name) || `Codex (${uuid.slice(0, 8)})`,
        cwd: null,
        active_task_id: null,
        context_usage: null,
        model: null,
        run_state: 'idle',
        last_task_at: ts || null,
        native_session_id: uuid,
        source: 'codex-native',
        native_only: true,
      });
    }
  }
  const sorted = [...latest.values()]
    .sort((a, b) => (b.last_task_at || 0) - (a.last_task_at || 0))
    .slice(0, limit);
  // An index append can precede the 15s directory cache expiry. Refresh at most
  // once for this list, never once per matching historical row.
  const rollouts = getCodexRolloutMap(codexHome, sorted[0]?.native_session_id);
  for (const entry of sorted) {
    const rolloutPath = rollouts.get(entry.native_session_id);
    if (!rolloutPath) continue;
    try {
      const st = statSync(rolloutPath);
      const cached = getCachedFileMeta(rolloutPath, Math.round(st.mtimeMs), st.size, () => {
        const head = readSliceUtf8(rolloutPath, 0, 64 * 1024).text;
        const meta = parseCodexRollout(head, st.mtimeMs);
        if (st.size > 64 * 1024) {
          const tail = readSliceUtf8(rolloutPath, Math.max(0, st.size - TAIL_PROBE_BYTES), TAIL_PROBE_BYTES).text;
          const tailMeta = parseCodexRollout(tail, st.mtimeMs);
          return {
            cwd: meta.cwd,
            context_usage: tailMeta.contextUsage ?? meta.contextUsage,
            model: tailMeta.model ?? meta.model,
            reasoning_effort: tailMeta.reasoningEffort ?? meta.reasoningEffort ?? null,
            sandbox_policy: tailMeta.sandboxPolicy ?? meta.sandboxPolicy ?? null,
            approval_policy: tailMeta.approvalPolicy ?? meta.approvalPolicy ?? null,
            run_state: tailMeta.runState,
          };
        }
        return {
          cwd: meta.cwd,
          context_usage: meta.contextUsage,
          model: meta.model,
          reasoning_effort: meta.reasoningEffort ?? null,
          sandbox_policy: meta.sandboxPolicy ?? null,
          approval_policy: meta.approvalPolicy ?? null,
          run_state: meta.runState,
        };
      });
      entry.context_usage = cached.context_usage;
      entry.model = cached.model;
      entry.reasoning_effort = cached.reasoning_effort;
      entry.sandbox_policy = cached.sandbox_policy;
      entry.approval_policy = cached.approval_policy;
      entry.run_state = cached.run_state;
      if (cached.cwd) {
        entry.cwd = cached.cwd;
        entry.project_id = matchProject(cached.cwd, projects)?.id ?? null;
      }
    } catch {}
  }
  return sorted;
}

function findDshFiles(dshHome) {
  const root = join(dshHome, 'sessions');
  if (!existsSync(root)) return [];
  const entries = [];
  let groups = [];
  try { groups = readdirSync(root, { withFileTypes: true }); } catch { return []; }
  for (const group of groups) {
    if (!group.isDirectory() || group.isSymbolicLink()) continue;
    const groupDir = join(root, group.name);
    let kids = [];
    try { kids = readdirSync(groupDir, { withFileTypes: true }); } catch { continue; }
    for (const kid of kids) {
      if (!kid.isDirectory() || kid.isSymbolicLink() || !DSH_ID_RE.test(kid.name)) continue;
      const id = kid.name.toLowerCase();
      for (const file of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        const fullPath = join(groupDir, kid.name, file);
        try {
          const st = statSync(fullPath);
          if (st.isFile() && st.size > 0) {
            entries.push({ id, path: fullPath, mtimeMs: Math.round(st.mtimeMs), size: st.size });
            break;
          }
        } catch {}
      }
    }
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return entries;
}

function dshSessionMetaFields(meta = {}, mtimeMs = 0) {
  const model = meta.provider && meta.model ? JSON.stringify([meta.provider, meta.model]) : (meta.model ?? null);
  let contextUsage = null;
  if (Number.isFinite(meta.usageTokens)) {
    const size = Number.isFinite(meta.contextWindow) ? meta.contextWindow : null;
    contextUsage = {
      used: meta.usageTokens,
      size,
      percent: size ? Math.round((meta.usageTokens / size) * 100) : null,
      warning: Boolean(size && meta.usageTokens / size >= 0.75),
      updated_at: mtimeMs || null,
    };
  }
  const preset = meta.permissionPreset ?? meta.sandboxMode ?? null;
  const permissionMode = preset === 'read-only' ? 'read_only' : preset === 'danger-full-access' ? 'full' : preset === 'workspace-write' ? 'normal' : null;
  return { model, contextUsage, permissionMode };
}

function scanDshSessions(dshHome, existingNatives, projects, limit) {
  const entries = findDshFiles(dshHome).filter(item => !existingNatives.has(item.id)).slice(0, limit);
  const out = [];
  for (const item of entries) {
    const inspected = getCachedFileMeta(item.path, item.mtimeMs, item.size ?? 0, () => inspectDshSessionFileSync(item.path, { headOnly: true }));
    const cwd = inspected?.header?.cwd ?? null;
    const matched = matchProject(cwd, projects);
    const firstUser = inspected?.messages?.find(m => m.role === 'user')?.text;
    const { model, contextUsage, permissionMode } = dshSessionMetaFields(inspected?.meta, item.mtimeMs);
    out.push({
      session_id: `dsh-native-${item.id}`,
      project_id: matched?.id ?? null,
      agent: 'dsh',
      title: extractTitle(firstUser) || extractTitle(inspected?.meta?.title) || `DSH 原生会话 (${item.id.slice(0, 8)})`,
      cwd,
      active_task_id: null,
      context_usage: contextUsage,
      model,
      ...(permissionMode ? { permission_mode: permissionMode } : {}),
      run_state: Date.now() - item.mtimeMs < 10_000 ? 'running' : 'idle',
      last_task_at: item.mtimeMs,
      native_session_id: item.id,
      source: 'dsh-native',
      native_only: true,
    });
  }
  return out;
}

export function listNativeSessions({ agent, existingNatives = new Set(), projects = [], limit = 30, env = process.env, inferProject = true } = {}) {
  const home = env.USERPROFILE || env.HOME || homedir();
  const normalizedExisting = new Set([...existingNatives].filter(Boolean).map(v => String(v).toLowerCase()));
  const results = [];
  if (!agent || agent === 'agy') {
    const ideBrains = env.WORKBENCH_AGY_IDE_BRAIN
      ? [env.WORKBENCH_AGY_IDE_BRAIN]
      : [join(home, '.gemini', 'antigravity', 'brain'), join(home, '.gemini', 'antigravity-ide', 'brain')];
    const cliBrain = env.WORKBENCH_AGY_CLI_BRAIN || join(home, '.gemini', 'antigravity-cli', 'brain');
    const seen = new Map();
    const pushAgy = item => {
      const prev = seen.get(item.native_session_id);
      if (!prev || (item.last_task_at || 0) > (prev.last_task_at || 0)) {
        seen.set(item.native_session_id, item);
      }
    };
    // Prefer official SQLite conversation_summaries.db (WAL read-only, ~2ms, excludes subagents) when not overridden by test brain env
    if (!env.WORKBENCH_AGY_IDE_BRAIN) {
      const ideRows = scanAgySummaryDb(join(home, '.gemini', 'antigravity'), 'agy-ide', normalizedExisting, projects, limit);
      if (ideRows) ideRows.forEach(pushAgy);
      else for (const dir of ideBrains) scanAgyBrain(dir, 'agy-ide', normalizedExisting, projects, limit, inferProject).forEach(pushAgy);
    } else {
      for (const dir of ideBrains) scanAgyBrain(dir, 'agy-ide', normalizedExisting, projects, limit, inferProject).forEach(pushAgy);
    }
    if (!env.WORKBENCH_AGY_CLI_BRAIN) {
      const cliRows = scanAgySummaryDb(join(home, '.gemini', 'antigravity-cli'), 'agy-cli', normalizedExisting, projects, limit);
      if (cliRows) cliRows.forEach(pushAgy);
      else scanAgyBrain(cliBrain, 'agy-cli', normalizedExisting, projects, limit, inferProject).forEach(pushAgy);
    } else {
      scanAgyBrain(cliBrain, 'agy-cli', normalizedExisting, projects, limit, inferProject).forEach(pushAgy);
    }
    results.push(...seen.values());
  }
  if (!agent || agent === 'codex') {
    const codexHome = env.WORKBENCH_CODEX_HOME || env.CODEX_HOME || join(home, '.codex');
    results.push(...scanCodexIndex(codexHome, normalizedExisting, projects, limit));
  }
  if (!agent || agent === 'dsh') {
    const dshHome = env.DSH_HOME || join(home, '.dsh');
    results.push(...scanDshSessions(resolve(dshHome), normalizedExisting, projects, limit));
  }
  return results
    .sort((a, b) => (b.last_task_at || 0) - (a.last_task_at || 0))
    .slice(0, limit);
}

export function readNativeSession(sessionId, { projects = [], env = process.env, inferProject = true } = {}) {
  const parsed = parseNativeSessionId(sessionId);
  if (!parsed) return null;
  const home = env.USERPROFILE || env.HOME || homedir();

  if (parsed.source === 'agy-ide' || parsed.source === 'agy-cli') {
    const brainDirs = parsed.source === 'agy-ide'
      ? (env.WORKBENCH_AGY_IDE_BRAIN
        ? [env.WORKBENCH_AGY_IDE_BRAIN]
        : [join(home, '.gemini', 'antigravity', 'brain'), join(home, '.gemini', 'antigravity-ide', 'brain')])
      : [env.WORKBENCH_AGY_CLI_BRAIN || join(home, '.gemini', 'antigravity-cli', 'brain')];
    const target = brainDirs.map(dir => agyTranscriptPath(dir, parsed.native)).find(Boolean);
    if (!target) {
      // Fallback to official SQLite summary DB for IDE conversations without a brain transcript yet
      const appDirName = parsed.source === 'agy-ide' ? 'antigravity' : 'antigravity-cli';
      const customBrainOverride = parsed.source === 'agy-ide' ? env.WORKBENCH_AGY_IDE_BRAIN : env.WORKBENCH_AGY_CLI_BRAIN;
      if (!customBrainOverride) {
        const summaryRows = scanAgySummaryDb(join(home, '.gemini', appDirName), parsed.source, new Set(), projects, 200);
        const found = summaryRows?.find(r => r.native_session_id === parsed.native);
        if (found) {
          return {
            session: found,
            native_session_id: parsed.native,
            context_usage: null,
            messages: [],
            history_error: null,
            history_scope: 'native',
          };
        }
      }
      return null;
    }
    const content = readTailUtf8(target.path, MAX_READ_BYTES);
    const mtimeMs = Math.round(target.stat.mtimeMs);
    const { messages, title, updatedAt, model, contextUsage, runState } = parseAgyTranscript(content, mtimeMs);
    const inferredCwd = inferCwdFromAgyText(content.slice(0, HEAD_PROBE_BYTES));
    const matched = matchProject(inferredCwd, projects) ?? (inferProject ? inferProjectFromText(content.slice(0, HEAD_PROBE_BYTES), projects) : null);
    return {
      session: {
        session_id: `${parsed.source}-${parsed.native}`,
        project_id: matched?.id ?? null,
        agent: 'agy',
        title: title || `${parsed.source === 'agy-ide' ? 'AGY IDE' : 'AGY CLI'} 对话 (${parsed.native.slice(0, 8)})`,
        cwd: matched?.cwd ?? inferredCwd ?? null,
        active_task_id: null,
        context_usage: contextUsage,
        model,
        run_state: runState,
        last_task_at: updatedAt || mtimeMs,
        source: parsed.source,
        native_only: true,
      },
      native_session_id: parsed.native,
      context_usage: contextUsage,
      messages,
      history_error: null,
      history_scope: 'native',
    };
  }

  if (parsed.source === 'codex-native') {
    const codexHome = env.WORKBENCH_CODEX_HOME || env.CODEX_HOME || join(home, '.codex');
    const rolloutPath = getCodexRolloutMap(codexHome, parsed.native).get(parsed.native);
    if (!rolloutPath) return null;
    let st;
    try { st = statSync(rolloutPath); } catch { return null; }
    const content = readTailUtf8(rolloutPath, MAX_READ_BYTES);
    const mtimeMs = Math.round(st.mtimeMs);
    const parsedRollout = parseCodexRollout(content, mtimeMs);
    const matched = matchProject(parsedRollout.cwd, projects);
    const firstUser = parsedRollout.messages.find(m => m.role === 'user')?.text;
    return {
      session: {
        session_id: `codex-native-${parsed.native}`,
        project_id: matched?.id ?? null,
        agent: 'codex',
        title: extractTitle(firstUser) || `Codex (${parsed.native.slice(0, 8)})`,
        cwd: parsedRollout.cwd,
        active_task_id: null,
        context_usage: parsedRollout.contextUsage,
        model: parsedRollout.model,
        reasoning_effort: parsedRollout.reasoningEffort ?? null,
        sandbox_policy: parsedRollout.sandboxPolicy ?? null,
        approval_policy: parsedRollout.approvalPolicy ?? null,
        run_state: parsedRollout.runState,
        last_task_at: mtimeMs,
        source: 'codex-native',
        native_only: true,
      },
      native_session_id: parsed.native,
      context_usage: parsedRollout.contextUsage,
      messages: parsedRollout.messages,
      history_error: null,
      history_scope: 'native',
    };
  }

  if (parsed.source === 'dsh-native') {
    const dshHome = resolve(env.DSH_HOME || join(home, '.dsh'));
    const entry = findDshFiles(dshHome).find(item => item.id === parsed.native);
    if (!entry) return null;
    const inspected = inspectDshSessionFileSync(entry.path, { headOnly: false });
    if (!inspected) return null;
    const cwd = inspected.header?.cwd ?? null;
    const matched = matchProject(cwd, projects);
    const firstUser = inspected.messages.find(m => m.role === 'user')?.text;
    const { model, contextUsage, permissionMode } = dshSessionMetaFields(inspected.meta, entry.mtimeMs);
    return {
      session: {
        session_id: `dsh-native-${parsed.native}`,
        project_id: matched?.id ?? null,
        agent: 'dsh',
        title: extractTitle(firstUser) || extractTitle(inspected.meta?.title) || `DSH 原生会话 (${parsed.native.slice(0, 8)})`,
        cwd,
        active_task_id: null,
        context_usage: contextUsage,
        model,
        ...(permissionMode ? { permission_mode: permissionMode } : {}),
        run_state: Date.now() - entry.mtimeMs < 10_000 ? 'running' : 'idle',
        last_task_at: entry.mtimeMs,
        source: 'dsh-native',
        native_only: true,
      },
      native_session_id: parsed.native,
      context_usage: contextUsage,
      messages: inspected.messages,
      history_error: null,
      history_scope: 'native',
    };
  }

  return null;
}
