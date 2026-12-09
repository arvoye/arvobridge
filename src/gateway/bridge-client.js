import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stateDirectory } from '../paths.mjs';

const defaultBaseUrl = 'http://127.0.0.1:38781';
const tokenPattern = /^[A-Za-z0-9._~-]{24,256}$/;
const transientCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);

export class WorkbenchError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.payload = { code, message, ...details };
  }
}

export function createWorkbenchClient({
  env = process.env,
  fetchFn = fetch,
  tokenFile,
  baseUrl,
  tokenPathConfig,
  retryDelayMs = 350,
} = {}) {
  const resolvedBaseUrl = (baseUrl || env.WORKBENCH_BASE_URL || defaultBaseUrl).replace(/\/+$/, '');
  const defaultPath = join(stateDirectory(undefined, env), 'api-token');

  return async function request(route, { query, method = 'GET', body, timeout = 8000 } = {}) {
    let token;
    try {
      if (env.WORKBENCH_TOKEN !== undefined) {
        token = env.WORKBENCH_TOKEN.trim();
      } else {
        let path = env.WORKBENCH_TOKEN_FILE ?? tokenFile;
        if (!path && tokenPathConfig) {
          try { path = (await readFile(tokenPathConfig, 'utf8')).trim(); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
        token = (await readFile(path || defaultPath, 'utf8')).trim();
      }
    } catch {
      throw new WorkbenchError('WORKBENCH_TOKEN_UNAVAILABLE', '无法读取 Workbench 令牌。请确认服务已启动且网关账户能读取 api-token。');
    }
    if (!tokenPattern.test(token)) {
      throw new WorkbenchError('WORKBENCH_TOKEN_INVALID', 'Workbench 令牌格式无效。请核对 WORKBENCH_TOKEN 或 api-token 文件。');
    }

    const url = new URL(resolvedBaseUrl + route);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, String(value));
    }
    const headers = { authorization: 'Bearer ' + token, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const deadline = Date.now() + timeout;
    const signal = AbortSignal.timeout(timeout);
    let response;
    let text;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          response = await fetchFn(url, { method, headers, body: JSON.stringify(body), signal, redirect: 'error' });
          break;
        } catch (error) {
          const code = error?.cause?.code;
          if (attempt === 0 && method === 'GET' && transientCodes.has(code) && !signal.aborted && deadline - Date.now() > 500) {
            await delay(retryDelayMs, undefined, { signal });
            continue;
          }
          throw error;
        }
      }
      if (response.status !== 401 && response.status < 500) text = await response.text();
    } catch {
      const code = signal.aborted ? 'WORKBENCH_TIMEOUT' : 'WORKBENCH_UNAVAILABLE';
      const message = signal.aborted ? 'Workbench 请求超时。' : '无法连接本机 Workbench（' + resolvedBaseUrl + '）。请检查服务是否启动。';
      throw new WorkbenchError(code, message);
    }
    if (response.status === 401) {
      void response.body?.cancel().catch(() => {});
      throw new WorkbenchError('WORKBENCH_UNAUTHORIZED', 'Workbench 拒绝了本机令牌。请核对令牌来源和服务配置。', { http_status: 401 });
    }
    if (response.status >= 500) {
      void response.body?.cancel().catch(() => {});
      throw new WorkbenchError('WORKBENCH_SERVER_ERROR', '本机 Workbench 暂时无法处理请求。请检查服务状态。', { http_status: response.status });
    }

    let data;
    try {
      // Preserve offsets even if an agent echoes the credential in its result.
      data = JSON.parse(text.replaceAll(token, '*'.repeat(token.length)));
    } catch {
      throw new WorkbenchError('WORKBENCH_INVALID_RESPONSE', 'Workbench 返回了无法读取的 JSON。', { http_status: response.status });
    }
    if (!response.ok) {
      const { code, message } = data?.error ?? {};
      throw new WorkbenchError(code || 'WORKBENCH_HTTP_ERROR', message || 'Workbench 拒绝了请求。', { http_status: response.status });
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new WorkbenchError('WORKBENCH_INVALID_RESPONSE', 'Workbench 返回了无效的响应对象。');
    }
    return data;
  };
}
