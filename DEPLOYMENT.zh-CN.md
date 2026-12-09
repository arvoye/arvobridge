# 安装并连接 ArvoBridge

[English deployment guide](./DEPLOYMENT.md) · [项目首页](./README.zh-CN.md)

本指南带你从零跑通本机服务，并通过 HTTPS 将边缘网关接入 ChatGPT 网页（内置 OAuth）或通用 MCP 客户端，再按需配置手机通知与审批。

<a id="ai-assisted"></a>

## 优先使用 AI 协助部署

把这份指南和下面的 Prompt 交给已经能在电脑上运行的 Coding Agent。手动安装从第 1 节开始。

> 阅读 DEPLOYMENT.zh-CN.md。先检查我的系统、Node.js、已登录的 Agent、目标项目目录和端口，保留已有服务与配置。根据锁文件安装依赖，运行 doctor、smoke，再启动 ArvoBridge 并尝试同机连接。如果我需要 ChatGPT 网页或手机访问，按环境指导我登录 ngrok、找到账号固定域名并只转发网关。告诉我登录、填写密钥和 OAuth 同意时要打开哪个页面、填写哪些字段、核对哪个域名，由我亲自操作，凭据留在本机。依次核对 /health、未认证 MCP 的 401、工具发现及目标项目的只读结果。连接后按需引导我设置手机订阅、测试和排查问题。

```mermaid
flowchart TD
  Start["1. 本地安装与启动<br/>npm ci · doctor · smoke · npm start"] --> Mode{"使用场景"}
  Mode -->|"仅本机使用"| LocalBearer["直接连接 127.0.0.1:38782<br/>使用 .workbench/bridge.token"]
  Mode -->|"跨设备访问"| Tunnel["2. 独立进程启动 HTTPS 隧道<br/>（推荐 ngrok 转发 38782）"]
  Tunnel --> Env["写入 .env.local 配置并重启<br/>WORKBENCH_PUBLIC_BASE_URL（ChatGPT 网页再加 WORKBENCH_OAUTH=1）"]
  Env --> Verify["验证 /health 返回 200<br/>无令牌请求 MCP 返回 401"]
  Verify -->|"ChatGPT 网页（OAuth）"| Auth["3A. 在 ChatGPT 添加自定义 MCP<br/>DCR 注册 + 同意页输入 owner.key"]
  Verify -->|"远程静态 Bearer 客户端"| RemoteBearer["3B. 客户端填入 HTTPS MCP 地址<br/>使用 .workbench/bridge.token"]
  Auth --> Chat["4. 新对话 @ 选中插件<br/>发一句自然语言确认连通"]
  RemoteBearer --> VerifyTool["4. 确认发现 9 个工具<br/>先试一次小型只读任务"]
  Chat --> Phone["可选：手机 ntfy 订阅<br/>使用 Bearer Token 接收推送与审批"]
  VerifyTool --> Phone

```

## 1. 先启动本机服务

准备含 `package-lock.json` 的仓库检出、Node.js 24 或更高版本，以及至少一个受支持的本机 Agent（Codex、Antigravity、DeepSeek Harness 或已配置的 ACP Agent）。先在该 Agent 自己的命令行里完成登录，并跑通一次小型只读任务，确认它能独立工作。

在仓库根目录执行：

```sh
npm ci
npm run doctor
npm run smoke
npm start
```

如果 Windows PowerShell 禁止执行 `npm.ps1`，把上面命令里的 `npm` 换成 `npm.cmd`。`doctor` 负责检查环境和本机 CLI 发现情况，`smoke` 在独立进程中使用临时目录、回环端口和测试凭据。要检查当前机器上安装的 Agent CLI，请看 `doctor` 的结果。

看到 `READY` 后保持这个终端运行。默认执行服务监听 `127.0.0.1:38781`，边缘网关监听 `127.0.0.1:38782`，两者都只绑定回环地址。只在当前电脑上使用时，可以[跳过 HTTPS，直接用静态 Bearer 连接本机网关](#bearer-client)。

在 `.env.local` 中设置 `WORKBENCH_CWD`，可指定启动时使用的项目目录。若要与另一实例并行运行，设置不同的 `WORKBENCH_DATA` 和空闲端口。默认凭据和任务状态存放在当前检出的 `.workbench/`。

<a id="workspace-access"></a>

### 选择已连接客户端可使用的工作区

只把这套实例接给你信任的客户端和账号。客户端可以直接列出、读取和预览范围内的本机文件，这些调用不会逐个弹出审批。客户端也可以交换文件和派发 Agent。命令审批按 Agent 运行时的申请与当前审批设置执行。

- **默认模式：** 未设置 `WORKBENCH_PROJECT_ROOTS` 时，工作台会发现同级项目，也可接受已存在的绝对工作区路径。缺失的任务目录仅可在默认项目根目录内创建。
- **限制工作台的直接访问：** 将 `WORKBENCH_PROJECT_ROOTS` 设为一个或多个已存在的绝对目录。Windows 用分号分隔，macOS 和 Linux 用冒号分隔。把 `WORKBENCH_CWD` 指定的项目纳入范围。显式空值表示没有普通项目根。范围外的已登记项目保留在磁盘上，项目与任务工具无法访问。如启用人工项目创建，其允许新建的根目录也须在此范围内。
- **内部工作区和产物：** 状态目录下的内置 `scratch` 项目仍可使用。文件和附件工具可以访问工作台生成的 `artifacts`。启用范围限制后，新建的隔离 Git worktree 位于选定项目的 `.workbench-worktrees/` 下，且 Git 仓库根目录也须在范围内。

执行服务按解析后的工作区和目标路径核对范围。Agent 进程的访问权限由其运行时和操作系统控制。使用 Full 权限的 Agent 仍可访问其操作系统账号能够访问的其他文件。

## 2. 配置公网 HTTPS 隧道（推荐 ngrok）

跨设备或从 ChatGPT 网页接入时，需要在**独立进程**里把公网 HTTPS 流量只转发到边缘网关 `http://127.0.0.1:38782`（不要暴露 `38781`）。日常使用与 OAuth 接入要求具备固定域名、保留原始公网 `Host` 头，并支持 Streamable HTTP 的 SSE 响应；若同时使用手机 ntfy，代理还需支持 WebSocket 升级。

### 推荐方案：ngrok（已完成真实公网 OAuth 验收）

ngrok 免费版提供 1 个固定静态域名，配置步骤最少，也是本版本完成真实 ChatGPT 网页接入验证的方案：

1. 注册或登录 [ngrok 账号](https://ngrok.com/)，在运行 ArvoBridge 的电脑上安装 ngrok，在控制台找到 **Your Authtoken**。在本机终端用实际令牌替换引号中的占位内容。每次新安装只需配置一次。

   ```sh
   ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"
   ```

2. 在 ngrok 控制台查看账号获分配的固定域名。另开终端转发网关，并核对终端显示的 HTTPS 地址。[ngrok CLI 快速入门](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart)

   ```sh
   ngrok http 127.0.0.1:38782
   ```

> 同一个域名下只保留一条指向当前网关的隧道，避免多条隧道并存导致请求被分摊。

### 其他备选 HTTPS 方案

以下备选方案按标准反向代理要求给出，尚未在本版本中完成公网 OAuth 全链路实机验收；转发目标同样为 `http://127.0.0.1:38782`：

- **Cloudflare Named Tunnel**：在 Cloudflare Zero Trust 中创建具名隧道，将 Public Hostname 指向 `http://127.0.0.1:38782`，适合长期绑定自有域名。
- **Tailscale Funnel**：在已接入 Tailscale 的机器上执行 `tailscale funnel 38782`。
- **自托管 Caddy / Nginx**：将公网域名反向代理至 `127.0.0.1:38782`，保持原始 `Host` 头且不缓冲流式响应。例如 Caddy 只需：

  ```caddyfile
  workbench.example.com {
    reverse_proxy 127.0.0.1:38782
  }
  ```

- **仅作临时连通性测试（Cloudflare Quick Tunnel）**：`cloudflared tunnel --url http://127.0.0.1:38782`。Quick Tunnel 随进程退出关闭、重启即换域名，且[不支持 SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)，不能用于完整远程或 OAuth 工作流。

### 写入两行最小环境配置并验证

仅在 `.env.local` 尚不存在时，复制示例环境文件：

```powershell
# Windows PowerShell
Copy-Item .env.example .env.local
```

```sh
# macOS / Linux (Bash / Zsh)
cp .env.example .env.local
```

在 `.env.local` 中写入两行核心配置，其余端口与默认项保持不变（`WORKBENCH_PUBLIC_BASE_URL` 只写协议和域名，不带 `/mcp/...` 路径）：

```dotenv
WORKBENCH_PUBLIC_BASE_URL=https://your-assigned-name.ngrok-free.app
WORKBENCH_OAUTH=1
```

- 如果只打算用静态 Bearer 客户端、不接入 ChatGPT 网页，可以只写第一行。
- `WORKBENCH_PUBLIC_BASE_URL` 同时决定 Host 白名单、审批与文件链接，以及 OAuth 的 issuer 和资源地址，必须与隧道域名完全一致。本机回环地址与端口默认放行；只有当代理还会送入其他 Host 时，才需要补充 `GATEWAY_ALLOWED_HOSTS`（逗号分隔，不写协议、路径或通配符）。
- 手机推送内置服务默认开启（`NTFY_ENABLE=1`）。

保存 `.env.local` 后，保持隧道运行，回到 ArvoBridge 终端按 `Ctrl+C` 停止并重新执行 `npm start`。启动输出会打印 OAuth issuer、所有者密钥路径以及 `bridge.token` / `ntfy.token` 路径。

接着验证公网可达性与认证拦截（Windows PowerShell 请将 `curl` 换成 `curl.exe`）：

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

正常结果：`/health` 返回 `200`，无令牌的 MCP 请求返回 `401`。启用 OAuth 时，响应头里的 `resource_metadata` 应指向同一个 HTTPS 域名。若两个端点均返回 `403`，先核对代理是否保留公网 `Host` 及配置域名是否一致；若仅 MCP 返回 `403`，检查代理的路径与方法限制，以及网关的 `Origin` 校验。

同机 ngrok Agent 直接连接 `127.0.0.1:38782` 时，可设置 `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1`，让 OAuth 按客户端 IP 限流。此选项默认关闭。仅在直连的可信本机代理会追加或覆盖真实客户端地址时启用，并保持网关绑定 `127.0.0.1`。该设置只作用于 OAuth 限流。[ngrok 转发头说明](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

## 3. 连接 MCP 客户端

<a id="chatgpt-oauth"></a>

### 方式 A：ChatGPT 网页（内置单所有者 OAuth）

确保 `.env.local` 已开启 `WORKBENCH_OAUTH=1` 且上一步校验通过。OAuth 与 MCP 共用同一个网关端口，代理需放行 `/.well-known/`、`/oauth/workbench/` 和 `/mcp/workbench-bridge`。

1. **添加自定义 MCP 服务器**  
   打开有创建权限的 ChatGPT 网页工作区，进入 **插件（Plugins） → 添加自定义 MCP 服务器（Add custom MCP server）**，填写：
   - **MCP URL**：`https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge`（替换为你的实际域名）
   - **认证方式**：选择 **OAuth**
   - **客户端注册**：网关对外公布动态客户端注册（DCR）与 `workbench:access` 权限范围。ChatGPT 通常会自动识别 DCR（并把 CIMD 显示为不可用），保持默认即可，手工 Client ID 和 Client Secret 留空。

   > OpenAI 官方将完整自定义 MCP 支持列在 Business 与 Enterprise/Edu 网页端，具体创建权限由工作区管理；个人套餐的开放情况会随平台策略调整，建议直接打开网页端 Plugins 页面确认。参考 [ChatGPT 自定义 MCP 帮助](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) 与 [OpenAI 自定义 MCP 文档](https://developers.openai.com/api/docs/guides/custom-mcp-server)。

2. **在 ArvoBridge 同意页完成授权**  
   提交后浏览器会跳转到你的网关同意页：
   - 使用 ngrok 免费版时，浏览器首次打开会先看到一层 ngrok 提示页，点击一次 **Visit Site** 即可继续（后续机器之间的 MCP 与 OAuth 请求不受影响）。
   - 核对页面显示的回调地址与资源地址，从本机读取启动时打印的所有者密钥（默认路径为 `.workbench/.workbench-oauth/owner.key`），填入同意页并确认。密钥只填在你自己网关的同意页中。
   - 授权完成后，ChatGPT 可按此实例的[工作区访问设置](#workspace-access)调用工具。请在输入所有者密钥前核对范围。


3. **首次自然语言调用验证**  
   新建一个对话，在输入框键入 `@` 并选中刚才绑定的插件，直接用自然语言发一句测试消息，例如：

   > 连上了吗？帮我列出本机可用的 Agent、当前工作区目录，并看看最近有哪些会话。

   或者先试一次低风险只读核对：

   > 用当前项目目录列出根目录文件，再帮我读一下 README 开头几行确认工作区没连错。

   核对返回的根目录是否是你预期的项目。后续消息需要再次调用工具时，如对话框未保持插件选中状态，重新用 `@` 选中即可。


**授权管理与撤销**：`.workbench/.workbench-oauth/` 目录保存 OAuth 状态，请保持私有且跨升级保留。若要撤销全部 OAuth 授权，停止 ArvoBridge 后删除状态目录下的 `.workbench-oauth/oauth-state.json`，重启并在 ChatGPT 里重新创建连接。如 `owner.key` 泄露，可单独更换。启用 OAuth 不会影响已有的静态 Bearer 客户端。

**验证范围说明**：隔离环境下的自动化与 SDK 测试已覆盖 OAuth 发现、DCR、PKCE、令牌刷新、撤销与文件读取；在 Windows 与 Node.js 24 的公网 HTTPS 入口，MCP SDK 已验证 9 个工具发现；真实 ChatGPT 网页账号已完成 OAuth 授权与隔离样例工作区文件读取。真实客户端的写操作尚未在该隔离环境验收，其可用性也取决于客户端权限。

<a id="bearer-client"></a>

### 方式 B：静态 Bearer 客户端（VS Code 等，支持同机直连）

适用于同机使用，或当前账号尚未开放 ChatGPT 自定义 MCP 的情况。

- **同机地址**：`http://127.0.0.1:38782/mcp/workbench-bridge`
- **远程地址**：`https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge`
- **认证头**：`Authorization: Bearer <token>`，令牌取自 `.workbench/bridge.token`

将令牌保存在客户端密钥输入或环境变量中。三份凭据用途各自独立：`api-token` 仅限本机回环内部通信，`bridge.token` 用于 MCP 静态 Bearer 客户端，`ntfy.token` 用于手机通知。

以 VS Code 为例，可将以下配置写入工作区 `.vscode/mcp.json` 或个人 `mcp.json`（连接时 VS Code 会弹窗要求输入令牌；同机使用时把 `url` 改为上面的 `127.0.0.1` 地址）。参考 [VS Code MCP 配置文档](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)。

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "workbenchToken",
      "description": "ArvoBridge bridge token",
      "password": true
    }
  ],
  "servers": {
    "workbench": {
      "type": "http",
      "url": "https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge",
      "headers": {
        "Authorization": "Bearer ${input:workbenchToken}"
      }
    }
  }
}
```

确认客户端发现 9 个 ArvoBridge 工具后，同样可以先在对话里查看本机 Agent 与目标目录文件，再试一次只读任务。内嵌看图画廊和原生聊天附件上传取决于所用客户端的支持情况。

<a id="phone-notifications"></a>

## 4. 手机通知与远程审批（可选）

1. **安装 ntfy。** Android 可用 [F-Droid](https://f-droid.org/en/packages/io.heckel.ntfy/)、[Google Play](https://play.google.com/store/apps/details?id=io.heckel.ntfy) 或 [官方 APK](https://github.com/binwiederhier/ntfy-android/releases)。iPhone 使用 [App Store](https://apps.apple.com/us/app/ntfy/id1625396347)。
2. **添加订阅。** 点 **+**，主题填 `workbench` 或你的 `NTFY_TOPIC`。选择 **使用其他服务器**，填写隧道的 HTTPS 根地址。iOS 也可以先在设置中填写 **Default server**。
3. **添加认证。** App 提供 **Access Token** 时粘贴启动时所示 `ntfy.token` 文件的内容。若只有用户名和密码，用户名填 `workbench`，密码填同一份 `ntfy.token`。如果 App 单独管理用户，可到 **Settings → Users → Add user** 为同一个 HTTPS 地址添加用户。HTTP 检查覆盖了 Bearer 和 Basic，WebSocket 检查覆盖了 Basic。
4. **发测试通知。** 在已连接的对话里说「给手机发一条测试通知」，对应 `workbench_notifications(action: "test_push")`。先在 App 内确认消息，再锁屏或切到蜂窝网络测一次。

- **Android**：允许系统通知。F-Droid 和 Google Play 版连接自托管端点时均使用直连。如果只有打开 App 才能收到，检查后台数据、省电优化和厂商的后台运行限制。
- **iOS**：在 **设置 → 通知 → ntfy** 允许通知，同时检查专注模式和蜂窝数据。内置服务支持轮询。需要即时锁屏推送时，可另行部署[带 APNs/Firebase 上游的官方 ntfy](https://docs.ntfy.sh/config/#ios-instant-notifications)，通过 `WORKBENCH_NTFY_URL` 和对应凭据接入。
- **订阅失败**：`401/403` 先核对服务器地址、已保存用户和同一实例的 `ntfy.token`。找不到主题时核对 `NTFY_TOPIC`。连不上时在手机浏览器打开隧道的 `/health`。有 WebSocket 错误时检查代理是否转发升级请求。[ntfy 手机端指南](https://docs.ntfy.sh/subscribe/phone/)
- **摘要与审批**：进行中的通知优先显示当前阶段。在可信投递通道上设置 `WORKBENCH_PUSH_DISCLOSURE=detailed`，通知正文会包含最终结果和失败原因。从 ntfy 或对话打开一次性 `/a/` 链接可以查看命令、影响和提交审批。严格本机操作员模式（`WORKBENCH_STRICT_OPERATOR=1`）把审批移到回环页面，并关闭公网 `/a/` 和 `/f/`。

## 5. 故障排查

网关不输出逐条请求日志，排查时主要结合客户端报错、`/health` 返回值、`.workbench/.workbench-oauth/` 状态文件与隧道面板进行判断。

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| 打开同意页先出现隧道提示页 | ngrok 免费版对浏览器访问会插一层确认页 | 点一次 **Visit Site** 即可；MCP 与 OAuth 的机器请求不受影响 |
| `/health` 与 MCP 均返回 `403` | 公网 `Host` 未保留或允许的域名配置不一致 | 核对 `WORKBENCH_PUBLIC_BASE_URL` 和必要的 `GATEWAY_ALLOWED_HOSTS`，重启后复测 |
| `/health` 返回 `200`，但 MCP 返回 `403` | 代理路径或 HTTP 方法限制，或网关来源校验 | 先检查代理是否放行 MCP 所需请求；再用标准 MCP 客户端与不带 `Origin` 的 curl 对比，核对网关校验规则 |
| `401` 挑战里的 `resource_metadata` 指向 `127.0.0.1` | 缺少 `WORKBENCH_PUBLIC_BASE_URL` 或修改后未重启 | 补齐 `.env.local` 中的公网基地址并重启 ArvoBridge |
| 所有 OAuth 路径都返回 `404` | 请求的 `Host` 不是 OAuth 公布的公网域名 | 通过 `WORKBENCH_PUBLIC_BASE_URL` 对应域名访问；回环地址只服务静态 Bearer |
| 同域名下 `401`/`404` 交替、工具调用时好时坏 | 同一个静态域名上同时挂了多条隧道，流量被分摊到不同后端 | 一个域名只保留一条隧道；切换实例前先关闭或摘除旧隧道 |
| 同意页提交返回 `403` | 页面来源校验失败或访问域名与配置不一致 | v0.5.0 已将同意页改为 `Referrer-Policy: same-origin`；若仍失败，核对浏览器实际域名与 `WORKBENCH_PUBLIC_BASE_URL` 完全一致 |
| 换取令牌返回 `invalid_target` | 请求里的 `resource` 不是完整的 `https://<域名>/mcp/workbench-bridge` | 在客户端填写完整 MCP 地址，令牌严格绑定到该资源 |
| 同一个授权码第二次换不出令牌 | OAuth 授权码仅限一次性使用 | 属正常行为，从客户端重新发起授权即可 |
| 切换后端时旧 ngrok 进程无法直接结束 | 旧 agent 由其他账户或管理员权限启动 | 通过本地 ngrok Agent API 查看与管理隧道（默认 `http://127.0.0.1:4040/api/tunnels`，以实际配置为准），具体操作参照 ngrok 文档 |

## 6. 日常运行、升级与平台范围

- **进程运行**：ArvoBridge 与 HTTPS 隧道分开运行。域名若发生变更，需同步更新 `.env.local`、重启 ArvoBridge，并更新客户端与 `ntfy` 中的地址。
- **平滑升级**：等待运行中的任务与待审批项结束，停止 ArvoBridge，更新代码并重新执行 `npm ci` 与 `npm start`。若工具定义有变化，在 MCP 客户端里刷新一次工具列表。升级时保留原状态目录与各份独立凭据。
- **平台范围**：本轮完整安装、自动化测试与公网 OAuth 验收均在 Windows 与 Node.js 24 下完成。文中已提供对应的 POSIX 命令，macOS 与 Linux 的服务常驻及公网路由需在目标机器上实际验证。

<a id="web-adapters"></a>

## 7. 可选扩展：网页 Agent 适配器与 Python 提取器

### ChatGPT / Gemini 网页适配器（实验性）

这项能力通过浏览器自动化复用本机已登录的 ChatGPT 或 Gemini 网页会话，与第 3 节的 ChatGPT 自定义 MCP 接入方向相反。它直接操作网页而非官方 API，可用性会随页面改动、风控策略和平台条款变化；如果部署中额外经过了反向代理，请一并评估代理路径与相关服务条款。不开启该功能时，本机 Agent 调度完全独立运行。

启用 CDP 模式前，准备：
1. 本机可被 ArvoBridge 发现的 `playwright-core` 和兼容的 `webask.mjs`（默认路径为 `~/.ai-browser-bridge/webask.mjs`，可用 `WORKBENCH_PLAYWRIGHT` 和 `WEBASK_SCRIPT` 指定）。
2. 用专用浏览器配置启动 Chrome 调试端口并保持在回环地址（默认 `WEBASK_PORT=9222`），先在该浏览器中完成网页登录。
3. 在 `.env.local` 设置 `WORKBENCH_WEB_CDP=1` 并重启 ArvoBridge。

已知限制：旧 `webask` 路径能力较窄；网页任务可能触发平台拒绝；网页回复的重新生成、编辑历史回复以及显式调用网页端 Skill 暂不在本版本接口内。

### 可选 Python 文档提取器

纯文本读取和原件传输由 Node.js 处理。XLSX 和 PPTX 提取使用 Python 3 标准库。提取 PDF、DOCX 或缩放大图时，可运行 `python -m pip install pypdf python-docx pillow`。如需指定环境，将 `WORKBENCH_PYTHON` 指向其中的 Python 可执行文件。
