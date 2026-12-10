import { maintenanceTools } from './maintenance-tools.js';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createWorkbenchClient } from './bridge-client.js';
import { createWorkbenchBridge, workbenchBridgePath } from './bridge-server.js';
import { createPrivateNtfyServer, ensureNtfyToken } from './ntfy-server.js';
import { createWorkbenchTicketProxy } from './ticket-proxy.js';

const DEFAULT_HOST = '127.0.0.1';
const HOST_ENTRY_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::([1-9]\d{0,4}))?$/i;
const TICKET_PATH_RE = /^\/a\/([a-f0-9]{64})$/;
const DETAIL_TICKET_PATH_RE = /^\/n\/[1-9][0-9]{0,15}\/[a-f0-9]{64}$/;
const FILE_TICKET_PATH_RE = /^\/f\/([a-f0-9]{64})(?:\/[^/]{1,200})?$/;
const TOKEN_RE = /^[A-Za-z0-9._~-]{24,256}$/;

export { workbenchBridgePath };

export function parseAllowedHosts(raw, publicBaseUrl = '') {
  const hosts = [];
  const add = entry => {
    const clean = entry.trim().toLowerCase();
    if (!clean) return;
    if (!hosts.includes(clean)) hosts.push(clean);
  };
  if (publicBaseUrl) {
    try {
      const u = new URL(publicBaseUrl);
      if (u.host) add(u.host);
      if (u.hostname && u.hostname !== u.host) add(u.hostname);
    } catch {}
  }
  if (raw !== undefined && String(raw).trim()) {
    for (const part of String(raw).split(',')) {
      const entry = part.trim().toLowerCase();
      if (!entry) throw new Error('GATEWAY_ALLOWED_HOSTS contains an empty entry.');
      const match = HOST_ENTRY_RE.exec(entry);
      if (!match || (match[1] && Number(match[1]) > 65535)) {
        throw new Error('GATEWAY_ALLOWED_HOSTS entries must be explicit hostnames (optional :port) without scheme, path, or wildcards.');
      }
      add(entry);
    }
  }
  return hosts;
}

function readSecretFile(filePath, label) {
  let value;
  try {
    value = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    throw new Error(`${label} cannot be read: ${filePath}`);
  }
  if (!TOKEN_RE.test(value)) {
    throw new Error(`${label} has an invalid token (24–256 URL-safe chars required).`);
  }
  return value;
}

function safeBearerMatch(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !expectedToken) return false;
  const expected = Buffer.from('Bearer ' + expectedToken);
  const provided = Buffer.from(authHeader);
  return expected.length === provided.length && timingSafeEqual(expected, provided);
}

/**
 * Unified single-port standalone Edge Gateway:
 *   - POST /mcp/workbench-bridge   (9-tool MCP Bridge + MCP Apps preview + MCP Events, Bearer auth + Host allowlist + anti-CORS)
 *   - GET/POST /a/<64hex>          (one-time mobile permission approval proxy, same-origin CSRF)
 *   - GET/HEAD/POST /f/<64hex>     (binary-safe file download/inline preview/mobile upload proxy)
 *   - Private ntfy HTTP + WS       (deny-all token auth for F-Droid / iOS ntfy app, optional via enableNtfy)
 *   - GET /health                  (lightweight readiness probe)
 */
export async function startStandaloneGateway({
  host = DEFAULT_HOST,
  port = 38782,
  workbenchBaseUrl = 'http://127.0.0.1:38781',
  workbenchTokenFile,
  bridgeTokenFile,
  bridgeToken,
  stateDir,
  publicBaseUrl = '',
  allowedHosts: rawAllowedHosts = '',
  enableNtfy = true,
  enableTickets = true,
  ntfyTokenFile,
  ntfyTopic = 'workbench',
  env = process.env,
} = {}) {
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort < 0 || numPort > 65535) {
    throw new Error('GATEWAY_PORT / BRIDGE_PORT must be an integer between 0 and 65535.');
  }

  const resolvedBridgeToken = bridgeToken || readSecretFile(bridgeTokenFile, 'BRIDGE_TOKEN_FILE');
  if (env.WORKBENCH_TOKEN !== undefined || workbenchTokenFile) {
    const wbTok = env.WORKBENCH_TOKEN?.trim() ?? readSecretFile(workbenchTokenFile, 'WORKBENCH_TOKEN_FILE');
    if (wbTok === resolvedBridgeToken) {
      throw new Error('Bridge token and Workbench API token must be separate credentials.');
    }
  }

  const cleanPublicBase = /^https?:\/\/[^/\s]+/i.test(publicBaseUrl) ? publicBaseUrl.replace(/\/+$/, '') : '';
  const extraHosts = parseAllowedHosts(rawAllowedHosts, cleanPublicBase);
  const trustLoopbackProxy = env.GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY === '1';
  if (trustLoopbackProxy && host !== DEFAULT_HOST) {
    throw new Error('GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY requires GATEWAY_BIND=127.0.0.1.');
  }
  const oauth = env.WORKBENCH_OAUTH === '1'
    ? (await import('./oauth.js')).createWorkbenchOAuth({ publicBaseUrl: cleanPublicBase, resourcePath: workbenchBridgePath, stateDir, trustLoopbackProxy })
    : null;

  const upstreamClient = createWorkbenchClient({
    env,
    baseUrl: workbenchBaseUrl,
    tokenFile: workbenchTokenFile,
  });
  const mcpBridge = createWorkbenchBridge(upstreamClient, {
    publicBaseUrl: cleanPublicBase,
    archivedFeatures: env.WORKBENCH_ARCHIVED_FEATURES === '1',
    maintenance: maintenanceTools(env, { strictOperator: !enableTickets,
      controller: fileURLToPath(new URL('../../scripts/windows-control.mjs', import.meta.url)),
    }),
  });
  const mcpNodeHandler = toNodeHandler(mcpBridge);

  const ticketProxy = enableTickets
    ? createWorkbenchTicketProxy({ publicBaseUrl: cleanPublicBase, workbenchBaseUrl })
    : null;
  async function handleRawTicket(req, res) {
    try {
      const origin = `http://${req.headers.host || `${host}:${numPort}`}`;
      const fullUrl = new URL(req.url || '/', origin);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) for (const item of v) headers.append(k, item);
        else headers.set(k, v);
      }
      const hasBody = !['GET', 'HEAD'].includes((req.method || 'GET').toUpperCase());
      const webReq = new Request(fullUrl, {
        method: req.method,
        headers,
        ...(hasBody ? { body: Readable.toWeb(req), duplex: 'half' } : {}),
      });
      const webRes = await ticketProxy(webReq);
      const outHeaders = {};
      webRes.headers.forEach((value, key) => { outHeaders[key] = value; });
      res.writeHead(webRes.status, outHeaders);
      if (!webRes.body || req.method === 'HEAD') {
        res.end();
        return;
      }
      Readable.fromWeb(webRes.body).pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: { code: 'TICKET_PROXY_ERROR', message: '票据转发失败' } }));
    }
  }

  let ntfy = null;
  let ntfyNodeHandler = null;
  let resolvedNtfyTokenFile = ntfyTokenFile || (stateDir ? join(stateDir, 'ntfy.token') : null);
  if (enableNtfy) {
    if (!resolvedNtfyTokenFile) throw new Error('Private ntfy requires stateDir or ntfyTokenFile.');
    ensureNtfyToken(resolvedNtfyTokenFile);
    ntfy = createPrivateNtfyServer({
      tokenFile: resolvedNtfyTokenFile,
      stateFile: stateDir ? join(stateDir, 'ntfy-messages.json') : null,
      allowedTopics: [ntfyTopic],
    });
    ntfyNodeHandler = toNodeHandler({
      fetch: async request => (await ntfy.handleRequest(request))
        ?? Response.json({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } }, { status: 404 }),
    });
  }

  let allowedHostSet = new Set();

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
    const hostWithoutPort = rawHost.replace(/:\d+$/, '');
    const hostOk = allowedHostSet.has(rawHost) || allowedHostSet.has(hostWithoutPort);
    if (!hostOk) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Disallowed Host header. Configure GATEWAY_ALLOWED_HOSTS or WORKBENCH_PUBLIC_BASE_URL.' } }));
      return;
    }

    const pathname = (() => {
      try { return new URL(req.url || '/', 'http://127.0.0.1').pathname; } catch { return ''; }
    })();
    const publicOAuth = oauth && rawHost === oauth.host;
    if (oauth?.paths.has(pathname)) {
      if (publicOAuth) oauth.app(req, res);
      else res.writeHead(404).end();
      return;
    }

    // 1. Lightweight health endpoint (no secrets exposed)
    if (pathname === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify({
          ok: true,
          service: 'personal-ai-workbench-gateway',
          mcp_path: workbenchBridgePath,
          ntfy_enabled: Boolean(ntfy),
          tickets_enabled: Boolean(ticketProxy),
        }));
      return;
    }

    // 2. MCP Bridge endpoint (strict Bearer auth + anti-CORS)
    if (pathname === workbenchBridgePath) {
      if (req.headers.origin !== undefined) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Cross-origin browser requests are forbidden on MCP endpoint.' } }));
        return;
      }
      if (!safeBearerMatch(req.headers.authorization, resolvedBridgeToken)) {
        const denied = publicOAuth
          ? await oauth.authorize(req.headers.authorization)
          : { status: 401, challenge: 'Bearer' };
        if (denied) {
          res.writeHead(denied.status, { 'WWW-Authenticate': denied.challenge }).end();
          return;
        }
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { Allow: 'POST' }).end();
        return;
      }
      void mcpNodeHandler(req, res);
      return;
    }

    // 3. Mobile one-time interaction (/a/<64hex>) & ephemeral file download/upload (/f/<64hex>) binary-safe proxy
    if (ticketProxy && (TICKET_PATH_RE.test(pathname) || FILE_TICKET_PATH_RE.test(pathname) || DETAIL_TICKET_PATH_RE.test(pathname))) {
      void handleRawTicket(req, res);
      return;
    }

    // 4. Built-in private ntfy HTTP endpoints (deny-all token auth)
    if (ntfyNodeHandler) {
      void ntfyNodeHandler(req, res);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Endpoint not found.' } }));
  });

  // WebSocket upgrade handler for built-in private ntfy (F-Droid / iOS ntfy app)
  server.on('upgrade', (req, socket, head) => {
    const rawHost = typeof req.headers.host === 'string' ? req.headers.host.toLowerCase() : '';
    const hostWithoutPort = rawHost.replace(/:\d+$/, '');
    if (!ntfy || (!allowedHostSet.has(rawHost) && !allowedHostSet.has(hostWithoutPort))) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const handled = ntfy.handleUpgrade(req, socket, head);
    if (!handled && !socket.destroyed) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
    }
  });

  const listening = once(server, 'listening');
  server.listen(numPort, host);
  try {
    await listening;
  } catch {
    throw new Error(`Unable to listen on ${host}:${numPort} (port may already be in use). Set GATEWAY_PORT / BRIDGE_PORT to choose another port.`);
  }

  const actualPort = server.address().port;
  allowedHostSet = new Set([
    `${host}:${actualPort}`,
    `localhost:${actualPort}`,
    ...extraHosts,
  ]);
  const origin = `http://${host}:${actualPort}`;
  let recoveryNotified = false;
  if (ntfy && stateDir) {
    const markerFile = join(stateDir, 'gateway-restart-pending.json');
    if (existsSync(markerFile)) {
      try {
        const marker = JSON.parse(readFileSync(markerFile, 'utf8'));
        const age = Date.now() - Number(marker?.requestedAt || 0);
        if (age >= 0 && age <= 10 * 60 * 1000) {
          const message = '边缘网关已完成重启并恢复监听。若遇到 MCP 调用失败或工具定义有变化，请在客户端刷新 MCP 插件连接。';
          const detail = await upstreamClient('/api/notifications/service', {
            method: 'POST', body: { type: 'service.recovered', message }, timeout: 1000,
          }).catch(() => null);
          if (detail?.enabled !== false) {
            ntfy.publishMessage({
              topic: ntfyTopic, title: 'ArvoBridge 网关已恢复', message,
              click: detail?.url, tags: ['white_check_mark'],
            });
            recoveryNotified = true;
          }
        }
        unlinkSync(markerFile);
      } catch (error) {
        if (error.message !== 'NTFY_PERSISTENCE_FAILED') { try { unlinkSync(markerFile); } catch {} }
      }
    }
  }

  return {
    server,
    origin,
    mcpUrl: origin + workbenchBridgePath,
    ntfyUrl: ntfy ? `${origin}/${ntfyTopic}` : null,
    ntfyTokenFile: ntfy ? resolvedNtfyTokenFile : null,
    oauthIssuer: oauth?.issuer ?? null,
    oauthOwnerKeyFile: oauth?.ownerKeyFile ?? null,
    allowedHosts: extraHosts,
    recoveryNotified,
    async close() {
      ntfy?.close();
      await new Promise((resolveClose, rejectClose) => {
        server.close(err => (err ? rejectClose(err) : resolveClose()));
        server.closeIdleConnections?.();
      });
    },
  };
}
