import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { startFullStack } from '../src/cli.js';
import { createWorkbenchOAuth } from '../src/gateway/oauth.js';

const origin = 'https://workbench.example.test';
const mcpPath = '/mcp/workbench-bridge';
const resource = origin + mcpPath;
const scope = 'workbench:access';
const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const host = new URL(origin).host;

test('OAuth requires an externally configured HTTPS origin', () => {
  for (const publicBaseUrl of ['', 'http://workbench.example.test', origin + '/mcp', origin + '?audience=other']) {
    assert.throws(() => createWorkbenchOAuth({ publicBaseUrl, resourcePath: mcpPath }), /HTTPS origin/);
  }
});

test('standalone OAuth and static Bearer share the gateway, with durable, resource-bound owner grants', { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'wb-oauth-test-'));
  const cwd = join(root, 'project');
  const stateDir = join(cwd, 'state');
  await mkdir(cwd);
  const sibling = join(root, 'sibling');
  await mkdir(sibling);
  await writeFile(join(sibling, 'readme.txt'), 'outside OAuth workspace');
  await writeFile(join(cwd, 'readme.txt'), 'isolated OAuth readback');
  const env = {
    WORKBENCH_DATA: stateDir, WORKBENCH_CWD: cwd, WORKBENCH_PORT: '0', GATEWAY_PORT: '0',
    WORKBENCH_DISABLE_WARMUP: '1', WORKBENCH_DISABLE_PUSH: '1', NTFY_ENABLE: '1',
    WORKBENCH_PROJECT_ROOTS: cwd,
    WORKBENCH_PUBLIC_BASE_URL: origin, WORKBENCH_OAUTH: '1', GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY: '1',
  };
  let stack;
  t.after(async () => {
    await stack?.stop();
    await rm(root, { recursive: true, force: true });
  });
  stack = await startFullStack(env);
  const privateValue = async path => (await readFile(path, 'utf8')).trim();
  const passphrase = await privateValue(stack.oauthOwnerKeyFile);
  const bridgeToken = await privateValue(stack.bridgeTokenFile);
  const ntfyToken = await privateValue(stack.ntfyTokenFile);
  assert.notEqual(passphrase, bridgeToken);
  assert.notEqual(passphrase, ntfyToken);
  assert.notEqual(passphrase, await privateValue(stack.workbenchTokenFile));

  // Model what the HTTPS reverse proxy forwards without starting an external listener.
  async function gatewayFetch(input, init) {
    const req = new Request(input, init);
    const target = new URL(req.url);
    const upstream = new URL(target.pathname + target.search, stack.gatewayOrigin);
    const headers = { Host: target.host, ...Object.fromEntries(req.headers) };
    const payload = req.body ? Buffer.from(await req.arrayBuffer()) : undefined;
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest(upstream, { method: req.method, headers, signal: req.signal }, incoming => {
        const body = req.method === 'HEAD' || [204, 205, 304].includes(incoming.statusCode)
          ? null : Readable.toWeb(incoming);
        if (!body) incoming.resume();
        resolve(new Response(body, { status: incoming.statusCode, headers: incoming.headers }));
      });
      outgoing.on('error', reject);
      outgoing.end(payload);
    });
  }
  const request = (path, options) => gatewayFetch(new URL(path, origin), options);
  const post = (path, params, headers) => request(path, {
    method: 'POST', body: new URLSearchParams(params), headers,
  });
  const access = token => ({ Authorization: 'Bearer ' + token });
  const json = async (response, status = 200) => {
    assert.equal(response.status, status);
    return response.json();
  };
  const challenge = await request(mcpPath);
  assert.equal(challenge.status, 401);
  const match = /resource_metadata="([^"]+)"/.exec(challenge.headers.get('www-authenticate'));
  assert.ok(match);
  assert.equal(match[1], origin + '/.well-known/oauth-protected-resource' + mcpPath);
  const metadata = await json(await request(match[1]));
  assert.equal(metadata.resource, resource);
  assert.equal(metadata.resource_name, 'ArvoBridge');
  assert.deepEqual(metadata.scopes_supported, [scope]);
  assert.deepEqual(await json(await request('/.well-known/oauth-protected-resource')), metadata);
  assert.equal((await request(match[1], { headers: { Host: 'untrusted.example.test' } })).status, 403);
  assert.equal((await fetch(stack.gatewayOrigin + new URL(match[1]).pathname)).status, 404);
  assert.equal((await request(mcpPath, { headers: { Origin: origin } })).status, 403);
  const as = await json(await request(origin + '/.well-known/oauth-authorization-server' + new URL(metadata.authorization_servers[0]).pathname));
  assert.equal(as.issuer, metadata.authorization_servers[0]);
  assert.notEqual(new URL(as.issuer).pathname, '/');
  assert.ok(as.authorization_response_iss_parameter_supported);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.equal(as.client_id_metadata_document_supported, undefined);
  assert.notEqual(as.authorization_endpoint, as.token_endpoint);
  const registration = await json(await request(as.registration_endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Isolated SDK fixture', redirect_uris: [callback],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
  }), 201);
  const clientId = registration.client_id;
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(16).toString('base64url');
  const params = {
    response_type: 'code', client_id: clientId, redirect_uri: callback, scope, state, resource,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  };
  const openForm = (override, headers) => request(
    as.authorization_endpoint + '?' + new URLSearchParams({ ...params, ...override }), { headers },
  );
  const remaining = async forwardedFor => {
    const form = await openForm({}, { 'X-Forwarded-For': forwardedFor });
    assert.equal(form.status, 200);
    await form.text();
    return form.headers.get('x-ratelimit-remaining');
  };
  assert.equal(await remaining('198.51.100.7'), '119');
  assert.equal(await remaining('198.51.100.8'), '119');
  assert.equal(await remaining('203.0.113.4, 198.51.100.7'), '118');
  async function csrfForm(status = 200, response) {
    const form = response ?? await openForm();
    assert.equal(form.status, status);
    assert.match(form.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal(form.headers.get('referrer-policy'), 'same-origin');
    const html = await form.text();
    assert.match(html, /<title>Authorize ArvoBridge<\/title>/);
    const token = /name="csrf" value="([^"]+)"/.exec(html);
    assert.ok(token);
    return token[1];
  }
  assert.equal((await openForm({ code_challenge_method: 'plain' })).status, 400);
  assert.equal((await openForm({ redirect_uri: 'https://untrusted.example.test/callback' })).status, 400);
  assert.equal((await openForm({ resource: resource + '/other' })).status, 400);
  const scopeFailure = new URL((await openForm({ scope: 'workbench:admin' })).headers.get('location'));
  assert.equal(scopeFailure.searchParams.get('error'), 'invalid_scope');
  assert.equal(scopeFailure.searchParams.get('iss'), as.issuer);
  const submit = (csrf, fields, headers) => post(as.authorization_endpoint, { csrf, action: 'approve', passphrase, ...fields }, headers);
  assert.equal((await submit('invalid-form')).status, 400);
  assert.equal((await submit(await csrfForm(), {}, { Origin: 'null' })).status, 403);
  assert.equal((await submit(await csrfForm(), {}, { Origin: 'https://untrusted.example.test' })).status, 403);
  const denied = new URL((await submit(await csrfForm(), { action: 'deny' })).headers.get('location'));
  assert.equal(denied.searchParams.get('error'), 'access_denied');
  assert.equal(denied.searchParams.get('state'), state);
  assert.equal(denied.searchParams.get('iss'), as.issuer);
  const wrongKey = await submit(await csrfForm(), { passphrase: 'wrong' });
  const approved = await submit(await csrfForm(401, wrongKey), {}, { Origin: origin });
  assert.equal(approved.status, 302);
  const redirect = new URL(approved.headers.get('location'));
  assert.equal(redirect.origin + redirect.pathname, callback);
  assert.equal(redirect.searchParams.get('state'), state);
  assert.equal(redirect.searchParams.get('iss'), as.issuer);
  const code = redirect.searchParams.get('code');
  assert.ok(code);
  const exchange = (code, extras) => post(as.token_endpoint, {
    grant_type: 'authorization_code', client_id: clientId, code, redirect_uri: callback, code_verifier: verifier, ...extras,
  });
  assert.equal((await exchange(code, { resource: resource + '/other' })).status, 400);
  const credentials = await json(await exchange(code));
  assert.equal(credentials.scope, scope);
  assert.ok(credentials.refresh_token);
  assert.equal((await exchange(code)).status, 400);
  const second = new URL((await submit(await csrfForm())).headers.get('location')).searchParams.get('code');
  assert.equal((await exchange(second, { code_verifier: randomBytes(32).toString('base64url') })).status, 400);
  const refresh = (token, extras) => post(as.token_endpoint, {
    grant_type: 'refresh_token', client_id: clientId, refresh_token: token, ...extras,
  });
  assert.equal((await refresh(credentials.refresh_token, { resource: resource + '?other=1' })).status, 400);
  assert.equal((await refresh(credentials.refresh_token, { scope: 'workbench:admin' })).status, 400);
  const renewed = await json(await refresh(credentials.refresh_token, { resource }));
  assert.notEqual(renewed.refresh_token, credentials.refresh_token);

  async function callTools(token, { usePublicHost = true } = {}) {
    const client = new Client({ name: 'release-sdk', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(usePublicHost ? resource : stack.mcpUrl), {
      fetch: gatewayFetch,
      requestInit: { headers: access(token) },
    });
    try {
      await client.connect(transport);
      assert.equal((await client.listTools()).tools.length, 9);
      const opts = { name: 'workbench_file', arguments: { action: 'read', path: 'readme.txt' } };
      const reply = await client.callTool(opts);
      assert.match(JSON.stringify(reply), /isolated OAuth readback/);
      const blocked = await client.callTool({ ...opts, arguments: { ...opts.arguments, cwd: sibling } });
      assert.equal(blocked.isError, true);
      assert.match(JSON.stringify(blocked), /CWD_OUTSIDE_PROJECT_ROOTS/);
      assert.doesNotMatch(JSON.stringify(blocked), /outside OAuth workspace/);
      const secret = await client.callTool({
        ...opts, arguments: { ...opts.arguments, path: 'state/.workbench-oauth/owner.key' },
      });
      const serialized = JSON.stringify(secret);
      assert.ok(!serialized.includes(passphrase));
      assert.match(serialized, /SECRET_FILE_BLOCKED|拒绝|403/);
    } finally {
      await client.close();
    }
  }
  await callTools(renewed.access_token);
  await callTools(bridgeToken, { usePublicHost: false });
  assert.equal((await request(mcpPath, { headers: { ...access(renewed.access_token), Origin: origin } })).status, 403);
  assert.equal((await fetch(stack.mcpUrl, { headers: access(renewed.access_token) })).status, 401);
  const ntfyPath = new URL(stack.ntfyUrl).pathname + '/json?poll=1';
  assert.equal((await request(ntfyPath, { headers: access(renewed.access_token) })).status, 401);
  const ntfyReply = await request(ntfyPath, { headers: access(ntfyToken) });
  assert.equal(ntfyReply.status, 200);
  await ntfyReply.text();
  assert.equal((await request(mcpPath, { headers: access(ntfyToken) })).status, 401);
  await stack.stop();
  stack = undefined;
  stack = await startFullStack(env);
  assert.equal(await privateValue(stack.oauthOwnerKeyFile), passphrase);
  await callTools(renewed.access_token);
  const afterRestart = await json(await refresh(renewed.refresh_token));
  const revoked = await post(as.revocation_endpoint, {
    client_id: clientId, token: afterRestart.refresh_token, token_type_hint: 'refresh_token',
  });
  assert.equal(revoked.status, 200);
  assert.equal((await refresh(afterRestart.refresh_token)).status, 400);
  assert.equal((await request(mcpPath, { headers: access(afterRestart.access_token) })).status, 401);

  const third = new URL((await submit(await csrfForm())).headers.get('location')).searchParams.get('code');
  const replayGrant = await json(await exchange(third, { resource }));
  const rotated = await json(await refresh(replayGrant.refresh_token));
  assert.equal((await refresh(replayGrant.refresh_token)).status, 400);
  assert.equal((await request(mcpPath, { headers: access(rotated.access_token) })).status, 401);
});
