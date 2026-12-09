# Third-Party Notices and Acknowledgments

ArvoBridge (`Copyright (C) 2026 Arvoye`) is licensed under the **GNU Affero General Public License v3.0 (`AGPL-3.0-only`)**.

This file distinguishes between **bundled/runtime dependencies**, **compatible protocols & tools (independent implementations)**, and **community references that inspired parts of the design**.

## 1. Runtime & Bundled Third-Party Packages

The runtime dependencies are recorded in `package-lock.json`. The licenses of packages included in the prebuilt preview are reproduced in [licenses/preview](./licenses/preview).

| Package | Version | License | Role |
| :--- | :--- | :--- | :--- |
| `@modelcontextprotocol/server` | `2.4.0` | Apache-2.0 | MCP server registration, Streamable HTTP transport, MCP Apps resource serving |
| `@modelcontextprotocol/node` | `2.1.2` | Apache-2.0 | Node.js HTTP handler adapter for MCP server |
| `@modelcontextprotocol/core` | `2.4.0` | Apache-2.0 | MCP protocol schemas and types (runtime and preview bundle) |
| `@modelcontextprotocol/client` | `2.4.0` | Apache-2.0 | Client protocol code in the preview bundle |
| `@modelcontextprotocol/ext-apps` | `2.0.4` | MIT | Bundled into prebuilt `src/gateway/preview-app.html` for embedded MCP Apps artifact preview |
| `pkce-challenge` | `5.0.2` | MIT | SDK dependency included in the preview bundle |
| `zod` | `4.6.7` | MIT | Tool argument validation (runtime & bundled in `preview-app.html`) |
| `hono` / `@hono/node-server` | `4.13.23` / `2.1.11` | MIT | Transitive HTTP utilities via `@modelcontextprotocol/node` |
| `mcp-oauth-server` | `1.1.0` | MIT | OAuth code exchange, DCR, refresh and revocation in the optional gateway OAuth routes |
| `express` / `express-rate-limit` | `5.3.0` / `8.7.5` | MIT | Routing and rate limits for the optional OAuth endpoints |

Node.js, agent CLIs, Git, optional Playwright, and Python with its optional extractors are installed separately. The optional preview build uses esbuild (MIT).

## 2. Functional Foundations & Open Protocols (Independent Implementations)

- **[ntfy](https://github.com/binwiederhier/ntfy)** (by Philipp C. Heckel): Mobile notifications use an independent Node.js implementation of ntfy HTTP publish/poll, attachment metadata and WebSocket subscriptions. See the [phone guide](./DEPLOYMENT.md#phone-notifications) for app setup and iOS background delivery.
- **[Model Context Protocol (MCP)](https://modelcontextprotocol.io/)** & **MCP Apps**: Remote planner tool interface (`Streamable HTTP`), `MCP Events`, and embedded `ui://` preview views.
- **[Agent Client Protocol (ACP v1)](https://agentclientprotocol.com/)**: Local coding agent session & turn protocol used to orchestrate Antigravity (`agy`), DeepSeek Harness (`dsh`), and custom ACP agents.
- **Local Agent Runtimes**: Orchestrates user-installed **OpenAI Codex CLI / App Server**, **Antigravity (AGY)**, and **DeepSeek Harness (DSH)** while keeping their native session stores intact.

## 3. Architectural & Research References (No Code Copied)

During early exploration and design (`v0.1` through `v0.5`), the following open-source projects were studied for protocol ideas, edge cases, or session-handoff patterns; all Workbench code in this repository was implemented independently:

- **[ds-harness-remote](https://github.com/liguobao/ds-harness-remote)**: Studied restricted loopback preview and port authorization design during v0.1 architecture evaluation.
- **[harness-remote](https://github.com/giuliastro/harness-remote)**: Reference for cross-agent session handoff selection patterns.
- **[Vibex](https://github.com/vibex-ai/vibex)**, **[rovai-ai](https://github.com/murray17/rovai-ai)**, **[agent-bridge](https://github.com/xiaohuzai/agent-bridge)**: Early design references for local agent integration and session operations.
- **[ai-browser-bridge](https://github.com/YosefHayim/ai-browser-bridge)** & **[browser-ai-bridge](https://github.com/jeffrey-nz/browser-ai-bridge)**: Optional external browser-bridge compatibility and upstream web DOM failure-mode research (`adapters/browser.mjs` implements submission, turn baselines, Markdown extraction, and split-lock multi-tab concurrency independently).
