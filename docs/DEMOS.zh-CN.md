# ArvoBridge 演示与实录

[项目首页](../README.zh-CN.md) · [English](./DEMOS.md)

## ChatGPT 原生交互演示

这六张中文场景图由 ChatGPT 基于真实历史工作流与数据原生生成。下方「使用场景」附有原始对话、手机通知与审批实录，点击图片均可查看大图。

<p align="center"><a href="./assets/demo-01-quota.png">额度查询</a> · <a href="./assets/demo-02-handoff.png">跨 Agent 原生会话交接</a></p>

<p align="center">
  <a href="./assets/demo-01-quota.png"><img src="./assets/demo-01-quota.png" width="392" alt="额度查询"></a>
  &emsp;
  <a href="./assets/demo-02-handoff.png"><img src="./assets/demo-02-handoff.png" width="392" alt="跨 Agent 原生会话交接"></a>
</p>

<p align="center"><a href="./assets/demo-03-progress.png">AGY 进度与待审批</a> · <a href="./assets/demo-04-approval.png">Codex 远程审批通过</a></p>

<p align="center">
  <a href="./assets/demo-03-progress.png"><img src="./assets/demo-03-progress.png" width="392" alt="AGY 进度与待审批"></a>
  &emsp;
  <a href="./assets/demo-04-approval.png"><img src="./assets/demo-04-approval.png" width="392" alt="Codex 远程审批通过"></a>
</p>

<p align="center"><a href="./assets/demo-05-diagnosis.png">AGY 历史异常诊断</a> · <a href="./assets/demo-06-results.png">历史验收与载荷对比</a></p>

<p align="center">
  <a href="./assets/demo-05-diagnosis.png"><img src="./assets/demo-05-diagnosis.png" width="392" alt="AGY 历史异常诊断"></a>
  &emsp;
  <a href="./assets/demo-06-results.png"><img src="./assets/demo-06-results.png" width="392" alt="历史验收与载荷对比"></a>
</p>

## 使用场景

<details>
<summary>查看真实派发对话与完整交接卡片</summary>

**完整派发对话**

<p align="center">
  <a href="./assets/native-session-handoff.png"><img src="./assets/native-session-handoff.png" width="480" alt="用户指令、工具调用、派发回报和完整的 ChatGPT 交接卡片。"></a>
</p>

</details>

### 接续会话，协调多 Agent

回到终端或 IDE 仍可打开同一个原生会话。任务可按工作区排队，或在独立 Git worktree 里执行。支持相应能力的 Agent 可以续接、分支、追加指令或取消。交接文件和共享待办用于传递上下文。

<details>
<summary>查看额度比较与排队交接</summary>

**额度快照和调度建议**

<p align="center">
  <a href="./assets/quota-comparison.png"><img src="./assets/quota-comparison.png" width="480" alt="用户查询额度后，ChatGPT 给出比较、调度建议和缓存说明。"></a>
</p>

**等工作区释放再派发**

<p align="center">
  <a href="./assets/agent-handoff.png"><img src="./assets/agent-handoff.png" width="480" alt="ChatGPT 说明复用在途成果的分工，显示 AGY 继续运行及 Codex 排队。"></a>
</p>

</details>

### 离开电脑，继续跟进和审批

私有 ntfy 默认每 5 分钟检查是否有新进展，并推送完成、异常、审批和额度提醒。审批默认由人确认，可在对话或一次性手机页面处理。

<details>
<summary>查看手机通知与一次性审批</summary>

**同一任务的通知记录**

<p align="center">
  <a href="./assets/mobile-notifications.png"><img src="./assets/mobile-notifications.png" width="350" alt="一次远程审批测试的开始、待审批和完成记录。"></a>
</p>

**一次性审批页**

<p align="center">
  <a href="./assets/mobile-approval.png"><img src="./assets/mobile-approval.png" width="350" alt="手机审批页带有命令、操作影响与选择按钮。"></a>
</p>

额度提醒涵盖 20% 和 5% 阈值、5 小时窗口额度恢复及显著的冷缓存异常。可在设置里将审批限制在本机操作员页面。

[另一个任务的阶段进展与额度预警](./assets/mobile-progress-quota.png) · [配置手机通知](../DEPLOYMENT.zh-CN.md#phone-notifications)

</details>

### 回到原对话，核对结果

直接读工作区文件、检查测试证据或用短时链接交换原件。文档提取支持常用 PDF 和 Office 格式。支持 MCP Apps 的客户端可在对话内打开画廊，缩放或标注需要调整的位置。

> 对比两张截图，分别标出要改的位置，合并意见前核对文件名和版本。提交后先确认对话里收到意见，再决定是否派发。
<details>
<summary>历史工程验收</summary>

**历史优化任务的回读**

<p align="center">
  <a href="./assets/engineering-results.png"><img src="./assets/engineering-results.png" width="480" alt="用户确认 AGY 完成，ChatGPT 查询任务并回报耗时、缓存、101 项测试和载荷变化。"></a>
</p>

</details>

<details>
<summary>额度故障诊断</summary>

**回读额度缓存故障**

<p align="center">
  <a href="./assets/diagnosis.png"><img src="./assets/diagnosis.png" width="480" alt="用户追问 AGY 额度异常，ChatGPT 查询任务并呈现根因和修复成果。"></a>
</p>

</details>

## v0.5.0 验收记录

工程结果图的 **101/101** 属于图中那轮历史优化。随后一次 v0.5.0 验收为 **111/111**，改名前候选回归为 **113/113**。公网验收在 Windows 与 Node.js 24 上完成，SDK 发现 9 个工具，真实 ChatGPT 网页完成 ngrok OAuth 授权和样例文件读取。
