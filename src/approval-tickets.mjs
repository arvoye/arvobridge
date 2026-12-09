import { randomBytes } from 'node:crypto';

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
      kind: 'approval',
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

  consume(token) {
    const record = this.get(token);
    if (!record || !record.single_use) return null;
    record.used = true;
    this.revokeByToken(token);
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
      if (res.ok) statusEl.textContent = '已提交（' + (data.decision || btn.dataset.decision) + '），任务正在继续，可返回原对话。';
      else statusEl.textContent = '提交失败：' + (data.error?.message || res.status);
    } catch {
      statusEl.textContent = '网络请求异常，请返回原对话核对任务状态。';
    }
  });
}
</script>
</body>
</html>`;
}
