import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { samePath } from './agents.mjs';

const MAX_COMPRESSED = 8 * 1024 * 1024;
const MAX_TEXT = 32 * 1024 * 1024;

function* zstdFrames(input) {
  let cursor = 0;
  // A DSH log consists of independent Zstandard frames. Node decodes only the first frame of a buffer.
  while (cursor + 5 <= input.length) {
    const start = cursor;
    if (input.readUInt32LE(cursor) !== 0xfd2fb528) throw new Error('Invalid DSH Zstandard frame');
    cursor += 4;
    const flags = input[cursor++];
    if (flags & 24) throw new Error('Unsupported DSH Zstandard frame');
    const single = Boolean(flags & 32);
    const size = flags >>> 6;
    cursor += (single ? 0 : 1) + [0, 1, 2, 4][flags & 3] + (size ? 1 << size : Number(single));
    let complete = false;
    while (cursor + 3 <= input.length && !complete) {
      const block = input.readUIntLE(cursor, 3);
      cursor += 3;
      const type = (block >>> 1) & 3;
      if (type === 3) throw new Error('Invalid DSH Zstandard block');
      complete = Boolean(block & 1);
      cursor += type === 1 ? 1 : block >>> 3;
    }
    if (flags & 4) cursor += 4;
    // A concurrently appended partial frame can only follow the durable prefix.
    if (!complete || cursor > input.length) return;
    yield input.subarray(start, cursor);
  }
}

export function decodeDshHistory(raw, compressed, id, cwd, { allowAnyCwd = false } = {}) {
  const frames = compressed ? zstdFrames(raw) : [raw];
  let header;
  let bytes = 0;
  const result = [];
  for (const chunk of frames) {
    const decoded = compressed ? zstdDecompressSync(chunk, { maxOutputLength: MAX_TEXT - bytes }) : chunk;
    bytes += decoded.length;
    if (bytes >= MAX_TEXT) throw new Error('DSH history exceeds the local preview budget');
    const lines = decoded.toString('utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (!header) {
        if (record.type !== 'session' || record.version !== 4 || (id && record.id !== id) ||
          typeof record.cwd !== 'string' || (!allowAnyCwd && !samePath(record.cwd, cwd))) return null;
        header = record;
        // Fork records can rely on a parent prefix held in another file.
        if (record.parentSession) return null;
        continue;
      }
      const message = record.type === 'user/message' ? record.data :
        record.type === 'assistant/message' ? record.data?.message : null;
      if (!message || (message.role !== 'assistant' && !(message.role === 'user' && message.source?.kind === 'user'))) continue;
      const text = message.content?.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
      if (text) result.push({ role: message.role, text });
    }
  }
  return header ? (allowAnyCwd ? { header, messages: result } : result) : null;
}

function collectDshRecord(record, state) {
  if (!state.header) {
    if (record.type !== 'session' || record.version !== 4 || typeof record.cwd !== 'string') return false;
    state.header = record;
    return true;
  }
  if (record.type === 'session/title' && typeof record.data?.title === 'string' && record.data.title.trim()) {
    state.meta.title = record.data.title.trim();
  } else if (record.type === 'request/context' && record.data) {
    if (typeof record.data.provider === 'string') state.meta.provider = record.data.provider;
    if (typeof record.data.model === 'string') state.meta.model = record.data.model;
    if (Number.isFinite(record.data.contextWindow) && record.data.contextWindow > 0) {
      state.meta.contextWindow = record.data.contextWindow;
    }
  } else if (record.type === 'permission/preset' && typeof record.data?.preset === 'string') {
    state.meta.permissionPreset = record.data.preset;
  } else if (record.type === 'sandbox/mode' && typeof record.data?.mode === 'string') {
    state.meta.sandboxMode = record.data.mode;
  } else if (record.type === 'approval/policy' && typeof record.data?.policy === 'string') {
    state.meta.approvalPolicy = record.data.policy;
  }
  if (record.type === 'assistant/message' && Number.isFinite(record.data?.usage?.totalTokens)) {
    state.meta.usageTokens = record.data.usage.totalTokens;
  }
  const message = record.type === 'user/message' ? record.data :
    record.type === 'assistant/message' ? record.data?.message : null;
  if (!message || (message.role !== 'assistant' && !(message.role === 'user' && message.source?.kind === 'user'))) return true;
  const text = message.content?.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
  if (text) state.messages.push({ role: message.role, text });
  return true;
}

export function inspectDshSessionFileSync(filePath, { headOnly = false } = {}) {
  const compressed = filePath.endsWith('.zstd');
  let fd;
  try {
    fd = openSync(filePath, 'r');
    const info = statSync(filePath);
    if (!info.isFile() || info.size === 0 || (!headOnly && info.size > MAX_COMPRESSED)) return null;
    const len = headOnly ? Math.min(info.size, 256 * 1024) : info.size;
    const data = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, data, 0, len, 0);
    const slice = data.subarray(0, bytesRead);
    const state = { header: null, messages: [], meta: {} };
    if (!compressed) {
      for (const line of slice.toString('utf8').split('\n')) {
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); } catch { break; }
        if (!collectDshRecord(record, state)) return null;
        if (headOnly && state.messages.length >= 2 && state.meta.model && state.meta.usageTokens) break;
      }
      return state.header ? state : null;
    }
    const frames = [];
    for (const frame of zstdFrames(slice)) {
      frames.push(frame);
      if (headOnly && frames.length >= 48) break;
    }
    if (!frames.length) return null;
    for (const frame of frames) {
      const text = zstdDecompressSync(frame, { maxOutputLength: MAX_TEXT }).toString('utf8');
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        if (!collectDshRecord(JSON.parse(line), state)) return null;
      }
      if (headOnly && state.header && state.messages.some(m => m.role === 'user') && state.meta.model && state.meta.usageTokens) break;
    }
    return state.header ? state : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch {} }
  }
}

export async function dshHistory(id, cwd, dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')) {
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(id)) return null;
  try {
    const root = await realpath(resolve(dshHome, 'sessions'));
    const groups = await readdir(root, { withFileTypes: true });
    for (const entry of groups) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      for (const file of ['session.v4.jsonl.zstd', 'session.v4.jsonl']) {
        let path;
        try { path = await realpath(join(root, entry.name, id, file)); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        const within = relative(root, path);
        if (within.startsWith('..') || isAbsolute(within)) continue;
        const handle = await open(path, 'r');
        try {
          const info = await handle.stat();
          if (!info.isFile() || info.size > MAX_COMPRESSED) continue;
          // Read at most the observed size. A concurrent append should not grow this snapshot.
          const data = Buffer.alloc(info.size);
          const { bytesRead } = await handle.read(data, 0, info.size, 0);
          const parsed = decodeDshHistory(data.subarray(0, bytesRead), file.endsWith('.zstd'), id, cwd);
          if (parsed?.length) return parsed;
        } finally { await handle.close(); }
      }
    }
  } catch {
    // The native log is optional. Later formats, corrupt or inaccessible files use the Workbench transcript.
  }
  return null;
}
