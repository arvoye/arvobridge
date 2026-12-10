import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { runSmoke, startFullStack } from '../src/cli.js';

function rawHttp(targetUrl, { method = 'GET', headers = {}, body } = {}) {
  const parsed = new URL(targetUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: parsed.pathname + parsed.search,
      method,
      headers,
      agent: false,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          raw,
          body: raw.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('full-stack smoke check verifies 9 MCP tools, instructions, preview UI, auth, Host allowlist, todos, file exchange SHA-256, private ntfy and ticket proxy', async () => {
  const res = await runSmoke();
  assert.equal(res.ok, true);
  assert.equal(res.tools.length, 9);
  assert.deepEqual(res.tools, [
    'workbench_control',
    'workbench_dispatch',
    'workbench_file',
    'workbench_notifications',
    'workbench_overview',
    'workbench_poll',
    'workbench_preview',
    'workbench_preview_asset',
    'workbench_sessions',
  ]);
});

test('smoke ignores service environment and leaves external credentials and push receiver untouched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-smoke-env-'));
  const bridge = join(dir, 'new-bridge.token');
  const ntfy = join(dir, 'new-ntfy.token');
  const apiToken = join(dir, 'existing-api-token');
  const configPath = join(dir, 'invalid-configuration.json');
  const outsideState = join(dir, 'external-state');
  const sentinel = 'fixture-do-not-modify';
  writeFileSync(apiToken, sentinel);
  writeFileSync(configPath, sentinel);
  let pushes = 0;
  const receiver = createServer((_req, res) => { pushes++; res.end('audit fixture'); });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => receiver.close(resolve)));
  const pollution = {
    BRIDGE_TOKEN_FILE: bridge, WORKBENCH_NTFY_TOKEN_FILE: ntfy, WORKBENCH_TOKEN_FILE: apiToken,
    WORKBENCH_STRICT_OPERATOR: '1', WORKBENCH_APPROVAL_KEY_SHA256: 'invalid',
    WORKBENCH_DATA: outsideState, WORKBENCH_CONFIG: configPath, WORKBENCH_CWD: configPath,
    WORKBENCH_NEW_PROJECT_ROOTS: configPath, WORKBENCH_PROJECT_ROOTS: configPath,
    WORKBENCH_BIND: 'invalid', GATEWAY_BIND: 'invalid', GATEWAY_ALLOWED_HOSTS: 'rogue.example',
    WORKBENCH_OAUTH: '1', WORKBENCH_PUBLIC_BASE_URL: 'http://invalid.example',
    WORKBENCH_PREVIEW_APP_HTML: configPath, NTFY_TOPIC: 'unexpected-topic',
    WORKBENCH_NTFY_URL: 'http://127.0.0.1:' + receiver.address().port + '/audit-sentinel',
  };
  const previous = new Map(Object.keys(pollution).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  Object.assign(process.env, pollution);
  const result = await runSmoke();
  assert.equal(result.ok && result.tools.length, 9);
  for (const path of [bridge, ntfy, outsideState]) assert.equal(existsSync(path), false);
  for (const path of [apiToken, configPath]) assert.equal(readFileSync(path, 'utf8'), sentinel);
  assert.equal(process.env.BRIDGE_TOKEN_FILE, bridge);
  assert.equal(pushes, 0);
});

test('built-in ntfy replays history and delivers an interrupted task once after startup', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-ntfy-recovery-'));
  const state = join(dir, 'state');
  const cwd = join(dir, 'project');
  mkdirSync(cwd);
  const env = {
    WORKBENCH_DATA: state, WORKBENCH_CWD: cwd, WORKBENCH_PORT: '0', GATEWAY_PORT: '0',
    NTFY_TOPIC: 'updates', WORKBENCH_PUSH_DISCLOSURE: 'detailed',
  };
  let stack = await startFullStack(env);
  t.after(async () => {
    await stack?.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  const auth = { Authorization: 'Bearer ' + readFileSync(stack.ntfyTokenFile, 'utf8').trim() };
  const published = await fetch(stack.gatewayOrigin + '/', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'updates', message: 'before restart' }),
  });
  assert.equal(published.status, 200);
  await published.json();
  await stack.stop();
  stack = null;

  const storePath = join(state, 'workbench.json');
  const data = JSON.parse(readFileSync(storePath, 'utf8'));
  data.jobs.push({
    id: 'recovery-fixture', projectId: 'local', sessionId: 'fixture-session', agentId: 'codex',
    status: 'running', startedAt: Date.now(), events: [],
  });
  writeFileSync(storePath, JSON.stringify(data));

  async function pollMessages() {
    const response = await fetch(stack.ntfyUrl + '/json?poll=1&since=all', { headers: auth });
    assert.equal(response.status, 200);
    return (await response.text()).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(message => message.event === 'message');
  }
  stack = await startFullStack(env);
  let messages;
  for (let attempt = 0; attempt < 30; attempt++) {
    messages = await pollMessages();
    if (messages.length >= 2) break;
    await wait(50);
  }
  assert.equal(messages.length, 2);
  assert.equal(messages[0].message, 'before restart');
  assert.match(messages[1].message, /上次退出时结果未确认/);
  assert.ok(existsSync(join(state, 'ntfy-messages.json')));
  await stack.stop();
  stack = null;
  stack = await startFullStack(env);
  assert.deepEqual((await pollMessages()).map(message => message.id), messages.map(message => message.id));
});

test('standalone gateway enforces CORS/Host/auth, exposes MCP Events, supports since_event_id poll and strictOperator isolation', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-public-gw-'));
  const workDir = join(dir, 'work');
  const stateDir = join(dir, 'state');
  mkdirSync(workDir, { recursive: true });
  const stack = await startFullStack({
    WORKBENCH_DATA: stateDir,
    WORKBENCH_CWD: workDir,
    WORKBENCH_PORT: '0',
    GATEWAY_PORT: '0',
    WORKBENCH_PUBLIC_BASE_URL: 'https://demo.example.org',
    WORKBENCH_DISABLE_WARMUP: '1',
    WORKBENCH_DISABLE_PUSH: '1',
    NTFY_ENABLE: '1',
  });
  t.after(async () => {
    await stack.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const bridgeToken = readFileSync(stack.bridgeTokenFile, 'utf8').trim();
  const postMcp = (method, params, extraHeaders = {}) => rawHttp(stack.mcpUrl, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': '2025-03-26',
      authorization: 'Bearer ' + bridgeToken,
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

  // 1. Cross-origin browser request rejected on MCP endpoint
  const cors = await postMcp('tools/list', {}, { origin: 'https://evil.example' });
  assert.equal(cors.status, 403);

  // 2. Allowed public host derived from WORKBENCH_PUBLIC_BASE_URL accepted
  const allowedHostRes = await rawHttp(stack.gatewayOrigin + '/health', {
    headers: { host: 'demo.example.org' },
  });
  assert.equal(allowedHostRes.status, 200);
  const healthBody = JSON.parse(allowedHostRes.body);
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.ntfy_enabled, true);
  assert.equal(healthBody.tickets_enabled, true);

  // 3. MCP Events catalog works via JSON-RPC
  const evList = await postMcp('events/list', {});
  assert.equal(evList.status, 200);
  const evParsed = JSON.parse(evList.body);
  assert.ok(Array.isArray(evParsed.result?.events) && evParsed.result.events.length >= 5);

  // 4. Incremental unchanged inbox poll returns tiny payload (~128B)
  const pollRes = await postMcp('tools/call', {
    name: 'workbench_poll',
    arguments: { since_event_id: 999999 },
  });
  assert.equal(pollRes.status, 200);
  const pollLine = /^data: (.+)$/m.exec(pollRes.body)?.[1] ?? pollRes.body;
  const pollPayload = JSON.parse(pollLine).result.structuredContent;
  assert.equal(pollPayload.unchanged, true);
  assert.ok(Buffer.byteLength(JSON.stringify(pollPayload)) < 200);

  // Link navigation reaches the daemon. A submission from the same external page is denied.
  const expiredLink = await rawHttp(stack.gatewayOrigin + '/a/' + 'b'.repeat(64), {
    headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate' },
  });
  assert.equal(expiredLink.status, 410);
  assert.match(expiredLink.headers['content-security-policy'], /frame-ancestors 'none'/);
  const badTicketPost = await rawHttp(stack.gatewayOrigin + '/a/' + 'b'.repeat(64), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'https://attacker.example',
      'sec-fetch-site': 'cross-site',
    },
    body: JSON.stringify({ action: 'cancel' }),
  });
  assert.equal(badTicketPost.status, 403);

  // 6. workbench_file schema advertises _meta['openai/fileParams'], returns ImageContent without structuredContent,
  //    and streams /f/ download & mobile upload bit-for-bit through standalone Gateway
  const listRes = await postMcp('tools/list', {});
  const listLine = /^data: (.+)$/m.exec(listRes.body)?.[1] ?? listRes.body;
  const fileTool = JSON.parse(listLine).result.tools.find(tool => tool.name === 'workbench_file');
  assert.deepEqual(fileTool?._meta?.['openai/fileParams'], ['file']);

  const pngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  const pngHash = createHash('sha256').update(pngBuf).digest('hex');
  writeFileSync(join(workDir, 'shot.png'), pngBuf);

  const imgRes = await postMcp('tools/call', { name: 'workbench_file', arguments: { action: 'read', path: 'shot.png' } });
  const imgLine = /^data: (.+)$/m.exec(imgRes.body)?.[1] ?? imgRes.body;
  const imgParsed = JSON.parse(imgLine).result;
  assert.deepEqual(imgParsed.content.map(c => c.type), ['image', 'text']);
  assert.equal('structuredContent' in imgParsed, false);
  const imgMeta = JSON.parse(imgParsed.content[1].text);
  assert.ok(imgMeta.download?.download_path?.startsWith('/f/'));

  const dlRes = await rawHttp(stack.gatewayOrigin + imgMeta.download.download_path);
  assert.equal(dlRes.status, 200);
  assert.equal(createHash('sha256').update(dlRes.raw).digest('hex'), pngHash);

  const upRes = await postMcp('tools/call', { name: 'workbench_file', arguments: { action: 'upload_ticket', target_dir: '.workbench-inbox' } });
  const upLine = /^data: (.+)$/m.exec(upRes.body)?.[1] ?? upRes.body;
  const upPayload = JSON.parse(upLine).result.structuredContent;
  assert.ok(upPayload.upload_path?.startsWith('/f/'));

  const badUp = await rawHttp(stack.gatewayOrigin + upPayload.upload_path, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'x-filename': 'x.png' },
    body: pngBuf,
  });
  assert.equal(badUp.status, 403);

  const okUp = await rawHttp(stack.gatewayOrigin + upPayload.upload_path, {
    method: 'POST',
    headers: { origin: stack.gatewayOrigin, 'sec-fetch-site': 'same-origin', 'x-filename': 'mobile.png', 'content-type': 'image/png' },
    body: pngBuf,
  });
  assert.equal(okUp.status, 200);
  const saved = JSON.parse(okUp.body);
  assert.equal(saved.sha256, pngHash);
  assert.equal(saved.rel_path, '.workbench-inbox/mobile.png');

  // 7. Standalone ntfy emits standard attachment metadata
  const ntfyToken = readFileSync(stack.ntfyTokenFile, 'utf8').trim();
  const ntfyPub = await rawHttp(stack.gatewayOrigin + '/', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ntfyToken, 'content-type': 'application/json' },
    body: JSON.stringify({
      topic: 'workbench',
      title: '[文件] shot.png',
      message: '下载原图',
      attach: imgMeta.download.download_url,
      filename: 'shot.png',
      attach_type: 'image/png',
      attach_size: pngBuf.length,
    }),
  });
  assert.equal(ntfyPub.status, 200);
  const ntfyMsg = JSON.parse(ntfyPub.body);
  // 8. v0.5.0: initialize returns clean onboarding instructions (without personal shorthand),
  //    workbench_preview serves hybrid MCP Apps payload, and /f/ view exposes CORP header for iframe preview
  const initRes = await postMcp('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'public-test', version: '0.5.0' },
  });
  const initLine = /^data: (.+)$/m.exec(initRes.body)?.[1] ?? initRes.body;
  const initResult = JSON.parse(initLine).result;
  assert.ok(typeof initResult.instructions === 'string' && initResult.instructions.includes('首次连接'));
  assert.equal(initResult.instructions.includes('\u300c\uff1f\u300d'), false);

  const previewRes = await postMcp('tools/call', { name: 'workbench_preview', arguments: { path: 'shot.png' } });
  const previewLine = /^data: (.+)$/m.exec(previewRes.body)?.[1] ?? previewRes.body;
  const previewResult = JSON.parse(previewLine).result;
  assert.equal(previewResult.structuredContent.count, 1);
  assert.equal(previewResult.structuredContent.items[0].kind, 'image');
  assert.ok(previewResult.structuredContent.items[0].view_url?.startsWith('https://demo.example.org/f/'));
  const inlineRes = await rawHttp(stack.gatewayOrigin + previewResult.structuredContent.items[0].download_path + '?inline=1');
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers['cross-origin-resource-policy'], 'cross-origin');

  // 8b. SVG preview classifies as image (not binary), populates inline thumb, returns bit-exact vector asset & sandboxed /f/ inline
  const svgBuf = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450" viewBox="0 0 800 450"><rect width="800" height="450" fill="#111"/></svg>', 'utf8');
  const svgHash = createHash('sha256').update(svgBuf).digest('hex');
  writeFileSync(join(workDir, 'arch.svg'), svgBuf);
  const svgPrevRes = await postMcp('tools/call', { name: 'workbench_preview', arguments: { path: 'arch.svg' } });
  const svgPrevLine = /^data: (.+)$/m.exec(svgPrevRes.body)?.[1] ?? svgPrevRes.body;
  const svgPrevResult = JSON.parse(svgPrevLine).result;
  assert.equal(svgPrevResult.structuredContent.items[0].kind, 'image');
  assert.equal(svgPrevResult.structuredContent.items[0].mime_type, 'image/svg+xml');
  assert.equal(svgPrevResult.structuredContent.items[0].width, 800);
  assert.equal(svgPrevResult.structuredContent.items[0].height, 450);
  assert.match(svgPrevResult._meta?.inline_thumbs?.['arch.svg']?.data_url || '', /^data:image\/svg\+xml;base64,/);

  const svgAssetRes = await postMcp('tools/call', { name: 'workbench_preview_asset', arguments: { path: 'arch.svg', quality: 'original' } });
  const svgAssetLine = /^data: (.+)$/m.exec(svgAssetRes.body)?.[1] ?? svgAssetRes.body;
  const svgAsset = JSON.parse(svgAssetLine).result.structuredContent;
  assert.equal(svgAsset.mime_type, 'image/svg+xml');
  assert.equal(svgAsset.sha256, svgHash);
  assert.equal(Buffer.from(svgAsset.data_url.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').compare(svgBuf), 0);

  const svgDlRes = await rawHttp(stack.gatewayOrigin + svgPrevResult.structuredContent.items[0].download_path + '?inline=1');
  assert.equal(svgDlRes.status, 200);
  assert.equal(svgDlRes.headers['content-type'], 'image/svg+xml');
  assert.match(svgDlRes.headers['content-security-policy'] || '', /\bsandbox\b/);
  assert.equal(createHash('sha256').update(svgDlRes.raw).digest('hex'), svgHash);

  // 9. Inbox poll returns attention_summary and subsequent poll remains a complete snapshot
  const inbox1 = await postMcp('tools/call', { name: 'workbench_poll', arguments: {} });
  const inbox1Data = JSON.parse(/^data: (.+)$/m.exec(inbox1.body)?.[1] ?? inbox1.body).result.structuredContent;
  assert.equal(inbox1Data.attention_summary?.running_count, 0);
  const inbox2 = await postMcp('tools/call', { name: 'workbench_poll', arguments: {} });
  const inbox2Data = JSON.parse(/^data: (.+)$/m.exec(inbox2.body)?.[1] ?? inbox2.body).result.structuredContent;
  assert.equal(inbox2Data.delta, undefined);
  assert.deepEqual(inbox2Data.attention_summary, inbox1Data.attention_summary);
});

test('standalone gateway publishes MCP refresh recovery notice only when gateway-restart-pending marker exists', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-gw-recovery-'));
  const stateDir = join(dir, 'state');
  const workDir = join(dir, 'workspace');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const markerPath = join(stateDir, 'gateway-restart-pending.json');
  writeFileSync(markerPath, JSON.stringify({ requestedAt: Date.now() }) + '\n', 'utf8');

  const stack = await startFullStack({
    ...process.env,
    WORKBENCH_DATA: stateDir,
    WORKBENCH_CWD: workDir,
    WORKBENCH_PORT: '0',
    GATEWAY_PORT: '0',
    WORKBENCH_DISABLE_WARMUP: '1',
    WORKBENCH_DISABLE_PUSH: '1',
    NTFY_ENABLE: '1',
  });
  t.after(async () => {
    await stack.stop().catch(() => {});
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  });

  assert.equal(existsSync(markerPath), false);
  const ntfyToken = readFileSync(stack.ntfyTokenFile, 'utf8').trim();
  const pollRes = await rawHttp(stack.ntfyUrl + '/json?poll=1', {
    headers: { authorization: 'Bearer ' + ntfyToken },
  });
  assert.equal(pollRes.status, 200);
  assert.match(pollRes.body, /网关已恢复/);
  assert.match(pollRes.body, /刷新 MCP 插件连接/);
});
