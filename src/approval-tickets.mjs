import { randomBytes } from 'node:crypto';
import { redactSecrets } from './file-exchange.mjs';

const TICKET_RE = /^[a-f0-9]{64}$/;
const DEFAULT_TTL_MS = 15 * 60 * 1000;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Single-use ticket store dedicated solely to quick mobile permission approvals (/a/<64hex>).
 * Questions, progress checks, steering, and deliverable acceptance stay in the AI conversation.
 */
export class ApprovalTicketStore {
  #tickets = new Map();
  #byInputId = new Map();

  issue(view) {
    const key = view.input_id || null;
    if (key) {
      const existing = this.#byInputId.get(key);
      if (existing && this.#tickets.has(existing)) return existing;
    }
    const token = randomBytes(32).toString('hex');
    const record = {
      token,
      kind: view.type === 'question' ? 'question' : 'approval',
      task_id: view.task_id,
      session_id: view.session_id,
      input_id: view.input_id ?? null,
      key,
      single_use: true,
      expires_at: view.expires_at ?? (Date.now() + DEFAULT_TTL_MS),
      used: false,
      view,
    };
    this.#tickets.set(token, record);
    if (key) this.#byInputId.set(key, token);
    return token;
  }

  get(token) {
    if (typeof token !== 'string' || !TICKET_RE.test(token)) return null;
    const record = this.#tickets.get(token);
    if (!record) return null;
    if (record.used || Date.now() >= record.expires_at) {
      this.revokeByToken(token);
      return null;
    }
    return record;
  }

  revokeByInputId(inputId) {
    const token = this.#byInputId.get(inputId);
    if (token) this.revokeByToken(token);
  }

  revokeByToken(token) {
    const record = this.#tickets.get(token);
    if (!record) return;
    this.#tickets.delete(token);
    if (record.key && this.#byInputId.get(record.key) === token) {
      this.#byInputId.delete(record.key);
    }
  }

  clear() {
    this.#tickets.clear();
    this.#byInputId.clear();
  }
}

const BASE_STYLES = `
  :root { color-scheme: light dark; --page:#fff; --surface:#f7f7f8; --text:#202123; --muted:#62646a; --line:#e3e3e7; --accent:#25262a; --on-accent:#fff; --success:#146646; --success-bg:#e8f5ed; --warning:#795500; --warning-bg:#fcf2d9; --danger:#9b3033; --danger-bg:#fbebeb; }
  @media (prefers-color-scheme: dark) {
    :root { --page:#212121; --surface:#2c2c2c; --text:#f2f2f2; --muted:#b6b6bc; --line:#424247; --accent:#f1f1f3; --on-accent:#232325; --success:#9bdcba; --success-bg:#223c30; --warning:#f2d08a; --warning-bg:#413720; --danger:#ffb4b5; --danger-bg:#482e31; }
  }
  *, *::before, *::after { box-sizing:border-box; }
  body { font:15px/1.55 system-ui,-apple-system,sans-serif; margin:0; padding:clamp(16px,5vw,32px); background:var(--page); color:var(--text); }
  main { max-width:600px; margin:0 auto; min-width:0; }
  h1 { font-size:clamp(23px,6vw,30px); line-height:1.2; letter-spacing:-.025em; margin:0 0 16px; overflow-wrap:anywhere; }
  h2 { font-size:17px; margin:0 0 10px; }
  h3 { font-size:15px; margin:12px 0 5px; }
  dl { display:grid; grid-template-columns:minmax(0,max-content) minmax(0,1fr); gap:6px 16px; font-size:13px; margin:0 0 12px; }
  dt, .meta, #status { color:var(--muted); }
  dd { margin:0; overflow-wrap:anywhere; font-variant-numeric:tabular-nums; }
  section { border:1px solid var(--line); border-radius:16px; padding:16px; margin:16px 0; overflow-wrap:anywhere; }
  section p, section ul, section ol { margin:0 0 8px; }
  section > :last-child { margin-bottom:0; }
  ul, ol { padding-inline-start:22px; }
  pre { padding:12px; background:var(--surface); border-radius:8px; overflow:auto; max-height:42vh; font:13px/1.55 ui-monospace,monospace; white-space:pre-wrap; overflow-wrap:anywhere; }
  code { font-family:ui-monospace,monospace; }
  .badge { display:inline-block; border-radius:999px; padding:3px 9px; font-size:12px; font-weight:650; background:var(--surface); color:var(--text); }
  .badge.completed { color:var(--success); background:var(--success-bg); }
  .badge.queued,.badge.input_required,.badge.unknown { color:var(--warning); background:var(--warning-bg); }
  .badge.failed { color:var(--danger); background:var(--danger-bg); }
  .toolbar { display:flex; align-items:center; justify-content:space-between; margin:0 0 10px; color:var(--muted); font-size:13px; }
  .toolbar a { color:var(--text); padding:7px 10px; border:1px solid var(--line); border-radius:8px; text-decoration:none; }
  details { border-top:1px solid var(--line); padding:12px 0; overflow-wrap:anywhere; }
  details dl { margin:10px 0 0; }
  summary { cursor:pointer; font-weight:600; }
  .actions { display:flex; flex-wrap:wrap; gap:8px; margin-top:12px; }
  .btn { flex:1 1 125px; min-height:44px; border:0; border-radius:10px; padding:10px 14px; font:inherit; font-weight:650; cursor:pointer; }
  .primary { background:var(--accent); color:var(--on-accent); }
  .secondary { background:var(--surface); color:var(--text); }
  .danger { background:var(--danger-bg); color:var(--danger); }
  .btn:disabled { opacity:.5; cursor:not-allowed; }
  a:focus-visible, button:focus-visible, summary:focus-visible, input:focus-visible, textarea:focus-visible { outline:2px solid currentColor; outline-offset:3px; }
`;

export function renderExpiredTicketHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>审批链接已失效</title>
<style>${BASE_STYLES}</style>
</head>
<body>
<main>
  <h1>审批链接已失效 <span class="badge">已结束</span></h1>
  <p style="font-size:14px;line-height:1.6;color:var(--muted)">该一次性权限审批链接已超时、已处理完成，或所在服务已重启。无需重复操作，可返回原对话继续协作。</p>
</main>
</body>
</html>`;
}

export function renderApprovalTicketHtml(record) {
  const v = record.view;
  const decisions = Array.isArray(v.available_decisions) ? v.available_decisions : ['approve', 'deny'];
  const fileLines = (v.files || []).map(f => [f.action, f.path, f.destination ? '→ ' + f.destination : ''].filter(Boolean).join(' ')).join('\n');
  const rows = [
    ['任务', v.task_title],
    ['对话', v.session_title && v.session_title !== v.task_title ? v.session_title : ''],
    ['项目', v.project_name || v.project_id],
    ['Agent', v.agent ? String(v.agent).toUpperCase() : ''],
    ['操作类型', v.category],
    ['工具', v.tool],
    ['目标', v.target],
    ['原因', v.reason],
    ['影响', v.impact],
    ['权限范围', v.permissions],
  ].filter(([, val]) => Boolean(val));
  const techRows = [
    ['任务 ID', v.task_id],
    ['会话 ID', v.session_id],
    ['项目 ID', v.project_id],
    ['工作目录', v.cwd],
  ].filter(([, val]) => Boolean(val));

  const buttonHtml = [
    decisions.includes('approve') && v.can_approve ? '<button data-decision="approve" class="btn primary">允许本次</button>' : '',
    decisions.includes('approve_session') && v.can_approve ? '<button data-decision="approve_session" class="btn secondary">本会话同类放行</button>' : '',
    decisions.includes('approve_rule') && v.can_approve ? '<button data-decision="approve_rule" class="btn secondary">允许并记住规则</button>' : '',
    '<button data-decision="deny" class="btn danger">拒绝</button>',
  ].filter(Boolean).join('\n      ');

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>一次性操作确认</title>
<style>${BASE_STYLES}</style>
</head>
<body>
<main>
  <h1>Agent 操作确认</h1>
  <p class="meta"><span class="badge input_required">等待审批</span> · 一次性链接</p>
  <dl>
    ${rows.map(([k, val]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd>`).join('\n    ')}
  </dl>
  ${v.command ? `<strong>命令</strong><pre>${escapeHtml(v.command)}</pre>` : ''}
  ${fileLines ? `<strong>涉及文件</strong><pre>${escapeHtml(fileLines)}</pre>` : ''}
  <p class="meta" id="expiry" data-expires="${Number(record.expires_at)}"></p>
  <div class="actions">
      ${buttonHtml}
  </div>
  <p id="status">此链接仅限本次操作有效，提交后立即失效。</p>
  ${techRows.length ? `<details><summary>技术详情（ID 与路径）</summary><dl>${techRows.map(([k, val]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(val)}</dd>`).join('')}</dl></details>` : ''}
</main>
<script>
const expiry = document.getElementById('expiry');
const statusEl = document.getElementById('status');
const buttons = [...document.querySelectorAll('button[data-decision]')];
const expiresAt = Number(expiry.dataset.expires);
function tick() {
  const left = Math.ceil((expiresAt - Date.now()) / 1000);
  expiry.textContent = left > 0 ? ('剩余 ' + left + ' 秒到期') : '已到期';
  if (left <= 0) buttons.forEach(b => b.disabled = true);
}
tick();
setInterval(tick, 1000);
for (const btn of buttons) {
  btn.addEventListener('click', async () => {
    buttons.forEach(b => b.disabled = true);
    statusEl.textContent = '正在提交确认…';
    try {
      const res = await fetch(location.pathname, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: btn.dataset.decision }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) statusEl.textContent = '决策已记录。请返回原对话确认任务后续状态。';
      else if (res.status === 409 || res.status === 410) statusEl.textContent = '审批已结束，请返回原对话核对状态。';
      else {
        statusEl.textContent = '提交失败：' + (data.error?.message || res.status);
        if (expiresAt > Date.now()) buttons.forEach(b => b.disabled = false);
      }
    } catch {
      statusEl.textContent = '请求结果未确认。刷新此页或回原对话核对；若已处理，链接会失效。';
    }
  });
}
</script>
</body>
</html>`;
}

// Notification views share the dark mobile ticket styling. All state is read on demand.
function mobilePage(title, body, script = '') {
  title = redactSecrets(title);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${BASE_STYLES}
  a { color: var(--text); }
  textarea, select { display: block; box-sizing: border-box; width: 100%; margin: 8px 0; padding: 8px; color: inherit; background: var(--surface); }
  fieldset { border: 1px solid var(--line); margin: 12px 0; min-width: 0; }
  label { display: block; margin: 8px 0; }
  legend { overflow-wrap: anywhere; }
</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main>${script}</body></html>`;
}

function mobileRows(rows) {
  return '<dl>' + rows.filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(redactSecrets(String(value)))}</dd>`).join('') + '</dl>';
}

const displayState = {
  queued: '排队中', running: '运行中', completed: '已完成', failed: '失败',
  input_required: '等待输入', cancelled: '已取消', unknown: '结果待核对',
};

function disclosureBlock(title, value) {
  return value ? `<details><summary>${escapeHtml(title)}</summary><pre>${escapeHtml(redactSecrets(String(value)))}</pre></details>` : '';
}

// Render a small read-only Markdown subset. Escape all text before adding markup.
function deliveryMarkdown(text) {
  const inline = line => escapeHtml(line)
    .replace(/(?:`)([^`\n]+)(?:`)|\*\*([^*\n]+)\*\*/g, (_, code, strong) =>
      code ? '<code>' + code + '</code>' : '<strong>' + strong + '</strong>')
    .replace(/\[([^\]\n]+)\]\(((?:https:\/\/)[^\s()<>]+)\)/gi,
      '<a href="$2" rel="noreferrer noopener">$1</a>')
    .replace(/\[([^\]\n]+)\]\([^\n()]*\)/g, '$1');
  return redactSecrets(text).trim().split(/\n\s*\n|(^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[ \t]*(?=\n|$))/m)
    .filter(block => block?.trim()).map(block => {
      const value = block.trim();
      if (value.startsWith('```')) {
        return '<pre><code>' + escapeHtml(value.replace(/^```[^\n]*\n?/, '').replace(/\n```$/, '')) + '</code></pre>';
      }
      const lines = value.split('\n');
      const rendered = [];
      for (let index = 0; index < lines.length;) {
        const heading = /^#{1,6}\s+(.+)$/.exec(lines[index]);
        const list = /^([-*+]|\d+[.)])\s+/.exec(lines[index]);
        if (heading) {
          rendered.push('<h3>' + inline(heading[1]) + '</h3>');
          index++;
        } else if (list) {
          const ordered = /^\d/.test(list[1]);
          const rule = ordered ? /^\d+[.)]\s+/ : /^[-*+]\s+/;
          const tag = ordered ? 'ol' : 'ul';
          const items = [];
          while (index < lines.length && rule.test(lines[index])) {
            items.push('<li>' + inline(lines[index++].replace(rule, '')) + '</li>');
          }
          rendered.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
        } else {
          rendered.push('<p>' + inline(lines[index++]) + '</p>');
        }
      }
      return rendered.join('');
    }).join('');
}

function elapsedTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return (hours ? hours + ' 小时 ' : '') + (minutes ? minutes + ' 分 ' : '') + seconds % 60 + ' 秒';
}

function activityText(activities) {
  const groups = [];
  for (const { summary, at } of activities) {
    if (!summary) continue;
    const last = groups.at(-1);
    if (last?.summary === summary) {
      last.count++;
      last.at = at;
    } else groups.push({ summary, at, count: 1 });
  }
  return groups.slice(-8).map(({ summary, at, count }) => [
    Number.isFinite(at) ? new Date(at).toLocaleTimeString('zh-CN') : null,
    summary + (count > 1 ? ' × ' + count : ''),
  ].filter(Boolean).join('  ')).join('\n');
}

const tokenValue = value => Number.isFinite(value) ? value.toLocaleString('zh-CN') : null;

export function renderNotificationDetailHtml(detail) {
  if (!detail) return mobilePage('通知已过期', '<p>记录已过期或已从通知历史清理，请返回原对话查看最新状态。</p>');
  const { event, task, result, output, activities = [] } = detail;
  const progress = task?.progress;
  const usage = task?.usage_summary;
  const context = task?.context_usage;
  const duration = task?.elapsed_ms ?? event.duration_ms;
  const running = task && !task.finished_at && ['running', 'queued', 'input_required'].includes(task.status);
  const active = running ? progress?.liveness?.active_tool || progress?.latest_tool || progress?.liveness?.label || task.summary : null;
  const quota = event.quota;
  const status = task?.error?.code === 'OUTCOME_UNKNOWN' ? 'unknown' : task?.status ?? event.status;
  const statusText = task?.error?.code === 'OUTCOME_UNKNOWN' ? '中断 · 结果待核对' : displayState[status];
  const badge = statusText ? '<span class="badge ' + escapeHtml(status) + '">' + statusText + '</span>' : '只读通知';
  const timing = mobileRows([
    ['Agent', task?.agent ?? event.agent],
    ['运行耗时', elapsedTime(duration)],
    ['通知时间', new Date(event.at).toLocaleString('zh-CN')],
    ['原因', task?.error?.message ?? event.error],
    ['当前活动', active],
    ['额度窗口', quota?.label],
    ['采样剩余', Number.isFinite(quota?.remaining_percent) ? quota.remaining_percent + '%' : null],
    ['预计重置', quota?.reset_label],
  ]);
  const progressSummary = running ? progress?.latest_stage_summary : null;
  const eventSummary = event.result_preview || event.progress?.stage_summary || event.summary;
  const currentSummary = result || progressSummary || (!task ? eventSummary : null);
  const normalize = value => String(value ?? '').replace(/[\s*#`]/g, '');
  const cleanEvent = normalize(eventSummary);
  const repeatEvent = [currentSummary, active, task?.summary].some(value => normalize(value).includes(cleanEvent));
  const sameDelivery = event.type === 'task.completed' && (result || output);
  const metrics = mobileRows([
    ['模型', task?.model], ['推理强度', task?.reasoning_effort], ['服务档位', task?.service_tier],
    ['权限', task?.permission_mode], ['输入 Token', tokenValue(usage?.input_tokens)],
    ['输出 Token', tokenValue(usage?.output_tokens)], ['总 Token', tokenValue(usage?.total_tokens)],
    ['缓存读取 Token', tokenValue(usage?.cached_read_tokens)],
    ['缓存命中', Number.isFinite(usage?.cache_hit_ratio) ? (usage.cache_hit_ratio * 100).toFixed(1) + '%' : null],
    ['上下文占用 Token', tokenValue(context?.totalTokens ?? context?.total_tokens ?? context?.used_tokens ?? context?.used)],
    ['上下文窗口 Token', tokenValue(context?.modelContextWindow ?? context?.model_context_window ?? context?.context_window ?? context?.size)],
  ]);
  const heading = result ? (task?.status === 'completed' ? '交付结果' : '已有输出')
    : progressSummary ? '阶段进展' : '通知摘要';
  return mobilePage(task?.title || (event.type === 'notification.test' ? '通知连通性测试' : event.task_title || 'ArvoBridge 通知详情'),
    '<div class="toolbar">' + badge + '<a href="">刷新</a></div>' + timing +
    (currentSummary ? '<section><h2>' + heading + '</h2>' + deliveryMarkdown(currentSummary) + '</section>' : '') +
    (task && !repeatEvent && !sameDelivery ? disclosureBlock('发送时记录', eventSummary) : '') +
    (!result && output ? '<details open><summary>执行输出</summary>' + deliveryMarkdown(output) + '</details>' : '') +
    disclosureBlock('近期活动', activityText(activities)) +
    disclosureBlock('改动文件', (task?.changed_files ?? []).slice(0, 60).join('\n')) +
    (metrics !== '<dl></dl>' ? '<details><summary>模型与运行指标</summary>' + metrics + '</details>' : ''));
}

export function renderQuestionTicketHtml(record) {
  const view = record.view;
  const fields = view.questions.map((q, index) => {
    const name = 'q' + index;
    const choices = (q.options ?? []).map(o => `<label><input name="${name}" type="${q.multi_select ? 'checkbox' : 'radio'}" value="${escapeHtml(o.label)}">${escapeHtml(o.label)} ${escapeHtml(o.description)}</label>`).join('');
    const text = !choices || q.is_other ? `<label>文本回答<textarea name="${name}_text" maxlength="4000"></textarea></label>` : '';
    return `<fieldset data-id="${escapeHtml(q.id)}" data-name="${name}"><legend>${escapeHtml(q.question)}</legend>${choices}${text}</fieldset>`;
  }).join('');
  return mobilePage('回答 Agent 提问', mobileRows([
    ['任务', view.task_title], ['Agent', view.agent], ['有效期', new Date(record.expires_at).toLocaleString('zh-CN')],
  ]) + `<form>${fields}<button class="btn primary" type="submit">提交回答</button></form>
<p id="status">此页仅限当前提问。也可回到原对话回答。</p>`, `<script>
const form = document.querySelector('form');
const button = form.querySelector('button');
const statusEl = document.getElementById('status');
form.onsubmit = async event => {
  event.preventDefault();
  const answers = Object.create(null);
  const fields = new FormData(form);
  for (const group of form.querySelectorAll('fieldset')) {
    const text = fields.get(group.dataset.name + '_text');
    answers[group.dataset.id] = text && text.trim() ? [text.trim()] : fields.getAll(group.dataset.name);
    if (!answers[group.dataset.id].length) { statusEl.textContent = '请回答每一项。'; return; }
  }
  button.disabled = true;
  try {
    const res = await fetch(location.pathname, {
      method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({answers})
    });
    if (res.ok) { statusEl.textContent = '回答已提交，请返回原对话确认任务状态。'; return; }
    const data = await res.json().catch(() => ({}));
    statusEl.textContent = res.status === 409 ? '提问已结束，请返回原对话。' : (data.error?.message || '提交失败');
    if (res.status !== 409 && res.status !== 410) button.disabled = false;
  } catch { statusEl.textContent = '结果未确认，请刷新或回原对话核对。'; }
};
</script>`);
}
