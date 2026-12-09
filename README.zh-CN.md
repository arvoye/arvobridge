<p align="center">
  <img src="./docs/assets/cover-v0.5.0-dark.png" width="640" alt="ArvoBridge v0.5.0。ChatGPT 规划，通过 MCP 调度本机 Agent，再在原对话里验收。">
</p>

<p align="center"><strong>ArvoBridge</strong> · 把本机 Coding Agent 接入日常使用的 AI 对话。在同一个对话里规划、授权执行、跟进进度并验收。</p>
<p align="center">v0.5.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><strong><a href="#快速开始">快速开始</a></strong> · <a href="#chatgpt-原生交互演示">场景演示</a> · <a href="#架构">架构</a> · <a href="./README.md">English</a></p>

## 快速开始

**推荐[让 Coding Agent 协助部署](./DEPLOYMENT.zh-CN.md#ai-assisted)。** 需要 Node.js 24+ 和至少一个已登录、能独立运行的本机 Agent。

[同机 Bearer 连接](./DEPLOYMENT.zh-CN.md#bearer-client) · [ChatGPT 网页 OAuth 接入](./DEPLOYMENT.zh-CN.md#chatgpt-oauth)

<details>
<summary>手动安装命令与首次连接</summary>

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

看到 `READY` 后，同机 MCP 客户端可用 `.workbench/bridge.token` 以 Bearer 方式[连接本机网关](./DEPLOYMENT.zh-CN.md#bearer-client)。ChatGPT 网页接入请先核对[工作区访问范围](./DEPLOYMENT.zh-CN.md#workspace-access)，再配置稳定 HTTPS 入口并完成 [OAuth 授权](./DEPLOYMENT.zh-CN.md#chatgpt-oauth)。连通后可以先问「现在有哪些 Agent 和会话？」

</details>

## ChatGPT 原生交互演示

这六张中文场景图是 ChatGPT 根据历史工作流和数据生成的原生可视化。下方「使用场景」另附实际对话、手机通知与审批记录。点击图片可查看大图。

<p align="center"><a href="./docs/assets/demo-01-quota.png">额度查询</a> · <a href="./docs/assets/demo-02-handoff.png">跨 Agent 原生会话交接</a></p>

<p align="center">
  <a href="./docs/assets/demo-01-quota.png"><img src="./docs/assets/demo-01-quota.png" width="392" alt="额度查询"></a>
  &emsp;
  <a href="./docs/assets/demo-02-handoff.png"><img src="./docs/assets/demo-02-handoff.png" width="392" alt="跨 Agent 原生会话交接"></a>
</p>

<p align="center"><a href="./docs/assets/demo-03-progress.png">AGY 进度与待审批</a> · <a href="./docs/assets/demo-04-approval.png">Codex 远程审批通过</a></p>

<p align="center">
  <a href="./docs/assets/demo-03-progress.png"><img src="./docs/assets/demo-03-progress.png" width="392" alt="AGY 进度与待审批"></a>
  &emsp;
  <a href="./docs/assets/demo-04-approval.png"><img src="./docs/assets/demo-04-approval.png" width="392" alt="Codex 远程审批通过"></a>
</p>

<p align="center"><a href="./docs/assets/demo-05-diagnosis.png">AGY 历史异常诊断</a> · <a href="./docs/assets/demo-06-results.png">历史验收与载荷对比</a></p>

<p align="center">
  <a href="./docs/assets/demo-05-diagnosis.png"><img src="./docs/assets/demo-05-diagnosis.png" width="392" alt="AGY 历史异常诊断"></a>
  &emsp;
  <a href="./docs/assets/demo-06-results.png"><img src="./docs/assets/demo-06-results.png" width="392" alt="历史验收与载荷对比"></a>
</p>

AGY 待审批与 Codex 审批通过是两个独立场景。AGY 异常诊断取自历史故障案例。工程图中的 **101/101** 属于当时那轮优化，此前 v0.5.0 工程验收为 **111/111**，改名前的候选回归为 **113/113**。

## 使用场景

<details>
<summary>查看真实派发对话与完整交接卡片</summary>

**完整派发对话**

<p align="center">
  <a href="./docs/assets/native-session-handoff.png"><img src="./docs/assets/native-session-handoff.png" width="480" alt="用户指令、工具调用、派发回报和完整的 ChatGPT 交接卡片。"></a>
</p>

</details>

### 接续会话，协调多 Agent

回到终端或 IDE 仍可打开同一个原生会话。任务可按工作区排队，或在独立 Git worktree 里执行。支持相应能力的 Agent 可以续接、分支、追加指令或取消。交接文件和共享待办用于传递上下文。

<details>
<summary>查看额度比较与排队交接</summary>

**额度快照和调度建议**

<p align="center">
  <a href="./docs/assets/quota-comparison.png"><img src="./docs/assets/quota-comparison.png" width="480" alt="用户查询额度后，ChatGPT 给出比较、调度建议和缓存说明。"></a>
</p>

**等工作区释放再派发**

<p align="center">
  <a href="./docs/assets/agent-handoff.png"><img src="./docs/assets/agent-handoff.png" width="480" alt="ChatGPT 说明复用在途成果的分工，显示 AGY 继续运行及 Codex 排队。"></a>
</p>

</details>

### 离开电脑，继续跟进和审批

私有 ntfy 默认每 5 分钟检查是否有新进展，并推送完成、异常、审批和额度提醒。审批默认由人确认，可在对话或一次性手机页面处理。

<details>
<summary>查看手机通知与一次性审批</summary>

**同一任务的通知记录**

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="350" alt="一次远程审批测试的开始、待审批和完成记录。"></a>
</p>

**一次性审批页**

<p align="center">
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="350" alt="手机审批页带有命令、操作影响与选择按钮。"></a>
</p>

额度提醒涵盖 20% 和 5% 阈值、5 小时窗口额度恢复及显著的冷缓存异常。可在设置里将审批限制在本机操作员页面。

[另一个任务的阶段进展与额度预警](./docs/assets/mobile-progress-quota.png) · [配置手机通知](./DEPLOYMENT.zh-CN.md#phone-notifications)

</details>

### 回到原对话，核对结果

直接读工作区文件、检查测试证据或用短时链接交换原件。文档提取支持常用 PDF 和 Office 格式。支持 MCP Apps 的客户端可在对话内打开画廊，缩放或标注需要调整的位置。

<details>
<summary>历史工程验收</summary>

**历史优化任务的回读**

<p align="center">
  <a href="./docs/assets/engineering-results.png"><img src="./docs/assets/engineering-results.png" width="480" alt="用户确认 AGY 完成，ChatGPT 查询任务并回报耗时、缓存、101 项测试和载荷变化。"></a>
</p>

图中 **101/101** 为该轮历史工程任务，此前 v0.5.0 工程验收为 **111/111**，改名前的候选回归为 **113/113**。

</details>

<details>
<summary>额度故障诊断</summary>

**回读额度缓存故障**

<p align="center">
  <a href="./docs/assets/diagnosis.png"><img src="./docs/assets/diagnosis.png" width="480" alt="用户追问 AGY 额度异常，ChatGPT 查询任务并呈现根因和修复成果。"></a>
</p>

</details>

## 架构

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="远程客户端经 HTTPS 访问 38782 网关，网关通过回环 HTTP 调用 38781 执行服务，再由各自的适配器连接本机 Agent。"></a>
</p>

图示为远程访问路径。同机 MCP 客户端可用静态 Bearer 直连网关 `127.0.0.1:38782`。远程访问和 ChatGPT 网页 OAuth 使用 HTTPS 入口。网关处理 MCP、私有 ntfy、临时审批和文件链接，再通过回环 HTTP 调用 `127.0.0.1:38781` 上的执行服务。Codex 使用 App Server，Antigravity 和 DeepSeek Harness 使用 ACP，原生能力随 Agent 而异。

[架构与 Agent 兼容性](./docs/ARCHITECTURE.md)列出原生技能、命令、评审、图片输入和自定义 ACP 的支持范围。

<details>
<summary>我为什么做这个</summary>

我是沃野（Arvoye），一个非计算机科班的 Vibe Coding 开发者。我习惯先在 ChatGPT 或 Gemini 里把想法、方案和风险聊透，再让本机装好的 Codex、Antigravity 或 DeepSeek Harness 去改代码，改完再把结果带回对话里一起看。

在宿舍对着电脑时还能凑合，但只要出门或在教室里，就得掏出平板挂 UU 远程操控电脑——在触屏上切窗口、拉终端滚动条、框选大段输出再复制粘贴，经常误触，用起来很折腾。后来干脆先给自己写了个够用的 `v0.1` 桥接。有意思的是，从 `v0.1` 跑通开始，这个项目后续的拆方案、派活、查报错和看交付，基本都是用它自己一路在熟悉的对话里推进到 `v0.5.0` 的。

如果平时都在同一台电脑、同一个 IDE 或终端里操作单个 Agent，直接用原工具通常更顺手。这套工作台适合习惯在通用对话与本机 Agent 之间来回切换、又常需要离桌跟进进度的人。

</details>

<details>
<summary>验证范围与实验功能</summary>

- **已完成实测**：在 Windows 与 Node.js 24 下通过了语法检查、自动化测试与隔离冒烟测试；独立公版已在公网 HTTPS 入口通过 MCP SDK 验证 9 个工具发现，真实 ChatGPT 网页账号已完成 OAuth 授权与样例文件读取。
- **待目标环境自测**：macOS 与 Linux 的后台常驻和公网路由尚未充分实测；手机 ntfy 在不同系统上的后台推送表现请以常用设备实测为准。
- **客户端与界面边界**：内嵌看图画廊和原生聊天附件上传取决于宿主客户端支持；ChatGPT 网页自定义 MCP 连接需要所在工作区开放相应权限；手机审批和文件交换的网页界面目前为中文。

### 可选实验功能：网页 Agent

工作台附带可选的 ChatGPT 和 Gemini 网页适配器，通过浏览器自动化复用本机已登录的网页会话，也可以让网页 Agent 参与多 Agent 会诊。这类能力直接作用在网页端而非官方 API，可用性受页面变动、风控策略和平台条款影响；如果部署时还经过了额外的反向代理，请一并评估代理路径与相关服务条款。本机 Agent 调度可独立运行。[网页适配器配置](./DEPLOYMENT.zh-CN.md#web-adapters)

</details>

## 也可以看看这两款工具

- 如果希望在桌面、网页和手机上用一个独立界面管理 Coding Agent 会话，可以看看 [T3 Code](https://github.com/pingdotgg/t3code)。
- 如果偏好在 Agent IDE 里管理并行 worktree 与本机或远程 Agent，可以看看 [Orca](https://github.com/stablyai/orca)。

## 项目维护与许可

这是一个按个人日常使用需求持续迭代的开源项目，欢迎有相似工作流的人使用、Fork、反馈问题或提交 PR。

[贡献说明](./CONTRIBUTING.md) · [第三方致谢](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
