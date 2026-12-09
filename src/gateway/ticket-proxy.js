const APPROVAL_TICKET_RE = /^\/a\/([a-f0-9]{64})$/;
const FILE_TICKET_RE = /^\/f\/([a-f0-9]{64})(?:\/[^/]{1,200})?$/;
const DETAIL_TICKET_RE = /^\/n\/[1-9][0-9]{0,15}\/[a-f0-9]{64}$/;
const DEFAULT_WORKBENCH_BASE = 'http://127.0.0.1:38781';

function normalizeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try { return new URL(raw.trim()).origin; } catch { return ''; }
}

/**
 * Reverse-proxies public mobile interaction pages (/a/<64hex>) and ephemeral file
 * download/upload tickets (/f/<64hex>[/<filename>]) to local Workbench.
 * Security relies on 256-bit short-lived capability tokens plus edge same-origin CSRF checks on POST.
 */
export function createWorkbenchTicketProxy({
  publicBaseUrl = '',
  workbenchBaseUrl = DEFAULT_WORKBENCH_BASE,
  fetchFn = fetch,
} = {}) {
  const expectedPublicOrigin = normalizeOrigin(publicBaseUrl);
  const upstreamBase = workbenchBaseUrl.replace(/\/+$/, '');
  const upstreamOrigin = normalizeOrigin(upstreamBase);

  return async function handleTicketProxy(request) {
    const reqUrl = new URL(request.url);
    const isApproval = APPROVAL_TICKET_RE.test(reqUrl.pathname);
    const isFile = !isApproval && FILE_TICKET_RE.test(reqUrl.pathname);
    const isDetail = DETAIL_TICKET_RE.test(reqUrl.pathname);
    if (!isApproval && !isFile && !isDetail) return new Response(null, { status: 404 });

    const allowedMethods = isDetail ? ['GET'] : isFile ? ['GET', 'HEAD', 'POST'] : ['GET', 'POST'];
    if (!allowedMethods.includes(request.method)) {
      return new Response(null, { status: 405, headers: { allow: allowedMethods.join(', ') } });
    }

    const origin = request.headers.get('origin');
    const fetchSite = request.headers.get('sec-fetch-site');
    // Links can be opened from chat or ntfy. Submissions still pass the same-origin checks.
    const enforceSameOrigin = request.method === 'POST';
    if (enforceSameOrigin) {
      if (fetchSite && !['same-origin', 'none'].includes(fetchSite)) {
        return Response.json({ error: { code: 'FORBIDDEN', message: '交互确认与文件上传仅接受同源提交' } }, { status: 403 });
      }
      if (origin) {
        const allowedOrigins = new Set([expectedPublicOrigin, reqUrl.origin].filter(Boolean));
        if (!allowedOrigins.has(origin)) {
          return Response.json({ error: { code: 'FORBIDDEN', message: '交互确认与文件上传仅接受同源提交' } }, { status: 403 });
        }
      }
    }

    const headers = new Headers();
    for (const h of ['content-type', 'content-length', 'range', 'x-filename']) {
      const val = request.headers.get(h);
      if (val) headers.set(h, val);
    }
    if (enforceSameOrigin) {
      headers.set('sec-fetch-site', 'same-origin');
      if (upstreamOrigin) headers.set('origin', upstreamOrigin);
    }

    const upstreamTarget = upstreamBase + reqUrl.pathname + (isFile ? reqUrl.search : '');
    const init = {
      method: request.method,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(isFile ? 60000 : 10000),
    };
    if (request.method === 'POST') {
      if (isFile && request.body) {
        init.body = request.body;
        init.duplex = 'half';
      } else {
        init.body = await request.arrayBuffer();
      }
    }

    let upstream;
    try {
      upstream = await fetchFn(upstreamTarget, init);
    } catch {
      return Response.json({ error: { code: 'WORKBENCH_UNAVAILABLE', message: '无法连接本机 Workbench 交互服务' } }, { status: 503 });
    }

    const outHeaders = new Headers();
    for (const name of [
      'content-type',
      'content-disposition',
      'content-length',
      'content-range',
      'accept-ranges',
      'etag',
      'x-file-sha256',
      'cross-origin-resource-policy',
      'cache-control',
      'content-security-policy',
      'referrer-policy',
      'x-frame-options',
      'x-content-type-options',
    ]) {
      const val = upstream.headers.get(name);
      if (val) outHeaders.set(name, val);
    }
    if (!outHeaders.has('cache-control')) outHeaders.set('cache-control', 'no-store');
    return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: outHeaders });
  };
}
