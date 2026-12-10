# 安装并连接 ArvoBridge

[English](./DEPLOYMENT.md) · [项目首页](./README.zh-CN.md)

<a id="ai-assisted"></a>

## 推荐让 Coding Agent 安装

把这句话交给你平时使用、能执行本机命令和联网的 Coding Agent 或 Harness。用它现有的会话即可，登录、授权或填写密钥时按它给出的步骤操作。

> 请根据 https://github.com/arvoye/arvobridge 的部署指南，结合我的使用需求和本机环境，自主完成 ArvoBridge 的安装、配置与验证。需要我亲自操作时，告诉我具体步骤。

只在本机用，启动后直接选 [Bearer](#bearer-client)。要从 ChatGPT 网页接入，或在手机收通知，再配置 [HTTPS](#remote-https)。

## 1. 安装并启动

需要 Node.js 24+，以及至少一个已登录、能独立执行任务的本机 Agent（Codex、Antigravity、DeepSeek Harness 或已配置的 ACP Agent）。下面命令在源码目录执行。源码也可以从 [Release](https://github.com/arvoye/arvobridge/releases/latest) 下载。

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

已有源码可跳过前两行。Windows PowerShell 若拦截 `npm.ps1`，使用 `npm.cmd`。先看 `doctor` 能否找到要用的 Agent。`smoke` 使用临时实例；启动提示 `READY` 后保持该进程运行。

执行服务和网关默认分别监听 `127.0.0.1:38781`、`127.0.0.1:38782`。端口被占用时，在源码根目录的 `.env.local` 设置空闲的 `WORKBENCH_PORT` 或 `GATEWAY_PORT`，重启并按启动输出使用**实际网关端口**。并行运行另一实例时，同时设置独立的 `WORKBENCH_DATA`，避免共享任务状态和凭据。默认状态目录为 `.workbench/`。

<a id="workspace-access"></a>

### 工作区访问

在 `.env.local` 用 `WORKBENCH_CWD` 指定启动项目。只连接你信任的客户端。它可列出、读取、预览和交换可访问的文件，也可派发任务。直接读文件没有逐次审批，命令审批由 Agent 运行时和实例的审批设置决定。

默认可发现同级项目，也可以使用已存在的绝对工作区路径。要限制 ArvoBridge 直接访问，将 `WORKBENCH_PROJECT_ROOTS` 设为允许的绝对目录，包含启动项目。多个路径在 Windows 用分号，macOS/Linux 用冒号。内置 `scratch` 和生成的 `artifacts` 有内部访问例外。Agent 自身的文件权限由其运行时和操作系统控制，Full 权限不受这项范围设置约束。[范围细节](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#workspace-details)

<a id="remote-https"></a>

## 2. 配置 HTTPS（仅跨设备需要）

推荐 [ngrok](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart)。v0.5.0 在 Windows 与 Node.js 24 上已用它完成 ChatGPT 网页 OAuth 授权和样例文件读取。

1. 安装并登录 ngrok，用 `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` 配置账号令牌。将占位符换成实际值，令牌留在本机。另开进程运行 `ngrok http 127.0.0.1:38782`，使用实际网关端口，只转发网关。查看 HTTPS 地址，并选用账号的稳定域名。已有隧道占用该域名时，先确认归属，再切换原隧道或改用另一个域名。
2. 在源码根目录创建或编辑 `.env.local`，写入实际 HTTPS 根地址。接入 ChatGPT 网页时再加第二行，单用 Bearer 或手机通知只需第一行。

   ```dotenv
   WORKBENCH_PUBLIC_BASE_URL=https://your-domain.ngrok-free.app
   WORKBENCH_OAUTH=1
   ```

3. 重启 ArvoBridge，保持隧道运行。访问公网 `/health` 应返回 `200`，向 `/mcp/workbench-bridge` 发无令牌 POST 应返回 `401`。[检查命令与备选隧道](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#https-checks)

Cloudflare Named Tunnel、Tailscale Funnel 或自托管反代也可按要求配置，尚未完成同等公网 OAuth 验收。代理要保留公网 `Host`，支持 SSE，手机 ntfy 还需支持 WebSocket。

## 3. 连接并验证

<a id="chatgpt-oauth"></a>

### ChatGPT 网页 OAuth

1. 在允许添加自定义 MCP 的 [ChatGPT 工作区](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) 添加服务器。地址填 `https://你的域名/mcp/workbench-bridge`，认证选 **OAuth**，使用默认动态客户端注册（DCR），无需填 Client ID 或 Secret。
2. 到 ArvoBridge 同意页核对域名、资源地址和[工作区范围](#workspace-access)，从本机读取启动输出标注的 `owner.key`，只填到自己的网关同意页。若 ngrok 先显示提示页，点 **Visit Site**。
3. 开新对话，用 `@` 选中连接，然后执行下方的只读验收。

<a id="bearer-client"></a>

### 静态 Bearer

使用支持 Streamable HTTP 的 MCP 客户端。同机 URL 为 `http://127.0.0.1:38782/mcp/workbench-bridge`（换成实际网关端口），远程使用同一路径的 HTTPS 地址。把启动输出所示的 `bridge.token` 内容作为 `Authorization: Bearer <token>`，存入客户端的密钥配置。[VS Code 示例](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#vs-code)

### 用一次真实任务验收

客户端默认应能发现 **9 个工具**。[可选维护配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#optional-bridge-maintenance)额外提供五项工具。先确认目标工作区和可用 Agent，再发一条真实任务，等本机 Agent 完成并核对返回结果。例如：

> 请派发一个只读任务，让本机 Agent 在当前项目里读取 README 前几行。等任务完成后，告诉我项目目录和读到的内容。

<a id="phone-notifications"></a>

## 4. 手机通知与审批（可选）

以下流程适用于 v0.6.0。使用上一版时，请参阅 [v0.5.0 指南](https://github.com/arvoye/arvobridge/blob/v0.5.0/DEPLOYMENT.zh-CN.md)。

在 [ntfy App](https://docs.ntfy.sh/subscribe/phone/) 订阅 `workbench`（或实际 `NTFY_TOPIC`），选择 **使用其他服务器**，填同一个 HTTPS 根地址。Access Token 用启动时显示的 `ntfy.token`；若 App 只提供用户名和密码，填 `workbench` 与该令牌。在 ChatGPT 里选择推荐设置，或用原生卡片、表格自选通知类别、进展模式和间隔。确认后再保存。发一条带明确标记的测试通知，全程无需运行 Agent。先确认手机收到并能点开测试详情，锁屏后可再发一次验证后台送达。

推荐设置覆盖实际等待和开始、完成、失败、中断、权限审批、Agent 提问、20% 和 5% 额度、额度恢复、缓存异常，以及维护、恢复和持续故障。取消可按需开启。短暂排队只报开始。默认混合进展在实质阶段变化时发出，并每 5 分钟检查有无新进展。可选周期、事件、混合或关闭，间隔如 3、5、10、15 分钟，静默提醒与只读详情可单独调整。已保存偏好继续生效。

普通详情链接最长 12 小时，记录提前清理后会失效。手动刷新可查看最新状态、活动和交付。文件路径、原文和可用指标可按需展开。有独立的发送时进展时，也可回看。审批及受支持的非秘密提问使用短时一次性链接，通常为 15 分钟，以页面实际剩余时间为准。文件链接显示票据实际有效期。

使用已认证的私有 ntfy。Android 检查即时订阅、系统通知、后台联网和省电限制。iOS 若需要即时锁屏推送，见[进阶配置](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#phone-details)。

只有手机断网或关闭 VPN 时，电脑端可以继续工作，恢复连接后由 ntfy 补收保留消息。内置接收器正常而公网隧道不可达时，手机恢复后从缓存补收。若发送端无法联系接收器，发送端有限补投重要消息。电脑断网时，Agent 可能等待或中断，先核对最新状态；服务重启后未能确认的任务会标记为结果待核对。[补收和保留规则](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#notification-recovery)

## 常见问题

- **找不到 Agent**：用该 Agent 自己的工具确认已登录、能完成小任务，再检查 `doctor`。已有能正常执行命令和联网的 Harness 可直接用于安装。
- **公网能开但连不上 MCP**：检查域名是否与 `WORKBENCH_PUBLIC_BASE_URL` 完全一致、网关是否已重启，以及隧道是否指向本实例的网关端口。
- **收到通知但锁屏不响**：检查手机系统通知和后台设置。先成功收到一条测试消息，再排查锁屏投递。

<a id="web-adapters"></a>

[进阶部署](./docs/DEPLOYMENT-ADVANCED.zh-CN.md)包含详细排障、升级、OAuth 撤销和[实验网页适配器](./docs/DEPLOYMENT-ADVANCED.zh-CN.md#web-adapters)。
