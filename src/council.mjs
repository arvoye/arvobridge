import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { terminalStatuses } from './tasks.mjs';

const DEFAULT_MEMBERS = [{ agent: 'chatgpt' }, { agent: 'gemini' }];

function normalizeMember(raw, index) {
  if (typeof raw === 'string') return { role: `member-${index + 1}`, agent: raw.trim() };
  if (!raw || typeof raw !== 'object' || typeof raw.agent !== 'string' || !raw.agent.trim()) {
    throw new Error('council members 每项必须包含有效的 agent');
  }
  return {
    role: typeof raw.role === 'string' && raw.role.trim() ? raw.role.trim().slice(0, 40) : raw.agent.trim(),
    agent: raw.agent.trim(),
    ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
    ...(typeof raw.reasoning_effort === 'string' ? { effort: raw.reasoning_effort } : {}),
    ...(typeof raw.web_mode === 'string' && raw.web_mode.trim() ? { webMode: raw.web_mode.trim() } : {}),
    ...(typeof raw.prompt_suffix === 'string' && raw.prompt_suffix.trim() ? { promptSuffix: raw.prompt_suffix.trim() } : {}),
  };
}

function normalizeSynthesizer(raw) {
  if (!raw) return null;
  if (typeof raw === 'string' && raw.trim()) return { agent: raw.trim() };
  if (typeof raw === 'object' && typeof raw.agent === 'string' && raw.agent.trim()) {
    return {
      agent: raw.agent.trim(),
      ...(typeof raw.model === 'string' && raw.model.trim() ? { model: raw.model.trim() } : {}),
      ...(typeof raw.reasoning_effort === 'string' ? { effort: raw.reasoning_effort } : {}),
      ...(typeof raw.prompt === 'string' && raw.prompt.trim() ? { prompt: raw.prompt.trim() } : {}),
      ...(typeof raw.permission_mode === 'string' && raw.permission_mode.trim() ? { permissionMode: raw.permission_mode.trim() } : {}),
    };
  }
  throw new Error('synthesize_by 必须是有效的 Agent ID 或对象');
}

export function buildSynthesisPrompt(council, memberViews) {
  const lines = [
    '# 多模型并行会诊汇总任务',
    '',
    '## 原始议题',
    council.prompt,
    '',
    '## 各方独立意见',
  ];
  for (const m of memberViews) {
    lines.push('');
    lines.push(`### ${m.role} (${m.agent}${m.model ? ' / ' + m.model : ''}${m.web_mode ? ' · ' + m.web_mode : ''}) — ${m.status}`);
    if (m.status === 'completed' && m.answer) {
      lines.push(m.answer.slice(0, 18000));
      if (m.citations?.length) {
        lines.push('');
        lines.push('**引用来源：**');
        for (const c of m.citations.slice(0, 10)) lines.push(`- [${c.title}](${c.url})`);
      }
    } else {
      lines.push(`（未产出有效结论：${m.error?.message || m.status}）`);
    }
  }
  lines.push('');
  lines.push('## 综合要求');
  lines.push(council.synthesizer?.prompt || '请对照各方结论，提炼共识、指出关键分歧与潜在风险、交叉核验论据，并给出清晰可执行的一份最终建议或行动方案。');
  return lines.join('\n');
}

export class CouncilManager {
  #workbench;
  #file;
  #records = new Map();
  #waiters = new Map();

  constructor(workbench, stateDir) {
    this.#workbench = workbench;
    this.#file = join(stateDir, 'councils.json');
    this.#load();
    this.#workbench.globalEvents.on('event', event => {
      if (event?.task_id) this.#onTaskEvent(event.task_id);
    });
  }

  #watchTask(taskId) {
    if (!taskId) return;
    const onTick = () => {
      this.#onTaskEvent(taskId);
      try {
        const job = this.#workbench.getJob(taskId);
        if (terminalStatuses.has(job.status) || job.status === 'unknown') {
          this.#workbench.events.off(taskId, onTick);
        }
      } catch {
        this.#workbench.events.off(taskId, onTick);
      }
    };
    this.#workbench.events.on(taskId, onTick);
  }

  #load() {
    if (!existsSync(this.#file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.#file, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const item of parsed.slice(-50)) {
          if (item?.id) this.#records.set(item.id, item);
        }
      }
    } catch {}
  }

  #save() {
    try {
      mkdirSync(join(this.#file, '..'), { recursive: true });
      const items = [...this.#records.values()].slice(-50);
      const tmp = this.#file + '.tmp';
      writeFileSync(tmp, JSON.stringify(items, null, 2) + '\n', { mode: 0o600 });
      renameSync(tmp, this.#file);
    } catch {}
  }

  async create(input) {
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text) throw new Error('council 需要提供非空的 text 议题');
    const rawMembers = Array.isArray(input.members) && input.members.length ? input.members : DEFAULT_MEMBERS;
    if (rawMembers.length > 6) throw new Error('单次会诊最多支持 6 个并行成员');
    const members = rawMembers.map(normalizeMember);
    const synthesizer = normalizeSynthesizer(input.synthesizeBy);
    const councilId = randomUUID();
    const waitMs = Math.max(0, Math.min(25000, Number(input.waitMs) || 0));

    const memberEntries = [];
    for (let i = 0; i < members.length; i++) {
      const m = members[i];
      const memberPrompt = m.promptSuffix ? `${text}\n\n${m.promptSuffix}` : text;
      const submitted = this.#workbench.send({
        agentId: m.agent,
        model: m.model,
        effort: m.effort,
        webMode: m.webMode,
        projectId: input.projectId,
        cwd: input.cwd,
        fromSessionId: input.fromSessionId,
        fromJobId: input.fromJobId,
        attachments: input.attachments,
        newSession: true,
        title: `[会诊:${m.role}] ${text.slice(0, 36)}`,
        // When an auto-synthesizer will deliver the final consolidated answer, keep individual member pings silent unless caller overrides.
        notify: input.notify !== undefined ? input.notify : (synthesizer ? 'silent' : undefined),
        text: memberPrompt,
      });
      memberEntries.push({
        role: m.role,
        agent: m.agent,
        model: m.model ?? null,
        web_mode: m.webMode ?? null,
        task_id: submitted.task_id,
        session_id: submitted.session_id,
      });
    }

    const record = {
      id: councilId,
      created_at: Date.now(),
      project_id: input.projectId ?? 'local',
      cwd: input.cwd ?? null,
      prompt: text,
      attachments: input.attachments ?? [],
      members: memberEntries,
      synthesizer,
      synthesis_task_id: null,
      synthesis_error: null,
      notify: input.notify,
    };
    this.#records.set(councilId, record);
    for (const m of memberEntries) this.#watchTask(m.task_id);
    this.#save();
    this.#maybeTriggerSynthesis(record);

    if (waitMs > 0) {
      await this.#waitForCouncil(councilId, waitMs);
    }
    return this.describe(councilId, { outputLimit: input.outputLimit ?? 12000 });
  }

  #onTaskEvent(taskId) {
    for (const record of this.#records.values()) {
      const touchesMember = record.members.some(m => m.task_id === taskId);
      const touchesSynth = record.synthesis_task_id === taskId;
      if (!touchesMember && !touchesSynth) continue;
      if (touchesMember) this.#maybeTriggerSynthesis(record);
      const view = this.describe(record.id, { outputLimit: 0 });
      if (['completed', 'partial', 'failed'].includes(view.status)) {
        const waiters = this.#waiters.get(record.id);
        if (waiters) {
          this.#waiters.delete(record.id);
          for (const done of waiters) done();
        }
      }
    }
  }

  #maybeTriggerSynthesis(record) {
    if (!record.synthesizer || record.synthesis_task_id || record.synthesis_error) return;
    const views = this.#memberSnapshots(record, 20000);
    if (!views.every(v => terminalStatuses.has(v.status))) return;
    const succeeded = views.filter(v => v.status === 'completed' && v.answer);
    if (!succeeded.length) {
      record.synthesis_error = '所有会诊成员均未成功返回结论，已跳过综合步骤。';
      this.#save();
      return;
    }
    try {
      const synthPrompt = buildSynthesisPrompt(record, views);
      const submitted = this.#workbench.send({
        agentId: record.synthesizer.agent,
        model: record.synthesizer.model,
        effort: record.synthesizer.effort,
        permissionMode: record.synthesizer.permissionMode,
        projectId: record.project_id,
        cwd: record.cwd ?? undefined,
        newSession: true,
        title: `[会诊综合] ${record.prompt.slice(0, 38)}`,
        ...(record.notify !== undefined ? { notify: record.notify } : {}),
        text: synthPrompt,
      });
      record.synthesis_task_id = submitted.task_id;
      this.#watchTask(submitted.task_id);
      this.#save();
    } catch (error) {
      record.synthesis_error = error.message;
      this.#save();
    }
  }

  #waitForCouncil(councilId, waitMs) {
    const current = this.describe(councilId, { outputLimit: 0 });
    if (['completed', 'partial', 'failed'].includes(current.status)) return Promise.resolve();
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const set = this.#waiters.get(councilId);
        if (set) { set.delete(done); if (!set.size) this.#waiters.delete(councilId); }
        resolve();
      }, waitMs);
      const done = () => { clearTimeout(timer); resolve(); };
      const set = this.#waiters.get(councilId) ?? new Set();
      set.add(done);
      this.#waiters.set(councilId, set);
    });
  }

  #memberSnapshots(record, outputLimit = 4000) {
    return record.members.map(m => {
      try {
        const job = this.#workbench.getJob(m.task_id);
        const view = this.#workbench.describeTask(job, outputLimit);
        return {
          role: m.role,
          agent: m.agent,
          task_id: m.task_id,
          session_id: m.session_id,
          model: view.model || m.model,
          web_mode: view.web_mode || m.web_mode,
          status: view.status,
          elapsed_ms: view.elapsed_ms ?? null,
          conversation_url: view.conversation_url ?? null,
          citations: view.web_artifacts?.citations ?? [],
          images: view.web_artifacts?.images ?? [],
          error: view.error ?? null,
          answer: view.result?.text ?? null,
          answer_length: view.result?.length ?? 0,
        };
      } catch {
        return { role: m.role, agent: m.agent, task_id: m.task_id, session_id: m.session_id, status: 'failed', error: { code: 'NOT_FOUND', message: '任务记录已不存在' } };
      }
    });
  }

  describe(councilId, { outputLimit = 12000 } = {}) {
    const record = this.#records.get(councilId);
    if (!record) return null;
    this.#maybeTriggerSynthesis(record);
    const members = this.#memberSnapshots(record, outputLimit);
    let synthesis = null;
    if (record.synthesis_task_id) {
      try {
        const sJob = this.#workbench.getJob(record.synthesis_task_id);
        const sView = this.#workbench.describeTask(sJob, outputLimit);
        synthesis = {
          task_id: sView.task_id,
          session_id: sView.session_id,
          agent: sView.agent,
          model: sView.model,
          status: sView.status,
          elapsed_ms: sView.elapsed_ms ?? null,
          error: sView.error ?? null,
          answer: sView.result?.text ?? null,
        };
      } catch {}
    } else if (record.synthesis_error) {
      synthesis = { status: 'failed', error: { code: 'SYNTHESIS_FAILED', message: record.synthesis_error } };
    }
    const allMembersDone = members.every(m => terminalStatuses.has(m.status));
    const completedCount = members.filter(m => m.status === 'completed').length;
    let status = 'running';
    if (allMembersDone) {
      if (record.synthesizer) {
        if (!synthesis || !terminalStatuses.has(synthesis.status)) status = 'synthesizing';
        else status = synthesis.status === 'completed' ? 'completed' : (completedCount > 0 ? 'partial' : 'failed');
      } else {
        status = completedCount === members.length ? 'completed' : (completedCount > 0 ? 'partial' : 'failed');
      }
    }
    return {
      council_id: record.id,
      status,
      created_at: record.created_at,
      project_id: record.project_id,
      prompt: record.prompt,
      members,
      completed_members: completedCount,
      total_members: members.length,
      ...(synthesis ? { synthesis } : {}),
    };
  }

  list(limit = 20) {
    return [...this.#records.values()]
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, Math.max(1, Math.min(50, limit)))
      .map(r => this.describe(r.id, { outputLimit: 0 }));
  }
}
