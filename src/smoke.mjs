import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { startFullStack } from './cli.js';

const PROTOCOL_VERSION = '2025-03-26';
const EXPECTED_TOOLS = [
  'workbench_control',
  'workbench_dispatch',
  'workbench_file',
  'workbench_notifications',
  'workbench_overview',
  'workbench_poll',
  'workbench_preview',
  'workbench_preview_asset',
  'workbench_sessions',
];

function rawHttp(targetUrl, { method = 'GET', headers = {}, body } = {}) {
  const parsed = new URL(targetUrl);
  return new Promise((resolveReq, rejectReq) => {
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
      res.on('end', () => resolveReq({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', rejectReq);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function main() {
  const workDir = process.cwd();
  let stack;
  try {
    stack = await startFullStack();
    const bridgeToken = readFileSync(stack.bridgeTokenFile, 'utf8').trim();
    const ntfyToken = readFileSync(stack.ntfyTokenFile, 'utf8').trim();

    const postMcp = (method, params, { token = bridgeToken, hostHeader } = {}) => rawHttp(stack.mcpUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(hostHeader ? { host: hostHeader } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const parseRpc = (res, label) => {
      if (res.status !== 200) throw new Error(`${label} returned HTTP ${res.status}: ${res.body.slice(0, 200)}`);
      const parsed = JSON.parse(/^data: (.+)$/m.exec(res.body)?.[1] ?? res.body);
      if (parsed.error || parsed.result?.isError) throw new Error(`${label} failed: ${res.body.slice(0, 300)}`);
      return parsed.result;
    };

    // 1. Auth + Host enforcement
    const anon = await postMcp('tools/list', {}, { token: null });
    if (anon.status !== 401) throw new Error(`Expected 401 for anonymous MCP, got ${anon.status}`);
    const badHost = await postMcp('tools/list', {}, { hostHeader: 'rogue.example' });
    if (badHost.status !== 403) throw new Error(`Expected 403 for rogue Host, got ${badHost.status}`);

    // 2. initialize.instructions + all 9 MCP tools + MCP Apps preview resource
    const init = parseRpc(await postMcp('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'workbench-smoke', version: '0.6.0' },
    }), 'initialize');
    if (typeof init?.instructions !== 'string' || !init.instructions.includes('ArvoBridge')) {
      throw new Error('initialize did not return expected server instructions');
    }
    if (!init.instructions.includes('操作携带当前 task_id') || !init.instructions.includes('查进度”并调用 workbench_poll')) {
      throw new Error('initialize did not return the task-card action instructions');
    }
    if (init?.serverInfo?.name !== 'workbench-bridge' || init?.serverInfo?.title !== 'ArvoBridge') {
      throw new Error('initialize did not return the stable MCP server name and ArvoBridge title');
    }
    const list = parseRpc(await postMcp('tools/list', {}), 'tools/list');
    const tools = (list.tools || []).map(t => t.name).sort();
    if (JSON.stringify(tools) !== JSON.stringify(EXPECTED_TOOLS)) {
      throw new Error(`Unexpected tools: ${tools.join(', ')}`);
    }
    const previewRes = parseRpc(await postMcp('resources/read', { uri: 'ui://workbench/preview.html' }), 'resources/read');
    if (previewRes?.contents?.[0]?.mimeType !== 'text/html;profile=mcp-app' || !(previewRes.contents[0].text || '').includes('<title>ArvoBridge Artifact Preview</title>')) {
      throw new Error('ui://workbench/preview.html resource missing or invalid');
    }

    // 3. Overview + dry_run dispatch + shared project todos
    const overview = parseRpc(await postMcp('tools/call', {
      name: 'workbench_overview',
      arguments: { include_quota: false },
    }), 'workbench_overview').structuredContent;
    if (overview?.health !== 'ok') throw new Error(`Unexpected health: ${overview?.health}`);

    const dryRun = parseRpc(await postMcp('tools/call', {
      name: 'workbench_dispatch',
      arguments: { agent: 'codex', text: 'smoke check', resource_scope: 'read', dry_run: true },
    }), 'workbench_dispatch(dry_run)').structuredContent;
    if (dryRun?.dry_run !== true || dryRun?.valid !== true) throw new Error('dry_run failed');

    const todoRes = parseRpc(await postMcp('tools/call', {
      name: 'workbench_control',
      arguments: { action: 'todos', project_id: 'local', todo_action: 'upsert', title: 'smoke todo', todo_status: 'confirmed' },
    }), 'workbench_control(todos)').structuredContent;
    if (todoRes?.todo?.status !== 'confirmed') throw new Error('todos upsert failed');

    // 4. Built-in private ntfy deny-all auth + publish/poll round-trip
    const ntfyAnon = await rawHttp(stack.ntfyUrl + '/json?poll=1');
    if (ntfyAnon.status !== 401) throw new Error(`Expected 401 on anonymous ntfy, got ${ntfyAnon.status}`);
    const ntfyPub = await rawHttp(stack.gatewayOrigin + '/', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ntfyToken, 'content-type': 'application/json' },
      body: JSON.stringify({ topic: 'workbench', title: 'smoke', message: 'ok' }),
    });
    if (ntfyPub.status !== 200) throw new Error(`ntfy publish failed: HTTP ${ntfyPub.status}`);
    const ntfyPoll = await rawHttp(stack.ntfyUrl + '/json?poll=1', {
      headers: { authorization: 'Bearer ' + ntfyToken },
    });
    if (ntfyPoll.status !== 200 || !ntfyPoll.body.includes('"message":"ok"')) {
      throw new Error('ntfy authenticated poll failed');
    }

    // 5. Edge /a/<64hex> mobile ticket proxy returns 410 expired HTML for unknown token
    const expiredTicket = await rawHttp(stack.gatewayOrigin + '/a/' + 'a'.repeat(64));
    if (expiredTicket.status !== 410 || !expiredTicket.body.includes('失效')) {
      throw new Error(`Expected 410 expired ticket HTML, got HTTP ${expiredTicket.status}`);
    }

    // 6. Bidirectional file exchange smoke: direct read + /f/<64hex> signed download SHA-256 verification
    const sampleBuf = Buffer.from('# Smoke File\nSHA256 verification check\n', 'utf8');
    const sampleHash = createHash('sha256').update(sampleBuf).digest('hex');
    writeFileSync(join(workDir, 'smoke.md'), sampleBuf);
    const readFile = parseRpc(await postMcp('tools/call', {
      name: 'workbench_file',
      arguments: { action: 'read', path: 'smoke.md', include_download_link: true },
    }), 'workbench_file(read)').structuredContent;
    if (readFile?.sha256 !== sampleHash || !readFile?.download?.download_path?.startsWith('/f/')) {
      throw new Error('workbench_file read/share hash check failed');
    }
    const dlRes = await rawHttp(stack.gatewayOrigin + readFile.download.download_path);
    if (dlRes.status !== 200 || createHash('sha256').update(Buffer.from(dlRes.body, 'utf8')).digest('hex') !== sampleHash) {
      throw new Error(`Expected 200 bit-exact /f/ download, got HTTP ${dlRes.status}`);
    }

    // 7. Embedded MCP Apps preview metadata generation
    const previewCall = parseRpc(await postMcp('tools/call', {
      name: 'workbench_preview',
      arguments: { path: 'smoke.md' },
    }), 'workbench_preview').structuredContent;
    if (previewCall?.count !== 1 || previewCall?.items?.[0]?.name !== 'smoke.md') {
      throw new Error('workbench_preview metadata generation failed');
    }

    const agents = (overview.agents || []).map(a => ({ id: a.id, installed: Boolean(a.installed) }));
    console.log(JSON.stringify({ ok: true, tools, agents }));
  } finally {
    await stack?.stop().catch(() => {});
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
