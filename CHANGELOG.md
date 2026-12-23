# Changelog

`v0.5.0` is the first public release of ArvoBridge. Versions `0.1.0` through `0.4.0` were internal milestones of Personal AI Workbench / Workbench Bridge. The early entries are reconstructed from retained local tags, source changes, README and validation records. Later internal milestones summarize when related capabilities were consolidated; they do not imply that every capability first appeared at that exact version.

## 0.8.0 — Agent Lifecycle, Zero-Inference Quotas & Caching

### Reliability and native agent lifecycle
- **ACP timeout diagnostics & graceful cancel**: Added idle and max-turn timeout tracking (`WORKBENCH_ACP_IDLE_TIMEOUT_MS`, default `600000`; `WORKBENCH_TURN_MAX_MS`, default `3600000`) for ACP prompts. On timeout, ArvoBridge sends `session/cancel`, closes unresponsive RPC connections after a short grace period, and returns structured `ACP_PROMPT_TIMEOUT` diagnostics with `retry_safe: false` (including `workbench_poll(detail: "status")` reporting `outcome: "unknown", retry_safe: false`).
- **Shutdown probe cleanup & child env isolation**: `Workbench.close()` now aborts in-flight agent and quota probes and terminates hung quota child process trees (`taskkill /T /F` on Windows, `SIGKILL` on POSIX). Expanded `quotaChildEnvironment()` stripping so child quota probes never inherit bridge daemon, gateway, or maintenance env flags.

### Zero-inference quotas and caching
- **Zero-inference AGY quota boundary**: Enforced read-only `agy usage --json` (`standaloneOnly: true`) in Workbench quota reads. AGY CLI versions older than `1.5.22` now return `QUOTA_UNSUPPORTED` instead of falling back to `-p /usage` prompt mode; AGY task execution is unaffected.
- **Reduced subprocess and parse churn**: Raised AGY quota timeout to 30s and fresh cache TTL to 3 minutes (30-minute SWR window), cached `agy --version` and DSH `ledger.json` reads by `(mtimeMs, size)`, and bounded probe cache map growth.

### Fixes & documentation
- **Notification preset inheritance**: Applying `'default'`, `'normal'`, or `'recommended'` over a parent notification layer now preserves inherited custom timing and silence limits across all four configuration layers (including project defaults), while `'normal'`/`'recommended'` still re-enables recommended events when overriding `'silent'` or `'completed_and_errors'`. Added explicit `'factory_default'` reset support.
- **Regression tests & docs**: Fixed a hardcoded calendar date in `test/quota-alerts.test.mjs`, added lifecycle/quota/inheritance regression tests, and updated deployment, troubleshooting, upgrade/rollback, and architecture notes. Drop-in upgrade from `v0.7.0` with no schema or dependency changes.

## 0.7.0 — Native Agent Collaboration

### Compatibility and continuity
- Removed browser AI agents, conversation reuse, Council and Deep Research. Older entries below describe past releases. Legacy session IDs remain archived. Refresh the MCP tool list after upgrading.
- Added snapshot-bound handoff reads, request receipts and single-task status polling. Progress writes share a ten-second JSON checkpoint.
- Preserve explicit acceptance and refusal for native confirmations. Preview feedback now supports per-artifact drafts, image comparison and combined versioned comments.
- Serialize competing uploads against ticket limits and pause after an uncertain result.

### Fixes
- **Mobile task details**: Render Markdown tables with alignment, inline code and emphasis, escaped pipes, and horizontal scrolling on narrow screens.
- **Mobile upload feedback**: Count each file once as saved, failed, or unconfirmed. A successful receipt must include the saved path, the matching byte count, and a SHA-256 field. Connection loss and ambiguous gateway responses (`502`–`504`, `520`–`524`) prompt users to verify before retrying.
- **Outside-root path classification**: Files reached through Windows short-path aliases outside the authorized workspace return `PATH_OUTSIDE_ROOT` when both locations are out of scope. Direct symbolic links and junctions crossing the workspace boundary remain blocked.
- **Regression tests**: Updated stale mobile detail assertions in `test/bridge-lightweight.test.mjs` and added upload-page accounting, proxy-error, regex-escaping, and path-scope regression tests in `test/file-exchange.test.mjs`.

### Documentation & UX copy
- **README redesign**: Reorganized the bilingual README around native chat dispatch, quota visualization, queued reviews, phone approvals and interactive artifact feedback.
- **Bilingual docs polish**: Refined `README.md`, `README.zh-CN.md`, `DEPLOYMENT.md`, `DEPLOYMENT.zh-CN.md`, `docs/DEPLOYMENT-ADVANCED*.md`, `docs/ARCHITECTURE.md`, `docs/DEMOS*.md`, `CHANGELOG.md`, and the bug report template for clearer workflows, structured mobile notification steps, and consistent `ArvoBridge` naming.
- **MCP instructions & tool descriptions**: Tightened `WORKBENCH_BRIDGE_INSTRUCTIONS`, tool descriptions (`workbench_overview`, `workbench_file`, `workbench_preview`, `workbench_notifications`), OAuth consent copy, local approval UI, and mobile form feedback while preserving explicit authorization boundaries.

## 0.6.0 — Native Shell & Remote Workflow

### New capabilities
- **Optional native Shell & workspace maintenance (Windows)**: Added `workbench_shell`, `workbench_shell_io`, `workbench_read_file`, `workbench_list_dir`, and `workbench_apply_patch` over the existing authenticated MCP connection, bridging Coding Tools MCP via an on-demand local MCPHub with configurable Safe / Trusted modes and idle shutdown.
- **Mobile details, questions, and onboarding test**: Added read-only mobile task detail pages, supported non-secret agent question replies, one-time approval tickets, and a labeled test notification that runs without starting an agent.
- **Actionable task cards & steering receipts**: Host task cards now include state-specific quick actions with explicit task IDs; steering receipts distinguish live insertion from queued follow-ups.

### Remote workflow and presentation
- **Redesigned mobile notification pages**: Dedicated layouts for running, completed, failed, approval, question, and quota states—surfacing key metrics, context usage, full stage sentences, grouped changed files, and compact recent activity, with raw output and secondary metadata expandable on demand.
- **Unified form feedback**: Approval and question pages share consistent submission, retry, and completion states.
- **Caller-owned poll cursors**: Per-caller `after_seq` cursors avoid cross-client interference and preserve the current stage in compact inbox summaries.

### Reliability and focus
- **Hardened private ntfy delivery**: Acknowledges only after persistence, reuses message IDs on retry, applies bounded recovery to important notices, suppresses late progress for finished tasks, and drops expired action links.
- **Preserved preferences & history**: Recommended presets, periodic/event/hybrid progress modes, per-agent project defaults, and Windows idle-restart preferences stay intact across restarts; existing ntfy history survives transient read failures.
- **Bounded resources**: Attachment metadata follows file ticket deadlines; slow HTTP/WS subscriber queues are bounded.
- **Focused defaults**: Browser execution agents and automatic Council are archived by default behind `WORKBENCH_ARCHIVED_FEATURES=1`. Native local dispatch, parallel tasks, session resume, and handoffs remain the default workflow.

### Documentation and packaging
- Updated bilingual README and deployment guides, including Windows service-account Python/PATH guidance for optional maintenance tools.
- Retained the measured v0.5.0 idle-memory and CPU record with its original scope; no new v0.6.0 benchmark is claimed.
- Zero new runtime dependencies or model calls for the redesigned notification pages.

## 0.5.0 — First Public Release

ArvoBridge is the public name for the project developed internally as Personal AI Workbench.

### Built-in OAuth and Standalone Authentication
- **Single-owner OAuth on the existing HTTPS endpoint**: Added opt-in OAuth (`WORKBENCH_OAUTH=1`) to the standalone edge gateway with Dynamic Client Registration (DCR), PKCE (`S256`), exact MCP resource binding, rotating refresh tokens, and local revocation stored in a separate state directory. Static Bearer authentication remains available alongside OAuth.
- **Loopback proxy deployments**: A directly connected trusted tunnel can opt in to client-IP rate limits on OAuth endpoints. Public approvals open directly from chat and notification links, with same-origin submission checks.
- **Checkout-local state**: The foreground stack, split services, and optional Windows daemon controller share a checkout-local default state directory. The controller manages only its own daemon.
- **Startup configuration and preview build source**: Applied optional web runtime settings from `.env.local` at startup, and included editable source files and build instructions for the embedded preview bundle (`src/ui/workbench-preview/`).
- **Explicit workspace scope**: Unset project roots preserve trusted-owner multi-project access. Setting `WORKBENCH_PROJECT_ROOTS` applies a canonical path limit to project selection, file operations, attachments, and dispatch in the daemon.
- **Isolated smoke**: The `smoke` command starts a separate process with temporary loopback settings, credentials, and storage. Use `doctor` for local Agent CLI discovery.
- **GitHub source release**: The package is marked private. The source checkout and GitHub Release include the lockfile for installation with `npm ci`.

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

### Consolidated Core Orchestration and Reliability
- **Multi-agent native and ACP support**: Added Codex App Server auto-discovery, Antigravity ACP integration (including IDE resume and read-only SQLite WAL summary discovery), DeepSeek Harness ACP support, hot-reloaded custom ACP configuration (`WORKBENCH_CONFIG`), and optional `adapters/web-acp.mjs`.
- **Workspace isolation**: Added fair reader-writer workspace locking (`WorkspaceLockManager`), explicit `resource_scope` controls, a neutral `scratch` project workspace, and isolated Git `worktree` creation and cleanup (`cleanup_worktree`).
- **Layered configuration and shared todos**: Implemented deterministic 4-layer config inheritance with `config_sources` reporting, plus 6-state project shared todos that never auto-dispatch.
- **Shutdown safety and observability**: Added progressive progress notifications, user-read deferral, remote `steer` and double-confirmed `cancel`, guaranteed notification flushing on shutdown (`pushNotifier.flush()`), single-shot `/api/overview`, stale-while-revalidate quota caching, compact `since_event_id` inbox polling, and Windows idle-drain smooth restarts (`restart-when-idle --detached`).

---

## 0.2.0 (Internal Milestone) — Headless Workbench & Native Agent Control

Based on the retained `v0.2.0-personal-stable` tag and its source history. This phase moved the project from a separate browser workbench toward an API-first execution service that could be driven from the user's existing AI conversation.

### Headless execution and integration
- Removed the original standalone chat UI and PWA from the core service. Kept a lightweight loopback HTTP backend, bearer authentication, persisted task state and a Windows background controller.
- Exposed project and native-session discovery, task dispatch, incremental events, results, model selection, cancellation and steering through the execution API, forming the foundation for the MCP bridge.
- Improved Codex App Server discovery and native thread handling, including coexistence with the desktop client. Extended ACP adaptation for Antigravity and DeepSeek Harness; added native-session history and context observability.

### Coordination, quotas and remote operation
- Separated session and workspace locks, introduced configurable workspace contention rules and Git worktree isolation, and expanded cross-agent handoff support.
- Added layered configuration inheritance, project-area management, runtime context and compaction reporting, and quota/cost reporting for supported agents.
- Added a dedicated human approval UI, approval tickets and previews; expanded task notifications, progressive summaries and push delivery.
- Improved stale-while-revalidate status collection, persistent state locking, Windows background recovery and idle restart behavior, and notification flushing before shutdown.

---

## 0.1.1 (Internal Release) — Native Turn Controls & Background Operation

Based on local tag `v0.1.1` (2026-12-04).

- Added Windows background start, stop, status and restart commands, plus desktop and Start menu shortcuts.
- Moved default persistent state to the user's local application data directory while retaining compatibility with existing workspace state.
- Added session-level model selection and supported reasoning options, native Codex steering, and cancellation for Codex, Antigravity and DeepSeek Harness.
- Improved DeepSeek Harness history readback through read-only parsing of local session logs, with the observed-message history as fallback.
- Added a direct Playwright/CDP browser adapter using the existing signed-in Chrome environment, with the original webask bridge retained as a fallback. Improved web submission verification, Markdown readback and handling of uncertain outcomes.
- Verified a single Gemini Hydrogen reply; resuming that web session was not successful. Retained the working ChatGPT, Codex, Antigravity and DSH paths.
- Expanded automated checks to eight tests. The recorded idle working set after opening the UI and status API was 63.5 MiB on Windows, compared with 70.1 MiB in an earlier sample (agents and Chrome excluded).

---

## 0.1.0 (Internal Release) — Personal AI Workbench Prototype

Based on local tag `v0.1.0` (2026-12-04). The first standalone prototype addressed the friction of copying prompts and results between planning conversations and local coding agents.

- Created a dependency-free Node.js 24 local web workbench with project-based shared working directories and configurable planning/execution agents.
- Connected local Codex through App Server and Antigravity / DeepSeek Harness through ACP, reusing their existing CLI login and configuration. Supported configurable ACP agents and experimental ChatGPT/Gemini web adapters through webask.
- Added creation and import of native sessions where supported, editable user-confirmed cross-agent handoffs, completion-result forwarding and native one-time tool approvals.
- Persisted projects, session mappings, task results and request deduplication records locally. Preserved original runtime session IDs and used observed-message history when full native replay was unavailable.
- Added desktop and mobile browser access over a trusted LAN/VPN, page notifications and optional PWA support. Verified the DSH Remote development-port preview path; physical phone and cross-network relay validation remained open.
- Established local package builds, smoke checks and the initial real-agent handoff workflow, including DSH → Codex → DSH. ChatGPT web execution was verified; Gemini web execution was not yet working reliably.
