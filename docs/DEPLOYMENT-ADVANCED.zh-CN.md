# ArvoBridge 进阶部署

[简明部署](../DEPLOYMENT.zh-CN.md) · [English](./DEPLOYMENT-ADVANCED.md)

<a id="workspace-details"></a>

## 工作区范围细节

- **默认模式**：未设置 `WORKBENCH_PROJECT_ROOTS` 时，ArvoBridge 会发现同级项目，也接受已存在的绝对工作区路径；缺失的任务目录仅在默认项目根目录内创建。
- **限制直接访问**：将 `WORKBENCH_PROJECT_ROOTS` 设为一个或多个已存在的绝对目录（Windows 用 `;` 分隔，macOS / Linux 用 `:` 分隔），并把 `WORKBENCH_CWD` 纳入其中。显式设为空值表示不允许普通项目根。范围外的已登记项目保留在磁盘上，但项目与任务工具无法访问。若启用受管项目创建，其允许新建的根目录也须在范围内。
- **内部例外**：状态目录下的内置 `scratch` 工作区仍可使用，文件和附件工具仍可访问生成的 `artifacts`。启用范围限制后，新建的隔离 Git worktree 位于 `<项目>/.workbench-worktrees/`，且 Git 仓库根目录也须在范围内。

执行服务在认证后统一校验解析后的工作区和目标路径。Agent 进程自身的访问权限仍由其运行时和操作系统控制——Full 权限的 Agent 仍能访问其系统账号可读写的其他文件。

<a id="https-checks"></a>

## HTTPS 检查与备选隧道

在本机运行 `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` 保存令牌。以下示例请替换为实际域名和网关端口。

验证公网可达性与认证拦截（Windows PowerShell 请用 `curl.exe`）：

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

正常情况下 `/health` 返回 `200`，无令牌 MCP 请求返回 `401`。启用 OAuth 时，响应头中的 `resource_metadata` 应指向同一个 HTTPS 域名。若两处均返回 `403`，检查代理是否保留公网 `Host` 且与 `WORKBENCH_PUBLIC_BASE_URL` 完全一致；若仅 MCP 返回 `403`，检查代理的路径/方法限制及网关 `Origin` 校验。

同机 ngrok Agent 直连 `127.0.0.1:38782` 时，可设置 `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1`（默认关闭），让 OAuth 按客户端 IP 限流。仅在网关绑定 `127.0.0.1` 且前置可信本机代理会追加或覆盖真实客户端 IP 时启用，该设置仅作用于 OAuth 限流。[ngrok 转发头说明](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

### 其他备选 HTTPS 方案

以下方案按标准反向代理要求给出，**尚未在本版本完成公网 OAuth 全链路实机验收**；转发目标均为 `http://127.0.0.1:38782`：

- **Cloudflare Named Tunnel**：在 Cloudflare Zero Trust 创建具名隧道，将 Public Hostname 指向 `http://127.0.0.1:38782`，适合长期绑定自有域名。
- **Tailscale Funnel**：在已接入 Tailscale 的机器上运行 `tailscale funnel 38782`。
- **自托管 Caddy / Nginx**：将域名反向代理至 `127.0.0.1:38782`，保留原始 `Host` 头并关闭流式响应缓冲。Caddy 示例：

  ```caddyfile
  workbench.example.com {
    reverse_proxy 127.0.0.1:38782
  }
  ```

- **仅作临时连通性测试（Cloudflare Quick Tunnel）**：`cloudflared tunnel --url http://127.0.0.1:38782`。Quick Tunnel 随进程退出关闭、重启即换域名，且[不支持 SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)，不能用于完整远程或 OAuth 工作流。

<a id="oauth-revocation"></a>

## 撤销 OAuth 授权

`.workbench/.workbench-oauth/` 保存 OAuth 状态，请保持私有并跨升级保留。如需在本地撤销全部 OAuth 授权：

1. 停止 ArvoBridge。
2. 删除状态目录下的 `.workbench-oauth/oauth-state.json`。
3. 重启 ArvoBridge，并在 ChatGPT 中重新创建连接以注册新客户端。

若 `owner.key` 泄露，可单独更换。启用或撤销 OAuth 均不影响静态 Bearer 客户端。

<a id="vs-code"></a>

## VS Code Bearer 示例

将以下配置写入工作区 `.vscode/mcp.json` 或个人 `mcp.json`（连接时 VS Code 会弹窗要求输入令牌；同机使用时将 `url` 改为 `http://127.0.0.1:38782/mcp/workbench-bridge`）。参考 [VS Code MCP 配置文档](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)。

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

<a id="phone-details"></a>

## 手机后台通知与审批

- **Android**：允许系统通知。F-Droid 与 Google Play 版本连接自托管服务时均使用直连。若只有打开 App 才能收到，请检查后台数据、省电优化及厂商后台限制。
- **iOS**：在 **设置 → 通知 → ntfy** 允许通知，同时检查专注模式和蜂窝数据。内置服务支持轮询。若需在官方 iOS App 上即时收到后台推送，可另行部署私有 ntfy 服务，将其 [`upstream-base-url` 设为 `https://ntfy.sh`](https://docs.ntfy.sh/config/#ios-instant-notifications)，再用 `WORKBENCH_NTFY_URL` 及对应凭据接入自己的私有服务。
- **订阅失败**：`401/403` 先核对服务器地址、已保存用户名及当前实例的 `ntfy.token`；找不到主题时核对 `NTFY_TOPIC`；连不上时在手机浏览器访问隧道 `/health`；出现 WebSocket 错误则检查代理是否转发升级请求。[ntfy 手机端指南](https://docs.ntfy.sh/subscribe/phone/)
- **摘要与审批**：进行中的通知优先展示当前阶段。在可信投递通道上设置 `WORKBENCH_PUSH_DISCLOSURE=detailed`，通知正文会包含最终结果和失败原因。从 ntfy 或对话打开一次性 `/a/` 链接即可查看命令、影响并提交审批。严格本机操作员模式（`WORKBENCH_STRICT_OPERATOR=1`）会将审批锁定在回环页面，并关闭公网 `/a/` 和 `/f/` 路由。

## 故障排查

网关不输出逐条请求日志，排查时主要结合客户端报错、`/health` 返回值、`.workbench/.workbench-oauth/` 状态文件与隧道面板判断。

| 现象 | 常见原因 | 处理方式 |
| --- | --- | --- |
| 打开同意页先出现隧道提示页 | ngrok 免费版对浏览器访问会插一层确认页 | 点一次 **Visit Site** 即可；MCP 与 OAuth 机器请求不受影响 |
| `/health` 与 MCP 均返回 `403` | 代理丢弃了公网 `Host` 头，或域名配置不一致 | 让代理保留 `Host`，核对 `WORKBENCH_PUBLIC_BASE_URL` / `GATEWAY_ALLOWED_HOSTS` 并重启复测 |
| `/health` 返回 `200`，但 MCP 返回 `403` | 代理路径/HTTP 方法限制，或网关 `Origin` 校验拦截 | 检查代理是否放行 MCP 请求；用标准 MCP 客户端与不带 `Origin` 的 `curl` 对比排查 |
| `401` 挑战里的 `resource_metadata` 指向 `127.0.0.1` | 未配置 `WORKBENCH_PUBLIC_BASE_URL` 或修改后未重启 | 补齐 `.env.local` 中的公网基地址并重启 ArvoBridge |
| 所有 OAuth 路径均返回 `404` | 请求的 `Host` 不是 OAuth 公布的公网域名 | 通过 `WORKBENCH_PUBLIC_BASE_URL` 对应域名访问；回环地址仅服务静态 Bearer |
| 同域名下 `401`/`404` 交替、调用时好时坏 | 同一个静态域名同时挂了多条隧道，流量被分摊到不同后端 | 每个域名只保留一条隧道；切换实例前先停掉旧隧道 |
| 同意页提交返回 `403` | 来源校验失败或浏览器域名与配置不一致 | v0.5.0 已改为 `Referrer-Policy: same-origin`；若仍失败，确认浏览器域名与 `WORKBENCH_PUBLIC_BASE_URL` 完全一致 |
| 换取令牌返回 `invalid_target` | 请求中的 `resource` 不是完整的 `https://<域名>/mcp/workbench-bridge` | 在客户端填写完整 MCP 地址，令牌严格绑定到该资源 |
| 同一个授权码第二次换不出令牌 | OAuth 授权码仅限一次性使用 | 属正常行为，从客户端重新发起授权即可 |
| 切换后端时旧 ngrok 进程无法结束 | 旧进程由其他账户或管理员权限启动 | 通过本机 ngrok Agent API（默认 `http://127.0.0.1:4040/api/tunnels`）查看并管理隧道 |
| ACP 任务以 `ACP_PROMPT_TIMEOUT` 结束（`retry_safe: false`） | 等待 ACP Agent 期间触发静默或单轮上限超时（已请求 `session/cancel`） | 先核查会话历史与 `git status` 再决定是否续接，切勿盲目重跑；如确需更长静默窗口，可在 `.env.local` 调整 `WORKBENCH_ACP_IDLE_TIMEOUT_MS` 或 `WORKBENCH_TURN_MAX_MS` |
| AGY 额度返回 `QUOTA_UNSUPPORTED` | 本机 AGY CLI 低于 `1.5.22`，不支持只读 `agy usage --json` | 升级 AGY CLI 至 `>= 1.5.22` 以启用零推理额度查询；不影响 AGY 正常派发与执行 |

## 日常运行、升级与平台范围

- **独立进程**：ArvoBridge 与 HTTPS 隧道分开运行。公网域名变更后，需同步更新 `.env.local`、重启 ArvoBridge，并更新 MCP 客户端与 `ntfy` 中的地址。
- **平滑升级与回滚**：等活跃任务和待审批项结束后停止 ArvoBridge，拉取更新，重新执行 `npm ci` 和 `npm start`。从 `v0.7.0` 升级至 `v0.8.0` 保留原状态目录、凭据及 MCP 工具定义；若从 `v0.6.x` 或更早版本升级，请在 MCP 客户端里刷新一次工具列表。如需回滚，停止服务后切回旧标签（如 `git checkout v0.7.0`），运行 `npm ci` 并重启即可。
- **平台范围**：完整安装检查、自动化测试与公网 OAuth 验收均在 Windows / Node.js 24 下完成。文中提供对应 POSIX 命令，macOS 与 Linux 的后台常驻及公网路由需在目标设备实测。

## 可选 Python 文档提取器

纯文本读取与原件传输由 Node.js 直接处理；XLSX 与 PPTX 提取使用 Python 3 标准库；如需提取 PDF、DOCX 或缩放大图，运行 `python -m pip install pypdf python-docx pillow`。如需指定特定环境，用 `WORKBENCH_PYTHON` 指向该 Python 可执行文件。

<a id="notification-recovery"></a>

## 通知补收与保留

- **保留上限**：v0.6.0+ 最多保留 64 条待投递的重要 ntfy 通知、最长 12 小时（受操作实际期限与有限重试次数约束）。内置接收端最多保留 200 条消息、最长 12 小时。
- **去重与链接**：私有内置接收端支持稳定回执键（外部 ntfy 服务器可能忽略该字段）。请仅在可信私有频道中打开链接，离线补收沿用上一次收到的消息 ID。只读详情复用有界通知历史；已处理或过期的审批和提问无法通过旧链接继续。
- **排障思路**：分别核对发送状态、接收端 `/v1/health`、手机订阅与 VPN 路径，以及锁屏送达结果。HTTP 回执确认服务器已接收；持续故障会记入本机通知并可通过其他已配置频道提醒，私有频道恢复接收后会回报恢复——无需额外监控进程或模型调用。

## 对话回执

- 仅查状态时向 `workbench_poll` 传 `task_id` 与 `detail: "status"`。派发超时后可单传原 `client_request_id` 查回执。查不到时先核对原会话，避免重复发送。
- 手机端可处理明确的无字段 MCP 确认请求。含字段、网址或无法确认格式的请求请回原会话处理。
- **进度轮询**：保存返回的 `next_seq`，下次查询时作为 `after_seq` 传入；即使事件页为空，也应检查当前任务快照。
- **卡片与回执**：ArvoBridge 为运行中追加指令和排队指令返回结构化回执（排队回执表示已受理等待执行，而非已执行）。在兼容宿主中，派发、控制、设置与待办默认以紧凑原生卡片或表格呈现；任务卡按当前状态提供一两项快捷操作（如查进度、看成果或打开审批），沿用现有授权边界。

<a id="optional-bridge-maintenance"></a>

## Windows 可选 Bridge 维护

维护工具复用已有认证 MCP URL，默认关闭，严格人工审批模式下不可用。

1. **在本机 MCPHub 注册**：注册名为 `workbench-maintenance` 的内部 stdio 服务，使用装有 Coding Tools MCP 0.5.0 的 Python，参数为 `-m coding_tools_mcp --stdio --workspace <绝对工作区> --permission-mode safe`，并设置 `startOnDemand: true` 与合适的 `idleTimeoutMs`（如 `30000`）。服务保留在本机 Hub。
2. **Windows 服务账户注意**：若 MCPHub 以 Windows 服务账户运行，Python 绝对路径及虚拟环境指向的底层解释器都必须对该服务账户可执行，`PATH` 也应只包含该账户可访问的目录。若 MCPHub 会覆盖子进程 `PATH`，在启动命令中先设置服务可用 `PATH` 再加载 Python 模块。完成后分别用目录列表和一条只读命令验证；用户目录中的状态与控制脚本仍需由所属账户操作。
3. **在 Bridge 网关启用**：设置 `WORKBENCH_MAINTENANCE=1`、`WORKBENCH_MAINTENANCE_ROOT`（与上述工作区一致）及 `WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE`（现有 Hub 凭据文件；Hub 默认监听回环端口 `18767`）。如需运行普通 PowerShell 脚本、Shell 表达式或本机开发网络，同时将 Hub 启动参数与网关 `WORKBENCH_MAINTENANCE_PERMISSION_MODE` 设为 `trusted`。Bridge 在每次调用前都会核对上游工作区与权限档位。
4. **重载与验证**：获准重载网关后，在宿主里刷新工具定义。可测试 `workbench_shell(cmd="echo ARVOBRIDGE_OK", workdir=".")`、`workbench_read_file(path="README.md")` 或 `workbench_list_dir(path=".")`；经授权的补丁用 `workbench_apply_patch`。命令仍在运行时，在 Hub 空闲回收前用 `workbench_shell_io` 传入原 `command_id` 与空 `chars` 回读输出。

命令遵守上游策略，直接文件工具限定在配置的工作区内；Windows 子 Shell 无 OS 级文件系统沙箱，文件写入或运行服务控制脚本等副作用需在宿主确认授权。分体部署下仅执行服务离线时维护工具仍可用；网关、Hub 或隧道故障时请走本机常规维护路径。
