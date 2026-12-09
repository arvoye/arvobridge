import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { startFullStack } from '../src/cli.js';
import { createPrivateNtfyServer } from '../src/gateway/ntfy-server.js';
import { PushNotifier, formatPushMessage } from '../src/push-notifier.mjs';
import { createWorkbenchServer } from '../src/server.mjs';
import { NotificationStore } from '../src/notifications.mjs';
import { TaskProgressTracker, extractStageUpdate, normalizeNotificationConfig } from '../src/progress-notifier.mjs';

const topic = 'isolated-fixture';
const token = 'fixture-ntfy-test-secret';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
const post = input => new Request('http://localhost/' + topic, { method: 'POST', headers, body: JSON.stringify(input) });
const poll = (ntfy, suffix = '') => ntfy.handleRequest(new Request('http://localhost/' + topic + '/json?poll=1' + suffix, { headers }));
const events = res => res.text().then(body => body.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)));

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'ntfy-reliability-'));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  return root;
}

test('durable receipt, stable duplicate ID, and terminal suppresses late progress across restart', async t => {
  const root = await temporary(t);
  const stateFile = join(root, 'messages.json');
  await mkdir(stateFile);
  const opts = { token, allowedTopics: [topic], stateFile };
  let ntfy = createPrivateNtfyServer(opts);
  const terminal = { message: 'done', receipt: 'a'.repeat(64), task: 'c'.repeat(64), terminal: true };
  assert.equal((await ntfy.handleRequest(post(terminal))).status, 503);
  assert.equal(ntfy.messageCount, 0);
  assert.equal((await ntfy.handleRequest(new Request('http://localhost/v1/health'))).status, 503);
  await rename(stateFile, join(root, 'blocked'));
  const first = await (await ntfy.handleRequest(post(terminal))).json();
  ntfy.close();
  ntfy = createPrivateNtfyServer(opts);
  t.after(() => ntfy.close());
  const duplicate = await (await ntfy.handleRequest(post(terminal))).json();
  const stale = await (await ntfy.handleRequest(post({
    message: 'obsolete', receipt: 'b'.repeat(64), task: terminal.task, progress: true,
  }))).json();
  assert.equal(first.id, duplicate.id);
  assert.equal(first.id, stale.id);
  assert.deepEqual((await events(await poll(ntfy))).map(m => m.message), ['done']);
  assert.ok(!first.receipt && !first.task);
});

test('a history file unreadable during startup is reloaded before accepting new messages', async t => {
  const stateFile = join(await temporary(t), 'messages.json');
  await mkdir(stateFile);
  const ntfy = createPrivateNtfyServer({ token, allowedTopics: [topic], stateFile });
  t.after(() => ntfy.close());
  assert.equal((await ntfy.handleRequest(post({ message: 'not yet' }))).status, 503);
  await rm(stateFile, { recursive: true });
  await writeFile(stateFile, JSON.stringify({ schema: 1, messages: [
    { id: 'legacy-message', topic, event: 'message', time: Math.floor(Date.now() / 1000), message: 'legacy' },
  ] }));
  assert.equal((await ntfy.handleRequest(post({ message: 'new' }))).status, 200);
  assert.deepEqual((await events(await poll(ntfy))).map(m => m.message), ['legacy', 'new']);
});

test('slow HTTP subscriber is removed while history and incremental replay remain available', async t => {
  const ntfy = createPrivateNtfyServer({token, allowedTopics:[topic]});
  t.after(() => ntfy.close());
  const slow = await ntfy.handleRequest(new Request('http://localhost/' + topic + '/json', {headers}));
  const first = ntfy.publishMessage({topic,message:'first'});
  for (let i = 0; i < 1000; i++) ntfy.publishMessage({topic,message:'x'.repeat(4096)});
  assert.equal(ntfy.subscriberCount,0);
  assert.equal(ntfy.messageCount,200);
  await slow.body.cancel();
  assert.equal((await events(await poll(ntfy, '&since=latest'))).length,1);
  assert.equal((await events(await poll(ntfy, '&since='+first.id))).length,200);
});

test('lost acknowledgment is retried with the same receipt and recovered sender is not marked sent before acknowledgment', async t => {
  const root = await temporary(t);
  const env = {WORKBENCH_NTFY_URL:'http://127.0.0.1:1/' + topic, WORKBENCH_NTFY_TOKEN:token, WORKBENCH_NTFY_REQUIRE_RECEIPT:'1'};
  const ntfy = createPrivateNtfyServer({token, allowedTopics:[topic], stateFile:join(root,'history.json')});
  t.after(() => ntfy.close());
  const event = {event_id:1, type:'task.completed', task_id:'fixture-task', agent:'codex', at:Date.now()};
  const first = new PushNotifier(root,{env,retryDelaysMs:[],fetchFn:async(url,init)=>{
    await (await ntfy.handleRequest(new Request(url,init))).json();
    throw new Error('fixture lost the acknowledgment');
  }});
  assert.equal((await first.dispatch(event))[0].ok,false);
  assert.equal(first.hasDeliveredDirect(event),false);
  assert.equal(first.status().ntfy_pending,1);
  first.close();
  const path = join(root,'event-subscriptions.json');
  const state = JSON.parse(await readFile(path,'utf8'));
  state.ntfy_outbox[0].nextAt = Date.now();
  await writeFile(path,JSON.stringify(state));
  const second = new PushNotifier(root,{env,retryDelaysMs:[],fetchFn:(url,init)=>ntfy.handleRequest(new Request(url,init))});
  t.after(()=>second.close());
  second.startNtfyRecovery();
  for(let i=0;i<60 && second.status().ntfy_pending;i++)await wait(30);
  assert.equal(second.status().ntfy_pending,0);
  assert.equal(second.hasDeliveredDirect(event),true);
  assert.equal(ntfy.messageCount,1);
});

test('test notification opens a read-only detail without an Agent, and silent restart recovery does not push', async t => {
  const root = await temporary(t);
  const workspace = join(root,'project');
  const state = join(root,'state');
  await mkdir(workspace);
  const env = {WORKBENCH_DATA:state,WORKBENCH_CWD:workspace,WORKBENCH_PROJECT_ROOTS:workspace,WORKBENCH_PORT:'0',
    GATEWAY_PORT:'0',WORKBENCH_PUBLIC_BASE_URL:'https://example.invalid',WORKBENCH_DISABLE_WARMUP:'1',NTFY_TOPIC:topic};
  let stack = await startFullStack(env);
  try {
    const apiToken = (await readFile(join(state,'api-token'),'utf8')).trim();
    const auth = {authorization:'Bearer '+apiToken,'content-type':'application/json'};
    const api = (path,body) => fetch(stack.workbenchUrl+'/api'+path,{method:'POST',headers:auth,body:JSON.stringify(body)});
    const inbox = async()=>{
      const auth = {authorization:'Bearer '+(await readFile(stack.ntfyTokenFile,'utf8')).trim()};
      return events(await fetch(stack.ntfyUrl+'/json?poll=1', {headers:auth}));
    };
    assert.equal((await api('/defaults',{notifications:'silent'})).status,200);
    const sent = await (await api('/notifications/test',{message:'Lifecycle fixture'})).json();
    assert.equal(sent.deliveries[0].ok,true);
    const [message] = await inbox();
    assert.match(message.title,/测试通知/);
    const detail = stack.gatewayOrigin + new URL(message.click).pathname;
    assert.equal((await fetch(detail)).status,200);
    assert.match(await (await fetch(detail)).text(),/Lifecycle fixture/);
    assert.equal((await fetch(detail,{method:'POST'})).status,405);
    await stack.stop();
    stack = null;
    const path = join(state,'workbench.json');
    const saved=JSON.parse(await readFile(path,'utf8'));
    assert.equal(saved.jobs.length,0);
    saved.jobs.push({id:'fictional',projectId:'local',sessionId:'local',agentId:'codex',status:'running',startedAt:Date.now(),events:[]});
    await writeFile(path,JSON.stringify(saved));
    stack = await startFullStack(env);
    await wait(80);
    assert.deepEqual((await inbox()).map(m=>m.id),[message.id]);
    assert.equal((await fetch(stack.gatewayOrigin + new URL(message.click).pathname)).status,200);
  } finally { await stack?.stop(); }
});

test('detail capabilities follow the bounded store and expire for all categories', async t => {
  const root = await temporary(t);
  const store = new NotificationStore(root);
  const e = store.record({type:'quota.low',dedupe_key:'fresh',at:Date.now(),summary:'fixture'});
  const old = store.record({type:'service.maintenance',dedupe_key:'expired',at:Date.now()-13*3600_000,summary:'fixture'});
  const proof = store.detailProof(e.event_id);
  const expired = store.detailProof(old.event_id);
  const recovered = new NotificationStore(root);
  assert.equal(recovered.detail(e.event_id,proof).event_id,e.event_id);
  assert.equal(recovered.detail(old.event_id,expired),null);
});

test('old plans yield to results, errors retain partial results, and a continuous silence alerts once', async () => {
  assert.equal(extractStageUpdate('我会先检查工作区和运行日志。').stage_summary,null);
  const update=extractStageUpdate('已完成第一轮验收并记录结果。\n\n下一步：完善长任务回执。');
  assert.match(update.stage_summary,/已完成/);
  const failed=formatPushMessage({type:'task.failed',error:'fixture-error',result_preview:'fixture-partial'},{disclosure:'detailed'});
  assert.match(failed.body,/fixture-error/);
  assert.match(failed.body,/fixture-partial/);
  assert.equal(normalizeNotificationConfig({progress_mode:'event'}).progress_mode,'event');
  assert.equal(normalizeNotificationConfig({progress_mode:'off'}).progress_enabled,false);
  const notices=[];
  let now=10_000;
  const tracker=new TaskProgressTracker({id:'one',status:'running',startedAt:now},
    {progress_mode:'event',progress_tiers:[{interval_ms:60}],silence_threshold_ms:80},p=>notices.push(p.progress_kind),{now:()=>now});
  try {
    for(let i=0;i<4;i++){now+=100;await wait(72);}
    assert.deepEqual(notices,['silence_warning']);
  }finally{tracker.stop();}
});

test('slow WebSocket clients are closed when backpressure reaches the limit', async () => {
  const ntfy = createPrivateNtfyServer({ token, allowedTopics: [topic] });
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    if (!ntfy.handleUpgrade(req, socket)) socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = connect(server.address().port, '127.0.0.1');
  try {
    await once(client, 'connect');
    client.write('GET /'+topic+'/ws HTTP/1.1\r\n' +
      'Host: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
      'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer '+token+'\r\n\r\n');
    const [bytes] = await once(client, 'data');
    assert.match(bytes.toString('utf8'), /^HTTP\/1\.1 101/);
    client.pause();
    for (let i = 0; i < 2000 && ntfy.subscriberCount; i++) {
      ntfy.publishMessage({topic,message:'x'.repeat(4096)});
    }
    for (let i = 0; i < 10 && ntfy.subscriberCount; i++) await wait(10);
    assert.equal(ntfy.subscriberCount,0);
  } finally {
    client.destroy();
    ntfy.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test('approval stays actionable if durable decision recording fails, then resolves once', async t => {
  const dir = await temporary(t);
  const app = createWorkbenchServer({cwd:dir,stateDir:dir,projectRoots:[dir],bind:'127.0.0.1',port:0,
    agents:[{ id:'control',name:'Fixture',protocol:'codex',command:process.execPath,
      args:[fileURLToPath(new URL('./fixture-codex.mjs',import.meta.url)), 'control']}],
    manualApproval:true});
  const origin=await app.start();
  try {
    const apiToken=(await readFile(join(dir,'api-token'),'utf8')).trim();
    const api=(path,body)=>fetch(origin+'/api'+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+apiToken,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
    const launched=await (await api('/tasks',{agent:'control',text:'request approval'})).json();
    let pending;
    for(let i=0;i<80;i++){
      pending=await (await api('/tasks/'+launched.task_id)).json();
      if(pending.status==='input_required')break;
      await wait(20);
    }
    assert.equal(pending.status,'input_required');
    const queued = await (await api('/tasks',{agent:'control',session_id:pending.session_id,text:'report settings',delivery:'queue'})).json();
    const eventsForTask = async () => (await (await api('/events')).json()).events.filter(e => e.task_id === queued.task_id);
    assert.ok(!(await eventsForTask()).some(e=>e.type==='task.queued'));
    for (let i=0; i<33 && !(await eventsForTask()).some(e=>e.type==='task.queued'); i++) await wait(200);
    assert.equal((await eventsForTask()).filter(e=>e.type==='task.queued').length,1);
    const url=origin+pending.input.approval_path;
    const submit=()=>fetch(url,{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({decision:'approve'})});
    const save=app.workbench.store.save;
    try{
      app.workbench.store.save=()=>{throw new Error('fixture storage unavailable');};
      assert.equal((await submit()).status,503);
      assert.equal((await fetch(url)).status,200);
    } finally {app.workbench.store.save=save;}
    assert.equal((await submit()).status,200);
    assert.equal((await fetch(url)).status,410);
  } finally {await app.stop();}
});
