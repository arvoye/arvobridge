const form = document.querySelector('#unlock');
const key = document.querySelector('#key');
const lock = document.querySelector('#lock');
const status = document.querySelector('#status');
const requests = document.querySelector('#requests');
const api = '/api/operator/approvals';
const categories = { command: '命令执行', file_change: '文件变更', network: '网络访问', permissions: '额外权限', tool: 'Agent 工具' };
const fileActions = { add: '新增', delete: '删除', update: '修改' };
let session;

function element(tag, content) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  return node;
}

function locked(message = '') {
  session?.controller.abort();
  session = undefined;
  key.value = '';
  lock.hidden = true;
  form.hidden = false;
  requests.replaceChildren();
  status.textContent = message;
}

function request(current, path = '', body) {
  const headers = { Authorization: 'Bearer ' + current.key };
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(api + path, { method: body ? 'POST' : 'GET', headers,
    body: body ? JSON.stringify(body) : undefined, redirect: 'error', cache: 'no-store',
    signal: AbortSignal.any([current.controller.signal, AbortSignal.timeout(8000)]) });
}

function card(current, approval) {
  const article = element('article');
  article.append(element('h2', categories[approval.category] ?? '权限请求'));
  const details = element('dl');
  const files = approval.files?.map(file => [Object.hasOwn(fileActions, file.action) ? fileActions[file.action] : file.action,
    file.path, file.destination ? '→ ' + file.destination : null].filter(Boolean).join(' ')).join('\n');
  const fields = [['Agent', approval.agent], ['项目', approval.project_id], ['任务', approval.task_id], ['会话', approval.session_id],
    ['工作目录', approval.cwd], ['工具类别', approval.tool], ['目标', approval.target], ['文件', files],
    ['授权目录', approval.grant_root], ['请求原因', approval.reason], ['影响', approval.impact], ['权限范围', approval.permissions]];
  for (const [label, value] of fields) if (value) details.append(element('dt', label), element('dd', value));
  article.append(details);
  if (approval.command) {
    const heading = element('strong', '命令');
    article.append(heading, element('pre', approval.command));
  }
  if (!approval.can_approve) article.append(element('p', '此请求仅可拒绝。'));
  const expiry = element('p');
  expiry.className = 'expiry';
  expiry.dataset.expires = approval.expires_at;
  article.append(expiry);
  const actions = element('div');
  actions.className = 'actions';
  const deny = element('button', '拒绝');
  deny.type = 'button';
  deny.onclick = () => void decide(current, approval, 'deny');
  actions.append(deny);
  if (approval.can_approve) {
    const approve = element('button', '允许本次');
    approve.type = 'button';
    approve.dataset.approve = '';
    approve.onclick = () => void decide(current, approval, 'approve');
    actions.append(approve);
  }
  article.append(actions);
  return article;
}

function countdown() {
  for (const expiry of requests.querySelectorAll('[data-expires]')) {
    const left = Math.ceil((Number(expiry.dataset.expires) - Date.now()) / 1000);
    expiry.textContent = left > 0 ? `剩余 ${left} 秒 · ${new Date(Number(expiry.dataset.expires)).toLocaleTimeString()} 到期` : '已到期';
    for (const button of expiry.parentElement.querySelectorAll('button')) button.disabled = left <= 0 || session.submitting;
  }
}

async function refresh(current, message = '') {
  if (!current || session !== current || current.submitting || (current.loading && !message)) return;
  const version = ++current.version;
  current.loading = version;
  const isCurrent = () => session === current && current.version === version;
  try {
    const response = await request(current);
    if (!isCurrent()) return;
    if (response.status === 401) { locked('人工审批密钥无效。'); return; }
    if (!response.ok) throw new Error();
    const { approvals } = await response.json();
    if (!isCurrent()) return;
    form.hidden = true;
    lock.hidden = false;
    const ids = approvals.map(approval => approval.input_id).join(',');
    if (ids !== current.ids) {
      requests.replaceChildren(...approvals.map(approval => card(current, approval)));
      current.ids = ids;
    }
    if (message) current.message = message;
    status.textContent = current.message || (approvals.length ? '' : '暂无待审批请求');
    countdown();
  } catch {
    if (!isCurrent()) return;
    requests.replaceChildren();
    current.ids = undefined;
    status.textContent = message || '未能读取待审批请求。';
  } finally { if (current.loading === version) current.loading = undefined; }
}

async function decide(current, approval, decision) {
  if (session !== current || current.submitting || Date.now() >= approval.expires_at) return;
  current.submitting = true;
  current.version++;
  countdown();
  status.textContent = '正在提交审批答复…';
  let message;
  try {
    const response = await request(current, '/' + approval.task_id,
      { session_id: approval.session_id, input_id: approval.input_id, decision });
    if (session !== current) return;
    if (response.status === 401) { locked('审批认证已失效。'); return; }
    if (response.ok) message = decision === 'approve' ? '已提交允许本次。' : '已提交拒绝。';
    else if (response.status === 409) message = '此请求已处理或到期。';
    else if (response.status === 503) message = '审批服务暂不可用，请查看任务当前状态。';
    else message = '审批答复未被接受。';
  } catch { message = '审批答复状态待核对。'; }
  if (session !== current) return;
  current.submitting = false;
  await refresh(current, message);
}

form.onsubmit = event => {
  event.preventDefault();
  session?.controller.abort();
  session = { key: key.value, controller: new AbortController(), version: 0 };
  key.value = '';
  status.textContent = '正在验证审批密钥…';
  void refresh(session);
};
lock.onclick = () => locked();
window.addEventListener('pagehide', () => locked());
setInterval(() => void refresh(session), 2500);
setInterval(countdown, 1000);
locked();
