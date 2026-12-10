import { readFileSync } from 'node:fs';
import { redactSecrets } from './file-exchange.mjs';

const css = readFileSync(new URL('./notification-page.css', import.meta.url), 'utf8');
export function escapeHtml(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export const safe = value => escapeHtml(redactSecrets(String(value ?? '')));
const icons = {
  bridge: '<path d="M2 15h16M4 15V8m12 7V8M4 9c4 4 8 4 12 0M8 12v3m4-3v3"/>',
  refresh: '<path d="M16 8a6 6 0 1 0 0 5m0-9v4h-4"/>',
  terminal: '<rect x="2.5" y="4" width="15" height="12" rx="2"/><path d="m6 8 2 2-2 2m4 0h4"/>',
  file: '<path d="M5 3h6l4 4v10H5zM10 3v5h5"/>',
  message: '<path d="M4 4h12v9H9l-5 3zM7 8h6"/>',
  activity: '<path d="M2 10h4l2-5 3 10 2-5h5"/>',
  folder: '<path d="M2.5 6h6l2 2h7v8h-15z"/>',
};

export function icon(name) {
  return '<svg class="icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + '</svg>';
}

export function mobilePage(title, body, { agent, status, label, refresh = false, script = '' } = {}) {
  const agentLabel = ({ codex: 'Codex', dsh: 'DSH', agy: 'Antigravity', workbench: '' })[agent?.toLowerCase()] ?? agent;
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${safe(title)} · ArvoBridge</title><style>${css}</style></head>
<body><main><header><div class="mast"><div class="brand">${icon('bridge')}<b>ArvoBridge</b>${agentLabel ? '<span>· ' + safe(agentLabel) + '</span>' : ''}</div>
${label ? `<span class="badge ${escapeHtml(status)}">${escapeHtml(label)}</span>` : ''}</div>
<div class="title-row"><h1>${safe(title)}</h1>${refresh ? `<a class="refresh" href="">${icon('refresh')}刷新</a>` : ''}</div></header>
${body}</main>${script}</body></html>`;
}

export function rows(items) {
  const present = items.filter(([, value]) => value != null && value !== '');
  return present.length ? '<dl class="rows">' + present.map(([key, value]) =>
    `<dt>${escapeHtml(key)}</dt><dd>${safe(value)}</dd>`).join('') + '</dl>' : '';
}

export function disclosure(title, html, meta = '') {
  return html ? `<details class="disclosure"><summary>${escapeHtml(title)}${meta ? '<small>' + escapeHtml(meta) + '</small>' : ''}</summary><div>${html}</div></details>` : '';
}

export function ticketMeta(record, guidance) {
  return `<p class="muted"><span id="expiry" data-expires="${Number(record.expires_at)}"></span> · 一次性链接</p>
<p id="status" role="status">${escapeHtml(guidance)}</p>`;
}

export function ticketScript(question = false) {
  return `<script>
const form = document.querySelector('form');
const statusEl = document.getElementById('status');
const expiry = document.getElementById('expiry');
const buttons = [...form.querySelectorAll('button')];
const deadline = Number(expiry.dataset.expires);
let locked = false;
function updateStatus(message, tone = '') {
  statusEl.textContent = message;
  statusEl.dataset.tone = tone;
}
function tick() {
  const seconds = Math.ceil((deadline - Date.now()) / 1000);
  expiry.textContent = seconds > 60 ? '约 ' + Math.ceil(seconds / 60) + ' 分钟后到期'
    : seconds > 0 ? '剩余 ' + seconds + ' 秒' : '链接已到期';
  if (seconds <= 0) buttons.forEach(button => button.disabled = true);
}
tick();
const timer = setInterval(tick, 1000);
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (locked || deadline <= Date.now()) return;
  const question = ${question};
  let body;
  if (question) {
    const answers = Object.create(null);
    const fields = new FormData(form);
    for (const group of form.querySelectorAll('fieldset')) {
      const text = fields.get(group.dataset.name + '_text')?.trim();
      answers[group.dataset.id] = text ? [text] : fields.getAll(group.dataset.name);
      if (!answers[group.dataset.id].length) {
        updateStatus('请回答每一项。', 'bad');
        group.querySelector('input, textarea')?.focus();
        return;
      }
    }
    body = { answers };
  } else {
    if (!event.submitter?.value) return;
    body = { decision: event.submitter.value };
  }
  locked = true;
  buttons.forEach(button => button.disabled = true);
  form.setAttribute('aria-busy', 'true');
  updateStatus('正在提交…');
  try {
    const response = await fetch(location.pathname, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (response.ok || response.status === 409 || response.status === 410) {
      clearInterval(timer);
      expiry.textContent = response.ok ? '操作已记录' : '操作已结束';
      updateStatus(response.ok ? (question ? '回答已提交。' : '审批决策已记录。') + '可返回原对话查看任务状态。'
        : '此操作已结束。请返回原对话核对状态。', response.ok ? 'good' : '');
    } else {
      const data = await response.json().catch(() => ({}));
      updateStatus('提交失败：' + (data.error?.message || response.status), 'bad');
      locked = false;
      if (deadline > Date.now()) buttons.forEach(button => button.disabled = false);
    }
  } catch {
    updateStatus('结果未确认。请刷新页面或回原对话核对。', 'bad');
  } finally {
    form.removeAttribute('aria-busy');
  }
});
</script>`;
}
