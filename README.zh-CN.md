<p align="center">
  <img src="./docs/assets/cover.png" width="760" alt="ArvoBridge — 在原生 AI 对话中指挥本机 Agent 开发">
</p>
<p align="center">在 ChatGPT 原生对话中指挥本机 Coding Agent，随时随地推进开发。</p>
<p align="center">v0.6.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><a href="#快速开始"><strong>快速开始</strong></a> · <a href="#核心功能">核心功能</a> · <a href="#架构">架构</a> · <a href="./README.md">English</a></p>

习惯用 ChatGPT 讨论想法、规划方案，再让电脑上的 Codex、Antigravity（AGY）或 DeepSeek Harness（DSH）写代码？ArvoBridge 将这些本机 Agent 接入熟悉的 AI 对话。聊完方案就能派发任务、跟进进度、补充要求和验收成果；离开电脑后，手机或平板也能继续同一套工作流。

复用现有 Agent、原生会话和订阅，无需为桥接额外购买模型 API，也无需安装专用聊天客户端。ArvoBridge 本身是轻量的 Node.js 后端。

<p align="center">
  <a href="./docs/assets/agent-handoff.png"><img src="./docs/assets/agent-handoff.png" width="420" alt="ChatGPT 原生对话中的任务派发和跨 Agent 交接实录"></a>
</p>
<p align="center"><sub>真实对话：任务派发与跨 Agent 排队交接</sub></p>

## 快速开始

需要 Node.js 24+、一个已登录且可独立运行的本机 Agent。远程接入需要 HTTPS，ChatGPT 需支持自定义 MCP。

将这句话交给你平时使用、能在本机运行命令并联网的 Coding Agent：

> 请根据 https://github.com/arvoye/arvobridge 的部署指南，结合我的使用需求和本机环境，自主完成 ArvoBridge 的安装、配置与验证。需要我亲自操作时，告诉我具体步骤。

[中文部署指南](./DEPLOYMENT.zh-CN.md) · [本机 Bearer](./DEPLOYMENT.zh-CN.md#bearer-client) · [ChatGPT OAuth](./DEPLOYMENT.zh-CN.md#chatgpt-oauth)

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

PowerShell 若拦截 `npm.ps1`，改用 `npm.cmd`。看到 `READY` 后按上方指南接入。

</details>

<a id="chatgpt-原生交互演示"></a>
<a id="使用场景"></a>

## 核心功能

### 1. 在熟悉的 AI 对话里管理开发

从讨论需求到派发、追加指令、查进度和验收，不必来回切换窗口、复制 Prompt 和终端输出。支持相应控件的宿主可以把真实任务数据呈现为状态卡片、进度条、额度面板及快捷操作；在同一个对话里直接做下一步。

<p align="center">
  <a href="./docs/assets/engineering-results.png"><img src="./docs/assets/engineering-results.png" width="420" alt="对话中查看工程交付结果的实录"></a>
</p>

### 2. 结合额度分配任务

在对话里查询 Agent 状态、可用额度和重置时间，结合任务规模与剩余额度选择执行者，充分利用现有订阅。额度信息取决于各 Agent 的支持与配置。

<p align="center">
  <a href="./docs/assets/quota-comparison.png"><img src="./docs/assets/quota-comparison.png" width="420" alt="Agent 额度查询与对比实录"></a>
</p>

### 3. 多 Agent 协作，保留原生会话

支持 Codex、Antigravity、DeepSeek Harness 和可配置的 ACP Agent。可以接续原有会话、原地追加、交接任务、排队或用 Git worktree 隔离并行开发。回到电脑后仍可在原生工具里继续工作。Skill、Review、分支、斜杠命令和图片输入随适配器与运行时支持而异。

[Agent 兼容性](./docs/ARCHITECTURE.md) · [原生会话交接实录与更多演示](./docs/DEMOS.zh-CN.md)

### 4. 离开电脑也能继续开发

任务派出去之后不用一直盯着屏幕。内置私有 ntfy 推送支持进展、完成、失败与额度预警；手机详情页展示阶段进展、结果、运行指标和近期活动。通过一次性链接处理待审批操作或兼容的 Agent 提问，再回到原对话继续讨论。

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="44%" alt="手机任务通知实录"></a>
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="25%" alt="手机远程审批实录"></a>
</p>
<p align="center"><sub>真实通知与审批截图（历史版本界面）</sub></p>

<p align="center">
  <a href="./docs/assets/mobile-detail-running.png"><img src="./docs/assets/mobile-detail-running.png" width="35%" alt="v0.6.0 运行中详情页，深色"></a>
  <a href="./docs/assets/mobile-detail-complete.png"><img src="./docs/assets/mobile-detail-complete.png" width="35%" alt="v0.6.0 完成详情页，浅色"></a>
</p>
<p align="center"><sub>v0.6.0 新版详情页 · 浏览器实测渲染，使用隔离测试数据</sub></p>

### 5. 小请求直接交给 Shell（可选）

查询目录、读文件正文、执行 Git 或 PowerShell/CMD 命令以及应用补丁，通常不需要启动 Coding Agent。v0.6.0 可通过现有认证 MCP 连接接入 Coding Tools MCP，复用本机 MCPHub 的按需启动与空闲释放。默认关闭，支持上游 Safe / Trusted 档位；直接文件操作遵循配置的工作区。[维护工具配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md)

### 6. 在对话中直接验收成果

直接读取工作区中的代码、图片及支持的 PDF、Office 文档，双向传输原件。支持 MCP Apps 的宿主还可以打开内嵌画廊、缩放图片、标注局部并接续修改。结合任务结果与历史记录排查问题，减少在手机小屏上翻终端的操作。

[完整演示与实录](./docs/DEMOS.zh-CN.md)

## 架构

日常对话 AI 负责规划、调度和验收，本机 Agent 负责改文件和执行任务。网关处理认证、通知和临时链接，执行服务通过 Codex App Server 或 ACP 连接本机 Agent。远程客户端通过 HTTPS 接入，执行服务保留在回环地址。

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="ArvoBridge 核心桥接架构示意"></a>
</p>

公开 v0.5.0 在 Windows 11 / Node.js 24.14.0 下实测，空闲核心进程工作集约 **77 MiB**，含 npm 和启动器的进程树约 **170 MiB**（不含 Agent、浏览器和隧道）。这是历史测量值，不是 v0.6.0 的重新测量结果。[测量口径](./docs/PERFORMANCE.md) · [架构详解](./docs/ARCHITECTURE.md)

## 我为什么做 ArvoBridge

我是沃野（Arvoye），一个非计算机科班的 Vibe Coding 开发者。平时习惯在 ChatGPT 或 Gemini 里讨论需求，让电脑上的 Agent 执行，再把结果带回对话一起看。在宿舍还能靠手动复制粘贴，出门只带平板就得通过远程桌面切窗口、拉终端和选文本，操作很折腾。

于是我做了一个最初只够用的 v0.1 桥接。之后项目的功能规划、开发、排错、代码审查与发布准备，大多就是用 ArvoBridge 自己一路推进的。哪里用起来别扭，就在原对话里讨论怎么改，再交给本机 Agent。

## 相关项目

- [T3 Code](https://github.com/pingdotgg/t3code)：适合希望在统一的专用界面里管理 Coding Agent 和开发会话的用户。
- [Orca](https://github.com/stablyai/orca)：适合多 Agent 并行开发、工作区隔离与集中管理。

ArvoBridge 的侧重点是轻量桥接、复用日常 AI 对话和本机原生工具，适合已经形成这种工作习惯的人。

## 文档与兼容性

- [部署指南](./DEPLOYMENT.zh-CN.md) · [进阶配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md) · [演示与验收记录](./docs/DEMOS.zh-CN.md) · [更新日志](./CHANGELOG.md)
- v0.5.0 已在 Windows / Node.js 24 验证完整安装与公网 ChatGPT OAuth；v0.6.0 已进行 Windows 干净源码安装及隔离 OAuth 测试。macOS/Linux 的后台服务和公网路由仍需在目标设备验证。
- ChatGPT 自定义 MCP、内嵌画廊和聊天附件取决于宿主支持；手机审批与文件交换页面目前为中文。
- 实验性网页 Agent 与自动 Council 默认归档，可在进阶配置中按需启用。本机原生 Agent 调度、并行与交接仍是默认工作流。

## 项目维护与许可

这是一个从日常使用需求出发的开源项目，欢迎有类似工作流的用户体验、反馈、Fork 或提交 PR。

[贡献说明](./CONTRIBUTING.md) · [第三方致谢](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
