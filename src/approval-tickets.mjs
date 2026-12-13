import { randomBytes } from 'node:crypto';
import { redactSecrets } from './file-exchange.mjs';

import { disclosure, escapeHtml, icon, mobilePage, rows, safe, ticketMeta, ticketScript } from './notification-page.mjs';

const TICKET_RE = /^[a-f0-9]{64}$/;
const DEFAULT_TTL_MS = 15 * 60 * 1000;

/**
 * Single-use mobile tickets for supported approvals and questions (/a/<64hex>).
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

// Render a small read-only Markdown subset. Escape all text before adding markup.
function deliveryMarkdown(text) {
  const inline = line => escapeHtml(line)
    .replace(/(?:`)([^`\n]+)(?:`)|\*\*([^*\n]+)\*\*/g, (_, code, strong) =>
      code ? '<code>' + code + '</code>' : '<strong>' + strong + '</strong>')
    .replace(/\[([^\]\n]+)\]\(((?:https:\/\/)[^\s()<>]+)\)/gi,
      '<a href="$2" rel="noreferrer noopener">$1</a>')
    .replace(/\[([^\]\n]+)\]\([^\n()]*\)/g, '$1');
  const tableCells = line => {
    const cells = [];
    let cell = '', codeRun = 0, pipes = 0;
    const value = line.trim();
    for (let i = 0; i < value.length; i++) {
      const ch = value[i];
      if (ch === '\\' && value[i + 1] === '|') { cell += '|'; i++; continue; }
      if (ch === '\x60') {
        let end = i + 1;
        while (value[end] === '\x60') end++;
        const run = end - i;
        if (!codeRun) codeRun = run;
        else if (codeRun === run) codeRun = 0;
        cell += value.slice(i, end); i = end - 1; continue;
      }
      if (ch === '|' && !codeRun) { cells.push(cell.trim()); cell = ''; pipes++; }
      else cell += ch;
    }
    cells.push(cell.trim());
    if (value.startsWith('|')) cells.shift();
    if (value.endsWith('|') && cells.at(-1) === '') cells.pop();
    return pipes && cells.length >= 2 ? cells : null;
  };
  const tableAlign = cells => cells?.every(cell => /^:?-{3,}:?$/.test(cell))
    ? cells.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left') : null;
  return redactSecrets(text).replace(/\r\n?/g, '\n').trim().split(/\n\s*\n|(^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[ \t]*(?=\n|$))/m)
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
        const header = tableCells(lines[index]);
        const align = header && index + 1 < lines.length ? tableAlign(tableCells(lines[index + 1])) : null;
        if (align && align.length === header.length && !heading && !list) {
          const row = (cells, tag) => '<tr>' + cells.map((cell, i) =>
            '<' + tag + ' class="align-' + align[i] + '"' + (tag === 'th' ? ' scope="col"' : '') + '>' + inline(cell) + '</' + tag + '>').join('') + '</tr>';
          index += 2;
          const body = [];
          while (index < lines.length) {
            const cells = tableCells(lines[index]);
            if (!cells || cells.length !== header.length) break;
            body.push(row(cells, 'td')); index++;
          }
          rendered.push('<div class="table-scroll" tabindex="0"><table><thead>' + row(header, 'th') +
            '</thead><tbody>' + body.join('') + '</tbody></table></div>');
        } else if (heading) {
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


const states = {
  queued:'排队中', running:'运行中', completed:'已完成', failed:'失败',
  input_required:'等待输入', cancelled:'已取消', unknown:'中断 · 待核对',
};
const noticeTitles = {
  'notification.test':'通知连通性测试', 'service.maintenance':'服务维护', 'service.recovered':'服务已恢复',
  'service.degraded':'服务连接异常', 'quota.low':'额度预警', 'quota.recovered':'额度已恢复', 'cache.anomaly':'缓存读取异常',
};
const tokenValue = value => Number.isFinite(value) && value >= 0 ? value.toLocaleString('zh-CN') : null;
const percent = (value, digits = 1) => Number.isFinite(value) ? value.toFixed(digits).replace(/\.0+$/, '') + '%' : null;

function duration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return null;
  const seconds = Math.floor(ms / 1000);
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds / 60) % 60;
  return [h ? h + 'h' : '', m ? m + 'm' : '', seconds % 60 + 's'].filter(Boolean).join(' ');
}

function stamp(at, date = false) {
  if (!Number.isFinite(at)) return '';
  const time = new Date(at);
  return `<time datetime="${time.toISOString()}">${date ? time.toLocaleString('zh-CN', { hour12: false }) : time.toLocaleTimeString('zh-CN', { hour12: false })}</time>`;
}

function prose(title, text, className = '') {
  return text ? `<section class="content ${className}"><h2>${title}</h2><div class="prose">${deliveryMarkdown(String(text))}</div></section>` : '';
}

function stats(items) {
  const available = items.filter(([, value]) => value != null && value !== '').slice(0, 2);
  return available.length ? '<dl class="stats">' + available.map(([label, value, text]) =>
    `<div class="stat"><dt>${label}</dt><dd class="${text ? 'text' : 'numeric'}">${safe(value)}</dd></div>`).join('') + '</dl>' : '';
}

function contextMeter(context) {
  const used = context?.totalTokens ?? context?.total_tokens ?? context?.used_tokens ?? context?.used;
  const max = context?.modelContextWindow ?? context?.model_context_window ?? context?.context_window ?? context?.size;
  if (!tokenValue(used) || !Number.isFinite(max) || max <= 0) return '';
  const ratio = used / max * 100;
  return `<div class="context"><div class="context-label"><span>上下文占用</span><b class="numeric">${percent(ratio, 2)}</b></div>
<progress aria-label="上下文占用" value="${Math.min(ratio, 100)}" max="100"></progress>
<small class="numeric">${tokenValue(used)} / ${tokenValue(max)} Token</small></div>`;
}

function activityList(activities) {
  const groups = [];
  for (const { stage, at, summary } of activities) {
    if (!summary) continue;
    const previous = groups.at(-1);
    if (previous?.summary === summary && previous.stage === stage) {
      previous.count++;
      previous.at = at;
    } else groups.push({ stage, at, summary, count: 1 });
  }
  const recent = groups.reverse();
  const list = items => '<ul class="timeline">' + items.map(({ stage, summary, at, count }) =>
    `<li class="activity">${icon(({tool:'terminal', responding:'message', file:'file'})[stage] ?? 'activity')}<span>${safe(summary)}${count > 1 ? ' <small>×' + count + '</small>' : ''}</span>${stamp(at)}</li>`).join('') + '</ul>';
  return recent.length ? `<section class="content"><h2>近期活动</h2>${list(recent.slice(0, 3))}
${disclosure('更多活动', recent.length > 3 ? list(recent.slice(3)) : '', recent.length > 3 ? String(recent.length - 3) : '')}</section>` : '';
}

function fileGroups(files) {
  const groups = new Map();
  for (const path of files.slice(0, 60)) {
    if (typeof path !== 'string') continue;
    const parent = path.slice(0, Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(path);
  }
  return groups.size ? '<ul class="file-list">' + [...groups].map(([parent, paths]) => `<li>
<small class="with-icon">${icon('folder')}${safe(parent.split(/[\\/]/).filter(Boolean).at(-1) || '项目根目录')}</small>
${paths.map(path => parent ? `<details class="file-path"><summary>${safe(path.slice(parent.length))}</summary><code>${safe(path)}</code></details>` : '<div>' + safe(path) + '</div>').join('')}</li>`).join('') + '</ul>' : '';
}

export function renderNotificationDetailHtml(detail) {
  if (!detail) return mobilePage('通知已过期', '<p class="content muted">记录已过期或已从通知历史清理。返回原对话查看最新状态。</p>');
  const { event, task, result, output, stage_detail, activities = [] } = detail;
  const { progress, usage_summary: usage } = task ?? {};
  const quota = event.quota;
  const status = task?.error?.code === 'OUTCOME_UNKNOWN' ? 'unknown' : task?.status ?? event.status;
  const running = task && !task.finished_at && ['running', 'queued', 'input_required'].includes(status);
  const live = running ? progress?.liveness : null;
  const active = live?.active_tool || live?.label;
  const stage = running && !progress?.latest_stage_summary?.startsWith('…') ? progress?.latest_stage_summary : null;
  const rawStage = running ? stage_detail : null;
  const eventSummary = event.result_preview || event.progress?.stage_summary || event.summary;
  const normal = value => String(value ?? '').replace(/\s|[*#`…]/g, '');
  const snapshot = normal(eventSummary);
  const title = task?.title || noticeTitles[event.type] || event.task_title || '通知详情';
  const error = task?.error?.message ?? event.error?.message ?? (typeof event.error === 'string' ? event.error : null);
  const cache = percent(Number.isFinite(usage?.cache_hit_ratio) ? usage.cache_hit_ratio * 100 : null);
  const files = task?.changed_files ?? [];
  const permissions = ({ full:'Full', safe:'Safe', default:'默认', plan:'规划', readonly:'只读' })[task?.permission_mode] ?? task?.permission_mode;
  const metrics = task ? stats([
    ['耗时', duration(task.elapsed_ms ?? event.duration_ms)], running ? ['权限', permissions, true] : ['缓存命中', cache],
    running ? ['缓存命中', cache] : ['改动文件', files.length ? files.length + ' 个' : null],
  ]) : stats([['剩余额度', percent(quota?.remaining_percent)], ['额度窗口', quota?.label, true]]);
  const secondary = rows([
    ['实际模型', task?.runtime_model?.model], ['实际推理强度', task?.runtime_model?.reasoning_effort],
    ['请求模型', task?.runtime_model?.model ? null : task?.model],
    ['请求推理强度', task?.runtime_model?.reasoning_effort ? null : task?.reasoning_effort],
    ['服务档位', task?.service_tier], ['权限', permissions],
    ['输入 Token', tokenValue(usage?.input_tokens)], ['输出 Token', tokenValue(usage?.output_tokens)],
    ['总 Token', tokenValue(usage?.total_tokens)], ['缓存读取 Token', tokenValue(usage?.cached_read_tokens)], ['缓存命中', cache],
    ['预计重置', quota?.reset_label],
  ]);
  const history = task && event.type === 'task.progress' && !event.progress?.stage_unchanged && snapshot &&
    ![stage, rawStage, result, output, active, task.summary].some(value => normal(value).includes(snapshot))
    ? event.progress?.stage_summary : null;
  const reading = running ? prose('阶段进展', stage) : prose(status === 'completed' ? '交付结果' : '已有成果', result);
  const note = !task ? prose('通知内容', eventSummary) : '';
  return mobilePage(title, metrics + (running ? contextMeter(task.context_usage) : '') +
    (running && active ? `<div class="current-activity activity">${icon(live?.active_tool ? 'terminal' : 'activity')}<span>当前活动 · ${safe(active)}${live?.active_tool && live.label ? '<small class="muted">' + safe(live.label) + '</small>' : ''}</span></div>` : '') +
    prose('原因', error, 'notice failed') + reading + note + activityList(activities) +
    '<div class="disclosures">' + disclosure('阶段原文', rawStage && normal(rawStage) !== normal(stage) ? '<div class="prose">' + deliveryMarkdown(rawStage) + '</div>' : '') +
    disclosure('原始输出', output && normal(result) !== normal(output) ? '<div class="prose">' + deliveryMarkdown(output) + '</div>' : '') +
    disclosure('发送时进展', history ? '<div class="prose">' + deliveryMarkdown(history) + '</div>' : '') +
    disclosure('改动文件', fileGroups(files), files.length ? String(files.length) : '') +
    disclosure(task ? '模型与运行指标' : '通知详情', secondary + (task && !running ? contextMeter(task.context_usage) : '')) + '</div>' +
    (Number.isFinite(event.at) ? `<p class="stamp muted">通知发送于 ${stamp(event.at, true)}</p>` : ''),
  { agent: task?.agent ?? event.agent, status, label: task ? (states[status] ?? '任务通知') : '只读通知', refresh: true });
}

export function renderExpiredTicketHtml() {
  return mobilePage('操作链接已失效', '<p class="content muted">该链接已超时、已处理，或服务已重启。可返回原对话查看任务状态。</p>', { label: '已结束' });
}

export function renderApprovalTicketHtml(record) {
  const v = record.view;
  const decisions = Array.isArray(v.available_decisions) ? v.available_decisions : ['approve', 'deny'];
  const action = (id, title, css) => `<button type="submit" value="${id}" class="btn ${css}">${title}</button>`;
  const alternatives = v.can_approve ? [
    decisions.includes('approve_session') ? action('approve_session', '本会话同类放行', 'secondary') : '',
    decisions.includes('approve_rule') ? action('approve_rule', '允许并记住规则', 'secondary') : '',
  ].join('') : '';
  const files = (v.files || []).map(f => [f.action, f.path, f.destination ? '→ ' + f.destination : ''].filter(Boolean).join(' ')).join('\n');
  return mobilePage(v.task_title || 'Agent 操作确认', `<section class="content"><h2>请求确认的操作</h2>
${rows([['操作', v.category], ['目标', v.target && v.target !== v.command ? v.target : null], ['权限范围', v.permissions]])}
${v.command ? '<pre>' + safe(v.command) + '</pre>' : ''}${files ? '<pre>' + safe(files) + '</pre>' : ''}
${prose('原因与影响', [v.reason, v.impact].filter(Boolean).join('\n\n'))}</section>
<form><div class="actions">${v.can_approve && decisions.includes('approve') ? action('approve', '允许本次', 'primary') : ''}${action('deny', '拒绝', 'danger')}</div>
${disclosure('更多授权选项', alternatives ? '<div class="actions">' + alternatives + '</div>' : '')}</form>
${ticketMeta(record, '提交后可回原对话查看任务状态。')}
<div class="disclosures">${disclosure('技术详情', rows([
    ['对话', v.session_title !== v.task_title ? v.session_title : null], ['项目', v.project_name || v.project_id], ['工具', v.tool],
    ['任务 ID', v.task_id], ['会话 ID', v.session_id], ['项目 ID', v.project_id !== v.project_name ? v.project_id : null], ['工作目录', v.cwd],
  ]))}</div>`, { agent: v.agent, status:'input_required', label:'等待审批', script:ticketScript() });
}

export function renderQuestionTicketHtml(record) {
  const view = record.view;
  const source = view.mobileConfirmation ? '<p>MCP · ' + safe(view.server_name) + ' · 仅本次请求</p>' : '';
  const fields = view.questions.map((q, index) => {
    const name = 'q' + index;
    const choices = (q.options ?? []).map(o => `<label class="choice"><input name="${name}" type="${q.multi_select ? 'checkbox' : 'radio'}" value="${escapeHtml(o.label)}"><span>${safe(o.label)}${o.description ? '<small>' + safe(o.description) + '</small>' : ''}</span></label>`).join('');
    const text = !choices || q.is_other ? `<label class="muted">${choices ? '或填写其他回答' : '文本回答'}<textarea name="${name}_text" maxlength="4000"></textarea></label>` : '';
    return `<fieldset data-id="${escapeHtml(q.id)}" data-name="${name}"><legend>${safe(q.question)}</legend>${choices}${text}</fieldset>`;
  }).join('');
  return mobilePage(view.task_title || '回答 Agent 提问', `<section class="content"><form><h2>Agent 提问</h2>${source}${fields}
<div class="actions"><button class="btn primary" type="submit">提交回答</button></div></form>
${ticketMeta(record, '也可回到原对话回答。')}</section>`,
  { agent:view.agent, status:'input_required', label:'等待回答', script:ticketScript(true) });
}
