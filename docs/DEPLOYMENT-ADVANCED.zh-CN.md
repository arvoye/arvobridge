# ArvoBridge 进阶部署

[简明部署](../DEPLOYMENT.zh-CN.md) · [English](./DEPLOYMENT-ADVANCED.md)

<a id="workspace-details"></a>

## 工作区范围细节

- **默认模式：** 未设置 `WORKBENCH_PROJECT_ROOTS` 时，工作台会发现同级项目，也可接受已存在的绝对工作区路径。缺失的任务目录仅可在默认项目根目录内创建。
- **限制工作台的直接访问：** 将 `WORKBENCH_PROJECT_ROOTS` 设为一个或多个已存在的绝对目录。Windows 用分号分隔，macOS 和 Linux 用冒号分隔。把 `WORKBENCH_CWD` 指定的项目纳入范围。显式空值表示没有普通项目根。范围外的已登记项目保留在磁盘上，项目与任务工具无法访问。如启用人工项目创建，其允许新建的根目录也须在此范围内。
- **内部工作区和产物：** 状态目录下的内置 `scratch` 项目仍可使用。文件和附件工具可以访问工作台生成的 `artifacts`。启用范围限制后，新建的隔离 Git worktree 位于选定项目的 `.workbench-worktrees/` 下，且 Git 仓库根目录也须在范围内。

执行服务按解析后的工作区和目标路径核对范围。Agent 进程的访问权限由其运行时和操作系统控制。使用 Full 权限的 Agent 仍可访问其操作系统账号能够访问的其他文件。

<a id="https-checks"></a>

## HTTPS 检查与备选隧道

在本机运行 `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` 可保存账号令牌。以下示例请换成实际域名和网关端口。

接着验证公网可达性与认证拦截（Windows PowerShell 请将 `curl` 换成 `curl.exe`）：

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

正常结果：`/health` 返回 `200`，无令牌的 MCP 请求返回 `401`。启用 OAuth 时，响应头里的 `resource_metadata` 应指向同一个 HTTPS 域名。若两个端点均返回 `403`，先核对代理是否保留公网 `Host` 及配置域名是否一致；若仅 MCP 返回 `403`，检查代理的路径与方法限制，以及网关的 `Origin` 校验。

同机 ngrok Agent 直接连接 `127.0.0.1:38782` 时，可设置 `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1`，让 OAuth 按客户端 IP 限流。此选项默认关闭。仅在直连的可信本机代理会追加或覆盖真实客户端地址时启用，并保持网关绑定 `127.0.0.1`。该设置只作用于 OAuth 限流。[ngrok 转发头说明](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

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

<a id="oauth-revocation"></a>

## 撤销 OAuth 授权

**授权管理与撤销**：`.workbench/.workbench-oauth/` 目录保存 OAuth 状态，请保持私有且跨升级保留。若要撤销全部 OAuth 授权，停止 ArvoBridge 后删除状态目录下的 `.workbench-oauth/oauth-state.json`，重启并在 ChatGPT 里重新创建连接。如 `owner.key` 泄露，可单独更换。启用 OAuth 不会影响已有的静态 Bearer 客户端。

<a id="vs-code"></a>

## VS Code Bearer 示例

以 VS Code 为例，可将以下配置写入工作区 `.vscode/mcp.json` 或个人 `mcp.json`（连接时 VS Code 会弹窗要求输入令牌；同机使用时把 `url` 改为简明部署中的同机地址）。参考 [VS Code MCP 配置文档](https://code.visualstudio.com/docs/agents/reference/mcp-configuration)。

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

## 手机后台通知和审批

- **Android**：允许系统通知。F-Droid 和 Google Play 版连接自托管端点时均使用直连。如果只有打开 App 才能收到，检查后台数据、省电优化和厂商的后台运行限制。
- **iOS**：在 **设置 → 通知 → ntfy** 允许通知，同时检查专注模式和蜂窝数据。内置服务支持轮询。需要即时锁屏推送时，可另行部署[带 APNs/Firebase 上游的官方 ntfy](https://docs.ntfy.sh/config/#ios-instant-notifications)，通过 `WORKBENCH_NTFY_URL` 和对应凭据接入。
- **订阅失败**：`401/403` 先核对服务器地址、已保存用户和同一实例的 `ntfy.token`。找不到主题时核对 `NTFY_TOPIC`。连不上时在手机浏览器打开隧道的 `/health`。有 WebSocket 错误时检查代理是否转发升级请求。[ntfy 手机端指南](https://docs.ntfy.sh/subscribe/phone/)
- **摘要与审批**：进行中的通知优先显示当前阶段。在可信投递通道上设置 `WORKBENCH_PUSH_DISCLOSURE=detailed`，通知正文会包含最终结果和失败原因。从 ntfy 或对话打开一次性 `/a/` 链接可以查看命令、影响和提交审批。严格本机操作员模式（`WORKBENCH_STRICT_OPERATOR=1`）把审批移到回环页面，并关闭公网 `/a/` 和 `/f/`。

## 故障排查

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

## 日常运行、升级与平台范围

- **进程运行**：ArvoBridge 与 HTTPS 隧道分开运行。域名若发生变更，需同步更新 `.env.local`、重启 ArvoBridge，并更新客户端与 `ntfy` 中的地址。
- **平滑升级**：等待运行中的任务与待审批项结束，停止 ArvoBridge，更新代码并重新执行 `npm ci` 与 `npm start`。若工具定义有变化，在 MCP 客户端里刷新一次工具列表。升级时保留原状态目录与各份独立凭据。
- **平台范围**：本轮完整安装、自动化测试与公网 OAuth 验收均在 Windows 与 Node.js 24 下完成。文中已提供对应的 POSIX 命令，macOS 与 Linux 的服务常驻及公网路由需在目标机器上实际验证。

<a id="web-adapters"></a>

## 可选扩展：网页 Agent 适配器与 Python 提取器

网页执行 Agent 和自动 Council 已归档，默认关闭。保留历史和实现。确需恢复时，在执行服务和网关同时设置 `WORKBENCH_ARCHIVED_FEATURES=1`，获准重启后刷新宿主工具定义。本机原生 Agent、普通并行派发、续接和交接默认可用。

### ChatGPT / Gemini 网页适配器（实验性）

这项能力通过浏览器自动化复用本机已登录的 ChatGPT 或 Gemini 网页会话，与[简明部署](../DEPLOYMENT.zh-CN.md#chatgpt-oauth)里的 ChatGPT 自定义 MCP 接入方向相反。它直接操作网页而非官方 API，可用性会随页面改动、风控策略和平台条款变化；如果部署中额外经过了反向代理，请一并评估代理路径与相关服务条款。不开启该功能时，本机 Agent 调度完全独立运行。

启用 CDP 模式前，准备：
1. 本机可被 ArvoBridge 发现的 `playwright-core` 和兼容的 `webask.mjs`（默认路径为 `~/.ai-browser-bridge/webask.mjs`，可用 `WORKBENCH_PLAYWRIGHT` 和 `WEBASK_SCRIPT` 指定）。
2. 用专用浏览器配置启动 Chrome 调试端口并保持在回环地址（默认 `WEBASK_PORT=9222`），先在该浏览器中完成网页登录。
3. 在 `.env.local` 设置 `WORKBENCH_WEB_CDP=1` 并重启 ArvoBridge。

已知限制：旧 `webask` 路径能力较窄；网页任务可能触发平台拒绝；网页回复的重新生成、编辑历史回复以及显式调用网页端 Skill 暂不在本版本接口内。

### 可选 Python 文档提取器

纯文本读取和原件传输由 Node.js 处理。XLSX 和 PPTX 提取使用 Python 3 标准库。提取 PDF、DOCX 或缩放大图时，可运行 `python -m pip install pypdf python-docx pillow`。如需指定环境，将 `WORKBENCH_PYTHON` 指向其中的 Python 可执行文件。
<a id="notification-recovery"></a>

## 通知补收与保留

v0.5.1 开发版最多保留 64 条待投递的重要 ntfy 通知，最长 12 小时，受操作实际期限与有限重试次数约束。内置接收端最多保留 200 条消息，最长 12 小时。私有内置接收端支持稳定回执键，外部 ntfy 可能忽略该字段。仅在可信私有频道中打开链接，离线补收使用上一次收到的消息 ID。只读详情复用现有有界通知记录。已处理或过期的审批和提问无法通过旧链接继续。

排查时分别查看发送状态、接收端 /v1/health、手机订阅与 VPN 路径，以及锁屏结果。HTTP 回执确认服务器接收。持续故障记入本机通知并可由其他已配置频道提醒；私有频道重新确认接收后可报告恢复。无需额外监控进程或模型请求。

## 对话回执

查询进度时，保存 `next_seq` 并在下一次查询作为 `after_seq` 传入。事件页为空时也应查看当前任务快照。

ArvoBridge 为原地追加和排队指令提供结构化回执。宿主支持时，派发、控制、设置与待办默认使用简洁原生卡片或表格。排队表示已接受等待执行。任务卡按当前状态提供一两项操作，例如查询对应任务、查看成果或打开审批。对话宿主选择原生控件或短指令，操作沿用现有授权。

<a id="optional-bridge-maintenance"></a>

## Windows 可选 Bridge 维护

维护工具使用已有认证 MCP URL，默认关闭，严格人工审批模式不提供。在现有本机 MCPHub 注册内部 stdio 服务 `workbench-maintenance`。使用安装了 Coding Tools MCP 0.5.0 的 Python，参数为 `-m coding_tools_mcp --stdio --workspace <绝对工作区> --permission-mode safe`。设置 `startOnDemand: true` 和适当的 `idleTimeoutMs`，例如 30000。服务留在本机 Hub。

如果 MCPHub 以 Windows 服务账户运行，Python 的绝对路径和虚拟环境所引用的底层解释器都要让**该服务账户**可执行。PATH 也应使用该账户可访问的目录。如果 MCPHub 覆盖子进程 PATH，在启动命令中先设置服务可用的 PATH，再加载 Python 模块。用目录查询和一条只读命令分别验证。用户目录中的运行状态及控制脚本仍由其所属账户操作。

Bridge 网关设置 `WORKBENCH_MAINTENANCE=1`、`WORKBENCH_MAINTENANCE_ROOT` 为相同工作区，以及 `WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE` 为现有 Hub 凭据文件。Hub 在回环地址监听，默认 18767。需要普通 PowerShell 脚本、Shell 表达式或本地开发网络时，可在 Hub 启动参数和网关 `WORKBENCH_MAINTENANCE_PERMISSION_MODE` 同时选用上游 `trusted` 档位。Bridge 会在调用前核对上游工作区与档位。

获准重新加载网关后刷新原宿主工具定义。可试 `workbench_shell(cmd="echo ARVOBRIDGE_OK", workdir=".")`、`workbench_read_file(path="README.md")` 或 `workbench_list_dir(path=".")`。经授权的补丁用 `workbench_apply_patch`。命令仍在运行时，用 `workbench_shell_io` 传原 `command_id` 与空 `chars` 回读。命令 ID 属于 Hub 当前的 Python 进程，需要在空闲回收前轮询。

命令遵守上游策略，直接文件工具使用配置工作区。Windows 子 Shell 没有 OS 文件系统沙箱。文件写入、运行已有服务控制脚本等副作用由宿主核对授权。分体部署只有执行服务离线时仍可使用。网关、Hub 或隧道故障时使用现有本机维护路径。

## 使用 Gemini 规划

使用 Gemini 规划时，可先在 Developer Mode 接入现有已认证的 HTTPS MCP 端点。派发前核对初始化、固定工具定义和只读状态。账号、OAuth 和界面渲染需要客户端验收。[Gemini Developer Mode](https://developers.google.com/connected-apps/mcp/dev-mode)
