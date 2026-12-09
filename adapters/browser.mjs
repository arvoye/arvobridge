import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { playwrightLocation } from '../src/limits.mjs';
import {
  browserModels,
  chatgptTemporaryMode,
  detectAvailableModes,
  geminiToolMode,
  supportedWebModes,
} from './browser-options.mjs';

const require = createRequire(import.meta.url);
const challengeSelector = 'iframe[src*="recaptcha"],iframe[src*="challenges.cloudflare.com"],#challenge-form';
const sites = {
  gemini: {
    host: 'gemini.google.com', home: '/app', challenge: challengeSelector,
    editor: 'div.ql-editor[contenteditable="true"],rich-textarea [contenteditable="true"]',
    send: 'button[data-test-id="send-button"],button.send-button,button[aria-label="Send message"],button[aria-label="发送消息"],button[aria-label="发送"]',
    stop: 'button[aria-label*="Stop response" i],button[aria-label*="停止生成"],button[aria-label*="停止回答"],button[data-test-id="stop-button"],button[data-test-id="stop-response-button"]',
    user: 'user-query', assistant: 'model-response', body: 'message-content .markdown,message-content', timeout: 360000,
    picker: 'button[data-test-id="bard-mode-menu-button"],button[aria-label*="模式选择器"],button[aria-label*="mode selector" i]',
  },
  chatgpt: {
    host: 'chatgpt.com', home: '/', challenge: challengeSelector,
    editor: '#prompt-textarea[contenteditable="true"],[data-testid="prompt-textarea"],form[data-chatgpt-composer] .ProseMirror[contenteditable="true"],div.ProseMirror[aria-label="询问 ChatGPT"]',
    send: 'button[data-testid="send-button"],button[aria-label="发送"],button[aria-label="Send prompt"]',
    stop: 'button[data-testid="stop-button"],button[aria-label*="Stop generating" i],button[aria-label*="Stop response" i],button[aria-label*="停止生成"],button[aria-label*="停止流式"]',
    user: '[data-user-message-bubble],[data-message-author-role="user"]',
    assistant: '[data-chatgpt-assistant-response],[data-message-author-role="assistant"]',
    body: '[data-response-body],.markdown,.prose', timeout: 360000,
    picker: 'button[data-testid="model-switcher-dropdown-button"],button[aria-label="选择 ChatGPT 模型"],button[aria-label*="model selector" i]',
  },
};

function sameSite(url, site) {
  try {
    const parsed = new URL(url);
    return site && parsed.origin === 'https://' + site.host && !parsed.username && !parsed.password;
  }
  catch { return false; }
}

export function conversation(url, provider) {
  if (!sameSite(url, sites[provider])) return null;
  return new URL(url).pathname.match(provider === 'gemini'
    ? /^\/(?:u\/\d+\/)?app\/([\w-]{1,120})\/?$/
    : /^\/(?:g\/[\w-]+\/)?c\/([\w-]{1,120})\/?$/)?.[1] || null;
}

export function conversationUrl(url, provider) {
  if (!conversation(url, provider)) return null;
  const { origin, pathname } = new URL(url);
  return origin + pathname.replace(/\/$/, '');
}

export function stripAssistantLabel(text) {
  return String(text || '').replace(/^(?:ChatGPT|Gemini)\s*(?:说|said)\s*[:：]\s*/i, '').trim();
}

export function conversationCompleteness({
  messages = [], pendingAssistants = 0, busy = false, reachedTop = true, reachedBottom = true,
} = {}) {
  let reason = null;
  if (busy) reason = 'streaming';
  else if (pendingAssistants > 0) reason = 'assistant_body_missing';
  else if (!messages.length) reason = 'empty';
  else if (!reachedTop) reason = 'history_start_not_reached';
  else if (!reachedBottom) reason = 'history_end_not_reached';
  else if (messages.at(-1)?.role === 'user') reason = 'awaiting_assistant';
  return reason ? { complete: false, incomplete_reason: reason } : { complete: true };
}

class WebError extends Error {
  constructor(code, message, providerUrl) { super(message); this.code = code; this.providerUrl = providerUrl; }
}

async function connect(provider) {
  const home = join(homedir(), '.ai-browser-bridge');
  const bridge = join(home, 'webask.mjs');
  const { chromium } = require(playwrightLocation);
  const port = Number(process.env.WEBASK_PORT || 9222);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new WebError('WEB_SETUP', 'WEBASK_PORT 无效');
  const endpoint = 'http://127.0.0.1:' + port;
  const ready = () => fetch(endpoint + '/json/version', { signal: AbortSignal.timeout(1000) }).then(r => r.ok, () => false);
  let owner;
  if (!await ready()) {
    const chrome = [process.env.WORKBENCH_CHROME,
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium',
    ].find(path => path && existsSync(path));
    if (chrome) {
      owner = spawn(chrome, ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port,
        '--user-data-dir=' + join(home, 'chrome-profile'), '--no-first-run', '--no-default-browser-check', 'about:blank'],
      { detached: true, stdio: 'ignore' });
      let launchError;
      owner.once('error', error => { launchError = error; });
      owner.unref();
      const deadline = Date.now() + 18000;
      while (!await ready()) {
        if (launchError) throw launchError;
        if (owner.exitCode !== null || Date.now() > deadline) {
          if (owner.pid && owner.exitCode === null) owner.kill();
          throw new WebError('WEB_NOT_READY', '调试端口未就绪。请检查专用 Chrome 配置是否正被没有调试端口的窗口使用。');
        }
        await wait(300);
      }
    } else {
      await promisify(execFile)(process.execPath, [bridge, 'start', provider], { timeout: 65000, windowsHide: true });
    }
  }
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 8000 });
  return { browser, ownerPid: owner?.pid };
}

async function disconnect(browser, ownerPid, keep) {
  if (ownerPid && !keep && process.env.WORKBENCH_KEEP_BROWSER !== '1') {
    const client = await browser.newBrowserCDPSession().catch(() => null);
    if (client) {
      const info = await client.send('SystemInfo.getProcessInfo').catch(() => null);
      if (info?.processInfo.some(p => p.type === 'browser' && p.id === ownerPid)) {
        await client.send('Browser.close').catch(() => {});
      }
      await client.detach().catch(() => {});
    }
  }
  await browser.close().catch(() => {});
}

async function tabId(page) {
  const cdp = await page.context().newCDPSession(page);
  try { return (await cdp.send('Target.getTargetInfo')).targetInfo.targetId; }
  finally { await cdp.detach().catch(() => {}); }
}

function pageUrl(context, provider, session, { temporary = false } = {}) {
  const spec = sites[provider];
  if (session.conversationId && conversation(session.url, provider) === session.conversationId) return conversationUrl(session.url, provider);
  const existing = context.pages().find(p => sameSite(p.url(), spec));
  const account = provider === 'gemini' && existing ? new URL(existing.url()).pathname.match(/^\/u\/\d+/)?.[0] || '' : '';
  const id = session.conversationId;
  if (id && !/^[a-z0-9_-]{1,120}$/i.test(id)) throw new WebError('WEB_SESSION', '网页会话 ID 无效');
  if (temporary && provider === 'chatgpt' && !id) return 'https://' + spec.host + '/?temporary-chat=true';
  return 'https://' + spec.host + account + (id ? (provider === 'gemini' ? '/app/' : '/c/') + id : spec.home);
}

async function prepare(page, provider, session) {
  const editor = page.locator(sites[provider].editor).filter({ visible: true }).first();
  await editor.waitFor({ state: 'visible', timeout: 21000 }).catch(() => {
    throw new WebError('WEB_NOT_READY', '没有可用输入框。请核对网页登录、验证或弹窗。');
  });
  if (!sameSite(page.url(), sites[provider]) ||
    await page.locator(challengeSelector + ',[role="dialog"][aria-modal="true"]').filter({ visible: true }).count()) {
    throw new WebError('WEB_NOT_READY', '请在原网页处理登录或验证，本轮尚未发送。');
  }
  if (session.conversationId && conversation(page.url(), provider) !== session.conversationId) {
    throw new WebError('WEB_SESSION', '网页没有打开指定会话，已停止发送。');
  }
  const accountPath = provider === 'gemini' && conversationUrl(session.url, provider)
    ? new URL(session.url).pathname.match(/^\/u\/(\d+)\//)?.[1] : undefined;
  if (accountPath !== undefined && (new URL(page.url()).pathname.match(/^\/u\/(\d+)\//)?.[1] ?? '0') !== accountPath) {
    throw new WebError('WEB_SESSION', 'Gemini 网页切换了账号路径，已停止发送。');
  }
  return editor;
}

export async function attachFiles(page, provider, files, editor) {
  if (!Array.isArray(files) || !files.length) return [];
  const names = files.map(f => basename(f));
  if (provider === 'chatgpt') {
    const form = editor ? editor.locator('xpath=ancestor::form[1]') : null;
    const formGeneral = form ? form.locator('input[type="file"]:not([accept])').last() : null;
    const formAny = form ? form.locator('input[type="file"]').last() : null;
    let target = formGeneral && await formGeneral.count() ? formGeneral
      : (formAny && await formAny.count() ? formAny : page.locator('input[type="file"]:not([accept])').last());
    if (!await target.count()) target = page.locator('input[type="file"]').last();
    if (!await target.count()) throw new WebError('WEB_ATTACH', 'ChatGPT 页面未找到原生文件上传控件。');
    await target.setInputFiles(files);
    const deadline = Date.now() + 18000;
    while (Date.now() < deadline) {
      const ready = await page.evaluate(expected => {
        const text = document.body.innerText || '';
        const chips = document.querySelectorAll('form img, [data-testid*="attachment"], button[aria-label*="移除"], button[aria-label*="Remove"]').length;
        const matchedNames = expected.filter(n => text.includes(n)).length;
        const spinning = document.querySelectorAll('form [role="progressbar"], form .animate-spin').length > 0;
        return !spinning && (matchedNames > 0 || chips >= expected.length);
      }, names);
      if (ready) {
        await wait(250);
        return names;
      }
      await wait(250);
    }
    throw new WebError('WEB_ATTACH', 'ChatGPT 附件上传超时或未被页面确认。');
  }
  if (provider === 'gemini') {
    const trigger = page.getByRole('button', { name: /^(上传和工具|Upload and tools)$/i }).filter({ visible: true }).first();
    if (await trigger.count()) {
      await trigger.click({ timeout: 4000 });
      const uploadItem = page.locator('[data-test-id="local-images-files-uploader-button"], [role="menuitem"]:has-text("上传文件"), [role="menuitem"]:has-text("Upload files")')
        .filter({ visible: true }).first();
      await uploadItem.waitFor({ state: 'visible', timeout: 4000 });
      const [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 6000 }),
        uploadItem.click({ timeout: 4000 }),
      ]);
      await chooser.setFiles(files);
    } else {
      const direct = page.locator('input[type="file"]').first();
      if (!await direct.count()) throw new WebError('WEB_ATTACH', 'Gemini 页面未找到原生文件上传入口。');
      await direct.setInputFiles(files);
    }
    const deadline = Date.now() + 22000;
    while (Date.now() < deadline) {
      const ready = await page.evaluate(expected => {
        const text = document.body.innerText || '';
        const chips = document.querySelectorAll('uploader-file-preview, [data-test-id*="file-preview"], button[aria-label*="移除"], button[aria-label*="Remove"], img[alt*="上传"], img[alt*="preview" i]').length;
        const loading = document.querySelectorAll('uploader-file-preview mat-spinner, uploader-file-preview [role="progressbar"]').length > 0;
        const matchedNames = expected.filter(n => text.includes(n)).length;
        return !loading && (chips >= expected.length || matchedNames >= expected.length);
      }, names);
      if (ready) {
        await wait(350);
        return names;
      }
      await wait(250);
    }
    throw new WebError('WEB_ATTACH', 'Gemini 附件上传超时或未被页面确认。');
  }
  throw new WebError('WEB_ATTACH', '不支持该网页提供方的文件上传。');
}

export function capture(spec) {
  const all = selector => [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length);
  const turns = selector => all(selector).filter(node => !node.parentElement?.closest(selector));
  const assistants = turns(spec.assistant);
  const users = turns(spec.user);
  const last = assistants.at(-1);
  const user = users.at(-1);
  const turnId = node => {
    const turn = node?.closest('[data-content-search-turn-key],[data-turn-key],[data-message-id]');
    return turn?.dataset.contentSearchTurnKey || turn?.dataset.turnKey || turn?.dataset.messageId || node?.parentElement?.id || '';
  };
  const plan = last?.querySelector('deep-research-confirmation-widget');
  const research = last?.querySelector('gem-processing-card');
  const researchDone = Boolean(research?.classList.contains('completed') || research?.querySelector('.completed'));
  const reportPanel = all('deep-research-immersive-panel').at(-1);
  const report = reportPanel?.querySelector('message-content .markdown,.markdown, message-content');
  const canvasPanel = all('code-immersive-panel, immersive-editor, [data-testid*="canvas-panel"], [data-testid="canvas-editor"]').at(-1);
  const content = last?.querySelector(spec.body) || last;
  const fence = (text, n) => String.fromCharCode(96).repeat(Math.max(n, ...Array.from(text.matchAll(/\x60+/g), m => m[0].length + 1)));
  function markdown(node) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1 || node.matches('button,script,style,[aria-hidden="true"],[hidden],.sr-only')) return '';
    const tag = node.tagName;
    if (tag === 'PRE') {
      const code = node.querySelector('code') || node;
      const raw = code.textContent.replace(/\n$/, '');
      const mark = fence(raw, 3);
      const language = code.closest('[data-language]')?.getAttribute('data-language')?.match(/^[\w+-]+$/)?.[0] ||
        String(code.className).match(/(?:language|lang)-([\w+-]+)/)?.[1] || '';
      return '\n\n' + mark + language + '\n' + raw + '\n' + mark + '\n\n';
    }
    if (tag === 'TABLE') {
      const rows = [...node.querySelectorAll('tr')].map(row => [...row.cells].map(cell => markdown(cell).trim().replace(/\|/g, '\\|')));
      return rows.length ? '\n\n' + [rows[0], rows[0].map(() => '---'), ...rows.slice(1)].map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n\n' : '';
    }
    const text = [...node.childNodes].map(markdown).join('');
    if (tag === 'BR') return '\n';
    if (/^H[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n';
    if (tag === 'P' || tag === 'BLOCKQUOTE') return '\n\n' + (tag === 'BLOCKQUOTE' ? text.trim().split('\n').map(line => '> ' + line).join('\n') : text.trim()) + '\n\n';
    if (tag === 'LI') {
      const parent = node.parentElement;
      const prefix = parent?.tagName === 'OL' ? (parent.start + [...parent.children].indexOf(node)) + '. ' : '- ';
      return '\n' + prefix + text.trim() + '\n';
    }
    if (tag === 'STRONG' || tag === 'B') return '**' + text.trim() + '**';
    if (tag === 'EM' || tag === 'I') return '*' + text.trim() + '*';
    if (tag === 'CODE') { const mark = fence(text, 1); return mark + text + mark; }
    if (tag === 'A' && /^https?:\/\//.test(node.href)) return '[' + text.trim() + '](' + node.href + ')';
    return text;
  }
  const extractCitations = roots => {
    const seen = new Set();
    const out = [];
    for (const root of roots) {
      if (!root) continue;
      for (const a of root.querySelectorAll('a[href^="http"]')) {
        try {
          const parsed = new URL(a.href);
          if (parsed.hostname === spec.host || parsed.hostname.endsWith('.chatgpt.com') || parsed.hostname.endsWith('.openai.com') && parsed.pathname === '/' || parsed.hostname === 'gemini.google.com') continue;
          const clean = parsed.origin + parsed.pathname + parsed.search;
          if (seen.has(clean)) continue;
          seen.add(clean);
          const title = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || parsed.hostname).trim().replace(/\s+/g, ' ').slice(0, 140);
          out.push({ title: title || parsed.hostname, url: clean, domain: parsed.hostname.replace(/^www\./, '') });
          if (out.length >= 40) return out;
        } catch {}
      }
    }
    return out;
  };
  const extractImages = root => {
    if (!root) return [];
    const seen = new Set();
    const out = [];
    for (const img of root.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src || seen.has(src)) continue;
      if (!/^https?:|^data:image\/|^blob:/.test(src)) continue;
      if (img.naturalWidth < 128 || img.naturalHeight < 128) continue;
      seen.add(src);
      out.push({ alt: (img.alt || '').trim().slice(0, 120), src });
      if (out.length >= 8) break;
    }
    return out;
  };
  const reply = content ? markdown(content).trim() || content.innerText.trim() : '';
  const errors = [...all('[role="alert"],[role="status"],.error-message').map(node => node.innerText.trim()), reply];
  const error = errors.find(text => text.length < 480 && /^(?:sorry,\s*)?something went wrong|^出了点问题|^抱歉[，,]?.{0,14}(?:出现|发生)|^error generating|^服务暂时不可用/i.test(text)) || '';
  const latest = Boolean(user && last && (user.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING));
  const modernChatGPT = last?.hasAttribute('data-chatgpt-assistant-response');
  const ready = latest && (!modernChatGPT || last.hasAttribute('data-final-response'));
  const canvasText = canvasPanel ? (markdown(canvasPanel).trim() || canvasPanel.innerText.trim()).slice(0, 40000) : '';
  return { users: users.length, assistants: assistants.length, lastUser: user?.innerText || '',
    userId: turnId(user), assistantId: turnId(last), latest, ready, reply, error,
    researchPlan: Boolean(plan?.querySelector('[data-test-id="confirm-button"] button')?.getClientRects().length),
    researchPlanText: plan ? (plan.innerText || '').trim().slice(0, 4000) : '',
    researchRunning: Boolean(research && !researchDone), researchDone,
    researchStep: research?.querySelector('.current-step')?.innerText.trim().slice(0, 160) || '',
    researchReport: report ? markdown(report).trim() : '',
    canvas: canvasText || '',
    citations: extractCitations([reportPanel, last]),
    images: extractImages(last),
    responseModel: last?.getAttribute('data-message-model-slug') ||
      last?.querySelector('[data-message-model-slug]')?.getAttribute('data-message-model-slug') || undefined,
    busy: all(spec.stop).length > 0 || last?.getAttribute('aria-busy') === 'true',
    gated: all(spec.challenge).length > 0, url: location.href };
}

export function captureConversation(spec) {
  const all = selector => [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length);
  const turns = selector => all(selector).filter(node => !node.parentElement?.closest(selector));
  const stripLabel = text => String(text || '').replace(/^(?:ChatGPT|Gemini)\s*(?:说|said)\s*[:：]\s*/i, '').trim();
  const keyOf = node => {
    const unit = node.getAttribute('data-content-search-unit-key') ||
      node.closest('[data-content-search-unit-key]')?.getAttribute('data-content-search-unit-key');
    const turn = node.closest('[data-turn-key],[data-content-search-turn-key]');
    return unit || turn?.dataset.turnKey || turn?.dataset.contentSearchTurnKey || '';
  };
  const fence = (text, n) => String.fromCharCode(96).repeat(Math.max(n, ...Array.from(text.matchAll(/\x60+/g), m => m[0].length + 1)));
  function markdown(node) {
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1 || node.matches('button,script,style,[aria-hidden="true"],[hidden],.sr-only')) return '';
    const tag = node.tagName;
    if (tag === 'PRE') {
      const code = node.querySelector('code') || node;
      const raw = code.textContent.replace(/\n$/, '');
      const mark = fence(raw, 3);
      const language = code.closest('[data-language]')?.getAttribute('data-language')?.match(/^[\w+-]+$/)?.[0] ||
        String(code.className).match(/(?:language|lang)-([\w+-]+)/)?.[1] || '';
      return '\n\n' + mark + language + '\n' + raw + '\n' + mark + '\n\n';
    }
    if (tag === 'TABLE') {
      const rows = [...node.querySelectorAll('tr')].map(row => [...row.cells].map(cell => markdown(cell).trim().replace(/\|/g, '\\|')));
      return rows.length ? '\n\n' + [rows[0], rows[0].map(() => '---'), ...rows.slice(1)].map(row => '| ' + row.join(' | ') + ' |').join('\n') + '\n\n' : '';
    }
    const text = [...node.childNodes].map(markdown).join('');
    if (tag === 'BR') return '\n';
    if (/^H[1-6]$/.test(tag)) return '\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text.trim() + '\n\n';
    if (tag === 'P' || tag === 'BLOCKQUOTE') return '\n\n' + (tag === 'BLOCKQUOTE' ? text.trim().split('\n').map(line => '> ' + line).join('\n') : text.trim()) + '\n\n';
    if (tag === 'LI') {
      const parent = node.parentElement;
      const prefix = parent?.tagName === 'OL' ? (parent.start + [...parent.children].indexOf(node)) + '. ' : '- ';
      return '\n' + prefix + text.trim() + '\n';
    }
    if (tag === 'STRONG' || tag === 'B') return '**' + text.trim() + '**';
    if (tag === 'EM' || tag === 'I') return '*' + text.trim() + '*';
    if (tag === 'CODE') { const mark = fence(text, 1); return mark + text + mark; }
    if (tag === 'A' && /^https?:\/\//.test(node.href)) return '[' + text.trim() + '](' + node.href + ')';
    return text;
  }
  const userNodes = turns(spec.user).map(node => ({ role: 'user', node }));
  const assistantNodes = turns(spec.assistant).map(node => ({ role: 'assistant', node }));
  const ordered = [...userNodes, ...assistantNodes].sort((a, b) => {
    const pos = a.node.compareDocumentPosition(b.node);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : pos & Node.DOCUMENT_POSITION_PRECEDING ? 1 : 0;
  });
  const messages = [];
  let pendingAssistants = 0;
  for (const item of ordered) {
    const target = item.role === 'assistant' ? (item.node.querySelector(spec.body) || item.node) : item.node;
    const raw = item.role === 'assistant'
      ? stripLabel(markdown(target).trim() || target.innerText.trim())
      : (markdown(target).trim() || target.innerText.trim());
    const text = raw.replace(/\n{3,}/g, '\n\n');
    if (text) messages.push({ role: item.role, text, turnKey: keyOf(item.node) });
    else if (item.role === 'assistant') pendingAssistants++;
  }
  const busy = all(spec.stop).length > 0 || assistantNodes.some(({ node }) => node.getAttribute('aria-busy') === 'true');
  const reportPanel = all('deep-research-immersive-panel').at(-1);
  const report = reportPanel?.querySelector('message-content .markdown,.markdown, message-content');
  const researchReport = report ? markdown(report).trim() : '';
  const canvasPanel = all('code-immersive-panel, immersive-editor, [data-testid*="canvas-panel"], [data-testid="canvas-editor"]').at(-1);
  const canvas = canvasPanel ? (markdown(canvasPanel).trim() || canvasPanel.innerText.trim()).slice(0, 40000) : '';
  const seenUrls = new Set();
  const citations = [];
  for (const root of [reportPanel, ...assistantNodes.map(x => x.node)]) {
    if (!root) continue;
    for (const a of root.querySelectorAll('a[href^="http"]')) {
      try {
        const parsed = new URL(a.href);
        if (parsed.hostname === spec.host || parsed.hostname === 'gemini.google.com') continue;
        const clean = parsed.origin + parsed.pathname + parsed.search;
        if (seenUrls.has(clean)) continue;
        seenUrls.add(clean);
        const title = (a.innerText || a.getAttribute('title') || parsed.hostname).trim().replace(/\s+/g, ' ').slice(0, 140);
        citations.push({ title: title || parsed.hostname, url: clean, domain: parsed.hostname.replace(/^www\./, '') });
        if (citations.length >= 50) break;
      } catch {}
    }
    if (citations.length >= 50) break;
  }
  const seenImgs = new Set();
  const images = [];
  for (const { node } of assistantNodes) {
    for (const img of node.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || '';
      if (!src || seenImgs.has(src) || !/^https?:|^data:image\/|^blob:/.test(src)) continue;
      if (img.naturalWidth < 128 || img.naturalHeight < 128) continue;
      seenImgs.add(src);
      images.push({ alt: (img.alt || '').trim().slice(0, 120), src });
      if (images.length >= 8) break;
    }
  }
  const hasClosedReport = Boolean(all('model-response').some(m => m.querySelector('gem-processing-card.completed, gem-processing-card .completed'))) && !researchReport;
  return {
    title: (document.title || '').replace(/\s*[-–|]\s*(ChatGPT|Google Gemini|Gemini)\s*$/i, '').trim(),
    url: location.href,
    messages,
    pendingAssistants,
    busy,
    researchReport,
    hasClosedReport,
    canvas,
    citations,
    images,
    gated: all(spec.challenge).length > 0,
  };
}

export function advance(now, baseline, text) {
  const normalize = value => value.replace(/\s+/g, ' ').trim();
  const newUser = now.users > baseline.users || Boolean(now.userId && baseline.userId && now.userId !== baseline.userId);
  const newAssistant = now.assistants > baseline.assistants ||
    Boolean(now.assistantId && baseline.assistantId && now.assistantId !== baseline.assistantId);
  const changed = newAssistant || (now.assistants === baseline.assistants && Boolean(now.reply) && now.reply !== baseline.reply);
  const confirmed = newUser && normalize(now.lastUser).includes(normalize(text).slice(0, 180));
  return { changed, confirmed };
}

async function downloadImages(page, images, artifactDir, prefix = 'web-img') {
  if (!artifactDir || !Array.isArray(images) || !images.length) return [];
  mkdirSync(artifactDir, { recursive: true });
  const saved = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    try {
      let buf = null;
      let ext = 'png';
      if (img.src.startsWith('data:image/')) {
        const m = img.src.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
        if (m) {
          ext = m[1].toLowerCase().replace('jpeg', 'jpg');
          buf = Buffer.from(m[2], 'base64');
        }
      } else if (img.src.startsWith('blob:')) {
        const b64 = await page.evaluate(async src => {
          const res = await fetch(src);
          const blob = await res.blob();
          return await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ''));
            reader.onerror = reject;
            reader.readAsDataURL(blob);
          });
        }, img.src).catch(() => null);
        const m = b64?.match(/^data:image\/([a-z0-9+.-]+);base64,(.+)$/i);
        if (m) {
          ext = m[1].toLowerCase().replace('jpeg', 'jpg');
          buf = Buffer.from(m[2], 'base64');
        }
      } else {
        const res = await page.context().request.get(img.src, { timeout: 15000 });
        if (res.ok()) {
          const ct = res.headers()['content-type'] || '';
          if (ct.includes('jpeg')) ext = 'jpg';
          else if (ct.includes('webp')) ext = 'webp';
          buf = await res.body();
        }
      }
      if (buf && buf.length > 0) {
        const filename = `${prefix}-${i + 1}.${ext}`;
        const localPath = join(artifactDir, filename);
        writeFileSync(localPath, buf);
        saved.push({ alt: img.alt || filename, local_path: localPath, bytes: buf.length });
      }
    } catch {}
  }
  return saved;
}

async function clickNativeStop(page, provider) {
  const stopBtn = page.locator(sites[provider].stop).filter({ visible: true }).first();
  if (await stopBtn.count().catch(() => 0)) {
    await stopBtn.click({ timeout: 3000 }).catch(() => {});
  }
}

async function observe(page, provider, attempt, timeout, { onProgress, onResearchPlan, remember, signal, streamState, artifactDir, temporary } = {}) {
  const starts = Date.now();
  let stable = starts;
  let last = '';
  let confirmed = false;
  let previousState = '';
  let lastProgressAt = 0;
  let lastPreview = '';
  let reportOpened = false;
  let planPrompted = false;
  const web = { ...attempt.web };
  const researching = web.mode === 'deep_research';
  const progress = (state, summary, now, extra = {}) => {
    Object.assign(web, extra);
    const key = state + ':' + summary + ':' + (extra.partial_preview || '').slice(-40);
    if (key !== previousState || now - lastProgressAt >= 20000) {
      previousState = key;
      lastProgressAt = now;
      onProgress?.({ ...web, state, summary, observed_at: now });
    }
  };
  while (Date.now() - starts < timeout) {
    if (signal?.aborted) {
      await clickNativeStop(page, provider);
      throw new WebError('WEB_CANCELLED', '网页任务已由用户取消。', page.url());
    }
    const state = await page.evaluate(capture, sites[provider]).catch(() => null);
    if (state) {
      if (state.gated || !sameSite(state.url, sites[provider])) {
        throw new WebError('WEB_SEND_UNKNOWN', '网页要求登录或完成验证，请在原网页核对本轮发送状态。', state.url);
      }
      const step = advance(state, attempt.base, attempt.text);
      confirmed ||= step.confirmed;
      const now = Date.now();
      if (confirmed && !web.confirmed_at) web.confirmed_at = now;
      if (confirmed && !temporary) web.conversation_url ??= conversationUrl(state.url, provider) ?? undefined;
      const reply = researching
        ? (state.researchReport !== attempt.base.researchReport ? state.researchReport : '')
        : state.reply;
      if (confirmed && step.changed && reply) web.first_text_at ??= now;
      if (state.error && (state.error !== attempt.base.error || (confirmed && step.changed && state.latest))) {
        throw new WebError('WEB_PROVIDER_REJECTED', '网页返回错误：' + state.error.slice(0, 220), state.url);
      }
      if (researching && confirmed && step.changed && state.researchPlan && !state.researchRunning && !state.researchDone) {
        progress('research_plan', 'Gemini 已生成研究计划', now, state.researchPlanText ? { research_plan: state.researchPlanText.slice(0, 1200) } : {});
        if (remember && !attempt.researchStartAt) {
          let approved = true;
          if (web.research_plan_approval === 'manual' && onResearchPlan && !planPrompted) {
            planPrompted = true;
            const decision = await onResearchPlan(state.researchPlanText || 'Gemini Deep Research 研究计划已生成，是否启动研究？');
            approved = decision === true || decision?.approved === true;
            if (!approved) {
              throw new WebError('WEB_CANCELLED', '已按确认结果取消启动 Gemini Deep Research 研究计划。', state.url);
            }
          }
          if (approved) {
            const confirm = page.locator('model-response').last().locator('deep-research-confirmation-widget [data-test-id="confirm-button"] button')
              .filter({ visible: true });
            if (await confirm.isEnabled().catch(() => false)) {
              attempt.researchStartAt = now;
              remember(attempt);
              await confirm.click({ timeout: 5000 }).catch(() => {});
            }
          }
        }
      } else if (researching && confirmed && step.changed && state.researchRunning) {
        web.research_started_at ??= now;
        progress('researching', state.researchStep || 'Gemini 正在执行研究', now);
      } else if (researching && confirmed && step.changed && state.researchDone) {
        progress('report_ready', 'Gemini 已完成研究，正在回读报告', now);
        if (!state.researchReport && !reportOpened) {
          const open = page.locator('model-response').last().getByRole('button', { name: /^(Open|打开)(?:[\s：:].*)?$/i });
          if (await open.count() === 1 && await open.isVisible()) {
            reportOpened = true;
            await open.click({ timeout: 5000 }).catch(() => {});
          }
        }
      } else if (!researching && confirmed && state.busy) {
        const preview = reply && reply.length > 24 && reply !== lastPreview ? reply.slice(-220).replace(/\s+/g, ' ').trim() : '';
        if (preview) lastPreview = reply;
        progress('generating', preview ? `网页生成中：${preview.slice(0, 110)}` : '网页显示正在生成', now,
          preview ? { partial_preview: preview, reply_chars: reply.length } : {});
      } else if (!researching && confirmed && step.changed && reply) {
        progress('reading_reply', '网页已出现本轮回复，正在确认完整', now, { reply_chars: reply.length });
      } else if (confirmed) {
        progress(researching ? 'research_planning' : 'accepted', researching ? 'Gemini 已接收研究请求' : '网页已接收本轮', now);
      }
      const ready = researching ? state.researchDone && Boolean(reply) : state.ready && !state.busy;
      if (reply !== last || !ready) stable = now;
      last = reply;
      const settleMs = streamState?.finishedAt && streamState.finishedAt >= starts ? 1000 : 3000;
      if (confirmed && step.changed && ready && reply && now - stable >= settleMs &&
        !/^(thinking|思考中|正在思考)[.\s…]*$/i.test(reply)) {
        const id = temporary ? ('temp-' + randomUUID()) : conversation(state.url, provider);
        if (id) {
          const baseImgSrcs = new Set((attempt.base.images || []).map(i => i.src));
          const newImgs = (state.images || []).filter(i => !baseImgSrcs.has(i.src));
          const savedImages = await downloadImages(page, newImgs, artifactDir, `${provider}-${id.slice(0, 8)}`);
          const artifacts = {
            ...(state.citations?.length ? { citations: state.citations } : {}),
            ...(state.canvas ? { canvas: state.canvas } : {}),
            ...(savedImages.length ? { images: savedImages } : newImgs.length ? { images: newImgs.map(i => ({ alt: i.alt, src: i.src })) } : {}),
          };
          return {
            conversationId: id,
            url: temporary ? state.url : conversationUrl(state.url, provider),
            reply,
            ...(Object.keys(artifacts).length ? { artifacts } : {}),
            web: {
              ...web,
              state: 'complete',
              summary: '已回读网页完整回复',
              response_model: state.responseModel,
              response_ended_at: stable,
              response_ready_at: now,
              citations_count: state.citations?.length || 0,
              images_count: savedImages.length || newImgs.length || 0,
              has_canvas: Boolean(state.canvas),
            },
          };
        }
      }
    }
    await wait(300);
  }
  throw new WebError('WEB_SEND_UNKNOWN', confirmed ? '网页历史已有该消息，回复或会话 ID 尚未确认。' :
    '未能从网页历史确认消息。没有再次提交。', page.url());
}

export async function browse({
  provider,
  session = {},
  text,
  options = {},
  attachments = [],
  pending,
  remember,
  onProgress,
  onResearchPlan,
  trace,
  signal,
  withUiLock = fn => fn(),
  artifactDir,
  keepWarm = process.env.WORKBENCH_WARM_WEB_TABS === '1',
  timeout = options.mode === 'deep_research' ? 20 * 60 * 1000 : sites[provider].timeout,
}) {
  const { browser, ownerPid } = await connect(provider);
  let page;
  let created = false;
  let keep = false;
  const temporary = provider === 'chatgpt' && options.mode === 'temporary';
  const streamState = { finishedAt: 0 };
  try {
    const context = browser.contexts()[0];
    const spec = sites[provider];
    const matchesStream = request => {
      try {
        const url = new URL(request.url());
        return request.method() === 'POST' && url.hostname === spec.host &&
          /StreamGenerate|\/backend-api\/(?:f\/)?conversation\/?$/.test(url.pathname);
      } catch { return false; }
    };

    const prepareResult = await withUiLock(async () => {
      if (pending?.tab) for (const tab of context.pages().filter(tab => sameSite(tab.url(), spec))) {
        if (await tabId(tab) === pending.tab) { page = tab; break; }
      }
      if (!page && pending && !session.conversationId) throw new WebError('WEB_SEND_UNKNOWN', '原标签页已关闭，无法确认此前发送。');
      if (!page && session.conversationId) {
        const expected = pageUrl(context, provider, session);
        page = context.pages().find(tab => conversationUrl(tab.url(), provider) === expected);
      }
      if (!page) {
        page = await context.newPage();
        created = true;
        await page.goto(pageUrl(context, provider, session, { temporary }), { waitUntil: 'domcontentloaded', timeout: 23000 });
      }
      if (pending) return { kind: 'pending' };

      const editor = await prepare(page, provider, session);
      page.on('response', response => {
        if (!matchesStream(response.request())) return;
        trace?.({ state: 'response', status: response.status() });
        void response.finished().then(() => { streamState.finishedAt = Date.now(); }, () => {});
      });
      if (trace) {
        page.on('request', request => { if (matchesStream(request)) trace({ state: 'request' }); });
        page.on('requestfailed', request => { if (matchesStream(request)) trace({ state: 'failed', error: request.failure()?.errorText }); });
      }

      if (options.mode && !supportedWebModes(provider).includes(options.mode)) {
        throw new WebError('WEB_MODE', `此网页 Agent 不支持该工具模式: ${options.mode}`);
      }
      const catalog = await browserModels(page, provider, spec.picker, options);
      if (text === undefined) {
        const modes = await detectAvailableModes(page, provider);
        return { kind: 'catalog', value: { ...catalog, modes } };
      }
      if (session.conversationId) {
        await page.locator(spec.user).last().waitFor({ state: 'attached', timeout: 22000 }).catch(() => {
          throw new WebError('WEB_NOT_READY', '网页尚未载入原会话记录，本轮尚未发送。');
        });
      }
      const base = await page.evaluate(capture, spec);
      if (base.busy || base.researchRunning || (await editor.innerText()).trim()) {
        throw new WebError('WEB_NOT_READY', '网页已有草稿或正在生成，本轮尚未发送。');
      }
      if (temporary) {
        if (session.conversationId) throw new WebError('WEB_MODE', 'ChatGPT 临时聊天仅支持新会话。');
        if (!page.url().includes('temporary-chat=true')) await chatgptTemporaryMode(page, true);
      } else if (options.mode && provider === 'gemini') {
        await geminiToolMode(page, options.mode, true);
      }
      const attachedNames = attachments.length ? await attachFiles(page, provider, attachments, editor) : [];
      await editor.fill(text, { timeout: 7000 });
      const send = page.locator(spec.send).filter({ visible: true }).first();
      await send.click({ trial: true, timeout: 6000 });
      const attempt = {
        base,
        text,
        tab: await tabId(page),
        web: {
          selected_model: catalog.label,
          reasoning_effort: catalog.effort,
          mode: options.mode,
          research_plan_approval: options.research_plan_approval || 'auto',
          attachments: attachedNames,
          submitted_at: Date.now(),
        },
      };
      remember(attempt);
      await send.click({ timeout: 6000 }).catch(() => {});
      onProgress?.({ ...attempt.web, state: 'submitted', summary: attachedNames.length ? `已附带 ${attachedNames.length} 个文件并发送，等待网页确认` : '已尝试点击网页发送，等待网页确认', observed_at: Date.now() });
      return { kind: 'submitted', attempt };
    });

    if (prepareResult.kind === 'catalog') return prepareResult.value;
    if (prepareResult.kind === 'pending') {
      return await observe(page, provider, pending, 6500, { onProgress, onResearchPlan, signal, streamState, artifactDir, temporary });
    }
    // UI lock is already released here — concurrent multi-tab observation runs freely!
    return await observe(page, provider, prepareResult.attempt, timeout, {
      remember,
      onProgress,
      onResearchPlan,
      signal,
      streamState,
      artifactDir,
      temporary,
    });
  } catch (error) {
    keep = ['WEB_SEND_UNKNOWN', 'WEB_NOT_READY'].includes(error.code);
    throw error;
  } finally {
    if (created && !keep && !keepWarm) await page?.close().catch(() => {});
    await disconnect(browser, ownerPid, keep || keepWarm);
  }
}

export async function listWebConversations({ provider, limit = 25, withUiLock = fn => fn() } = {}) {
  const spec = sites[provider];
  if (!spec) throw new WebError('WEB_SETUP', '不支持的网页提供方: ' + provider);
  const max = Math.max(1, Math.min(100, Number(limit) || 25));
  const { browser, ownerPid } = await connect(provider);
  let page;
  let created = false;
  try {
    const context = browser.contexts()[0];
    const openMap = new Map();
    for (const tab of context.pages()) {
      if (!sameSite(tab.url(), spec)) continue;
      const cid = conversation(tab.url(), provider);
      if (cid) openMap.set(cid, { url: conversationUrl(tab.url(), provider), title: await tab.title().catch(() => '') });
      if (!page) page = tab;
    }
    const items = await withUiLock(async () => {
      if (!page) {
        page = await context.newPage();
        created = true;
        await page.goto('https://' + spec.host + spec.home, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await page.locator(spec.editor).first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
        await wait(600);
      }
      return await page.evaluate(({ prov, maxItems }) => {
        const out = [];
        const seen = new Set();
        const selector = prov === 'chatgpt'
          ? 'nav a[href*="/c/"], aside a[href*="/c/"], a[href^="/c/"]'
          : 'a[href*="/app/"]';
        for (const a of document.querySelectorAll(selector)) {
          const href = a.getAttribute('href') || '';
          const m = prov === 'chatgpt'
            ? href.match(/^(\/(?:g\/[\w-]+\/)?c\/([\w-]{1,120}))/)
            : href.match(/^(\/(?:u\/\d+\/)?app\/([\w-]{6,120}))/);
          if (!m || seen.has(m[2])) continue;
          seen.add(m[2]);
          const title = (a.innerText || a.getAttribute('title') || a.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 120);
          out.push({
            provider: prov,
            conversation_id: m[2],
            url: location.origin + m[1],
            title: title || `${prov} 会话 ${m[2].slice(0, 8)}`,
          });
          if (out.length >= maxItems) break;
        }
        return out;
      }, { prov: provider, maxItems: max });
    });
    const merged = new Map();
    for (const [cid, info] of openMap) {
      merged.set(cid, {
        provider,
        conversation_id: cid,
        url: info.url,
        title: (info.title || '').replace(/\s*[-–|]\s*(ChatGPT|Google Gemini|Gemini)\s*$/i, '').trim() || `${provider} 会话 ${cid.slice(0, 8)}`,
        is_open_tab: true,
      });
    }
    for (const item of items) {
      if (merged.has(item.conversation_id)) {
        if (item.title && item.title.length > (merged.get(item.conversation_id).title || '').length) {
          merged.get(item.conversation_id).title = item.title;
        }
      } else {
        merged.set(item.conversation_id, { ...item, is_open_tab: false });
      }
      if (merged.size >= max) break;
    }
    return [...merged.values()].slice(0, max);
  } finally {
    if (created) await page?.close().catch(() => {});
    await disconnect(browser, ownerPid, false);
  }
}

function mergeConversationSnapshot(state, data) {
  for (const message of data.messages || []) {
    const key = message.role === 'assistant'
      ? 'assistant:' + (message.turnKey || message.text)
      : 'user:' + (message.turnKey || '') + ':' + message.text;
    const prior = state.messages.get(key);
    if (!prior || (message.role === 'assistant' && message.text.length > prior.text.length)) {
      state.messages.set(key, message);
    }
  }
  for (const citation of data.citations || []) {
    if (citation?.url && !state.citations.has(citation.url)) state.citations.set(citation.url, citation);
  }
  for (const image of data.images || []) {
    if (image?.src && !state.images.has(image.src)) state.images.set(image.src, image);
  }
  state.pendingAssistants = Math.max(state.pendingAssistants, data.pendingAssistants || 0);
  state.busy ||= Boolean(data.busy);
  if ((data.researchReport || '').length > state.researchReport.length) state.researchReport = data.researchReport;
  if ((data.canvas || '').length > state.canvas.length) state.canvas = data.canvas;
  state.title ||= data.title || '';
  state.url ||= data.url || '';
}

async function readChatGPTHistory(page, spec, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  const state = {
    messages: new Map(), citations: new Map(), images: new Map(),
    pendingAssistants: 0, busy: false,
    researchReport: '', canvas: '', title: '', url: '',
  };
  const scrollable = await (async () => {
    for (let attempt = 0; attempt < 10; attempt++) {
      const found = await page.evaluate(() => {
        const candidates = [...document.querySelectorAll('*')].filter(el => {
          const style = getComputedStyle(el);
          return /(auto|scroll)/.test(style.overflowY) && el.scrollHeight > el.clientHeight + 200 && el.clientHeight > 200;
        });
        candidates.sort((a, b) => b.scrollHeight - a.scrollHeight);
        const el = document.querySelector('.thread-scroll-container') ||
          candidates.find(node => node.querySelector('[data-chatgpt-assistant-response]')) || candidates[0];
        if (!el) return false;
        el.dataset.workbenchConversationScroll = '1';
        return true;
      });
      if (found) return true;
      await wait(400);
    }
    return false;
  })();
  const position = () => page.evaluate(() => {
    const el = document.querySelector('[data-workbench-conversation-scroll="1"]');
    return el ? { top: el.scrollTop, height: el.scrollHeight, client: el.clientHeight } : null;
  });
  if (!scrollable) {
    mergeConversationSnapshot(state, await page.evaluate(captureConversation, spec));
    return { ...state, messages: [...state.messages.values()], citations: [...state.citations.values()],
      images: [...state.images.values()], reachedTop: true, reachedBottom: true };
  }
  let reachedTop = false;
  for (let attempt = 0; attempt < 20 && Date.now() < deadline; attempt++) {
    await page.evaluate(() => {
      const el = document.querySelector('[data-workbench-conversation-scroll="1"]');
      if (el) el.scrollTop = 0;
    });
    await wait(450);
    const pos = await position();
    if (pos && pos.top <= 1) { reachedTop = true; break; }
  }
  if (reachedTop) {
    await wait(900);
    mergeConversationSnapshot(state, await page.evaluate(captureConversation, spec));
  }
  let reachedBottom = false;
  for (let attempt = 0; attempt < 80 && reachedTop && Date.now() < deadline; attempt++) {
    const pos = await position();
    if (!pos || pos.top + pos.client >= pos.height - 2) { reachedBottom = true; break; }
    await page.evaluate(() => {
      const el = document.querySelector('[data-workbench-conversation-scroll="1"]');
      if (el) el.scrollTop = Math.min(el.scrollTop + Math.max(240, Math.floor(el.clientHeight * 0.7)), el.scrollHeight);
    });
    await wait(400);
    mergeConversationSnapshot(state, await page.evaluate(captureConversation, spec));
  }
  const last = await page.evaluate(captureConversation, spec);
  mergeConversationSnapshot(state, last);
  const pos = await position();
  if (pos && pos.top + pos.client >= pos.height - 2) reachedBottom = true;
  return { ...state, messages: [...state.messages.values()], citations: [...state.citations.values()],
    images: [...state.images.values()], reachedTop, reachedBottom };
}

export async function readWebConversation({ provider, url, conversationId, artifactDir, withUiLock = fn => fn() } = {}) {
  const spec = sites[provider];
  if (!spec) throw new WebError('WEB_SETUP', '不支持的网页提供方: ' + provider);
  const session = {
    conversationId: conversationId || (url ? conversation(url, provider) : null),
    url: url ? conversationUrl(url, provider) : undefined,
  };
  if (!session.conversationId) throw new WebError('WEB_SESSION', '请提供有效的网页会话 URL 或 conversation_id。');
  const { browser, ownerPid } = await connect(provider);
  let page;
  let created = false;
  try {
    const context = browser.contexts()[0];
    const targetUrl = pageUrl(context, provider, session);
    page = context.pages().find(tab => conversationUrl(tab.url(), provider) === targetUrl);
    if (!page) {
      await withUiLock(async () => {
        page = await context.newPage();
        created = true;
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 23000 });
      });
    }
    await page.locator(spec.assistant + ',' + spec.user).first().waitFor({ state: 'attached', timeout: 22000 }).catch(() => {
      throw new WebError('WEB_NOT_READY', '未能载入该网页会话内容，请确认已登录且会话存在。');
    });
    const captureOnce = () => page.evaluate(captureConversation, spec);
    if (provider === 'gemini') await wait(700);
    let data = await captureOnce();
    if (data.gated) throw new WebError('WEB_NOT_READY', '网页要求验证或登录，暂无法读取会话内容。');
    if (provider === 'chatgpt') {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline &&
        (!data.messages.some(message => message.role === 'assistant') || data.pendingAssistants > 0 || data.busy)) {
        await wait(350);
        data = await captureOnce();
        if (data.gated) throw new WebError('WEB_NOT_READY', '网页要求验证或登录，暂无法读取会话内容。');
      }
      const history = await readChatGPTHistory(page, spec, 30000);
      const messages = history.messages.map(({ turnKey, ...message }) => message);
      const completeness = conversationCompleteness({
        messages,
        pendingAssistants: history.pendingAssistants,
        busy: history.busy,
        reachedTop: history.reachedTop,
        reachedBottom: history.reachedBottom,
      });
      const savedImages = await downloadImages(page, history.images, artifactDir,
        `${provider}-${session.conversationId.slice(0, 8)}`);
      return {
        provider,
        conversation_id: session.conversationId,
        url: conversationUrl(history.url || data.url, provider) || targetUrl,
        title: history.title || data.title ||
          messages.find(message => message.role === 'user')?.text?.slice(0, 60) || `${provider} 会话`,
        messages,
        ...completeness,
        ...(history.researchReport ? { research_report: history.researchReport } : {}),
        ...(history.canvas ? { canvas: history.canvas } : {}),
        citations: history.citations,
        images: savedImages.length ? savedImages : history.images,
      };
    }
    if (data.hasClosedReport) {
      const open = page.locator('model-response').last().getByRole('button', { name: /^(Open|打开)(?:[\s：:].*)?$/i });
      if (await open.count() === 1 && await open.isVisible().catch(() => false)) {
        await open.click({ timeout: 5000 }).catch(() => {});
        await wait(1200);
        data = await captureOnce();
      }
    }
    const messages = data.messages.map(({ turnKey, ...message }) => message);
    const completeness = conversationCompleteness({
      messages,
      pendingAssistants: data.pendingAssistants,
      busy: data.busy,
    });
    const savedImages = await downloadImages(page, data.images, artifactDir, `${provider}-${session.conversationId.slice(0, 8)}`);
    return {
      provider,
      conversation_id: session.conversationId,
      url: conversationUrl(data.url, provider) || targetUrl,
      title: data.title || messages.find(message => message.role === 'user')?.text?.slice(0, 60) || `${provider} 会话`,
      messages,
      ...completeness,
      ...(data.researchReport ? { research_report: data.researchReport } : {}),
      ...(data.canvas ? { canvas: data.canvas } : {}),
      citations: data.citations || [],
      images: savedImages.length ? savedImages : (data.images || []),
    };
  } finally {
    if (created) await page?.close().catch(() => {});
    await disconnect(browser, ownerPid, false);
  }
}
