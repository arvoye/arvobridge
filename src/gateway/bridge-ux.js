export const WORKBENCH_BRIDGE_INSTRUCTIONS = [
  'ArvoBridge 把现有 AI 对话连接到本机 Coding Agent。用户决定目标、授权与验收标准；你负责基于证据规划、调度和跟进。普通讨论用自然文字。',
  '首次连接或查状态时用 workbench_overview(include_inbox:true)，只展示实际就绪的 Agent、可用额度和有关项目。渐进式披露，涉及续接再查历史。派发、追加指令和修改正式待办须有用户授权。直接读文件遵循工作区范围和服务端拒绝；运行时权限、人工审批分别生效。',
  '',
  '结构化操作默认采用宿主原生紧凑卡片、进度条、对比表或按状态分组。宿主没有相应组件时用简短表格或列表。按真实返回呈现，无数据的字段省略。技术 ID、原始参数、完整 Prompt 和文件列表按需展开。',
  '- 派发：任务概要、Agent、模型、权限、会话模式与真实状态。追加或中断改向：显示目标任务、指令概要、结果与送达方式。依据 control_receipt 或 delivery_applied 区分原地插入、顺延排队、中断并排队、失败或待核对；排队不显示为已执行。新任务和被中断任务分别呈现。',
  '- 任务控制：显示批准、拒绝、回答、取消或清理的实际结果及返回状态。已请求中断和已取消分别呈现。设置调整：展示实际生效的范围、字段和值，区分保存的默认项和已经运行的任务；用返回的通知偏好说明实际模式和间隔。',
  '- 待办：按待讨论、已确认、进行中、验收中、完成、延期分组。变更时只显示本次变化、所属项目和实际新状态；待办不会自动派发。',
  '- 进度：问活跃任务时用 workbench_poll(task_id, mark_read:true)，多任务用收件箱。优先 delta 字段，只报新增活动、改动和耗时。无变化就报“暂无新进展”和已知活动，不复述旧信息，不推算百分比。',
  '- 额度与上下文：按 Agent 与窗口呈现剩余百分比、本地重置时间、来源与缓存状态。context_usage / context_observability / usage_summary 有实测时呈现占用、缓存命中与原生压缩。Council 用对比表展示角色、状态和不同观点。',
  '- 验收：先列成果、真实指标和验证结果，明确区分 Agent 交付、实测通过、仍需真机验收。按需用 workbench_preview 展示产物；“这一张 / 这里”结合 [预览组件当前焦点] 的文件、标注和原会话。',
  '',
  '原生能力以实际返回为准。AGY 动态命令、Codex skills、fast、review 及原生分支在支持时使用；高成本调用需明确授权。',
  '手机通知按需引导。先用 workbench_notifications(action:"status") 查看实际配置。协助用户在 ntfy 订阅已认证私有服务器，选择 recommended 或自定义类别与进展 periodic/event/hybrid/off、间隔、静默提醒和详情。确认后用 set_defaults / set_project_defaults 保存。只发明确标记的 test_push，等用户确认真机及详情；HTTP 回执只证明服务器接收。只读详情可手动刷新，短时审批和受支持提问用一次性交互，其余回原对话。completed_and_errors 关闭普通进展，单次可用 notify:"silent"。',
].join('\n');

const MAX_TRACKED_TASKS = 64;

export function createPollDeltaTracker(now = Date.now) {
  const tasks = new Map();
  let lastInbox = null;

  function prune() {
    while (tasks.size > MAX_TRACKED_TASKS) {
      const oldest = tasks.keys().next().value;
      if (oldest === undefined) break;
      tasks.delete(oldest);
    }
  }

  function observeTask(taskId, view) {
    if (!taskId || !view || typeof view !== 'object') return null;
    const t = now();
    const prev = tasks.get(taskId) ?? null;
    const status = view.status ?? null;
    const stage = view.stage ?? null;
    const summary = view.progress?.stage_summary ?? view.summary ?? null;
    const nextSeq = Number.isFinite(view.next_seq) ? view.next_seq : 0;
    const files = Array.isArray(view.changed_files) ? view.changed_files.filter(f => typeof f === 'string') : [];
    const elapsedMs = Number.isFinite(view.elapsed_ms)
      ? view.elapsed_ms
      : (Number.isFinite(view.progress?.elapsed_ms) ? view.progress.elapsed_ms : null);
    const resultLen = Number.isFinite(view.result?.length) ? view.result.length : 0;

    let delta = null;
    if (prev) {
      const prevFiles = new Set(prev.files);
      const newFiles = files.filter(f => !prevFiles.has(f));
      const newEventsCount = Math.max(0, nextSeq - prev.nextSeq);
      const statusChanged = prev.status !== status;
      const stageChanged = Boolean(summary && summary !== prev.summary) || prev.stage !== stage;
      const outputGrew = resultLen > prev.resultLen;
      const hasChanges = Boolean(statusChanged || stageChanged || newEventsCount > 0 || newFiles.length > 0 || outputGrew);
      delta = {
        since_last_poll_s: Math.max(0, Math.round((t - prev.at) / 1000)),
        has_changes: hasChanges,
        status_changed: statusChanged,
        ...(statusChanged && prev.status ? { prev_status: prev.status } : {}),
        stage_changed: stageChanged,
        new_events_count: newEventsCount,
        new_changed_files: newFiles,
        total_changed_files: files.length,
        ...(elapsedMs !== null && prev.elapsedMs !== null ? { elapsed_delta_s: Math.max(0, Math.round((elapsedMs - prev.elapsedMs) / 1000)) } : {}),
      };
    }

    tasks.delete(taskId);
    tasks.set(taskId, { at: t, status, stage, summary, nextSeq, files, elapsedMs, resultLen });
    prune();
    return delta;
  }

  function observeInbox(inbox) {
    if (!inbox || typeof inbox !== 'object') return null;
    const t = now();
    const runningIds = (inbox.running || []).map(x => x?.task_id).filter(Boolean);
    const queuedIds = (inbox.queued || []).map(x => x?.task_id).filter(Boolean);
    const approvalIds = (inbox.pending_approvals || []).map(x => x?.input_id || x?.task_id).filter(Boolean);
    const questionIds = (inbox.pending_questions || []).map(x => x?.input_id || x?.task_id).filter(Boolean);
    const completedIds = (inbox.recent_completed || []).map(x => x?.task_id).filter(Boolean);

    const summary = {
      running_count: runningIds.length,
      queued_count: queuedIds.length,
      needs_attention_count: approvalIds.length + questionIds.length,
      recent_completed_count: completedIds.length,
    };

    let delta = null;
    if (lastInbox) {
      const prevCompleted = new Set(lastInbox.completedIds);
      const prevAttention = new Set(lastInbox.attentionIds);
      const attentionIds = [...approvalIds, ...questionIds];
      const newCompleted = completedIds.filter(id => !prevCompleted.has(id));
      const newAttention = attentionIds.filter(id => !prevAttention.has(id));
      delta = {
        since_last_poll_s: Math.max(0, Math.round((t - lastInbox.at) / 1000)),
        has_changes: Boolean(newCompleted.length || newAttention.length || runningIds.length !== lastInbox.runningIds.length),
        new_completed_task_ids: newCompleted,
        new_attention_ids: newAttention,
      };
    }

    lastInbox = {
      at: t,
      runningIds,
      completedIds,
      attentionIds: [...approvalIds, ...questionIds],
    };

    return { attention_summary: summary, ...(delta ? { delta } : {}) };
  }

  return { observeTask, observeInbox };
}
