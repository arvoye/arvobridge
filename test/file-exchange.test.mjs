import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { FileTicketStore, resolveAuthorizedFile } from '../src/file-exchange.mjs';
import { createWorkbenchTicketProxy } from '../src/gateway/ticket-proxy.js';
import { createWorkbenchServer } from '../src/server.mjs';

const sha256 = buf => createHash('sha256').update(buf).digest('hex');

test('file exchange supports secure text/image/office read, bit-exact /f/ download, mobile upload, and ntfy attach push', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-file-exchange-'));
  const proj = join(dir, 'repo');
  const outside = join(dir, 'outside-secret.txt');
  mkdirSync(proj, { recursive: true });

  const mdContent = [
    '# Workbench File Flow',
    'Line 2: 逐字节保真测试',
    'Line 3: token = sk-proj-' + 'fixture-only-1234567890'.repeat(2),
    'Line 4: final line',
  ].join('\n');
  const mdBuf = Buffer.from(mdContent, 'utf8');
  writeFileSync(join(proj, 'notes.md'), mdBuf);
  writeFileSync(join(proj, '.env'), 'SECRET_KEY=supersecret\n', 'utf8');
  writeFileSync(outside, 'outside data', 'utf8');

  // Real 1x1 PNG binary
  const pngBuf = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  writeFileSync(join(proj, 'shot.png'), pngBuf);

  // Random 64 KB binary file for exact streaming SHA-256 + HTTP Range check
  const binBuf = Buffer.alloc(65536);
  for (let i = 0; i < binBuf.length; i++) binBuf[i] = (i * 31 + 17) & 0xff;
  writeFileSync(join(proj, 'archive.zip'), binBuf);

  // Create real DOCX/XLSX/PPTX if windows-local-mcp/.venv python exists
  const py = 'D:\\Example Projects\\windows-local-mcp\\.venv\\Scripts\\python.exe';
  const hasVenvPy = existsSync(py);
  if (hasVenvPy) {
    execFileSync(py, ['-c', `
import zipfile
from pathlib import Path
from docx import Document
p = Path(${JSON.stringify(proj)})
d = Document()
d.add_heading("测试报告", 1)
d.add_paragraph("DOCX_MARKER_2026")
d.save(p / "report.docx")
with zipfile.ZipFile(p / "sheet.xlsx", "w") as zf:
    zf.writestr("xl/workbook.xml", '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Data" sheetId="1"/></sheets></workbook>')
    zf.writestr("xl/sharedStrings.xml", '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>XLSX_MARKER_2026</t></si></sst>')
    zf.writestr("xl/worksheets/sheet1.xml", '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>')
with zipfile.ZipFile(p / "deck.pptx", "w") as zf:
    zf.writestr("ppt/slides/slide1.xml", '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>PPTX_MARKER_2026</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
`], { timeout: 10000 });
  }

  const ntfyPushes = [];
  const app = createWorkbenchServer({
    port: 0,
    bind: '127.0.0.1',
    stateDir: join(dir, 'state'),
    cwd: proj,
    projectRoots: [proj],
    publicBaseUrl: 'https://demo.example.test',
    manualApproval: false,
    pushEnv: { WORKBENCH_NTFY_URL: 'http://127.0.0.1:18765/workbench', WORKBENCH_NTFY_TOKEN: 'tk_local_test_only' },
    pushFetch: async (url, init) => {
      ntfyPushes.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ id: 'ntfy-file-1' }), { status: 200 });
    },
  });
  t.after(async () => { await app.stop(); try { rmSync(dir, { recursive: true, force: true }); } catch {} });

  const base = await app.start();
  const token = readFileSync(join(dir, 'state', 'api-token'), 'utf8').trim();
  const api = async (path, { method, payload, expected = 200 } = {}) => {
    const res = await fetch(base + '/api' + path, {
      method: method || (payload === undefined ? 'GET' : 'POST'),
      headers: { Authorization: 'Bearer ' + token, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    const data = await res.json();
    assert.equal(res.status, expected, JSON.stringify(data));
    return data;
  };

  // 1. List hides .env and lists normal files
  const listed = await api('/files/list?depth=2');
  assert.ok(listed.items.some(i => i.path === 'notes.md'));
  assert.ok(!listed.items.some(i => i.path === '.env'), '.env must never be listed');

  // 2. Security blocks .env, path traversal, and SSRF receive
  const envBlocked = await api('/files/read', { payload: { path: '.env' }, expected: 403 });
  assert.equal(envBlocked.error?.code, 'SECRET_FILE_BLOCKED');
  const shareEnvBlocked = await api('/files/share', { payload: { path: '.env' }, expected: 403 });
  assert.equal(shareEnvBlocked.error?.code, 'SECRET_FILE_BLOCKED');
  const outsideBlocked = await api('/files/read', { payload: { path: outside }, expected: 403 });
  assert.equal(outsideBlocked.error?.code, 'PATH_OUTSIDE_ROOT');
  const ssrfBlocked = await api('/files/receive', { payload: { download_url: 'http://127.0.0.1:38781/api/health' }, expected: 400 });
  assert.equal(ssrfBlocked.error?.code, 'INVALID_REMOTE_URL');
  const evilHostBlocked = await api('/files/receive', { payload: { download_url: 'https://evil.example.com/a.bin' }, expected: 403 });
  assert.equal(evilHostBlocked.error?.code, 'REMOTE_HOST_NOT_ALLOWED');

  // 3. Direct UTF-8 text read with pagination, secret redaction, exact SHA-256, and optional download ticket
  const textPage1 = await api('/files/read', {
    payload: { path: 'notes.md', start_line: 1, max_lines: 3, include_download_link: true },
  });
  assert.equal(textPage1.kind, 'text');
  assert.equal(textPage1.total_lines, 4);
  assert.equal(textPage1.truncated, true);
  assert.equal(textPage1.next_start_line, 4);
  assert.equal(textPage1.sha256, sha256(mdBuf));
  assert.match(textPage1.text, /\[REDACTED_API_KEY\]/);
  assert.ok(textPage1.download?.download_path?.startsWith('/f/'));

  // 4. Image read returns base64 Image payload + fallback download ticket
  const imgRead = await api('/files/read', { payload: { path: 'shot.png' } });
  assert.equal(imgRead.kind, 'image');
  assert.equal(imgRead.image?.mime_type, 'image/png');
  assert.equal(Buffer.from(imgRead.image.base64, 'base64').compare(pngBuf), 0);
  assert.ok(imgRead.download?.download_url?.startsWith('https://demo.example.test/f/'));

  // 5. DOCX / XLSX / PPTX extraction
  if (hasVenvPy) {
    const docxRead = await api('/files/read', { payload: { path: 'report.docx' } });
    assert.equal(docxRead.kind, 'document');
    assert.match(docxRead.text, /DOCX_MARKER_2026/);
    const xlsxRead = await api('/files/read', { payload: { path: 'sheet.xlsx' } });
    assert.match(xlsxRead.text, /XLSX_MARKER_2026/);
    const pptxRead = await api('/files/read', { payload: { path: 'deck.pptx' } });
    assert.match(pptxRead.text, /PPTX_MARKER_2026/);
  }

  // 6. Share binary file + push_to_phone via ntfy attachment + bit-exact download + Range + max_downloads
  const shared = await api('/files/share', {
    payload: { path: 'archive.zip', max_downloads: 2, push_to_phone: true },
  });
  assert.equal(shared.sha256, sha256(binBuf));
  assert.equal(shared.phone_push?.sent, true);
  assert.equal(ntfyPushes.length, 1);
  assert.equal(ntfyPushes[0].body.attach, shared.download_url);
  assert.equal(ntfyPushes[0].body.filename, 'archive.zip');

  // Mobile view landing card (?view=1) does NOT consume download quota
  const viewRes = await fetch(base + shared.view_path);
  assert.equal(viewRes.status, 200);
  assert.match(await viewRes.text(), /下载原文件（逐字节保真）/);

  // Download #1: full binary bit-exact SHA-256 check
  const dl1 = await fetch(base + shared.download_path);
  assert.equal(dl1.status, 200);
  assert.equal(dl1.headers.get('x-file-sha256'), sha256(binBuf));
  const dl1Buf = Buffer.from(await dl1.arrayBuffer());
  assert.equal(sha256(dl1Buf), sha256(binBuf));

  // Download #2: HTTP Range 206 partial content
  const dl2 = await fetch(base + shared.download_path, { headers: { Range: 'bytes=0-1023' } });
  assert.equal(dl2.status, 206);
  const dl2Buf = Buffer.from(await dl2.arrayBuffer());
  assert.equal(dl2Buf.length, 1024);
  assert.equal(dl2Buf.compare(binBuf.subarray(0, 1024)), 0);

  // Download #3: exceeds max_downloads=2 -> 410 Gone
  const dl3 = await fetch(base + shared.download_path);
  assert.equal(dl3.status, 410);

  // 7. Reverse mobile upload ticket: GET HTML + streaming POST + anti-overwrite + SHA-256 + receipt
  const upTicket = await api('/files/upload-ticket', {
    payload: { target_dir: '.workbench-inbox', push_to_phone: true },
  });
  assert.ok(upTicket.upload_path.startsWith('/f/'));
  const upPage = await fetch(base + upTicket.upload_path);
  assert.equal(upPage.status, 200);
  assert.match(await upPage.text(), /上传文件到电脑项目/);

  const uploadRes1 = await fetch(base + upTicket.upload_path, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('手机截图.png'), Origin: base },
    body: pngBuf,
  });
  assert.equal(uploadRes1.status, 200);
  const upData1 = await uploadRes1.json();
  assert.equal(upData1.sha256, sha256(pngBuf));
  assert.equal(upData1.rel_path, '.workbench-inbox/手机截图.png');

  // Upload same filename again -> auto-dedupes to prevent overwrite!
  const uploadRes2 = await fetch(base + upTicket.upload_path, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'X-Filename': encodeURIComponent('手机截图.png'), Origin: base },
    body: pngBuf,
  });
  assert.equal(uploadRes2.status, 200);
  const upData2 = await uploadRes2.json();
  assert.equal(upData2.rel_path, '.workbench-inbox/手机截图 (1).png');

  // Ticket status returns uploaded receipts
  const statusRes = await api('/files/tickets/' + upTicket.ticket_id);
  assert.equal(statusRes.uploaded.length, 2);
  assert.equal(sha256(readFileSync(join(proj, '.workbench-inbox', '手机截图.png'))), sha256(pngBuf));

  const unicodeShare = await api('/files/share', { payload: { path: upData2.rel_path } });
  const unicodeDownload = await fetch(base + unicodeShare.download_path);
  assert.equal(unicodeDownload.status, 200);
  const disposition = unicodeDownload.headers.get('content-disposition');
  assert.match(disposition, /^attachment; filename="[_]+ \(1\)\.png"; filename\*=UTF-8''[^()]+$/);
  assert.equal(decodeURIComponent(disposition.split("UTF-8''")[1]), '\u624b\u673a\u622a\u56fe (1).png');
  assert.deepEqual(Buffer.from(await unicodeDownload.arrayBuffer()), pngBuf);

  // 8. Safe SVG image preview, MIME, sandboxed /f/ inline header, and dark-mode CSS cascade order
  const svgContent = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><rect width="640" height="360" fill="#18181b"/><text x="24" y="48" fill="#fff">SVG</text></svg>';
  const svgBuf = Buffer.from(svgContent, 'utf8');
  writeFileSync(join(proj, 'diagram.svg'), svgBuf);

  const svgList = await api('/files/list?depth=1');
  const svgEntry = svgList.items.find(i => i.path === 'diagram.svg');
  assert.equal(svgEntry?.mime_type, 'image/svg+xml');

  // workbench_file(read) keeps SVG as UTF-8 text so vision APIs are not sent unsupported image/svg+xml
  const svgTextRead = await api('/files/read', { payload: { path: 'diagram.svg' } });
  assert.equal(svgTextRead.kind, 'text');
  assert.match(svgTextRead.text, /<svg\b/);

  // /api/files/preview-asset returns vector SVG image data_url for thumb/view/original with parsed viewBox dims
  for (const quality of ['thumb', 'view', 'original']) {
    const svgPrev = await api('/files/preview-asset', { payload: { path: 'diagram.svg', quality } });
    assert.equal(svgPrev.kind, 'image');
    assert.equal(svgPrev.mime_type, 'image/svg+xml');
    assert.equal(svgPrev.quality, 'original');
    assert.equal(svgPrev.width, 640);
    assert.equal(svgPrev.height, 360);
    assert.equal(svgPrev.sha256, sha256(svgBuf));
    assert.match(svgPrev.data_url, /^data:image\/svg\+xml;base64,/);
    assert.equal(Buffer.from(svgPrev.data_url.replace(/^data:image\/svg\+xml;base64,/, ''), 'base64').compare(svgBuf), 0);
  }

  // Invalid SVG content is rejected safely
  for (const dimension of ['width="800"', 'height="450"']) {
    writeFileSync(join(proj, 'sized.svg'), svgContent.replace(' viewBox=', ' ' + dimension + ' viewBox='));
    const svgPrev = await api('/files/preview-asset', { payload: { path: 'sized.svg', quality: 'view' } });
    assert.deepEqual([svgPrev.width, svgPrev.height], [800, 450]);
  }

  writeFileSync(join(proj, 'broken.svg'), 'not an svg file', 'utf8');
  const badSvg = await api('/files/preview-asset', { payload: { path: 'broken.svg', quality: 'view' }, expected: 422 });
  assert.equal(badSvg.error?.code, 'INVALID_SVG_IMAGE');

  // Shared SVG download card + inline response sets sandbox CSP and preserves dark-mode CSS after .card
  const svgShare = await api('/files/share', { payload: { path: 'diagram.svg', max_downloads: 3 } });
  assert.equal(svgShare.mime_type, 'image/svg+xml');
  const svgCardRes = await fetch(base + svgShare.view_path);
  const svgCardHtml = await svgCardRes.text();
  assert.match(svgCardHtml, /<img class="preview" src="[^"]+\?inline=1"/);
  assert.ok(svgCardHtml.indexOf('.card{background:#fff') < svgCardHtml.indexOf('@media(prefers-color-scheme:dark)'), 'download page dark media query must follow .card');

  const svgInlineRes = await fetch(base + svgShare.download_path + '?inline=1');
  assert.equal(svgInlineRes.status, 200);
  assert.equal(svgInlineRes.headers.get('content-type'), 'image/svg+xml');
  assert.match(svgInlineRes.headers.get('content-security-policy') || '', /\bsandbox\b/);
  assert.equal(sha256(Buffer.from(await svgInlineRes.arrayBuffer())), sha256(svgBuf));

  const upHtmlRes = await fetch(base + upTicket.upload_path);
  const upHtml = await upHtmlRes.text();
  assert.ok(upHtml.indexOf('.card{background:#fff') < upHtml.indexOf('@media(prefers-color-scheme:dark)'), 'upload page dark media query must follow .card');
});

test('mobile upload page counts each file once and distinguishes ok, explicit failure, and unconfirmed outcomes', async () => {
  const store = new FileTicketStore();
  const html = store.renderUploadPageHtml({
    projectName: 'demo',
    targetRelDir: '.workbench-inbox',
    maxFiles: 10,
    uploaded: [],
  });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'upload page should include inline script');
  const scriptCode = scriptMatch[1];
  assert.ok(scriptCode.includes('!/^\\s*</.test(raw)'), 'inline script must preserve literal /\\s*</ regex');

  async function runUploadScenario(files, fetchImpl) {
    const rows = [];
    let changeHandler = null;
    const fi = {
      files,
      value: 'selected',
      addEventListener(event, fn) {
        if (event === 'change') changeHandler = fn;
      },
    };
    const status = { textContent: '' };
    const slots = { textContent: '' };
    const list = {
      prepend(node) {
        rows.unshift(node);
      },
    };
    const document = {
      getElementById(id) {
        if (id === 'fi') return fi;
        if (id === 'status') return status;
        if (id === 'slots') return slots;
        if (id === 'list') return list;
        return null;
      },
      createElement(tag) {
        return { tag, className: '', textContent: '' };
      },
    };
    const context = vm.createContext({
      document,
      location: { pathname: '/f/' + 'a'.repeat(64) },
      fetch: fetchImpl,
      encodeURIComponent,
      Math,
    });
    vm.runInContext(scriptCode, context);
    assert.equal(typeof changeHandler, 'function');
    const pending = changeHandler();
    assert.equal(fi.disabled, true);
    await pending;
    assert.equal(fi.disabled, rows.some(r => r.className === 'row warn') || slots.textContent.includes('名额已用完'));
    return { statusText: status.textContent, rows, clearedValue: fi.value, disabled: fi.disabled };
  }

  // 1. All succeeded with valid server receipt contract
  const okRun = await runUploadScenario(
    [{ name: 'a.txt', size: 120, type: 'text/plain' }, { name: 'b.png', size: 2048, type: 'image/png' }],
    async (_url, init) => {
      const name = decodeURIComponent(init.headers['X-Filename']);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            saved: true,
            filename: name,
            rel_path: '.workbench-inbox/' + name,
            bytes: init.body.size,
            sha256: '0123456789abcdef'.repeat(4),
          });
        },
      };
    },
  );
  assert.equal(okRun.rows.length, 2);
  assert.ok(okRun.rows.every(r => r.className === 'row ok'));
  assert.equal(okRun.statusText, '全部上传成功（2 个文件），可回到对话让 AI 处理刚传的文件。');
  assert.equal(okRun.clearedValue, '');

  // 2. Explicit HTTP failures (JSON error + plain text 404)
  let failCall = 0;
  const failRun = await runUploadScenario(
    [{ name: 'big.bin', size: 60_000_000, type: '' }, { name: 'late.txt', size: 10, type: 'text/plain' }],
    async () => {
      failCall++;
      if (failCall === 1) {
        return {
          ok: false,
          status: 413,
          async text() { return JSON.stringify({ error: { code: 'FILE_TOO_LARGE', message: '文件超过 50 MB 上限' } }); },
        };
      }
      return {
        ok: false,
        status: 404,
        async text() { return '文件票据不存在或已过期'; },
      };
    },
  );
  assert.equal(failRun.rows.length, 2);
  assert.ok(failRun.rows.every(r => r.className === 'row err'));
  assert.match(failRun.rows[1].textContent, /文件超过 50 MB 上限/);
  assert.match(failRun.rows[0].textContent, /文件票据不存在或已过期/);
  assert.equal(failRun.statusText, '上传失败（2 个文件均未保存），请查看下方原因后重试。');

  // 3. Regression: 200 with malformed/incomplete receipt must be counted ONCE as unconfirmed (never double-counted)
  let badOkCall = 0;
  const unconfirmedRun = await runUploadScenario(
    ['missing-sha', 'short-sha', 'wrong-size', 'html-proxy'].map(name => ({ name, size: 512, type: 'image/png' })),
    async () => {
      badOkCall++;
      if (badOkCall === 1) {
        return {
          ok: true,
          status: 200,
          async text() { return JSON.stringify({ saved: true, rel_path: '.workbench-inbox/missing-sha.png', bytes: 512 }); },
        };
      }
      if (badOkCall <= 3) return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ saved: true, rel_path: '.workbench-inbox/image.png',
            bytes: badOkCall === 2 ? 512 : 511, sha256: badOkCall === 2 ? 'abc' : 'a'.repeat(64) });
        },
      };
      return {
        ok: true,
        status: 200,
        async text() { return '<html><body>proxy page</body></html>'; },
      };
    },
  );
  assert.equal(unconfirmedRun.rows.length, 4);
  assert.ok(unconfirmedRun.rows.every(r => r.className === 'row warn'));
  assert.equal(unconfirmedRun.statusText, '上传结果待核对（4 个文件），请回到对话确认是否已保存。');

  // 4. Mixed batch: 1 ok + 1 explicit fail + 1 network error + 1 missing saved:true -> 4 rows total, each counted once
  let mixCall = 0;
  const mixedRun = await runUploadScenario(
    [
      { name: 'ok.txt', size: 64, type: 'text/plain' },
      { name: 'denied.txt', size: 64, type: 'text/plain' },
      { name: 'dropped.txt', size: 64, type: 'text/plain' },
      { name: 'weird.txt', size: 64, type: 'text/plain' },
    ],
    async () => {
      mixCall++;
      if (mixCall === 1) {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              saved: true,
              rel_path: '.workbench-inbox/ok.txt',
              bytes: 64,
              sha256: 'fedcba9876543210'.repeat(4),
            });
          },
        };
      }
      if (mixCall === 2) {
        return {
          ok: false,
          status: 409,
          async text() { return JSON.stringify({ error: { code: 'MAX_FILES_REACHED', message: '该上传票据已达最大文件数上限' } }); },
        };
      }
      if (mixCall === 3) {
        throw new Error('Failed to fetch');
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            saved: false,
            rel_path: '.workbench-inbox/weird.txt',
            bytes: 64,
            sha256: 'fedcba9876543210'.repeat(4),
          });
        },
      };
    },
  );
  assert.equal(mixedRun.rows.length, 4);
  assert.equal(mixedRun.rows.filter(r => r.className === 'row ok').length, 1);
  assert.equal(mixedRun.rows.filter(r => r.className === 'row err').length, 1);
  assert.equal(mixedRun.rows.filter(r => r.className === 'row warn').length, 2);
  assert.equal(mixedRun.statusText, '上传结束（成功 1 个，失败 1 个，结果待核对 2 个），请查看下方记录并回到对话核对。');

  // Test the actual edge's ambiguous response as well as external proxy statuses.
  const proxy = createWorkbenchTicketProxy({ fetchFn: async () => { throw new Error('response lost'); } });
  const proxyStatuses = [502, 503, 504, 520, 521, 522, 523, 524, 500];
  let proxyCall = 0;
  const proxyRun = await runUploadScenario(
    proxyStatuses.map(code => ({ name: 'html-' + code + '.bin', size: 128, type: 'application/octet-stream' })),
    async () => {
      const code = proxyStatuses[proxyCall++];
      if (code === 503) return proxy(new Request('http://localhost/f/' + 'a'.repeat(64), { method: 'POST' }));
      return new Response('  \n  <!doctype html><html><body>Proxy Error</body></html>', { status: code });
    },
  );
  assert.equal(proxyRun.rows.length, proxyStatuses.length);
  assert.equal(proxyRun.rows.filter(r => r.className === 'row warn').length, 8);
  assert.equal(proxyRun.rows.filter(r => r.className === 'row err').length, 1);
  for (const [index, code] of proxyStatuses.slice(0, -1).entries()) {
    assert.match(proxyRun.rows.at(-1 - index).textContent, new RegExp('结果待核对.*HTTP ' + code));
  }
  assert.equal(proxyRun.rows[0].textContent, '失败（html-500.bin）：HTTP 500');
  assert.equal(proxyRun.statusText, '上传结束（失败 1 个，结果待核对 8 个），请查看下方记录并回到对话核对。');
});

test('resolveAuthorizedFile reports PATH_OUTSIDE_ROOT for non-canonical outside paths while blocking in-root junctions as SYMLINK_BLOCKED', t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-path-scope-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowed = join(root, 'allowed');
  const outsideReal = join(root, 'outside-real');
  const outsideAlias = join(root, 'outside-alias');
  const inRootJunction = join(allowed, 'linked-out');
  const intoRoot = join(root, 'linked-in');
  const withinRoot = join(allowed, 'linked-within');
  mkdirSync(allowed);
  mkdirSync(outsideReal);
  writeFileSync(join(outsideReal, 'secret.txt'), 'outside');
  mkdirSync(join(allowed, 'docs'));
  const valid = join(allowed, 'docs', 'public.txt');
  writeFileSync(valid, 'inside');
  symlinkSync(outsideReal, outsideAlias, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(outsideReal, inRootJunction, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(join(allowed, 'docs'), intoRoot, process.platform === 'win32' ? 'junction' : 'dir');
  symlinkSync(join(allowed, 'docs'), withinRoot, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(readFileSync(resolveAuthorizedFile(join('docs', 'public.txt'), { baseCwd: allowed }).real, 'utf8'), 'inside');
  for (const alias of [intoRoot, withinRoot]) {
    assert.throws(() => resolveAuthorizedFile(join(alias, 'public.txt'), { baseCwd: allowed }),
      err => err?.status === 403 && err?.code === 'SYMLINK_BLOCKED');
  }

  assert.throws(
    () => resolveAuthorizedFile(join(outsideAlias, 'secret.txt'), { baseCwd: allowed }),
    err => err?.status === 403 && err?.code === 'PATH_OUTSIDE_ROOT',
  );
  assert.throws(
    () => resolveAuthorizedFile(join(inRootJunction, 'secret.txt'), { baseCwd: allowed }),
    err => err?.status === 403 && err?.code === 'SYMLINK_BLOCKED',
  );
});

test('simultaneous uploads preserve separate files and enforce ticket quota', async t => {
  const tmp = mkdtempSync(join(tmpdir(), 'arvo-concurrent-upload-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const store = new FileTicketStore();
  for (const max of [1,2]) {
    const x = store.createUploadTicket({projectCwd:tmp,maxFiles:max});
    let n=0,release;const gate=new Promise(r=>release=r);
    async function submit(ch){
      let status;
      const req={method:'POST',headers:{'x-filename':'same'+max+'.txt'},async *[Symbol.asyncIterator](){if(++n===2)release();await gate;yield Buffer.from(ch)}};
      await store.handleHttp(req,{writeHead(s){status=s},end(){}},{pathname:x.upload_path});
      return status;
    }
    assert.deepEqual((await Promise.all([submit('a'),submit('b')])).sort(),max===1?[200,409]:[200,200]);
    const st=store.statusByPrefix(x.ticket_id);
    assert.equal(st.uploaded.length,max);
    assert.equal(new Set(st.uploaded.map(x=>x.rel_path)).size,max);
    for(const item of st.uploaded)assert.equal(sha256(readFileSync(join(tmp,item.rel_path))),item.sha256);
  }
});
