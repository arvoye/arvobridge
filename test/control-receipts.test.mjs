import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tools } from '../src/gateway/bridge-tools.js';
import { WORKBENCH_BRIDGE_INSTRUCTIONS } from '../src/gateway/bridge-ux.js';

const handler = tools.workbench_control;
const invoke = (request, args) => handler.run(request, handler.inputSchema.parse(args));

test('control receipts keep the target, actual delivery outcome and bounded instruction preview', async () => {
  const taskId = 'original';
  const incoming = { task_id:taskId, agent:'codex', session_id:'session', status:'running' };
  const inserted = await invoke(async (path) => path.endsWith('/steer')
    ? { task_id:taskId, steered:true, status:'running', delivery_applied:'native_steer' }
    : incoming, { action:'steer', task_id:taskId, text:'note '.repeat(70) });
  assert.equal(inserted.control_receipt.target_task_id,taskId);
  assert.equal(inserted.control_receipt.delivery_applied,'native_steer');
  assert.equal(inserted.control_receipt.instruction_preview.length,120);
  const queued = await invoke(async (path) => path === '/api/tasks'
    ? { task_id:'replacement', interrupted_task_id:taskId, status:'queued', delivery_applied:'interrupt_and_queue' }
    : incoming, { action:'interrupt', task_id:taskId, text:'replan' });
  assert.equal(queued.control_receipt.status,'queued');
  assert.equal(queued.control_receipt.result_task_id,'replacement');
  assert.equal(queued.control_receipt.target_task_id,taskId);
  await assert.rejects(invoke(async (path) => {
    if (path.endsWith('/steer')) throw new Error('delivery not confirmed');
    return incoming;
  }, { action:'steer', task_id:taskId, text:'replan' }), /not confirmed/);
});

test('project notification override stays scoped to the requested Agent', async () => {
  const result = await invoke(async (_path, options) => options.body, {
    action:'set_project_defaults', project_id:'local', agent:'codex', notifications:'recommended',
  });
  assert.deepEqual(result,{ agent:'codex', notifications:'recommended' });
});

test('host instructions cover structured actions and progressive polling', () => {
  for (const term of ['control_receipt','已取消','待办','结构化操作默认','after_seq','渐进式披露','completed_and_errors']) {
    assert.ok(WORKBENCH_BRIDGE_INSTRUCTIONS.includes(term),term);
  }
});
