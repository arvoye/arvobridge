import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isIP } from 'node:net';
import express from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import {
  createOAuthMetadata,
  mcpAuthRouter,
  MemoryOAuthServerModel,
  OAuthServer,
  redirectUriMatches,
} from 'mcp-oauth-server';

const ISSUER_PATH = '/oauth/workbench';
const SCOPE = 'workbench:access';
const OWNER = 'owner';
const FORM_TTL_MS = 15 * 60 * 1000;
const MAX_FORMS = 500;
const RATE_OPTIONS = { windowMs: FORM_TTL_MS, limit: 120, validate: { xForwardedForHeader: false } };

function serializeMap(map, dateKeys = []) {
  return [...map.entries()].map(([key, record]) => {
    const copy = { ...record };
    for (const field of dateKeys) {
      if (copy[field] instanceof Date) copy[field] = copy[field].toISOString();
    }
    return [key, copy];
  });
}

function hydrateMap(entries, targetMap, dateKeys = []) {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) continue;
    const [key, raw] = entry;
    if (!raw || typeof raw !== 'object') continue;
    const record = { ...raw };
    for (const field of dateKeys) {
      if (typeof record[field] === 'string') record[field] = new Date(record[field]);
    }
    targetMap.set(key, record);
  }
}

/**
 * File-backed OAuthServerModel extending MemoryOAuthServerModel with atomic JSON persistence.
 */
class FileOAuthServerModel extends MemoryOAuthServerModel {
  constructor(stateFile) {
    super();
    this.statePath = stateFile;
    this.load();
  }

  load() {
    if (!this.statePath || !existsSync(this.statePath)) return;
    try {
      const data = JSON.parse(readFileSync(this.statePath, 'utf8'));
      if (data.version !== 1) throw new Error('Unsupported OAuth state version.');
      hydrateMap(data.clients, this.clients);
      hydrateMap(data.authorizationCodes, this.authorizationCodes, ['expiresAt']);
      hydrateMap(data.accessTokens, this.accessTokens, ['expiresAt']);
      hydrateMap(data.refreshTokens, this.refreshTokens, ['expiresAt']);
      hydrateMap(data.consumedRefreshTokens, this.consumedRefreshTokens, ['expiresAt']);
      hydrateMap(data.clientIdMetadataDocuments, this.clientIdMetadataDocuments, ['expiresAt']);
      this.purgeExpired();
    } catch (error) {
      throw new Error('Could not load the Workbench OAuth state.', { cause: error });
    }
  }

  persist() {
    if (!this.statePath) return;
    this.purgeExpired();
    const payload = JSON.stringify({
      version: 1,
      clients: serializeMap(this.clients),
      authorizationCodes: serializeMap(this.authorizationCodes, ['expiresAt']),
      accessTokens: serializeMap(this.accessTokens, ['expiresAt']),
      refreshTokens: serializeMap(this.refreshTokens, ['expiresAt']),
      consumedRefreshTokens: serializeMap(this.consumedRefreshTokens, ['expiresAt']),
      clientIdMetadataDocuments: serializeMap(this.clientIdMetadataDocuments, ['expiresAt']),
    }, null, 2);
    const tmpPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    const delays = [25, 50, 100];
    try {
      writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(tmpPath, this.statePath);
          return;
        } catch (error) {
          if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= delays.length) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
        }
      }
    } catch (error) {
      try { unlinkSync(tmpPath); } catch {}
      throw error;
    }
  }

  async saveAuthorizationCode(params, client) {
    await super.saveAuthorizationCode(params, client);
    this.persist();
  }

  async revokeAuthorizationCode(authorizationCode) {
    await super.revokeAuthorizationCode(authorizationCode);
    this.persist();
  }

  async consumeAuthorizationCode(authorizationCode, clientId) {
    const code = await super.consumeAuthorizationCode(authorizationCode, clientId);
    if (code) this.persist();
    return code;
  }

  async saveAccessToken(token, client) {
    await super.saveAccessToken(token, client);
    this.persist();
  }

  async revokeAccessToken(accessToken, clientId) {
    const revoked = await super.revokeAccessToken(accessToken, clientId);
    if (revoked) this.persist();
    return revoked;
  }

  async saveRefreshToken(token, client) {
    await super.saveRefreshToken(token, client);
    this.persist();
  }

  async revokeRefreshToken(refreshToken, clientId) {
    const revoked = await super.revokeRefreshToken(refreshToken, clientId);
    if (revoked) this.persist();
    return revoked;
  }

  async revokeGrant(grantId) {
    await super.revokeGrant(grantId);
    this.persist();
  }

  async consumeRefreshToken(refreshToken, clientId) {
    const token = await super.consumeRefreshToken(refreshToken, clientId);
    if (token) this.persist();
    return token;
  }

  async registerClient(clientMetadata) {
    const registered = await super.registerClient(clientMetadata);
    this.persist();
    return registered;
  }

  async saveClientIdMetadataDocument(document) {
    await super.saveClientIdMetadataDocument(document);
    this.persist();
  }
}

function ensureOwnerKey(path) {
  try {
    writeFileSync(path, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const key = readFileSync(path, 'utf8').trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The Workbench OAuth owner key is invalid.');
  return key;
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

function consentPage({ path, csrf, client, redirectUri, resource, message }) {
  const name = escapeHtml((client.client_name || client.client_id).slice(0, 120));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize ArvoBridge</title>
<style>body{font:1rem system-ui;max-width:36rem;margin:3rem auto;padding:0 1rem}dd{margin:0 0 1rem;overflow-wrap:anywhere}input,button{font:inherit;padding:.45rem}label{display:block;margin:.7rem 0}</style></head>
<body><main><h1>Authorize ArvoBridge</h1>
<p>Authorize only a client you trust. It can directly read permitted local files without command approval, exchange files and dispatch agents. The server operator can limit direct workspace access with WORKBENCH_PROJECT_ROOTS. Otherwise, existing local workspaces can be selected by absolute path. Agents use their runtime and OS permissions.</p>
<p lang="zh-CN">仅授权你信任的客户端。客户端可直接读取范围内的本机文件，无需命令审批，也可以交换文件和派发 Agent。可通过 WORKBENCH_PROJECT_ROOTS 限制工作台的直接访问范围。未设置时，可按绝对路径选择已有工作区。Agent 进程使用各自的运行时与操作系统权限。</p>
<dl><dt>Client</dt><dd>${name}</dd><dt>Callback</dt><dd>${escapeHtml(redirectUri)}</dd><dt>Workbench</dt><dd>${escapeHtml(resource)}</dd></dl>
${message ? `<p role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="${path}">
<input type="hidden" name="csrf" value="${csrf}">
<label for="key">Workbench OAuth owner key</label>
<input id="key" name="passphrase" type="password" autocomplete="current-password" required>
<button name="action" value="deny" type="submit" formnovalidate>Deny</button>
<button name="action" value="approve" type="submit">Authorize</button>
</form></main></body></html>`;
}

export function createWorkbenchOAuth({ publicBaseUrl, resourcePath, stateDir, trustLoopbackProxy = false }) {
  const publicUrl = URL.parse(publicBaseUrl);
  if (!publicUrl || publicUrl.protocol !== 'https:' || publicUrl.pathname !== '/'
      || publicUrl.username || publicUrl.password || publicUrl.search || publicUrl.hash) {
    throw new Error('WORKBENCH_OAUTH=1 requires WORKBENCH_PUBLIC_BASE_URL to be an HTTPS origin.');
  }
  if (!stateDir) throw new Error('Workbench OAuth requires a persistent state directory.');
  const directory = join(stateDir, '.workbench-oauth');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const ownerKeyFile = join(directory, 'owner.key');
  const ownerHash = digest(ensureOwnerKey(ownerKeyFile));
  const issuer = new URL(ISSUER_PATH, publicUrl);
  const resource = new URL(resourcePath, publicUrl);
  const discoveryPath = '/.well-known/oauth-protected-resource' + resourcePath;
  const metadataPath = '/.well-known/oauth-authorization-server' + ISSUER_PATH;
  const consentPath = ISSUER_PATH + '/consent';
  const provider = new OAuthServer({
    model: new FileOAuthServerModel(join(directory, 'oauth-state.json')),
    issuerUrl: issuer,
    authorizationUrl: new URL(consentPath, issuer),
    resourceServerUrl: resource,
    scopesSupported: [SCOPE],
    // Some clients omit resource in token requests. Every code is bound at consent.
    strictResource: false,
    grantTypes: ['authorization_code', 'refresh_token'],
    dynamicClientRegistration: true,
    revokeGrantOnRefreshTokenReuse: true,
  });
  const metadata = { ...createOAuthMetadata({ provider }), authorization_endpoint: new URL(consentPath, issuer).href };
  const tokenPath = new URL(metadata.token_endpoint).pathname;
  const rootDiscoveryPath = '/.well-known/oauth-protected-resource';
  const paths = new Set([
    discoveryPath, rootDiscoveryPath, metadataPath, consentPath, tokenPath,
    new URL(metadata.registration_endpoint).pathname, new URL(metadata.revocation_endpoint).pathname,
  ]);
  const pendingForms = new Map();
  const parseForm = express.urlencoded({ extended: false, limit: '8kb', parameterLimit: 20 });
  const app = express();
  app.disable('x-powered-by');
  app.set('case sensitive routing', true);
  app.set('strict routing', true);
  const rateOptions = {
    ...RATE_OPTIONS,
    ...(trustLoopbackProxy && {
      keyGenerator(req) {
        const peer = req.socket.remoteAddress;
        const loopback = ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(peer);
        const forwarded = req.get('x-forwarded-for')?.split(',').at(-1)?.trim();
        // The directly connected proxy must append or replace the client address.
        return ipKeyGenerator(loopback && isIP(forwarded ?? '') ? forwarded : peer);
      },
    }),
  };

  function showConsent(res, grant, status = 200, message) {
    const now = Date.now();
    for (const [csrf, pending] of pendingForms) {
      if (pending.expiresAt <= now) pendingForms.delete(csrf);
    }
    if (pendingForms.size >= MAX_FORMS) pendingForms.delete(pendingForms.keys().next().value);
    const csrf = randomBytes(24).toString('base64url');
    pendingForms.set(csrf, { grant, expiresAt: now + FORM_TTL_MS });
    res.status(status).type('html').send(consentPage({
      path: consentPath, csrf, client: grant.client, redirectUri: grant.redirectUri, resource: resource.href, message,
    }));
  }

  app.get([discoveryPath, rootDiscoveryPath], (_req, res) => res.json({
    resource: resource.href, resource_name: 'ArvoBridge',
    authorization_servers: [issuer.href], scopes_supported: [SCOPE], bearer_methods_supported: ['header'],
  }));
  app.get(metadataPath, (_req, res) => res.json(metadata));
  app.use(consentPath, rateLimit(rateOptions), (_req, res, next) => {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
    res.setHeader('X-Frame-Options', 'DENY');
    // Keep the Origin header on the same-origin form POST without sending a referrer to the OAuth callback.
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
  });
  app.get(consentPath, async (req, res) => {
    const { client_id: clientId, redirect_uri: redirectUri, response_type: type, resource: target, scope,
      state, code_challenge: codeChallenge, code_challenge_method: method } = req.query;
    if (typeof clientId !== 'string' || typeof redirectUri !== 'string'
        || type !== 'code' || method !== 'S256' || typeof codeChallenge !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)
        || (target !== undefined && target !== resource.href) || (state !== undefined && typeof state !== 'string')) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const client = await provider.getClient(clientId);
    if (!client || !client.redirect_uris.some(uri => redirectUriMatches(redirectUri, uri))) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const grant = { client, redirectUri, codeChallenge, state };
    if (scope !== undefined && scope !== SCOPE) {
      res.redirect(302, errorCallback(grant, 'invalid_scope'));
      return;
    }
    showConsent(res, grant);
  });
  function errorCallback(grant, code) {
    const url = new URL(grant.redirectUri);
    url.searchParams.set('error', code);
    if (grant.state !== undefined) url.searchParams.set('state', grant.state);
    url.searchParams.set('iss', issuer.href);
    return url.href;
  }
  app.post(consentPath, parseForm, async (req, res) => {
    const origin = req.get('origin');
    if (origin && origin !== publicUrl.origin) {
      res.sendStatus(403);
      return;
    }
    const form = req.body ?? {};
    const pending = pendingForms.get(form.csrf);
    pendingForms.delete(form.csrf);
    if (!pending || pending.expiresAt <= Date.now()) {
      res.status(400).type('text/plain').send('Authorization form expired. Start again from the client.');
      return;
    }
    const { grant } = pending;
    if (form.action === 'deny') {
      res.redirect(302, errorCallback(grant, 'access_denied'));
      return;
    }
    if (form.action !== 'approve' || typeof form.passphrase !== 'string'
        || !timingSafeEqual(digest(form.passphrase), ownerHash)) {
      showConsent(res, grant, 401, 'The Workbench OAuth owner key did not match.');
      return;
    }
    try {
      await provider.authenticate(grant.client, {
        state: grant.state, scopes: [SCOPE], redirectUri: grant.redirectUri,
        codeChallenge: grant.codeChallenge, resource,
      }, OWNER, res);
    } catch {
      res.redirect(302, errorCallback(grant, 'server_error'));
    }
  });

  // The SDK supports resource subpaths. The Workbench grant is for one exact endpoint.
  app.post(tokenPath, parseForm, (req, res, next) => {
    const target = req.body?.resource;
    if (target !== undefined && target !== resource.href) res.status(400).json({ error: 'invalid_target' });
    else next();
  });
  const endpointLimits = { rateLimit: rateOptions };
  app.use(mcpAuthRouter({
    provider, resourceServerUrl: resource, scopesSupported: [SCOPE],
    clientRegistrationOptions: endpointLimits, tokenOptions: endpointLimits, revocationOptions: endpointLimits,
  }));
  app.use((_req, res) => res.sendStatus(405));
  app.use((error, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
    res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
  });

  return {
    app, host: publicUrl.host, issuer: issuer.href, ownerKeyFile, paths,
    async authorize(header) {
      const token = /^Bearer ([A-Za-z0-9._~-]{24,256})$/i.exec(header ?? '')?.[1];
      const auth = token ? await provider.verifyAccessToken(token).catch(() => null) : null;
      // Require an owner grant for this exact resource, even when the client omitted it at exchange.
      if (!auth || auth.userId !== OWNER || auth.resource?.href !== resource.href) {
        return { status: 401, challenge: challenge(header ? 'invalid_token' : '') };
      }
      return auth.scopes.includes(SCOPE) ? null : { status: 403, challenge: challenge('insufficient_scope') };
    },
  };

  function challenge(error) {
    const metadataUrl = new URL(discoveryPath, publicUrl).href;
    return `Bearer resource_metadata="${metadataUrl}", scope="${SCOPE}"${error ? `, error="${error}"` : ''}`;
  }
}
