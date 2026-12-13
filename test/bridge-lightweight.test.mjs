
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildContext, readRange } from '../src/handoff-context.mjs';
import { createWorkbenchBridge } from '../src/gateway/bridge-server.js';
import { renderNotificationDetailHtml } from '../src/approval-tickets.mjs';
import { extractFinalConclusion } from '../src/progress-notifier.mjs';

test('handoff gaps address the exact omitted UTF-16 range and reject a changed source', () => {
  const messages = [{ role: 'user', text: 'a'.repeat(1800) + '重要限制' + 'b'.repeat(1800) }];
  const { receipt } = buildContext('source', messages, true);
  const [[index, start, end]] = receipt.gaps;
  const query = { snapshot: receipt.snapshot, index, start, length: end - start };
  assert.ok(readRange('source', messages, query).text.includes('重要限制'));
  messages[0].text += '!';
  assert.throws(() => readRange('source', messages, query), /HANDOFF_CHANGED/);
});

test('both MCP readers can use the same cursor and compact inbox keeps the current stage', async () => {
  const task = {task_id:'task-1', agent:'codex', status:'running', progress:{latest_stage_summary:'已核对构建结果'}};
  const bridge = createWorkbenchBridge(async (path, {query} = {}) => {
    if (path === '/api/inbox') return {running:[task],queued:[],pending_approvals:[],pending_questions:[],recent_completed:[]};
    if (path.endsWith('/events')) return {status:'running',next_seq:2,events:Number(query.after_seq) === 1 ? [{seq:2,stage:'tool',summary:'done'}] : []};
    return task;
  });
  async function rpc(method, params) {
    const response = await bridge.fetch(new Request('http://localhost/mcp/workbench-bridge',{
      method:'POST', headers:{'content-type':'application/json',accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
    }));
    const raw = await response.text();
    const body = JSON.parse(raw.match(/^data: (.+)$/m)?.[1] ?? raw);
    assert.ok(body.result && !body.result.isError,raw);
    return body.result;
  }
  const directory = await rpc('tools/list',{});
  const dispatch = directory.tools.find(t=>t.name==='workbench_dispatch').inputSchema.properties;
  assert.ok(!dispatch.web_mode && !dispatch.members);
  assert.ok(dispatch.source_session_id);
  assert.deepEqual(dispatch.agent.enum,['dsh','agy','codex']);
  const args = x => ({name:'workbench_poll',arguments:x});
  const status = await rpc('tools/call',args({task_id:'task-1',detail:'status'}));
  assert.deepEqual(status.structuredContent,{task_id:'task-1',agent:'codex',status:'running',can_steer:false});
  const first=await rpc('tools/call', args({task_id:'task-1',after_seq:1}));
  const second=await rpc('tools/call', args({task_id:'task-1',after_seq:1}));
  assert.deepEqual(second.structuredContent.delta,first.structuredContent.delta);
  assert.equal(second.structuredContent.delta.new_events_count,1);
  const inbox=await rpc('tools/call',args({}));
  assert.equal(inbox.structuredContent.running[0].progress.stage_summary,'已核对构建结果');
});

test('mobile detail prefers explicit final output, renders safe Markdown and merges repeated activity', () => {
  const result=extractFinalConclusion('## 开头计划\n我要先读文件。\n\n## 最终结论\n- **验证通过**\n- <img src=x onerror=alert(1)>');
  const page=renderNotificationDetailHtml({
    event:{at:1700000000000,type:'task.completed',summary:'旧计划',result_preview:'相同交付'},
    task:{status:'completed',agent:'codex',elapsed_ms:888000,finished_at:1700000000001,
      progress:{latest_stage_summary:'旧进度'},usage_summary:{input_tokens:10000,cache_hit_ratio:.25},context_usage:{used:100,size:1000}},
    activities:Array.from({length:7},()=>({summary:'执行命令',at:1700000000000})),
    result,
  });
  assert.match(page,/<ul><li><strong>验证通过/);
  assert.match(page,/14m 48s/);
  assert.match(page,/执行命令 <small>×7<\/small>/);
  assert.match(page,/10,000/);
  assert.match(page,/上下文占用/);
  assert.match(page,/100 \/ 1,000 Token/);
  assert.match(page,/&lt;img /);
  assert.doesNotMatch(page,/<img src=x|开头计划|旧进度|相同交付|input_tokens/);
});
