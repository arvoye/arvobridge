<p align="center">
  <img src="./docs/assets/cover.png" width="760" alt="ArvoBridge — Think in chat. Build locally.">
</p>
<p align="center">Run your local coding agents from the native ChatGPT conversation, wherever you are.</p>
<p align="center">v0.6.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><a href="#quick-start"><strong>Quick start</strong></a> · <a href="#features">Features</a> · <a href="#architecture">Architecture</a> · <a href="./README.zh-CN.md">简体中文</a></p>

Already use ChatGPT to think through ideas and let local Codex, Antigravity (AGY), or DeepSeek Harness (DSH) write code? ArvoBridge brings those agents into your familiar AI conversation. Discuss a plan, dispatch work, check progress, steer the task, and review the results—even when you're away from your computer.

Keep your existing agents, native sessions, and subscriptions. No separate model API purchase or dedicated chat client is required for the bridge. ArvoBridge itself is a lightweight Node.js backend.

<p align="center">
  <a href="./docs/assets/agent-handoff.png"><img src="./docs/assets/agent-handoff.png" width="420" alt="Real ChatGPT task dispatch and cross-agent handoff"></a>
</p>
<p align="center"><sub>Real conversation: task dispatch and queued cross-agent handoff</sub></p>

## Quick start

You need Node.js 24+ and a signed-in local coding agent that can work independently. Remote access requires HTTPS; ChatGPT needs custom MCP support.

Paste this into a coding agent that can run local commands and access the internet:

> Use the deployment guide at https://github.com/arvoye/arvobridge to install, configure, and verify ArvoBridge based on my needs and local environment. When a step needs my involvement, tell me exactly what to do.

[Deployment guide](./DEPLOYMENT.md) · [Local Bearer](./DEPLOYMENT.md#bearer-client) · [ChatGPT OAuth](./DEPLOYMENT.md#chatgpt-oauth)

<details>
<summary>Manual commands and first connection</summary>

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

If PowerShell blocks `npm.ps1`, use `npm.cmd`. Once you see `READY`, follow a connection guide above.

</details>

<a id="chatgpt-interaction-demos"></a>
<a id="what-you-can-do"></a>

## Features

### 1. Manage development in the chat you already use

Go from discussing requirements to dispatching work, steering, checking progress, and reviewing results without repeatedly switching windows or copying prompts and terminal output. On hosts that support the relevant controls, actual task data becomes status cards, progress bars, quota panels, and state-specific quick actions.

<p align="center">
  <a href="./docs/assets/engineering-results.png"><img src="./docs/assets/engineering-results.png" width="420" alt="Real conversation showing engineering results"></a>
</p>

### 2. Choose agents with quota in view

Check agent availability, remaining quota, and reset times in chat. Choose the right agent for a task based on its size and your remaining quota, making better use of existing subscriptions. Available quota data depends on each agent's support and configuration.

<p align="center">
  <a href="./docs/assets/quota-comparison.png"><img src="./docs/assets/quota-comparison.png" width="420" alt="Real agent quota comparison"></a>
</p>

### 3. Coordinate agents while keeping native sessions

Supports Codex, Antigravity, DeepSeek Harness, and configurable ACP agents. Resume native sessions, steer live turns, hand off work, queue competing changes, or isolate parallel tasks in Git worktrees. Return to the original tool at your desk and continue there. Skills, reviews, forks, slash commands, and image input depend on adapter and runtime support.

[Agent compatibility](./docs/ARCHITECTURE.md) · [Native-session handoff and more demos](./docs/DEMOS.md)

### 4. Keep working away from your computer

Dispatch a task and get on with your day. Built-in private ntfy notifications cover progress, completion, failure, and quota alerts. Mobile details present stage updates, results, metrics, and recent activity. Review pending approvals or answer compatible agent questions through one-time links, then return to your conversation.

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="44%" alt="Real mobile task notifications"></a>
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="25%" alt="Real mobile approval page"></a>
</p>
<p align="center"><sub>Real notifications and approval screenshots (earlier interface)</sub></p>

<p align="center">
  <a href="./docs/assets/mobile-detail-running.png"><img src="./docs/assets/mobile-detail-running.png" width="35%" alt="v0.6.0 running task details, dark theme"></a>
  <a href="./docs/assets/mobile-detail-complete.png"><img src="./docs/assets/mobile-detail-complete.png" width="35%" alt="v0.6.0 completed task details, light theme"></a>
</p>
<p align="center"><sub>v0.6.0 notification details · actual browser renders with isolated test data</sub></p>

### 5. Use Shell for small requests (optional)

Read directories and files, run Git or PowerShell/CMD commands, and apply patches without starting a coding agent for every small request. v0.6.0 optionally connects Coding Tools MCP through the existing authenticated Bridge connection, using a local MCPHub for on-demand startup and idle shutdown. Disabled by default; upstream Safe / Trusted modes are configurable, and direct file operations follow the configured workspace. [Maintenance setup](./docs/DEPLOYMENT-ADVANCED.md)

### 6. Review the actual output in chat

Read workspace code, images, and supported PDF or Office documents, or exchange original files in both directions. Hosts with MCP Apps support can open an inline gallery, zoom, annotate a region, and continue the original development session. Review actual outputs and task history rather than scrolling through terminal logs on a small screen.

[Full demos and verification records](./docs/DEMOS.md)

## Architecture

Your everyday AI conversation handles planning, dispatch, and review. Local agents edit files and run tasks. The gateway handles authentication, notifications, and temporary links; the execution service connects to local agents through Codex App Server or ACP. Remote clients connect over HTTPS while the execution service stays on loopback.

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="ArvoBridge core bridge architecture"></a>
</p>

On Windows 11 with Node.js 24.14.0, public v0.5.0 used approximately **77 MiB** of idle working set for the core process and **170 MiB** for the process tree including npm and launchers (excluding agents, browsers, and tunnels). These are historical measurements, not a new v0.6.0 benchmark. [Measurement details](./docs/PERFORMANCE.md) · [Architecture details](./docs/ARCHITECTURE.md)

## Why ArvoBridge

I'm Arvoye, a non-CS builder who develops through vibe coding. I usually discuss requirements in ChatGPT or Gemini, let local agents execute, and bring the results back into the conversation. At my desk, copying and pasting was manageable. With only a tablet away from my dorm, remote desktop window switching, terminal scrolling, and text selection became tedious.

So I built a minimal v0.1 bridge. Since then, much of ArvoBridge's own planning, development, debugging, code review, and release preparation has happened through ArvoBridge itself. When something gets in the way, I discuss the improvement in chat and send it to a local agent.

## Related projects

- [T3 Code](https://github.com/pingdotgg/t3code): a dedicated, unified interface for managing coding agents and development sessions.
- [Orca](https://github.com/stablyai/orca): focused on parallel agent development, workspace isolation, and centralized management.

ArvoBridge focuses on a lightweight bridge that reuses familiar AI conversations and native local tools, for people who already work this way.

## Docs and compatibility

- [Deployment](./DEPLOYMENT.md) · [Advanced setup](./docs/DEPLOYMENT-ADVANCED.md) · [Demos and verification records](./docs/DEMOS.md) · [Changelog](./CHANGELOG.md)
- Full v0.5.0 installation and public ChatGPT OAuth were verified on Windows with Node.js 24. v0.6.0 has passed a clean Windows source installation and isolated OAuth tests. Verify macOS/Linux supervision and public routing on the target machine.
- ChatGPT custom MCP, inline galleries, and chat attachments depend on host support. Mobile approval and file exchange pages are currently in Chinese.
- Experimental browser agents and automatic Council are archived by default and can be enabled in advanced configuration. Native local dispatch, parallel work, and handoffs remain the default workflow.

## Project and license

ArvoBridge is an open-source project shaped by everyday use. Feedback, issues, forks, and pull requests from people with similar workflows are welcome.

[Contributing](./CONTRIBUTING.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
