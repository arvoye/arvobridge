<p align="center">
  <img src="./docs/assets/cover-v0.5.0-dark.png" width="640" alt="ArvoBridge v0.5.0。ChatGPT 规划，通过 MCP 调度本机 Agent，再在原对话里验收。">
</p>

<p align="center"><strong>ArvoBridge</strong> · 把本机 Coding Agent 接入日常使用的 AI 对话。在同一个对话里规划、授权执行、跟进进度并验收。</p>
<p align="center">v0.5.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><strong><a href="#快速开始">快速开始</a></strong> · <a href="#核心功能">核心功能</a> · <a href="#架构">架构</a> · <a href="./README.md">English</a></p>

适合习惯在 AI 对话里规划、让本机 Agent 写代码，并想在离开电脑后继续跟进的人。 可复用已有的 Coding Agent、熟悉的 AI 对话和现有订阅。ArvoBridge 不要求额外购买模型 API，也不要求切换到专用聊天客户端。

**空闲内存实测约 170 MiB。** 公开 v0.5.0 在 Windows 11 / Node.js 24.14.0 上用 `npm start` 启动，工作集合计含启动器（执行服务和网关共用的核心进程约 77 MiB）。Agent 和隧道另计。[测量口径与波动](./docs/PERFORMANCE.md)

## 快速开始

把下面这句话交给你平时使用、能在本机执行命令并联网的 Coding Agent。需要 Node.js 24+ 和一个已登录、能独立工作的本机 Agent。

> 请根据 https://github.com/arvoye/arvobridge 的部署指南，结合我的使用需求和本机环境，自主完成 ArvoBridge 的安装、配置与验证。需要我亲自操作时，告诉我具体步骤。

[部署指南](./DEPLOYMENT.zh-CN.md) · [本机 Bearer](./DEPLOYMENT.zh-CN.md#bearer-client) · [ChatGPT OAuth](./DEPLOYMENT.zh-CN.md#chatgpt-oauth)

<details>
<summary>手动安装命令与首次连接</summary>

```sh
git clone --branch v0.5.0 https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

PowerShell 若拦截 `npm.ps1`，改用 `npm.cmd`。看到 `READY` 后按上方链接接入。

</details>

<a id="chatgpt-原生交互演示"></a>
<a id="使用场景"></a>

## 核心功能

- **在原对话里规划、派发、验收。** 聊清方案，批准本机执行，跟进或调整在途任务，最后在同一个对话里核对结果。
- **接续原生会话，协调多个 Agent。** 恢复 Codex、Antigravity 或 DeepSeek Harness 的既有会话，交接任务、排队处理冲突写入，需要时用 Git worktree 隔离。
- **按额度分配任务。** 对比可用额度和重置时间，再决定把下一段长任务交给谁。
- **离开电脑也能跟进。** 用 ntfy 接收进度，通过一次性链接在手机上核对待审批的命令或改动。
- **直接核对交付。** 在对话里读工作区文件、交换原件，支持相应组件的客户端还能内嵌看图和标注。
- **保留各 Harness 的原生能力。** 会话分支、Skill、审查和图片输入随适配器及本机运行时而异。[Agent 兼容性](./docs/ARCHITECTURE.md)

**额度查询与跨 Agent 原生会话交接** · 根据历史工作流生成的场景演示

<p align="center">
  <a href="./docs/assets/demo-01-quota.png"><img src="./docs/assets/demo-01-quota.png" width="32%" alt="额度查询场景演示"></a>
  <a href="./docs/assets/demo-02-handoff.png"><img src="./docs/assets/demo-02-handoff.png" width="32%" alt="跨 Agent 原生会话交接场景演示"></a>
</p>

**手机通知与远程审批** · 同一次测试的真实截图

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="44%" alt="手机收到任务与待审批通知"></a>
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="25%" alt="手机审批页显示命令与审批选项"></a>
</p>

[更多演示及原生会话交接实录](./docs/DEMOS.zh-CN.md)

## 架构

同机 MCP 客户端直连网关，远程客户端通过 HTTPS 接入。网关负责认证、通知和临时链接，再调用回环地址上的执行服务。Codex 通过 App Server 接入，Antigravity 和 DeepSeek Harness 使用 ACP。[架构详解](./docs/ARCHITECTURE.md)

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="远程客户端经 HTTPS 访问 38782 网关，网关通过回环 HTTP 调用 38781 执行服务，再由各自的适配器连接本机 Agent。"></a>
</p>

## 我为什么做 ArvoBridge

我是沃野（Arvoye），一个非计算机科班的 Vibe Coding 开发者。我习惯先在 ChatGPT 或 Gemini 里把想法、方案和风险聊透，再让本机装好的 Codex、Antigravity 或 DeepSeek Harness 去改代码，改完再把结果带回对话里一起看。

在宿舍对着电脑时还能凑合，但只要出门或在教室里，就得掏出平板挂 UU 远程操控电脑——在触屏上切窗口、拉终端滚动条、框选大段输出再复制粘贴，经常误触，用起来很折腾。后来干脆先给自己写了个够用的 `v0.1` 桥接。有意思的是，从 `v0.1` 跑通开始，这个项目后续的拆方案、派活、查报错和看交付，基本都是用它自己一路在熟悉的对话里推进到 `v0.5.0` 的。

## 文档与兼容性

- [简明部署](./DEPLOYMENT.zh-CN.md) · [进阶配置与实验网页适配器](./docs/DEPLOYMENT-ADVANCED.zh-CN.md) · [演示和验收记录](./docs/DEMOS.zh-CN.md)
- v0.5.0 的完整安装和公网 ChatGPT OAuth 在 Windows 与 Node.js 24 上验收。macOS/Linux 的后台服务、公网路由和手机后台投递需在目标设备确认。
- ChatGPT 自定义 MCP 取决于工作区权限。内嵌画廊和聊天附件取决于宿主支持，手机审批和文件交换页面目前为中文。

## 项目维护与许可

这是一个按个人日常使用需求持续迭代的开源项目，欢迎有相似工作流的人使用、Fork、反馈问题或提交 PR。

[贡献说明](./CONTRIBUTING.md) · [第三方致谢](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
