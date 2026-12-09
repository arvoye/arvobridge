import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALNUM = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const MAX_MESSAGES = 200;
const MESSAGE_TTL_SEC = 12 * 3600;
const KEEPALIVE_MS = 35_000;
const MAX_SUBSCRIBER_BUFFER = 256 * 1024;

function publicMessage({ receipt, task, terminal, ...message }) {
  return message;
}

let tmpSeq = 0;

function toPath(loc) {
  if (!loc) return null;
  return loc instanceof URL ? fileURLToPath(loc) : String(loc);
}

function randomId(len = 12) {
  const buf = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALNUM[buf[i] % ALNUM.length];
  return out;
}

function sha256(str) {
  return createHash('sha256').update(String(str), 'utf8').digest();
}

function matchSecret(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function matchAnySecret(provided, expectedTokens) {
  if (typeof provided !== 'string' || !provided || !Array.isArray(expectedTokens) || !expectedTokens.length) return false;
  let matched = false;
  for (const expected of expectedTokens) {
    if (matchSecret(provided, expected)) matched = true;
  }
  return matched;
}

function readTokenFileValue(fsPath) {
  if (!fsPath || !existsSync(fsPath)) return '';
  try {
    return readFileSync(fsPath, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

export function ensureNtfyToken(tokenFile) {
  const fsPath = toPath(tokenFile);
  if (existsSync(fsPath)) {
    const existing = readFileSync(fsPath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (existing) return existing;
  }
  mkdirSync(dirname(fsPath), { recursive: true });
  const token = 'tk_' + randomBytes(20).toString('hex');
  writeFileSync(fsPath, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return token;
}

function decodeAuthParam(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  let b64 = raw.trim().replaceAll('-', '+').replaceAll('_', '/');
  while (b64.length % 4) b64 += '=';
  try { return Buffer.from(b64, 'base64').toString('utf8'); } catch { return ''; }
}

function checkAuthHeader(headerValue, expectedTokens) {
  if (typeof headerValue !== 'string' || !headerValue.trim()) return { ok: false, scheme: 'none', hasUser: false, hasPass: false, passLen: 0 };
  const trimmed = headerValue.trim();
  const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
  if (bearer) {
    const candidate = bearer[1].trim();
    return { ok: matchAnySecret(candidate, expectedTokens), scheme: 'bearer', hasUser: false, hasPass: Boolean(candidate), passLen: candidate.length };
  }
  const basic = /^Basic\s+(\S+)$/i.exec(trimmed);
  if (basic) {
    try {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx < 0) return { ok: false, scheme: 'basic', hasUser: false, hasPass: false, passLen: 0 };
      const user = decoded.slice(0, idx).trim();
      let pass = decoded.slice(idx + 1).trim();
      if (/^Bearer\s+/i.test(pass)) pass = pass.replace(/^Bearer\s+/i, '').trim();
      const ok = (pass.length > 0 && matchAnySecret(pass, expectedTokens))
        || (!pass && user.length > 0 && matchAnySecret(user, expectedTokens));
      return { ok, scheme: 'basic', hasUser: Boolean(user), hasPass: Boolean(pass), passLen: pass.length };
    } catch {
      return { ok: false, scheme: 'basic', hasUser: false, hasPass: false, passLen: 0 };
    }
  }
  return { ok: false, scheme: 'other', hasUser: false, hasPass: false, passLen: 0 };
}

function parseSince(sinceRaw, messages, nowSec, isPoll) {
  if (!sinceRaw) return isPoll ? messages : [];
  const val = String(sinceRaw).trim().toLowerCase();
  if (!val || val === 'none') return [];
  if (val === 'all') return messages;
  if (val === 'latest') return messages.length ? [messages.at(-1)] : [];
  if (/^\d+$/.test(val)) {
    const ts = Number(val);
    return messages.filter(m => m.time >= ts);
  }
  const dur = /^(\d+)([smhd])$/.exec(val);
  if (dur) {
    const mult = { s: 1, m: 60, h: 3600, d: 86400 }[dur[2]];
    const cutoff = nowSec - Number(dur[1]) * mult;
    return messages.filter(m => m.time >= cutoff);
  }
  // Treat as message ID: return messages strictly after that ID
  const idx = messages.findIndex(m => m.id === sinceRaw.trim());
  return idx >= 0 ? messages.slice(idx + 1) : messages;
}

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function wsTextFrame(text) {
  return encodeWsFrame(0x1, Buffer.from(text, 'utf8'));
}

function parsePriority(raw) {
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 5) return raw;
  const map = { min: 1, low: 2, default: 3, high: 4, urgent: 5, max: 5 };
  if (typeof raw === 'string') {
    const lower = raw.trim().toLowerCase();
    if (map[lower]) return map[lower];
    const n = Number(lower);
    if (Number.isInteger(n) && n >= 1 && n <= 5) return n;
  }
  return 3;
}

function unauthorizedResponse() {
  return Response.json({ code: 40101, http: 401, error: 'unauthorized' }, {
    status: 401,
    headers: { 'www-authenticate': 'Basic realm="ntfy"', 'cache-control': 'no-store' },
  });
}

export function createPrivateNtfyServer({
  token,
  tokenFile = null,
  pendingTokenFile = null,
  allowedTopics = ['workbench'],
  stateFile = null,
  keepaliveMs = KEEPALIVE_MS,
} = {}) {
  const primaryTokenPath = toPath(tokenFile);
  const pendingTokenPath = toPath(pendingTokenFile);
  const fallbackToken = typeof token === 'string' && token.trim() ? token.trim() : readTokenFileValue(primaryTokenPath);
  if (!fallbackToken) {
    throw new Error('createPrivateNtfyServer requires a non-empty token');
  }
  let tokenCache = { sig: '', tokens: [fallbackToken] };
  function activeTokens() {
    if (!primaryTokenPath && !pendingTokenPath) return tokenCache.tokens;
    const sigPart = p => {
      if (!p) return '-';
      try { const st = statSync(p); return `${st.mtimeMs}:${st.size}`; } catch { return 'none'; }
    };
    const sig = `${sigPart(primaryTokenPath)}|${sigPart(pendingTokenPath)}`;
    if (sig === tokenCache.sig) return tokenCache.tokens;
    const list = [];
    const primary = readTokenFileValue(primaryTokenPath) || fallbackToken;
    if (primary) list.push(primary);
    const pending = readTokenFileValue(pendingTokenPath);
    if (pending && !list.includes(pending)) list.push(pending);
    tokenCache = { sig, tokens: list.length ? list : [fallbackToken] };
    return tokenCache.tokens;
  }
  const topicSet = new Set(allowedTopics.map(t => String(t).trim()).filter(Boolean));
  const statePath = toPath(stateFile);
  let messages = [];
  const subscribers = new Set();
  let persistenceOk = true;
  let historyLoaded = !statePath;

  function loadHistory() {
    if (historyLoaded) return true;
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
      if (!Array.isArray(parsed?.messages)) throw new Error('Invalid ntfy history');
      const nowSec = Math.floor(Date.now() / 1000);
      messages = parsed.messages
        .filter(m => m && typeof m.id === 'string' && topicSet.has(m.topic) && (!m.expires || m.expires > nowSec))
        .slice(-MAX_MESSAGES);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        persistenceOk = false;
        return false;
      }
    }
    historyLoaded = persistenceOk = true;
    return true;
  }

  loadHistory();

  function persist(next) {
    if (!statePath) return true;
    const tmp = `${statePath}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(tmp, JSON.stringify({ schema: 1, messages: next }), { mode: 0o600 });
      renameSync(tmp, statePath);
      persistenceOk = true;
      return true;
    } catch {
      try { unlinkSync(tmp); } catch {}
      persistenceOk = false;
      return false;
    }
  }

  function pruneExpired() {
    if (!loadHistory()) return;
    const nowSec = Math.floor(Date.now() / 1000);
    const before = messages.length;
    messages = messages.filter(m => !m.expires || m.expires > nowSec);
    if (messages.length !== before) persist(messages);
  }

  function checkAuth(url, authHeader) {
    const tokens = activeTokens();
    const hdr = checkAuthHeader(authHeader, tokens);
    if (hdr.ok) return hdr;
    const authParam = url.searchParams.get('auth');
    if (authParam) {
      const decoded = decodeAuthParam(authParam);
      const fromDecoded = checkAuthHeader(decoded, tokens);
      if (fromDecoded.ok) return { ...fromDecoded, scheme: 'query_' + fromDecoded.scheme };
      const trimmedParam = authParam.trim();
      if (matchAnySecret(trimmedParam, tokens)) {
        return { ok: true, scheme: 'query_raw', hasUser: false, hasPass: true, passLen: trimmedParam.length };
      }
      return { ok: false, scheme: 'query', hasUser: fromDecoded.hasUser, hasPass: fromDecoded.hasPass, passLen: fromDecoded.passLen };
    }
    return hdr;
  }

  function authorizeOrLog(method, path, url, authHeader) {
    const res = checkAuth(url, authHeader);
    if (!res.ok) {
      const tokens = activeTokens();
      console.warn('ntfy auth rejected', {
        method,
        path,
        scheme: res.scheme,
        hasUser: res.hasUser,
        hasPass: res.hasPass,
        passLen: res.passLen,
        expectedLen: tokens[0]?.length ?? 0,
        activeTokenCount: tokens.length,
      });
    }
    return res;
  }

  function parseAllowedTopicsSegment(rawSegment, { allowControl = false } = {}) {
    const list = rawSegment.split(',').map(s => s.trim()).filter(Boolean);
    if (!list.length) return null;
    const realTopics = [];
    for (const topic of list) {
      if (allowControl && topic === '~control') continue;
      if (!topicSet.has(topic)) return null;
      realTopics.push(topic);
    }
    return realTopics.length ? realTopics : null;
  }

  function publishMessage(input) {
    const topic = String(input.topic || '').trim();
    if (!topicSet.has(topic)) return null;
    if (!loadHistory()) throw new Error('NTFY_PERSISTENCE_FAILED');
    pruneExpired();
    const nowSec = Math.floor(Date.now() / 1000);
    const receipt = typeof input.receipt === 'string' && /^[a-f0-9]{64}$/.test(input.receipt) ? input.receipt : null;
    const task = typeof input.task === 'string' && /^[a-f0-9]{64}$/.test(input.task) ? input.task : null;
    const repeat = receipt && messages.find(m => m.topic === topic && m.receipt === receipt);
    if (repeat) return publicMessage(repeat);
    const terminal = Boolean(task && input.terminal === true);
    const settled = task && input.progress === true && messages.find(m => m.topic === topic && m.task === task && m.terminal);
    if (settled) return publicMessage(settled);
    const msg = {
      id: randomId(12),
      time: nowSec,
      expires: nowSec + MESSAGE_TTL_SEC,
      event: 'message',
      topic,
      ...(receipt ? { receipt } : {}),
      ...(task ? { task, terminal } : {}),
      ...(input.title ? { title: String(input.title).slice(0, 256) } : {}),
      message: String(input.message ?? '').slice(0, 4096),
      priority: parsePriority(input.priority),
      ...(Array.isArray(input.tags) && input.tags.length ? { tags: input.tags.map(String).slice(0, 12) } : {}),
      ...(typeof input.click === 'string' && /^https?:\/\//i.test(input.click) ? { click: input.click.slice(0, 1024) } : {}),
      ...(typeof input.attach === 'string' && /^https?:\/\//i.test(input.attach) ? {
        attachment: {
          name: String(input.filename || 'file').slice(0, 140),
          url: input.attach.slice(0, 1024),
          ...(typeof input.attach_type === 'string' && input.attach_type.trim() ? { type: input.attach_type.trim().slice(0, 120) } : {}),
          ...(Number.isSafeInteger(Number(input.attach_size)) && Number(input.attach_size) >= 0 ? { size: Number(input.attach_size) } : {}),
          expires: Number.isSafeInteger(input.attach_expires) && input.attach_expires > 0
            ? Math.min(input.attach_expires, nowSec + MESSAGE_TTL_SEC) : nowSec + MESSAGE_TTL_SEC,
        },
      } : {}),
    };
    const next = [...messages, msg].slice(-MAX_MESSAGES);
    if (!persist(next)) throw new Error('NTFY_PERSISTENCE_FAILED');
    messages = next;
    const notification = publicMessage(msg);
    for (const sub of [...subscribers]) {
      if (sub.topics.has(topic)) {
        try { sub.send(notification); } catch { sub.close(); }
      }
    }
    return notification;
  }

  function publishResponse(input) {
    try {
      const message = publishMessage(input);
      return message ? Response.json(message, { headers: { 'cache-control': 'no-store' } })
        : Response.json({ code: 40301, http: 403, error: 'forbidden topic' }, { status: 403 });
    } catch (error) {
      if (error.message !== 'NTFY_PERSISTENCE_FAILED') throw error;
      return Response.json({ error: 'history unavailable' }, { status: 503, headers: { 'cache-control': 'no-store' } });
    }
  }

  function formatStreamLine(mode, obj) {
    if (mode === 'sse') return `data: ${JSON.stringify(obj)}\n\n`;
    if (mode === 'raw') return obj.event === 'message' ? `${obj.message}\n` : '';
    return JSON.stringify(obj) + '\n';
  }

  function streamResponse(topics, mode, sinceRaw, isPoll, signal) {
    pruneExpired();
    const nowSec = Math.floor(Date.now() / 1000);
    const matching = messages.filter(m => topics.includes(m.topic));
    const replay = parseSince(sinceRaw, matching, nowSec, isPoll).map(publicMessage);
    const encoder = new TextEncoder();
    const contentType = mode === 'sse'
      ? 'text/event-stream; charset=utf-8'
      : mode === 'raw' ? 'text/plain; charset=utf-8' : 'application/x-ndjson; charset=utf-8';

    if (isPoll) {
      const body = replay.map(m => formatStreamLine(mode, m)).join('');
      return new Response(body, {
        status: 200,
        headers: { 'content-type': contentType, 'cache-control': 'no-store' },
      });
    }

    let sub;
    const topicLabel = topics.join(',');
    const body = new ReadableStream({
      start(controller) {
        const enqueueObj = obj => {
          const chunk = formatStreamLine(mode, obj);
          if (!chunk) return;
          const bytes = encoder.encode(chunk);
          if (controller.desiredSize < bytes.byteLength) {
            cleanup();
            return;
          }
          controller.enqueue(bytes);
        };
        enqueueObj({ id: randomId(12), time: nowSec, event: 'open', topic: topicLabel });
        // The initial replay is bounded by the history cap; live buffering has its own ceiling.
        for (const m of replay) controller.enqueue(encoder.encode(formatStreamLine(mode, m)));
        const timer = setInterval(() => {
          try { enqueueObj({ id: randomId(12), time: Math.floor(Date.now() / 1000), event: 'keepalive', topic: topicLabel }); }
          catch { cleanup(); }
        }, keepaliveMs);
        timer.unref?.();
        const cleanup = () => {
          clearInterval(timer);
          subscribers.delete(sub);
          try { controller.close(); } catch {}
        };
        sub = { topics: new Set(topics), send: enqueueObj, close: cleanup };
        subscribers.add(sub);
        signal?.addEventListener('abort', cleanup, { once: true });
      },
      cancel() {
        sub?.close();
      },
    }, { highWaterMark: MAX_SUBSCRIBER_BUFFER, size: chunk => chunk.byteLength });
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': contentType,
        'cache-control': 'no-store, no-transform',
        'x-accel-buffering': 'no',
      },
    });
  }

  async function handleRequest(request) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/^\/+/, '/');

    if (path === '/v1/health' && request.method === 'GET') {
      return Response.json({ healthy: persistenceOk }, { status: persistenceOk ? 200 : 503, headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/v1/account' && request.method === 'GET') {
      if (!authorizeOrLog(request.method, path, url, request.headers.get('authorization')).ok) return unauthorizedResponse();
      return Response.json({
        username: 'workbench',
        role: 'user',
        tier: null,
        limits: { message_size: 4096 },
        stats: { messages: messages.length },
      }, { headers: { 'cache-control': 'no-store' } });
    }

    // Publish JSON to root: POST /
    if (path === '/' && request.method === 'POST') {
      const ct = request.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return null;
      if (!authorizeOrLog(request.method, path, url, request.headers.get('authorization')).ok) return unauthorizedResponse();
      let body;
      try { body = await request.json(); } catch { return Response.json({ error: 'invalid json' }, { status: 400 }); }
      return publishResponse(body || {});
    }

    const topicMatch = /^\/([^/]+)(?:\/(json|sse|raw|auth))?$/.exec(path);
    if (!topicMatch) return null;
    const action = topicMatch[2] || '';
    const topics = parseAllowedTopicsSegment(topicMatch[1], { allowControl: ['json', 'sse', 'raw'].includes(action) });
    if (!topics) return null;

    if (request.method === 'POST' && !action && topics.length === 1) {
      if (!authorizeOrLog(request.method, path, url, request.headers.get('authorization')).ok) return unauthorizedResponse();
      const ct = request.headers.get('content-type') || '';
      let payload;
      if (ct.includes('application/json')) {
        try { payload = { ...(await request.json()), topic: topics[0] }; }
        catch { return Response.json({ error: 'invalid json' }, { status: 400 }); }
      } else {
        const text = await request.text();
        const tagsHeader = request.headers.get('tags') || request.headers.get('x-tags') || '';
        payload = {
          topic: topics[0],
          message: text,
          title: request.headers.get('title') || request.headers.get('x-title') || undefined,
          priority: request.headers.get('priority') || request.headers.get('x-priority') || undefined,
          click: request.headers.get('click') || request.headers.get('x-click') || undefined,
          attach: request.headers.get('attach') || request.headers.get('x-attach') || undefined,
          filename: request.headers.get('filename') || request.headers.get('x-filename') || undefined,
          tags: tagsHeader ? tagsHeader.split(',').map(s => s.trim()).filter(Boolean) : undefined,
        };
      }
      return publishResponse(payload);
    }

    if (request.method === 'GET' && action === 'auth') {
      const auth = authorizeOrLog(request.method, path, url, request.headers.get('authorization'));
      if (!auth.ok) return unauthorizedResponse();
      console.info('ntfy auth ok', { path, scheme: auth.scheme });
      return Response.json({ success: true }, { headers: { 'cache-control': 'no-store' } });
    }

    if (request.method === 'GET' && ['json', 'sse', 'raw'].includes(action)) {
      if (!authorizeOrLog(request.method, path, url, request.headers.get('authorization')).ok) return unauthorizedResponse();
      const pollVal = (url.searchParams.get('poll') || '').toLowerCase();
      const isPoll = ['1', 'true', 'yes'].includes(pollVal);
      return streamResponse(topics, action, url.searchParams.get('since'), isPoll, request.signal);
    }

    return null;
  }

  function handleUpgrade(req, socket) {
    let url;
    try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return false; }
    const normPath = url.pathname.replace(/^\/+/, '/');
    const match = /^\/([^/]+)\/ws$/.exec(normPath);
    if (!match) return false;
    const topics = parseAllowedTopicsSegment(match[1], { allowControl: true });
    if (!topics) return false;

    const auth = authorizeOrLog('WS', normPath, url, req.headers.authorization);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="ntfy"\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"code":40101,"http":401,"error":"unauthorized"}');
      socket.destroy();
      return true;
    }
    console.info('ntfy ws connected', { path: normPath, scheme: auth.scheme });
    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || !wsKey) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return true;
    }

    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    pruneExpired();
    const nowSec = Math.floor(Date.now() / 1000);
    const topicLabel = topics.join(',');
    const matching = messages.filter(m => topics.includes(m.topic));
    const replay = parseSince(url.searchParams.get('since'), matching, nowSec, false);

    const sendObj = obj => {
      if (socket.destroyed) return;
      if (socket.writableLength > MAX_SUBSCRIBER_BUFFER) {
        socket.destroy();
        return;
      }
      socket.write(wsTextFrame(JSON.stringify(obj)));
    };
    sendObj({ id: randomId(12), time: nowSec, event: 'open', topic: topicLabel });
    for (const m of replay) sendObj(publicMessage(m));

    let sub;
    const timer = setInterval(() => {
      if (socket.destroyed) { cleanup(); return; }
      sendObj({ id: randomId(12), time: Math.floor(Date.now() / 1000), event: 'keepalive', topic: topicLabel });
      socket.write(encodeWsFrame(0x9, Buffer.alloc(0)));
    }, keepaliveMs);
    timer.unref?.();

    const cleanup = () => {
      clearInterval(timer);
      subscribers.delete(sub);
      if (!socket.destroyed) socket.destroy();
    };

    sub = { topics: new Set(topics), send: sendObj, close: cleanup };
    subscribers.add(sub);

    // Minimal RFC 6455 frame reader for client ping/close frames
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (len > 65536) { cleanup(); return; }
        if (buf.length < offset + maskLen + len) return;
        const payload = Buffer.allocUnsafe(len);
        if (masked) {
          const mask = buf.subarray(offset, offset + 4);
          for (let i = 0; i < len; i++) payload[i] = buf[offset + 4 + i] ^ mask[i & 3];
        } else {
          buf.copy(payload, 0, offset, offset + len);
        }
        buf = buf.subarray(offset + maskLen + len);
        if (opcode === 0x8) {
          try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
          cleanup();
          return;
        }
        if (opcode === 0x9) {
          try { socket.write(encodeWsFrame(0xA, payload)); } catch {}
        }
      }
    });
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    return true;
  }

  function close() {
    for (const sub of [...subscribers]) sub.close();
  }

  return {
    handleRequest,
    handleUpgrade,
    publishMessage,
    close,
    get subscriberCount() { return subscribers.size; },
    get messageCount() { return messages.length; },
  };
}
