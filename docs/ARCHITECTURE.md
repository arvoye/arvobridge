# Architecture and compatibility / 架构与兼容性

`npm start` runs two listeners in one Node.js process. The edge gateway listens on loopback port `38782` by default. It handles MCP authentication and tool translation, private ntfy, and temporary approval and file links. The daemon on `38781` holds project and task state, controls workspace concurrency, and talks to native agent runtimes. For remote access, forward the gateway port through HTTPS.

## Agent adapters

The capability set depends on the installed version and runtime. Read the actual catalog and status from `workbench_overview` or see [the capability definitions](../src/harness-capabilities.mjs).

| Agent | Runtime and native sessions | ArvoBridge turn controls and inputs | Quota source |
| --- | --- | --- | --- |
| Codex | App Server, resume and fork | Native steering and interrupt, local images, skills, review and per-turn fast mode | App Server rate limits |
| Antigravity (AGY) | ACP, resume and fork when available | Native steering and cancel, local images and installed slash commands | CLI quota snapshots with cache |
| DeepSeek Harness (DSH) | ACP, native history and resume where supported | ArvoBridge queues follow-ups when native steering is unavailable | Optional read-only balance and local ledger |
| Custom ACP | Configured with `WORKBENCH_CONFIG`, used through local REST | Depends on the advertised ACP capabilities | Agent-specific |
| ChatGPT / Gemini web | Experimental browser adapter with a signed-in session | Capabilities depend on active site and adapter mode | Check the provider UI |

## MCP and loopback HTTP

Connect clients to `/mcp/workbench-bridge` with Streamable HTTP. The nine advertised tools include one app-only asset tool.

| MCP tools | Role |
| --- | --- |
| `workbench_overview`, `workbench_sessions` | Inspect agents, projects and sessions. Resume, import or fork where supported |
| `workbench_dispatch`, `workbench_poll`, `workbench_control` | Dispatch and monitor tasks, handle input, set defaults or manage shared project todos |
| `workbench_notifications` | Read and acknowledge notifications and check or test delivery |
| `workbench_file`, `workbench_preview`, `workbench_preview_asset` | Files, MCP Apps gallery and gallery asset reads |

The local daemon expects the separate `api-token` as a Bearer credential. Common REST routes:

| Routes | Role |
| --- | --- |
| `GET /api/overview`, `GET /api/projects`, `GET /api/inbox` | Agents, registered projects and active work |
| `POST /api/tasks`, `GET /api/tasks/:id`, `GET /api/tasks/:id/events` | Dispatch and read task state or resumable event streams |
| `POST /api/tasks/:id/steer`, `/approve`, `/answer`, `/cancel` | Running-task actions, subject to runtime and approval mode |
| `GET /api/sessions`, `POST /api/sessions/import`, `POST /api/sessions/:id/fork` | Session discovery, import and native branching |
| `GET /api/notifications`, `GET /api/events`, `POST /api/notifications/test` | Notification inbox, event stream and test push |
| `GET /api/files/list`, `POST /api/files/read`, `POST /api/files/preview-asset` | Workspace file and preview reads |

## Workspace access / 工作区访问

The daemon applies the same project and file path checks after loopback API authentication, regardless of whether the gateway accepted a static Bearer token or an OAuth grant. With explicit WORKBENCH_PROJECT_ROOTS, existing and new workspaces must resolve inside an allowed root. This includes registered projects, session/task dispatch, attachment paths, file operations and ticket targets. The state directory's built-in scratch workspace and generated artifacts support temporary work and output review. A connected client can perform direct file reads without command approval. Native agent processes use their own runtime and OS permissions.

执行服务在认证后统一校验工作区和文件路径。显式配置 WORKBENCH_PROJECT_ROOTS 时，已登记项目、会话和任务派发、附件、文件和票据都遵循根目录限制。状态目录中的 scratch 和 artifacts 支持临时工作及产物验收。直接读取文件无需命令审批。原生 Agent 进程的权限由运行时和操作系统控制。

[Workspace settings](../DEPLOYMENT.md#workspace-access) · [工作区设置](../DEPLOYMENT.zh-CN.md#workspace-access)

## Source and configuration

- `src/cli.js` starts and connects the listeners. `src/gateway/` contains the MCP bridge, OAuth, ntfy and ticket proxy. `src/server.mjs` and `src/workbench.mjs` implement the daemon and orchestration.
- `adapters/` contains agent processes and optional web adapters. `src/ui/workbench-preview/` is the editable gallery source. The gateway serves the prebuilt HTML shipped with the source.
- `WORKBENCH_CWD` selects the initial workspace. `WORKBENCH_PROJECT_ROOTS` optionally limits direct workspace access. `WORKBENCH_DATA` selects a state directory, which defaults to the checkout's `.workbench/`. The public URL and OAuth settings are independent of local agent sign-ins.
- `WORKBENCH_CONFIG` may reference a JSON file with an `agents` array. A custom entry has `id`, `name`, `command` and optional `args`. Use the local REST API with that ID.

[Deployment](../DEPLOYMENT.md) · [中文部署指南](../DEPLOYMENT.zh-CN.md) · [Configuration example](../.env.example) · [Build the preview](../CONTRIBUTING.md#rebuild-the-embedded-preview)
