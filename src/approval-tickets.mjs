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
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 16px; background: #0f172a; color: #e2e8f0; }
  main { max-width: 640px; margin: 0 auto; background: #1e293b; border-radius: 14px; padding: 18px; box-shadow: 0 8px 24px rgba(0,0,0,.35); }
  h1 { font-size: 18px; margin: 0 0 12px; }
  dl { display: grid; grid-template-columns: 80px 1fr; gap: 6px 10px; font-size: 14px; margin: 0 0 12px; }
  dt { color: #94a3b8; }
  dd { margin: 0; overflow-wrap: anywhere; word-break: break-word; line-height: 1.5; }
  pre { background: #020617; color: #38bdf8; padding: 12px; border-radius: 8px; overflow-x: auto; max-height: 52vh; overflow-y: auto; font-size: 13px; line-height: 1.5; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; }
  .meta { font-size: 13px; color: #fbbf24; margin: 10px 0 14px; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 600; margin-left: 6px; vertical-align: middle; background: #334155; color: #cbd5e1; }
  details { margin-top: 14px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; padding: 10px 12px; }
  summary { cursor: pointer; font-size: 13px; color: #94a3b8; user-select: none; }
  details dl { margin-top: 10px; margin-bottom: 0; font-size: 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 12px; }
  .btn { flex: 1 1 130px; border: 0; border-radius: 10px; padding: 12px 14px; font-size: 15px; font-weight: 600; cursor: pointer; }
  .primary { background: #16a34a; color: #fff; }
  .secondary { background: #2563eb; color: #fff; }
  .danger { background: #dc2626; color: #fff; }
  .btn:disabled { opacity: .45; cursor: not-allowed; }
  #status { margin-top: 14px; font-size: 14px; color: #cbd5e1; }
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
  <p style="font-size:14px;line-height:1.6;color:#cbd5e1">该一次性权限审批链接已超时、已处理完成，或所在服务已重启。无需重复操作，可返回原对话继续协作。</p>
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
  <h1>Agent 操作确认（一次性链接）</h1>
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
  a { color: #7dd3fc; }
  textarea, select { display: block; box-sizing: border-box; width: 100%; margin: 8px 0; padding: 8px; color: inherit; background: #0f172a; }
  fieldset { border: 1px solid #334155; margin: 12px 0; min-width: 0; }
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

export function renderNotificationDetailHtml(detail) {
  if (!detail) return mobilePage('通知已过期', '<p>记录已过期或已从通知历史清理，请返回原对话查看最新状态。</p>');
  const { event, task, result, activities = [] } = detail;
  const progress = task?.progress;
  const output = result || progress?.latest_stage_summary;
  const usage = task?.usage_summary;
  const duration = task?.elapsed_ms ?? event.duration_ms;
  const active = task?.finished_at ? null : progress?.liveness?.active_tool || progress?.latest_tool;
  const quota = event.quota;
  const rows = mobileRows([
    ['通知时间', new Date(event.at).toLocaleString('zh-CN')],
    ['状态', task?.error?.code === 'OUTCOME_UNKNOWN' ? '中断 · 结果待核对' : displayState[task?.status ?? event.status]],
    ['Agent', task?.agent ?? event.agent],
    ['运行耗时', Number.isFinite(duration) ? Math.floor(duration / 1000) + ' 秒' : null],
    ['原因', task?.error?.message ?? event.error],
    ['最新成果', output?.slice(0, 400) || (task?.finished_at ? task.summary : null)],
    ['当前活动', active || (task?.finished_at ? null : progress?.liveness?.label || task?.summary)],
    ['额度窗口', quota?.label],
    ['采样剩余', Number.isFinite(quota?.remaining_percent) ? quota.remaining_percent + '%' : null],
    ['预计重置', quota?.reset_label],
  ]);
  return mobilePage(task?.title || (event.type === 'notification.test' ? '通知连通性测试' : event.task_title || 'ArvoBridge 通知详情'),
    rows + '<p><a href="">刷新</a> · 只读</p>' +
    disclosureBlock('发送时摘要', event.result_preview || event.progress?.stage_summary || event.summary) +
    disclosureBlock('交付摘要', result) +
    disclosureBlock('近期活动', activities.map(a => a.summary).filter(Boolean).join('\n')) +
    disclosureBlock('改动文件', (task?.changed_files ?? []).slice(0, 60).join('\n')) +
    disclosureBlock('模型与运行指标', task ? [
      task.model, task.reasoning_effort, task.service_tier, task.permission_mode,
      usage ? JSON.stringify(usage, null, 2) : null,
      task.context_usage ? JSON.stringify(task.context_usage, null, 2) : null,
    ].filter(Boolean).join('\n') : null));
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
