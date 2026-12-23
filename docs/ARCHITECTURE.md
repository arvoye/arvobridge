# Architecture and compatibility / 架构与兼容性

`npm start` runs two listeners in a single Node.js process. The edge gateway listens on loopback port `38782` by default—handling MCP authentication, tool translation, private ntfy, and temporary approval/file links. The execution service (daemon) on `38781` holds project and task state, enforces workspace concurrency, and talks to native agent runtimes. For remote access, forward only the gateway port over HTTPS.

## Agent adapters

Exact capabilities depend on each agent's installed version and runtime. Check the live catalog via `workbench_overview` or inspect [the capability definitions](../src/harness-capabilities.mjs).

| Agent | Runtime and native sessions | ArvoBridge turn controls and inputs | Quota source |
| --- | --- | --- | --- |
| Codex | App Server, resume and fork | Native steering and interrupt, local images, skills, review, and per-turn fast mode | App Server rate limits |
| Antigravity (AGY) | ACP, resume and fork when available | Native steering and cancel, local images, and installed slash commands | Read-only `agy usage --json` (`>= 1.5.22`, zero inference) with 3-min cache / 30-min SWR |
| DeepSeek Harness (DSH) | ACP, native history and resume where supported | Queues follow-ups when native steering is unavailable | Optional read-only balance and local ledger |
| Custom ACP | Configured via `WORKBENCH_CONFIG`, invoked through local REST | Depends on advertised ACP capabilities | Agent-specific |

## MCP and loopback HTTP

Connect MCP clients to `/mcp/workbench-bridge` over Streamable HTTP. Nine tools are advertised by default (including one app-only asset tool); enabling optional Windows maintenance adds five more.

| MCP tools | Role |
| --- | --- |
| `workbench_overview`, `workbench_sessions` | Inspect agents, projects, and sessions; resume, import, or fork where supported |
| `workbench_dispatch`, `workbench_poll`, `workbench_control` | Dispatch and monitor tasks, handle approvals/questions, set defaults, or manage shared project todos |
| `workbench_notifications` | List and acknowledge notifications, check delivery status, or send a labeled test push |
| `workbench_file`, `workbench_preview`, `workbench_preview_asset` | Workspace file exchange, MCP Apps inline gallery, and on-demand gallery asset reads |
| `workbench_shell`, `workbench_shell_io`, `workbench_read_file`, `workbench_list_dir`, `workbench_apply_patch` | Optional Windows maintenance tools bridged to Coding Tools MCP via local MCPHub (off by default) |

The local execution service requires the separate `api-token` as a Bearer credential. Common REST routes:

| Routes | Role |
| --- | --- |
| `GET /api/overview`, `GET /api/projects`, `GET /api/inbox` | Agents, registered projects, and active work |
| `POST /api/tasks`, `GET /api/tasks/:id`, `GET /api/tasks/:id/events` | Dispatch and inspect task state or resumable event streams |
| `POST /api/tasks/:id/steer`, `/approve`, `/answer`, `/cancel` | Live task controls, subject to runtime and approval mode |
| `GET /api/sessions`, `POST /api/sessions/import`, `POST /api/sessions/:id/fork` | Session discovery, import, and native branching |
| `GET /api/notifications`, `GET /api/events`, `POST /api/notifications/test` | Notification inbox, event stream, and test push |
| `GET /api/files/list`, `POST /api/files/read`, `POST /api/files/preview-asset` | Workspace file and preview reads |

## Workspace access / 工作区访问

The execution service applies the same workspace and file-path checks after loopback API authentication, whether the gateway accepted a static Bearer token or an OAuth grant. When `WORKBENCH_PROJECT_ROOTS` is set, existing and new workspaces must resolve inside an allowed root—covering registered projects, session/task dispatch, attachments, file operations, and ticket targets. The state directory's built-in `scratch` workspace and generated `artifacts` remain internally accessible for temporary work and output review. Direct file reads do not require command approval; native agent processes follow their own runtime and OS permissions.

执行服务在回环 API 认证后统一校验工作区和文件路径（无论网关采用静态 Bearer 还是 OAuth 授权）。显式配置 `WORKBENCH_PROJECT_ROOTS` 时，已登记项目、会话与任务派发、附件、文件操作和票据目标都必须落在允许的根目录内。状态目录下的内置 `scratch` 工作区和生成的 `artifacts` 保留内部访问例外，用于临时任务与产物验收。直接读取文件不触发命令审批；原生 Agent 进程的权限由其运行时和操作系统控制。

[Workspace settings](../DEPLOYMENT.md#workspace-access) · [工作区设置](../DEPLOYMENT.zh-CN.md#workspace-access)

## Continuity

Use `handoff_mode: "inline"` or `"file"` for an explicit transfer. A tracked source ID alone can be a reference only. The receipt describes the visible window. With `workbench_sessions` action `read`, pass the receiving `session_id`, `task_id` and `handoff_range` containing the snapshot hash, message index, UTF-16 start and length (1–4000). Changed snapshots or workspace mismatches fail closed. The equivalent endpoint is `GET /api/sessions/:id/handoff`.

`GET /api/dispatch-receipt` looks up a request key. A missing receipt leaves delivery uncertain. JSON persists critical transitions immediately and coalesces progress updates over ten seconds. Shutting down flushes pending changes and aborts in-flight agent/quota probes. When an ACP prompt hits its idle or max-turn timeout, ArvoBridge requests `session/cancel`, closes stuck connections if cancel does not settle, and returns structured `ACP_PROMPT_TIMEOUT` diagnostics with `retry_safe: false`.

## Source and configuration

- `src/cli.js` starts and wires both listeners. `src/gateway/` holds the MCP bridge, OAuth, private ntfy, maintenance bridge, and ticket proxy. `src/server.mjs` and `src/workbench.mjs` implement the execution service and orchestration.
- `src/agents.mjs` connects to local CLIs. Edit the gallery in `src/ui/workbench-preview/` and rebuild `src/gateway/preview-app.html`.
- `WORKBENCH_CWD` sets the initial workspace; `WORKBENCH_PROJECT_ROOTS` optionally restricts direct workspace access; `WORKBENCH_DATA` sets the state directory (default `.workbench/`). Public URL and OAuth settings are independent of local agent logins.
- `WORKBENCH_CONFIG` can point to a JSON file with an `agents` array (`id`, `name`, `command`, and optional `args`), addressable via the local REST API.

[Deployment](../DEPLOYMENT.md) · [中文部署指南](../DEPLOYMENT.zh-CN.md) · [Configuration example](../.env.example) · [Build the preview](../CONTRIBUTING.md#rebuild-the-embedded-preview)
