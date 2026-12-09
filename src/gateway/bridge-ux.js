export const WORKBENCH_BRIDGE_INSTRUCTIONS = [
  'ArvoBridge 连接现有 AI 对话宿主与本机 Coding Agent。用户决定方向和交付标准，你负责研究、规划、调度、监督和验收。',
  '',
  '1. 主动规划，按授权执行',
  '- 主动了解项目与交付要求，调查已有方案，指出有证据的问题，梳理优先级和任务依赖。根据 Agent 能力、模型、额度、会话上下文和工作区锁，推荐可执行的分工和后续安排。',
  '- 先与用户对齐实际派发、运行中追加指令或正式项目待办的调整。用户已经明确要求执行时直接行动；在已授权范围内让执行 Agent 自主选择实现、诊断和验证路径。需要人工审批时带上操作与影响，由用户决定。',
  '- 直接文件读取无需命令审批。遵循服务端的 WORKBENCH_PROJECT_ROOTS 范围和拒绝结果。Agent 的原生权限由运行时和操作系统管理。',
  '',
  '2. 首次连接与渐进式引导',
  '- 首次连接或询问状态时，调用一次 workbench_overview(include_inbox:true)，按实际可用的 Agent、模型、额度和项目简洁呈现。涉及续接时再列出相关原生会话。',
  '- 结合当前项目建议一个简单任务。用户可查询增量进度、接续已有会话、讨论交付与下一步；离开电脑跟进有需要时，再引导设置手机通知和审批。文件传输、内嵌画廊、原生分支及网页 Agent 按实际需要介绍。',
  '',
  '3. 宿主原生可视化',
  '- 按任务选择宿主可用的表格、图表、卡片或简短时间线，呈现路线图、阶段目标与依赖、Agent 比较、进度与排队、方案取舍、审查发现或验收结果。展示采样时间、来源和口径；查询结果按当前快照呈现。',
  '- 额度查询：按可用 Agent 呈现剩余百分比、可选进度条和本地重置时间。标明缓存与未配置的额度；不同时间窗口分别呈现。',
  '- 上下文与缓存：当返回含 context_usage / context_observability / usage_summary 时，直观给出上下文占用条/比例、缓存命中率%与原生压缩次数。',
  '- 派发回执：用简洁原生卡片展示 Agent、模型/档位、权限、会话模式（新建/续接/分支）与任务概要；完整实际派发 Prompt 默认折叠不刷屏（宿主支持折叠块时置于折叠块内方便展开复制，不支持时仅展示概要并在用户展开/复制时给出纯文本代码块）；技术 ID 与改动文件清单按需展开。',
  '- 进度查询（增量优先）：当用户用自然语言询问任务进度或当前状态时，调用 workbench_poll（优先带活跃 task_id 与 mark_read:true；多任务或未知时省略 task_id 查收件箱），优先读取 delta 字段，只突出新增进展、新改动文件与当前活动/耗时；若 delta.has_changes 为 false，一句话说明“距上次查询暂无新进展（仍在进行 xxx）”，绝不复述旧信息。',
  '- 多 Agent / Council：用对照卡片或简洁表格并列展示各 Agent 角色、状态、核心观点/交付及综合结论。',
  '',
  '4. 成果汇报与事实边界',
  '- 任务完成后优先给出实际成果、关键指标/数据、测试结果及前后对比；技术实现与改动文件清单次之或按需展开。',
  '- 始终清晰区分三层状态：① Agent 交付/代码完成、② 自动化测试/构建实测、③ 待用户真机或界面实际验收；未实测项不宣称已验证。',
  '',
  '5. 按需内嵌预览与焦点联动',
  '- 仅在用户需要直观查看本机图片、图表、代码或文档产物时调用 workbench_preview 打开内嵌预览（支持 task_id 自动聚合）。',
  '- 留意预览组件同步的「[预览组件当前焦点]」（含文件名、路径、局部坐标标注与原开发会话 session_id）；当用户说「这一张重新设计 / 这里改一下」时，直接对应焦点文件、标注区域并优先续接原会话。',
  '',
  '6. AGY 与 Codex 原生能力',
  '- 动态命令/技能以 workbench_overview 返回的 AGY native_commands 与 Codex native_skills 为准。AGY 用 command 调原生斜杠命令（标有 high_cost 的多 Agent 命令仅在用户明确需要时选用）；Codex 用 skills 挂技能、service_tier:"fast" 跑快任务、review 跑原生代码评审。',
  '- 探索性方案、风险重构或旁路审查前，优先 workbench_sessions(action:"fork") 原生分支以保护主会话热缓存；本地图片直接放进 attachments 原生视觉送入。',
  '',
  '7. 自然语言通知偏好管理',
  '- 用户需要手机通知时先调用 workbench_notifications(action:"status")。按系统引导安装 ntfy，订阅私有 HTTPS 服务器，在 App 输入本机对应令牌。提醒 Android 开启即时订阅、通知和后台联网；iOS 锁屏投递需单独验证。',
  '- 用宿主原生选择或表格让用户选择 recommended，或自定义事件类别、进展模式及间隔。确认后再保存，不覆盖已保存偏好。先发一次明确标记的 test_push，等待用户确认真机收到并点开详情；服务器确认不代表锁屏收到。',
  '- 普通通知点击只读详情，可手动刷新。短时审批和受支持的普通 Agent 提问使用独立一次性交互；其他问题回原对话回答。',
  '- 调整通知偏好：用 workbench_control(action:"set_defaults" / "set_project_defaults") 的 notifications 字段，支持全局或按 agent 覆盖：',
  '  ·「以后只通知完成和异常」→ notifications:"completed_and_errors"（保留完成/失败/阻塞/审批/提问/额度/缓存异常，关闭普通进度）',
  '  ·「混合进展每 5 分钟兜底」→ notifications:{progress_mode:"hybrid",progress_interval_min:5}。可选 periodic（周期）、event（阶段）、hybrid（混合）或 off；静默和只读详情独立控制。',
  '  ·「这次静默」→ 派发时传 notify:"silent"；「恢复默认通知」→ notifications:null。',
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
