# 安装并连接 ArvoBridge

[English](./DEPLOYMENT.md) · [项目首页](./README.zh-CN.md)

<a id="ai-assisted"></a>

## 推荐让 Coding Agent 安装

把这句话交给你平时使用、能运行本机命令并联网的 Coding Agent 或 Harness。沿用它现有的会话即可，遇到登录、授权或填写密钥时按提示操作：

> 请根据 https://github.com/arvoye/arvobridge 的部署指南，结合我的使用需求和本机环境，自主完成 ArvoBridge 的安装、配置与验证。需要我亲自操作时，告诉我具体步骤。

只在本机使用时，启动后直接走 [静态 Bearer](#bearer-client)。需要从 ChatGPT 网页接入或在手机收通知，再配置 [HTTPS](#remote-https)。

先确认宿主账户能列出工具且允许写操作。手机通知链接由浏览器打开，不要求手机聊天客户端支持 MCP。

## 1. 安装并启动

需要 Node.js 24+，以及至少一个已登录、能独立执行任务的本机 Agent（Codex、Antigravity、DeepSeek Harness 或已配置的 ACP Agent）。在源码目录执行以下命令（源码也可从 [Release](https://github.com/arvoye/arvobridge/releases/latest) 下载）：

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

已有源码可跳过前两行。Windows PowerShell 若拦截 `npm.ps1`，改用 `npm.cmd`。先确认 `doctor` 能找到目标 Agent；`smoke` 使用临时隔离实例运行；`npm start` 输出 `READY` 后保持该进程运行。

- **端口**：执行服务与网关默认分别监听 `127.0.0.1:38781` 和 `127.0.0.1:38782`。若端口被占用，在源码根目录的 `.env.local` 中设置空闲的 `WORKBENCH_PORT` 或 `GATEWAY_PORT`，重启后按启动输出使用**实际网关端口**。
- **多实例**：并行运行第二个实例时，同时设置独立的 `WORKBENCH_DATA`（默认 `.workbench/`），避免共享状态和凭据。

<a id="workspace-access"></a>

### 工作区访问

在 `.env.local` 中用 `WORKBENCH_CWD` 指定启动项目。只连接你信任的客户端——它可列出、读取、预览和交换范围内的文件，也可派发任务。直接读文件不触发逐次审批，命令审批由 Agent 运行时与实例的审批模式决定。

默认可发现同级项目，也接受已存在的绝对工作区路径。如需限制 ArvoBridge 的直接访问范围，将 `WORKBENCH_PROJECT_ROOTS` 设为允许的绝对目录（须包含启动项目），多个路径在 Windows 用 `;` 分隔，macOS / Linux 用 `:` 分隔。内置 `scratch` 和生成的 `artifacts` 有内部访问例外。注意：Agent 自身的文件权限仍由其运行时和操作系统控制，Full 权限不受此项范围限制。[工作区范围细节](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#workspace-details)

<a id="remote-https"></a>

## 2. 配置 HTTPS（仅跨设备需要）

推荐 [ngrok](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart)。v0.5.0 已在 Windows / Node.js 24 下通过 ngrok 完成 ChatGPT 网页 OAuth 授权和样例文件读取验收。

1. 安装并登录 ngrok，运行 `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` 保存令牌（留在本机）。另开进程运行 `ngrok http 127.0.0.1:38782`（替换为实际网关端口，只转发网关），并选用账号的稳定域名。若该域名已有隧道占用，先确认归属再切换，或改用其他域名。
2. 在源码根目录创建或编辑 `.env.local`，写入 HTTPS 根地址。接入 ChatGPT 网页需保留第二行，仅用 Bearer 或手机通知只需第一行：

   ```dotenv
   WORKBENCH_PUBLIC_BASE_URL=https://your-domain.ngrok-free.app
   WORKBENCH_OAUTH=1
   ```

3. 重启 ArvoBridge 并保持隧道运行。公网 `/health` 应返回 `200`，向 `/mcp/workbench-bridge` 发送无令牌 `POST` 应返回 `401`。[检查命令与备选隧道](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#https-checks)

Cloudflare Named Tunnel、Tailscale Funnel 或自托管反代也可按标准反向代理要求配置（尚未完成同等公网 OAuth 全链路验收）。代理须保留公网 `Host` 头并支持 SSE，手机 ntfy 还需支持 WebSocket。

## 3. 连接并验证

<a id="chatgpt-oauth"></a>

### ChatGPT 网页 OAuth

1. 在允许自定义 MCP 的 [ChatGPT 工作区](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) 添加服务器，URL 填 `https://你的域名/mcp/workbench-bridge`，认证选 **OAuth**，留空 Client ID 和 Secret 以使用默认动态客户端注册（DCR）。
2. 在 ArvoBridge 同意页核对域名、资源地址和[工作区访问](#workspace-access)。按启动输出中的路径读取 `owner.key` 文件，内容**仅填在自己的网关同意页**。若 ngrok 先弹出提示页，点 **Visit Site**。
3. 开新对话，用 `@` 选中连接，执行下方的只读验收。

<a id="bearer-client"></a>

### 静态 Bearer

使用支持 Streamable HTTP 的 MCP 客户端：
- **同机接入**：`http://127.0.0.1:38782/mcp/workbench-bridge`（换成实际网关端口）。
- **远程接入**：`https://你的域名/mcp/workbench-bridge`。

将启动输出所示 `bridge.token` 文件的内容填入客户端密钥设置，作为 `Authorization: Bearer <token>` 发送。[VS Code 示例](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#vs-code)

### 用一次真实任务验收

客户端默认应发现 **9 个工具**（[可选维护配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#optional-bridge-maintenance)额外提供 5 个工具）。确认目标工作区和可用 Agent 后，发一条只读任务验证闭环：

> 请派发一个只读任务，让本机 Agent 在当前项目里读取 README 前几行。等任务完成后，告诉我项目目录和读到的内容。

<a id="phone-notifications"></a>

## 4. 手机通知与审批（可选）

以下流程适用于 v0.6.0+。使用 v0.5.0 请参阅 [v0.5.0 指南](https://github.com/arvoye/arvobridge/blob/v0.5.0/DEPLOYMENT.zh-CN.md)。

### 订阅、配置与测试

1. **在 ntfy App 订阅**：打开 [ntfy App](https://docs.ntfy.sh/subscribe/phone/)，订阅 `workbench`（或实际 `NTFY_TOPIC`），选择 **使用其他服务器** 并填入同一个 HTTPS 根地址。Access Token 填启动输出中的 `ntfy.token`（若 App 要求用户名和密码，用户名填 `workbench`，密码填该令牌）。
2. **在对话中配置偏好**：在 ChatGPT 里选择推荐设置，或按需自选通知类别、进展模式和间隔，核对预览后确认保存——已保存偏好会持久化生效。
3. **发一条测试推送**：发一条带明确标记的测试通知（全程不启动 Agent）。确认手机收到并能打开测试详情；如需验证锁屏送达，锁屏后再测一次。

### 默认策略、链接有效期与断网补收

- **推荐预设**：覆盖等待与开始（短暂排队保持安静）、完成、失败、中断、权限审批、Agent 提问、20% 与 5% 额度预警、额度恢复、缓存异常，以及维护、恢复和持续故障。取消提醒可按需开启。
- **进展节奏**：默认 `hybrid`（实质阶段变化时发送，并每 5 分钟检查有无新进展）。可选 `periodic`、`event`、`hybrid` 或 `off`，支持 3、5、10、15 分钟等间隔，静默提醒与只读详情可单独开关。
- **链接有效期**：
  - 普通只读详情链接最长有效 12 小时（记录提前清理后会失效）。手动刷新可看最新状态、活动和交付；文件、原文和指标按需展开，有独立发送时进展也可回看。
  - 审批及受支持的非秘密提问使用一次性短时链接，通常 15 分钟有效，以页面实际剩余时间为准。
  - 文件链接按票据实际有效期生效。
- **手机端送达**：请始终使用已认证的私有 ntfy 频道。Android 端允许系统通知与后台联网，若只有打开 App 才收得到，请关闭省电限制。iOS 即时锁屏推送见[进阶配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#phone-details)。
- **断网与补收**：仅手机断网或切 VPN 时电脑端不受影响，联网后由 ntfy 补收保留消息；仅公网隧道中断时内置接收端会在本地缓存；发送端连不上接收端时会有限重试重要通知。若电脑断网，恢复后先核对最新状态，服务重启后未能确认的任务会标记为「中断 · 待核对」。[补收与保留规则](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#notification-recovery)

## 常见问题

- **找不到 Agent**：先在对应 Agent 自己的 CLI 中确认已登录且能完成小任务，再跑 `npm run doctor`。
- **公网能打开但连不上 MCP**：检查域名是否与 `WORKBENCH_PUBLIC_BASE_URL` 完全一致、改完 `.env.local` 后网关是否已重启，以及隧道是否指向当前实例的网关端口。
- **打开 App 能收到，锁屏不响**：检查手机系统通知、后台联网和省电限制。先确保 App 内能收到测试通知，再排查锁屏投递。

[进阶部署](./docs/DEPLOYMENT-ADVANCED.zh-CN.md)包含排障、升级、授权撤销、文档提取与可选 Windows 维护。
