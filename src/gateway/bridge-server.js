import { activeTools } from './bridge-tools.js';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { createWorkbenchClient, WorkbenchError } from './bridge-client.js';
import { buildPreviewResourceMeta, PREVIEW_MIME_TYPE, PREVIEW_UI_URI, tools } from './bridge-tools.js';
import { WORKBENCH_BRIDGE_INSTRUCTIONS } from './bridge-ux.js';

export const workbenchBridgePath = '/mcp/workbench-bridge';
const DEFAULT_PREVIEW_HTML_PATH = fileURLToPath(new URL('./preview-app.html', import.meta.url));
const FALLBACK_PREVIEW_HTML = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>ArvoBridge Preview</title></head><body style="font-family:system-ui,sans-serif;padding:20px;"><h3>ArvoBridge 预览组件未找到</h3><p>请确认 src/gateway/preview-app.html 存在。</p></body></html>';

function jsonRpcOk(id, result) {
  return Response.json({ jsonrpc: '2.0', id, result }, {
    status: 200,
    headers: { 'cache-control': 'no-store' },
  });
}

function jsonRpcError(id, code, message, data) {
  return Response.json({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }, {
    status: 200,
    headers: { 'cache-control': 'no-store' },
  });
}

async function injectEventsCapability(response) {
  const ct = response.headers.get('content-type') || '';
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  const patchObject = obj => {
    if (obj && typeof obj === 'object' && obj.result && typeof obj.result === 'object' && obj.result.capabilities) {
      obj.result.capabilities = { ...obj.result.capabilities, events: {} };
    }
    return obj;
  };
  if (ct.includes('application/json')) {
    const text = await response.text();
    try {
      const parsed = JSON.parse(text);
      const patched = Array.isArray(parsed) ? parsed.map(patchObject) : patchObject(parsed);
      return new Response(JSON.stringify(patched), { status: response.status, headers });
    } catch {
      return new Response(text, { status: response.status, headers });
    }
  }
  if (ct.includes('text/event-stream')) {
    const text = await response.text();
    const out = text.split('\n').map(line => {
      if (!line.startsWith('data: ')) return line;
      try {
        const parsed = JSON.parse(line.slice(6));
        const patched = Array.isArray(parsed) ? parsed.map(patchObject) : patchObject(parsed);
        return 'data: ' + JSON.stringify(patched);
      } catch {
        return line;
      }
    }).join('\n');
    return new Response(out, { status: response.status, headers });
  }
  return response;
}

export function createWorkbenchBridge(request = createWorkbenchClient(), {
  publicBaseUrl = '',
  archivedFeatures = process.env.WORKBENCH_ARCHIVED_FEATURES === '1',
  maintenance = {},
  previewHtmlPath = process.env.WORKBENCH_PREVIEW_APP_HTML || DEFAULT_PREVIEW_HTML_PATH,
} = {}) {
  const ctx = { publicBaseUrl };
  const exposedTools = { ...(archivedFeatures ? tools : activeTools(tools)), ...maintenance };
  const previewResourceMeta = buildPreviewResourceMeta(publicBaseUrl);
  const loadPreviewHtml = () => (previewHtmlPath && existsSync(previewHtmlPath) ? readFileSync(previewHtmlPath, 'utf8') : FALLBACK_PREVIEW_HTML);

  const mcpHandler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'workbench-bridge', title: 'ArvoBridge', version: '0.6.0' },
      { instructions: WORKBENCH_BRIDGE_INSTRUCTIONS },
    );
    server.registerResource(
      'ArvoBridge Artifact Preview',
      PREVIEW_UI_URI,
      {
        title: 'ArvoBridge 本地图片与产物内嵌预览',
        description: '在对话内直接浏览本机 Agent 生成的原图、多图缩略图、捏合/双击缩放、局部标注、焦点同步与原件下载。',
        mimeType: PREVIEW_MIME_TYPE,
        _meta: previewResourceMeta,
      },
      async () => ({
        contents: [
          {
            uri: PREVIEW_UI_URI,
            mimeType: PREVIEW_MIME_TYPE,
            text: loadPreviewHtml(),
            _meta: previewResourceMeta,
          },
        ],
      }),
    );

    for (const [name, { run, ...definition }] of Object.entries(exposedTools)) {
      server.registerTool(name, definition, async args => {
        let payload;
        let failed = false;
        try {
          payload = await run(request, args, ctx);
        } catch (error) {
          failed = true;
          payload = { error: error instanceof WorkbenchError ? error.payload :
            { code: 'WORKBENCH_BRIDGE_ERROR', message: 'Workbench 桥接无法处理此请求。' } };
        }
        if (!failed && payload && typeof payload === 'object' && payload.__mcpResult) {
          return payload.__mcpResult;
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
          ...(failed ? { isError: true } : {}),
        };
      });
    }
    return server;
  }, { maxRequestBodySize: 768 * 1024 });

  async function handleEventRpc(body) {
    const { id, method, params = {} } = body;
    try {
      if (method === 'events/list') {
        const data = await request('/api/event-subscriptions');
        return jsonRpcOk(id, { events: data.catalog ?? [] });
      }
      if (method === 'events/subscribe') {
        const events = Array.isArray(params.events) ? params.events
          : (typeof params.event === 'string' ? [params.event] : ['*']);
        const callbackUrl = params.callbackUrl ?? params.callback_url;
        const secret = params.secret;
        const filters = params.filters ?? params.arguments ?? {};
        const data = await request('/api/event-subscriptions', {
          method: 'POST',
          timeout: 15000,
          body: {
            events,
            callbackUrl,
            secret,
            filters,
            ttlMs: params.ttlMs ?? params.ttl_ms,
            verifyChallenge: params.verifyChallenge !== false && params.verify_challenge !== false,
          },
        });
        return jsonRpcOk(id, data);
      }
      if (method === 'events/unsubscribe') {
        const subId = params.subscriptionId ?? params.subscription_id;
        if (typeof subId !== 'string' || !subId.trim()) {
          return jsonRpcError(id, -32602, 'events/unsubscribe 需要 subscriptionId');
        }
        const data = await request('/api/event-subscriptions/' + encodeURIComponent(subId.trim()), {
          method: 'DELETE',
        });
        return jsonRpcOk(id, data);
      }
      return null;
    } catch (error) {
      const payload = error instanceof WorkbenchError ? error.payload : { code: 'WORKBENCH_BRIDGE_ERROR', message: error?.message || '事件请求失败' };
      return jsonRpcError(id, payload.http_status === 400 ? -32602 : -32000, payload.message, payload);
    }
  }

  return {
    async fetch(httpRequest) {
      if (httpRequest.method !== 'POST') return mcpHandler.fetch(httpRequest);
      const ct = httpRequest.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return mcpHandler.fetch(httpRequest);
      const rawText = await httpRequest.text();
      let parsed;
      try { parsed = JSON.parse(rawText); } catch { parsed = null; }
      if (parsed && !Array.isArray(parsed) && typeof parsed.method === 'string') {
        if (['events/list', 'events/subscribe', 'events/unsubscribe'].includes(parsed.method)) {
          return handleEventRpc(parsed);
        }
        const cloned = new Request(httpRequest.url, {
          method: httpRequest.method,
          headers: httpRequest.headers,
          body: rawText,
        });
        const response = await mcpHandler.fetch(cloned);
        if (parsed.method === 'initialize' && response.ok) {
          return injectEventsCapability(response);
        }
        return response;
      }
      const cloned = new Request(httpRequest.url, {
        method: httpRequest.method,
        headers: httpRequest.headers,
        body: rawText,
      });
      return mcpHandler.fetch(cloned);
    },
  };
}
