<p align="center">
  <img src="./docs/assets/cover-v0.5.0-dark.png" width="640" alt="ArvoBridge v0.5.0. Plan in ChatGPT, run work on local agents through MCP, and review in the conversation.">
</p>

<p align="center"><strong>ArvoBridge</strong> · A lightweight bridge between AI chat and local coding agents. Plan, authorize local work and review results in the same conversation.</p>
<p align="center">v0.5.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><strong><a href="#quick-start">Quick start</a></strong> · <a href="#features">Features</a> · <a href="#architecture">Architecture</a> · <a href="./README.zh-CN.md">简体中文</a></p>

For people who plan in AI chat, build with local agents, and want to keep following the work away from their desk. Keep using your existing coding agents, AI chats, and subscriptions. ArvoBridge requires neither a separate model API purchase nor a dedicated chat client.

**About 170 MiB at idle.** On Windows 11 with Node.js 24.14.0, the public v0.5.0 `npm start` process tree used about 170 MiB of working set, including launchers. The shared execution and gateway process used about 77 MiB. Agents and tunnels are excluded. [Measurement details](./docs/PERFORMANCE.md)

## Quick start

Paste this into a coding agent that can run local commands and access the internet. You need Node.js 24+ and a signed-in local agent that can run on its own.

> Use the deployment guide at https://github.com/arvoye/arvobridge to install, configure, and verify ArvoBridge based on my needs and local environment. When a step needs my involvement, tell me exactly what to do.

[Deployment guide](./DEPLOYMENT.md) · [Local Bearer](./DEPLOYMENT.md#bearer-client) · [ChatGPT OAuth](./DEPLOYMENT.md#chatgpt-oauth)

<details>
<summary>Manual commands and first connection</summary>

```sh
git clone --branch v0.5.0 https://github.com/arvoye/arvobridge.git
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

- **Plan, dispatch, and review in the same chat.** Ask for a plan, approve local work, steer a task in progress, and inspect the result where the conversation started.
- **Resume and coordinate native sessions.** Pick up existing Codex, Antigravity, or DeepSeek Harness threads. Hand work between agents, queue competing changes, and isolate tasks in Git worktrees when needed.
- **Choose an agent with quota in view.** Compare available quota and reset times before handing off a longer task.
- **Follow progress and approve from your phone.** Get ntfy updates and review a pending command or change through a one-time link.
- **Review the actual output.** Read workspace files, exchange originals, and use inline galleries and annotations in clients that support them.
- **Use each harness’s native capabilities.** Session forks, skills, reviews, and image input depend on the adapter and runtime. [Agent compatibility](./docs/ARCHITECTURE.md)

**Quota check and native-session handoff** · Illustrations generated from past workflows

<p align="center">
  <a href="./docs/assets/demo-01-quota.png"><img src="./docs/assets/demo-01-quota.png" width="32%" alt="Illustrated quota check"></a>
  <a href="./docs/assets/demo-02-handoff.png"><img src="./docs/assets/demo-02-handoff.png" width="32%" alt="Illustrated native-session handoff between agents"></a>
</p>

**Phone notifications and remote approval** · Real screenshots from the same test

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="44%" alt="Phone notifications for a task and approval request"></a>
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="25%" alt="Phone approval page showing the command and approval options"></a>
</p>

[More demos and the original native-session handoff capture](./docs/DEMOS.md)

## Architecture

Same-machine MCP clients connect directly to the gateway. Remote clients reach it over HTTPS. The gateway handles authentication, notifications, and temporary links, then calls the loopback execution service. Codex connects through App Server. Antigravity and DeepSeek Harness use ACP. [Architecture details](./docs/ARCHITECTURE.md)

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="Remote clients reach the gateway on port 38782 via HTTPS. The gateway calls the daemon on 38781 over loopback HTTP, and the daemon connects to local agents through their adapters."></a>
</p>

## Why ArvoBridge

I am Arvoye, a non-CS builder who does most of my development through vibe coding. My usual loop is to think through ideas, trade-offs, and risks in ChatGPT or Gemini, let local Codex, Antigravity, or DeepSeek Harness make the edits, and bring the results back to chat for review.

That is manageable at a desk, but away from my dorm or in class it meant opening a remote desktop app on a tablet, switching windows, scrolling small terminals, and copying blocks of text by hand. I built a minimal `v0.1` bridge to remove that friction. From that point on, almost every round of planning, dispatching, debugging, and reviewing that took the project to `v0.5.0` happened through the workbench itself.

## Docs and compatibility

- [Deployment](./DEPLOYMENT.md) · [Advanced setup and experimental web adapters](./docs/DEPLOYMENT-ADVANCED.md) · [Demos and verification records](./docs/DEMOS.md)
- Full v0.5.0 installation and public ChatGPT OAuth were verified on Windows with Node.js 24. Check background supervision and public routing on macOS or Linux, and test phone background delivery on your device.
- ChatGPT custom MCP depends on workspace permissions. Inline galleries and chat attachments depend on the host. Mobile approval and file exchange pages are currently in Chinese.

## Project and license

ArvoBridge is an open-source project driven by daily use. Issues, forks, feedback, and pull requests from people with similar workflows are welcome.

[Contributing](./CONTRIBUTING.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
