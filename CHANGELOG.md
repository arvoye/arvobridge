# Changelog

`v0.5.0` is the first public release of ArvoBridge. Entries for `0.3.0` and `0.4.0` summarize earlier internal development milestones for historical context.

## Unreleased

- Add opt-in native Shell, file reading, directory listing and patch tools to the existing Bridge MCP connection through Coding Tools MCP and an on-demand local MCPHub.

- Use caller-owned task cursors and preserve the current stage in the compact inbox.
- Rework mobile notification details around stage updates, delivery and the current action. Show context usage and key metrics up front, with grouped files, original text and extended activity on demand. Share the visual treatment and submission feedback across approvals and questions.
- Archive browser execution and automatic Council behind `WORKBENCH_ARCHIVED_FEATURES`. Local parallel dispatch and handoffs remain available.

- Specify native host cards for task control, steering, configuration and to-dos. Steering receipts distinguish a live insertion from queued work. Task cards offer state-specific follow-up actions with the current task ID.
- Preserve per-agent project notification settings without changing the project’s default Agent.
- Respect saved service notification preferences during Windows idle restarts.
- Preserve existing ntfy history when the history file temporarily cannot be read at startup.

- v0.5.1 candidate: private ntfy acknowledges after persistence and reuses message IDs on retry. Important notices get bounded recovery, while finished tasks suppress late progress and expired actions are dropped.
- Added mobile read-only notification details, compatible Agent question replies, one-time action confirmation, and a labeled onboarding test. Added recommended settings and periodic/event/hybrid progress, with saved preferences preserved.
- Matched attachment metadata to file deadlines and bounded slow HTTP/WS subscriber queues.

- Documented measured v0.5.0 idle memory and CPU on Windows in both READMEs and the [performance note](./docs/PERFORMANCE.md).

## 0.5.0 — First Public Release

ArvoBridge is the public name for the project developed internally as Personal AI Workbench.

### Built-in OAuth and Standalone Authentication
- **Single-owner OAuth on the existing HTTPS endpoint**: Added opt-in OAuth (`WORKBENCH_OAUTH=1`) to the standalone edge gateway with Dynamic Client Registration (DCR), PKCE (`S256`), exact MCP resource binding, rotating refresh tokens, and local revocation stored in a separate state directory. Static Bearer authentication remains available alongside OAuth.
- **Loopback proxy deployments**: A directly connected trusted tunnel can opt in to client-IP rate limits on OAuth endpoints. Public approvals open directly from chat and notification links, with same-origin submission checks.
- **Checkout-local state**: The foreground stack, split services and optional Windows daemon controller share a checkout-local default state directory. The controller manages only its own daemon.
- **Startup configuration and preview build source**: Applied optional web runtime settings from `.env.local` at startup, and included editable source files and build instructions for the embedded preview bundle (`src/ui/workbench-preview/`).

- **Explicit workspace scope**: Unset project roots preserve trusted-owner multi-project access. Setting WORKBENCH_PROJECT_ROOTS applies a canonical path limit to project selection, file operations, attachments and dispatch in the daemon.
- **Isolated smoke**: The smoke command starts a separate process with temporary loopback settings, credentials and storage. Use doctor for local Agent CLI discovery.
- **GitHub source release**: The package is marked private. The source checkout and GitHub Release contain the lockfile for installation with npm ci.

### Embedded MCP Apps Artifact Preview
- **9-tool MCP bridge with on-demand gallery**: Added `workbench_preview` and app-only `workbench_preview_asset` (`visibility: ["app"]`) backed by prebuilt `src/gateway/preview-app.html` (`text/html;profile=mcp-app`) registered on `@modelcontextprotocol/server`.
- **Interactive gallery controls**: Supports persistent inline stage sizing, pinch/double-tap zoom, pan and swipe navigation, local pin-point coordinate annotations, on-demand full-resolution loading, and live focus sync (`updateModelContext` / `setWidgetState`) so design feedback stays tied to the active file and source session.
- **Cross-origin inline media headers**: Updated `src/gateway/ticket-proxy.js` to forward `Cross-Origin-Resource-Policy: cross-origin` on `/f/` inline views for sandboxed MCP App iframes.
- **Mobile file views**: Download and upload cards follow the phone's dark color scheme. The gallery recognizes and displays SVG assets as images.

### Conversational Onboarding and Diagnostics
- **First connected conversation**: Built-in MCP instructions guide clients through discovering local agents, dispatching tasks, and adjusting notification preferences after authentication.
- **Incremental `delta` tracking**: `workbench_poll` tracks per-task progress deltas and inbox `attention_summary` on the server side to avoid repeating unchanged status across polls.
- **Pre-flight diagnostics (`npm run doctor`)**: Added a `doctor` subcommand to `src/cli.js` to check Node.js >= 24, discoverable local agent CLIs, optional Python extractors, the preview bundle, and state directory readiness.

### Native Harness Capabilities
- **Dynamic command and skill discovery (`src/harness-capabilities.mjs`)**: Discovers installed Antigravity slash commands and Codex skills based on local runtime configuration.
- **Native session branching (`POST /api/sessions/:id/fork`)**: Added `workbench_sessions(action: "fork")` supporting Antigravity `session/fork` and Codex persistent `thread/fork` to branch experiments without disturbing the main session.
- **Turn controls and multimodal inputs**: Added Antigravity slash command invocation with compound model ID splitting (`model` + `thought_level`), Codex per-turn `service_tier: "fast"`, `skills`, and native `review/start`, plus local image attachment blocks on both harnesses.

### Quota, Cache, and Notification Refinements
- **Quota and cache anomaly alerts (`src/quota-alerts.mjs`)**: Added high-priority alerts at `20%` and `5%` remaining quota, reset-boundary wakeup with a single `quota.recovered` notice, and cold-cache anomaly detection (`cache.anomaly`).
- **Weekly balance on 5-hour recovery**: 5-hour quota recovery notices include the matching weekly balance and expected reset time when available in the same snapshot.
- **Calm progress defaults**: Progress checks run every 5 minutes and notify only on meaningful changes, resetting the timer on explicit reads. `task.started` is opt-in via `notifications.enabled_events`, while permission approvals remain on `/a/<token>`.
- **Notification recovery**: Private ntfy retains recent messages across gateway restarts. Interrupted-task notices are delivered after the notifier is connected. Progress messages lead with the latest stage, and detailed messages show final results or failure reasons.

### Compact Responses and Bounded History
- **Smaller MCP payloads**: Compact command, skill, and inbox summaries reduce repeated payload size on frequent overview and polling calls.
- **Bounded store pruning**: `src/store.mjs` retains active and session-linked jobs while archiving older unlinked history to keep state size bounded over long runs.

---

## 0.4.0 (Internal Milestone) — Bidirectional File Exchange & Multi-Tab Web Bridge

### Bidirectional File Exchange (`workbench_file` + `/f/<64hex>`)
- **Workspace file tool**: Added `workbench_file` with `list`, `read`, `share`, `receive` (`_meta["openai/fileParams"]`), `upload_ticket`, and `ticket_status`.
- **Direct local reads**: Implemented UTF-8 line pagination with SHA-256 digests for comparison, image returns as MCP `ImageContent` with signed link fallback, and an optional Python helper (`scripts/doc-extract.py`, configurable via `WORKBENCH_PYTHON`) for `.xlsx`/`.pptx` (stdlib) and `.pdf`/`.docx`/image resizing (`pypdf`, `python-docx`, `pillow`).
- **Binary-safe `/f/<64hex>` transfer and `ntfy` attachment cards**: Streamed binary downloads (`Range`, `HEAD`, `?view=1` mobile card, TTL and download limits) and mobile browser uploads (`.workbench-inbox/`, overwrite protection, same-origin CSRF) through the edge gateway, paired with `ntfy` attachment metadata.

### Multi-Tab Web AI Bridge and Council
- **Split-lock browser concurrency (`adapters/web-lock.mjs`)**: Combined per-session exclusive locks with a short UI interaction mutex so ChatGPT and Gemini browser tabs can run concurrently, with Stop-button cancellation wiring, faster stream settle detection, and optional warm tabs.
- **Expanded web modes and history readback**: Added support for Gemini `deep_research` (including manual plan approval), `canvas`, `image_create`, `search`, `guided_learning`, ChatGPT `temporary` mode, multi-file uploads, artifact capture, `web_list`, `web_read`, and auto-hydrated URL import.
- **Parallel Council (`src/council.mjs`)**: Added `action=council` to fan out prompts across mixed local and web agents with an optional synthesis step (`synthesize_by`).

### Notifications and Maintenance Reliability
- **Stage-aware mobile summaries**: Surfaced live activity and latest stage for running tasks, final conclusions for completed tasks, and diagnostic context for failed or blocked tasks, while suppressing minute-tier progress alerts for tasks under 60 seconds.
- **Maintenance notices and cleanup**: Added pre-restart and post-recovery `ntfy` notices in `scripts/windows-control.mjs`, a `stop-if-idle` guard, and automatic cleanup for temporary cross-agent handoff files in `src/workbench.mjs`.

---

## 0.3.0 (Internal Milestone) — Standalone Single-Port Gateway & Core Workbench

### Single-Port Edge Gateway and CLI
- **Unified edge gateway (`src/gateway/index.js`)**: Consolidated the 6-tool MCP bridge (`/mcp/workbench-bridge`) and MCP Events, mobile approval ticket proxy (`/a/<64hex>` with same-origin CSRF enforcement), and built-in private `ntfy` push server (HTTP publish/poll and RFC 6455 WebSocket) behind one configurable loopback port (`38782`), protected by Bearer auth, Host allowlisting, and cross-origin checks.
- **CLI and smoke verification (`src/cli.js`)**: `npm start` generates isolated local credentials and wires the built-in `ntfy` server, supporting both mobile-ticket approvals and strict local-only `/approvals` operator mode, alongside an isolated `npm run smoke` self-check.

### Core Orchestration and Reliability
- **Multi-agent native and ACP support**: Added Codex App Server auto-discovery, Antigravity ACP integration (including IDE resume and read-only SQLite WAL summary discovery), DeepSeek Harness ACP support, hot-reloaded custom ACP configuration (`WORKBENCH_CONFIG`), and optional `adapters/web-acp.mjs`.
- **Workspace isolation**: Added fair reader-writer workspace locking (`WorkspaceLockManager`), explicit `resource_scope` controls, a neutral `scratch` project workspace, and isolated Git `worktree` creation and cleanup (`cleanup_worktree`).
- **Layered configuration and shared todos**: Implemented deterministic 4-layer config inheritance with `config_sources` reporting, plus 6-state project shared todos that never auto-dispatch.
- **Shutdown safety and observability**: Added progressive progress notifications, user-read deferral, remote `steer` and double-confirmed `cancel`, guaranteed notification flushing on shutdown (`pushNotifier.flush()`), single-shot `/api/overview`, stale-while-revalidate quota caching, compact `since_event_id` inbox polling, and Windows idle-drain smooth restarts (`restart-when-idle --detached`).
