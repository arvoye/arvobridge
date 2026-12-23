<p align="center">
  <a href="./docs/assets/cover.png"><img src="./docs/assets/cover.png" width="520" alt="ArvoBridge · 在对话里规划，交给本机 Agent 执行"></a>
</p>
<p align="center"><strong>Think in chat. Build locally.</strong> · <a href="#快速开始">快速开始</a> · <a href="./README.md">English</a></p>

<p align="center"><strong>v0.8.0</strong> · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>

在 ChatGPT 里把想法聊清楚，选好方案，就在原对话里说下一步怎么做。ArvoBridge 通过 MCP 把任务交给你电脑上的 **Codex、Antigravity（AGY）或 DeepSeek Harness（DSH）**，再把进展和成果带回对话。

<p align="center">
  <a href="./docs/assets/dispatch.png"><img src="./docs/assets/dispatch.png" width="410" alt="用户选定方案 B，ChatGPT 派发任务，Codex 接续原会话并参考 AGY 的交付记录"></a>
  <br><sub>ChatGPT 实录节选 · Codex 接续原会话验收 AGY 的成果</sub>
</p>

本机 CLI 沿用已有的登录状态、订阅和额度，桥接本身无需额外的模型密钥。在 Windows 上启用可选的 MCP 维护工具后，聊天端可以直接读文件、列目录、查 Git 状态，不用另起一个 Agent 任务，也就省下了这次调用的额度。

## 快速开始

**平台：** Windows 为主要验证环境；macOS、Linux 可尝试运行，后台常驻和公网接入尚未完整验证。需要 Node.js 24+。

准备至少一个已登录、能独立运行的本机 Agent。先确认你的客户端和账户允许添加自定义 MCP 工具并派发任务。

把下面这段话交给能联网、能运行本机命令的 Coding Agent。

> 请按 https://github.com/arvoye/arvobridge 的部署指南在本机安装、配置并验证 ArvoBridge。先问我准备用哪个客户端连接。需要我亲自授权时，告诉我具体步骤。

<details>
<summary>手动安装与启动</summary>

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

确认 `doctor` 找到了目标 Agent，隔离测试 `smoke` 通过。看到 `READY` 后保持进程运行。若 PowerShell 拦截 `npm.ps1`，改用 `npm.cmd`。

</details>

同一台电脑上的客户端可用 [Bearer 连接](./DEPLOYMENT.zh-CN.md#bearer-client)。接入 [ChatGPT OAuth](./DEPLOYMENT.zh-CN.md#chatgpt-oauth) 或使用[手机通知](./DEPLOYMENT.zh-CN.md#phone-notifications)，先配置 [HTTPS](./DEPLOYMENT.zh-CN.md#remote-https)。

**试一次只读任务。** 连接后默认能看到 9 个工具。选好项目和 Agent，在对话里发一句话，再核对返回的路径和原文。

> 让本机 Agent 读一下当前项目的 README，返回项目目录和文件开头三行原文。不要修改文件。

## 从派发到验收

### 先看额度，再安排谁来做

问一句“查一下额度”，ChatGPT 就能把本机返回的数字画成对照图，结合重置时间建议谁来接手。能查到哪些额度和余额，取决于 Agent 和本机配置。

下面两张图来自不同的 ChatGPT 对话。一次是查额度，另一次是安排两个 Agent 先后使用同一个工作区。

<p align="center">
  <a href="./docs/assets/availability.png"><img src="./docs/assets/availability.png" width="410" alt="用户查询额度，ChatGPT 比较 AGY 和 Codex 的剩余额度、重置时间并说明缓存来源"></a>
  <br><sub>AGY 的额度来自缓存，ChatGPT 建议先用 Codex</sub>
</p>

### 界面还在改，先排好验收

AGY 正在收尾，临时想补一条要求，可以追加到当前会话。接下来让 Codex 独立验收，等 AGY 释放工作区再开始。

<p align="center">
  <a href="./docs/assets/queue.png"><img src="./docs/assets/queue.png" width="410" alt="AGY 收到追加指令继续运行，Codex 等待工作区释放"></a>
  <br><sub>另一段实录 · AGY 继续运行，Codex 等待工作区释放</sub>
</p>

### 在手机上看清命令再决定

私有 ntfy 通知会提醒你任务进展、完成、失败和额度预警。点开通知就能看阶段进展和交付结果，手机上的聊天客户端无需接入 MCP。遇到支持远程处理的请求，可以通过一次性链接核对命令和影响范围，批准、拒绝或回答 Agent 的问题。

<p align="center">
  <a href="./docs/assets/permission.png"><img src="./docs/assets/permission.png" width="410" alt="历史待审批通知与另一场景中检查 Node.js 版本的审批测试页"></a>
  <br><sub>上图为历史通知实录，下图为另一场景的 v0.7.0 离线审批测试</sub>
</p>

### 回到对话里看改动

问“改了什么，哪些测试跑过了？”对话 AI 可以把任务记录整理成表格，支持交互的客户端还可以显示进度卡片和图表。想看细节时，再打开代码、图片或支持的文档，也可以双向传输原件。

比如，Agent 交了两版封面。你喜欢第一版的字号、第二版的配色。在支持 MCP Apps 的客户端里，把第一张设为参照，切到第二张，按住就能来回对比。给两张图分别写好意见，核对版本后一起发回对话。

<p align="center">
  <a href="./docs/assets/gallery.png"><img src="./docs/assets/gallery.png" width="410" alt="潮汐日记两版封面，第一版设为参照，第二版已有修改意见，两条草稿待讨论"></a>
  <br><sub>v0.7.0 互动预览 · 模拟宿主，示例图片与反馈草稿</sub>
</p>

### 接着改，或者换个 Agent 复核

继续之前的工作时，可以让 Agent 沿用原生会话。换 Agent 接手时，指定要带过去的摘录或文件。如果摘录有省略，交接回执会标出缺口，接手方可以按需回读原文。续接、运行中追加指令、分支和图片输入取决于各 CLI 的支持。

[更多实录与场景演示](./docs/DEMOS.zh-CN.md)

## 本机如何执行

网关负责认证、私有通知和临时链接。执行服务通过 Codex App Server 或 ACP 连接本机 Agent。两者默认只监听回环地址。远程使用时，通过 HTTPS 隧道或反向代理只转发网关端口。自定义 ACP Agent 通过本地 REST API 接入。

**Windows 轻量操作。** 可选的 [Coding Tools MCP](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#optional-bridge-maintenance) 默认关闭，严格操作员模式下不可用。配置本机 MCPHub 并在网关启用后，可通过现有认证连接应用补丁、运行 Git、PowerShell 或 CMD 命令。直接文件操作限于配置的工作区，命令权限由上游 Safe 或 Trusted 模式控制。

## 我为什么做 ArvoBridge

我是沃野（Arvoye），没读过计算机专业，平时靠 Vibe Coding 做开发。我习惯在 ChatGPT 或 Gemini 里理清需求，交给电脑上的 Agent 做，再把结果带回对话一起看。在宿舍，复制粘贴几趟也还好。出门只带平板时，用远程桌面切窗口、拉终端滚动条，好不容易选中一大段输出，手指一碰又得重来。

于是我写了个刚好够用的 v0.1。后来 ArvoBridge 自己的大部分开发也这么做了。聊好怎么改，就交给本机 Agent，做完再让另一个审一遍。从排错到发布前验收，哪里用着别扭，就顺手改掉。

## 文档与兼容性

[部署指南](./DEPLOYMENT.zh-CN.md) · [进阶配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md) · [架构与 Agent 支持](./docs/ARCHITECTURE.md) · [更新日志](./CHANGELOG.md)

- 从 v0.7.0 升级沿用相同的 9 工具 MCP 定义（若从 v0.6.x 或更早版本升级，请刷新 MCP 工具列表）。AGY 额度查询仅使用只读 `agy usage --json`（需 AGY CLI >= 1.5.22），旧版会降级为 `QUOTA_UNSUPPORTED` 而不再回退到对话模式。内嵌画廊与聊天附件取决于宿主支持。手机审批页和文件交换页目前为中文。
- 完整的 Windows 干净隔离验收（`npm ci`、`doctor`、`smoke`、`135/135` 测试与 `v0.7.0` 状态升级）在功能一致的改版本号前候选中通过，`v0.8.0` 完成了版本一致性与语法检查。更早的 Windows 验收涵盖 v0.5.0 的公网 ChatGPT OAuth 与 v0.6.0 的隔离 OAuth 测试。真实外部 CLI、v0.8.0 公网 OAuth，以及 macOS/Linux 后台常驻与公网路由仍需在目标设备实测。

[参与贡献](./CONTRIBUTING.md) · [第三方致谢](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
