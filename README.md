<p align="center">
  <img src="./docs/assets/cover-v0.5.0-dark.png" width="640" alt="ArvoBridge v0.5.0. Plan in ChatGPT, run work on local agents through MCP, and review in the conversation.">
</p>

<p align="center"><strong>ArvoBridge</strong> · A lightweight bridge between AI chat and local coding agents. Plan, authorize local work and review results in the same conversation.</p>
<p align="center">v0.5.0 · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>
<p align="center"><strong><a href="#quick-start">Quick start</a></strong> · <a href="#chatgpt-interaction-demos">See it in use</a> · <a href="#architecture">Architecture</a> · <a href="./README.zh-CN.md">简体中文</a></p>

## Quick start

**Recommended: [deploy with a coding agent](./DEPLOYMENT.md#ai-assisted).** You need Node.js 24+ and at least one signed-in local agent that can run on its own.

[Same-machine Bearer setup](./DEPLOYMENT.md#bearer-client) · [ChatGPT web OAuth setup](./DEPLOYMENT.md#chatgpt-oauth)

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

Once you see `READY`, connect a same-machine client to the [local gateway](./DEPLOYMENT.md#bearer-client) with the Bearer token in `.workbench/bridge.token`. For ChatGPT web, review [workspace access](./DEPLOYMENT.md#workspace-access), configure a stable HTTPS endpoint and complete [OAuth setup](./DEPLOYMENT.md#chatgpt-oauth). Then try asking, “Which agents and sessions are available?”

</details>

## ChatGPT interaction demos

These six Chinese-language scenes were generated in ChatGPT from past workflows and data. See “What you can do” below for original conversations, phone notifications and approval records. Open any image at full size.

<p align="center"><a href="./docs/assets/demo-01-quota.png">Agent quotas</a> · <a href="./docs/assets/demo-02-handoff.png">Native-session handoff</a></p>

<p align="center">
  <a href="./docs/assets/demo-01-quota.png"><img src="./docs/assets/demo-01-quota.png" width="392" alt="Agent quotas"></a>
  &emsp;
  <a href="./docs/assets/demo-02-handoff.png"><img src="./docs/assets/demo-02-handoff.png" width="392" alt="Native-session handoff"></a>
</p>

<p align="center"><a href="./docs/assets/demo-03-progress.png">AGY progress and pending approval</a> · <a href="./docs/assets/demo-04-approval.png">Codex remote approval</a></p>

<p align="center">
  <a href="./docs/assets/demo-03-progress.png"><img src="./docs/assets/demo-03-progress.png" width="392" alt="AGY progress and pending approval"></a>
  &emsp;
  <a href="./docs/assets/demo-04-approval.png"><img src="./docs/assets/demo-04-approval.png" width="392" alt="Codex remote approval"></a>
</p>

<p align="center"><a href="./docs/assets/demo-05-diagnosis.png">Past AGY failure diagnosis</a> · <a href="./docs/assets/demo-06-results.png">Earlier verification and payload comparison</a></p>

<p align="center">
  <a href="./docs/assets/demo-05-diagnosis.png"><img src="./docs/assets/demo-05-diagnosis.png" width="392" alt="Past AGY failure diagnosis"></a>
  &emsp;
  <a href="./docs/assets/demo-06-results.png"><img src="./docs/assets/demo-06-results.png" width="392" alt="Earlier verification and payload comparison"></a>
</p>

The pending AGY approval and the completed Codex approval are separate scenarios. The AGY diagnosis shows a past incident. The **101/101** result is from the earlier optimization shown here. The earlier v0.5.0 acceptance run recorded **111/111**. The pre-rename candidate regression run passed **113/113**.

## What you can do

<details>
<summary>See the original dispatch conversation and full handoff card</summary>

**The complete dispatch conversation**

<p align="center">
  <a href="./docs/assets/native-session-handoff.png"><img src="./docs/assets/native-session-handoff.png" width="480" alt="The original request, tool call, dispatch confirmation and complete handoff card in ChatGPT."></a>
</p>

</details>

### Resume sessions and coordinate agents

Open the same native session from your terminal or IDE. Queue work by workspace or use separate Git worktrees. Resume, fork, steer or cancel where the agent supports it. Share context through handoff files and project todos.

<details>
<summary>See quota comparison and a queued handoff</summary>

**Quota snapshot and dispatch recommendation**

<p align="center">
  <a href="./docs/assets/quota-comparison.png"><img src="./docs/assets/quota-comparison.png" width="480" alt="The user asks for quotas. ChatGPT compares the values, proposes who should take the next task and identifies cached data."></a>
</p>

**Waiting for the workspace**

<p align="center">
  <a href="./docs/assets/agent-handoff.png"><img src="./docs/assets/agent-handoff.png" width="480" alt="ChatGPT explains how it will reuse work in progress. AGY continues running, and Codex waits for the workspace."></a>
</p>

</details>

### Follow progress and approve from your phone

Private ntfy checks for new progress every five minutes by default and sends completion, failure, approval and quota alerts. Approvals default to human confirmation in chat or on a one-time mobile page.

<details>
<summary>See phone notifications and a one-time approval</summary>

**Notifications from one task**

<p align="center">
  <a href="./docs/assets/mobile-notifications.png"><img src="./docs/assets/mobile-notifications.png" width="350" alt="Start, approval request and completion notifications from one remote test."></a>
</p>

**One-time approval page**

<p align="center">
  <a href="./docs/assets/mobile-approval.png"><img src="./docs/assets/mobile-approval.png" width="350" alt="A mobile approval page showing the command, its effects and the choices."></a>
</p>

Quota alerts cover the 20% and 5% thresholds, five-hour window recovery and significant cold-cache anomalies. You can restrict approval to the local operator page.

[Progress and quota alerts from a separate task](./docs/assets/mobile-progress-quota.png) · [Phone setup](./DEPLOYMENT.md#phone-notifications)

</details>

### Review the work in the same chat

Read workspace files, review verification results or exchange originals through short-lived links. Document extraction covers common PDF and Office formats. Clients that support MCP Apps can open a gallery with zoom and annotations.

<details>
<summary>Earlier engineering review</summary>

**An earlier optimization report**

<p align="center">
  <a href="./docs/assets/engineering-results.png"><img src="./docs/assets/engineering-results.png" width="480" alt="ChatGPT reads the task result and reports run time, cache hit rate, 101 tests and payload size changes."></a>
</p>

The **101/101** in the image belongs to that earlier task. The earlier v0.5.0 acceptance run recorded **111/111**. The pre-rename candidate regression run passed **113/113**.

</details>

<details>
<summary>Quota-cache diagnosis</summary>

**Reading back a quota-cache diagnosis**

<p align="center">
  <a href="./docs/assets/diagnosis.png"><img src="./docs/assets/diagnosis.png" width="480" alt="The user asks about an earlier quota failure. ChatGPT explains the stale cache record and reports targeted verification."></a>
</p>

</details>

## Architecture

<p align="center">
  <a href="./docs/assets/architecture-v0.5.0.png"><img src="./docs/assets/architecture-v0.5.0.png" width="680" alt="Remote clients reach the gateway on port 38782 via HTTPS. The gateway calls the daemon on 38781 over loopback HTTP, and the daemon connects to local agents through their adapters."></a>
</p>

The diagram shows the remote path. Same-machine MCP clients can connect directly to the gateway at `127.0.0.1:38782` with a static Bearer token. Remote access and ChatGPT web OAuth use the HTTPS endpoint. The gateway handles MCP, private ntfy, and temporary approvals and file links, then calls the daemon at `127.0.0.1:38781` over loopback HTTP. Codex uses App Server. Antigravity and DeepSeek Harness use ACP. Native capabilities vary by agent.

[Architecture and agent compatibility](./docs/ARCHITECTURE.md) covers native skills, commands, reviews, image inputs and custom ACP.

<details>
<summary>Why I built this</summary>

I am Arvoye, a non-CS builder who does most of my development through vibe coding. My usual loop is to think through ideas, trade-offs, and risks in ChatGPT or Gemini, let local Codex, Antigravity, or DeepSeek Harness make the edits, and bring the results back to chat for review.

That is manageable at a desk, but away from my dorm or in class it meant opening a remote desktop app on a tablet, switching windows, scrolling small terminals, and copying blocks of text by hand. I built a minimal `v0.1` bridge to remove that friction. From that point on, almost every round of planning, dispatching, debugging, and reviewing that took the project to `v0.5.0` happened through the workbench itself.

If you spend most of your time at one computer inside a single IDE or terminal, sticking with your agent's native interface is simpler. ArvoBridge is built for people who split their workflow between a conversational planner and local coding agents—especially when away from the desk.

</details>

<details>
<summary>Verification and experimental features</summary>

- **Verified:** Syntax checks, automated tests, and isolated smoke tests pass on Windows with Node.js 24. Over public HTTPS, an MCP SDK client verified discovery of all 9 tools; a live ChatGPT web account completed OAuth linking and a sample file read.
- **Needs target-environment verification:** Background supervision and public routing on macOS and Linux have not been fully tested; verify mobile ntfy background delivery on your own device.
- **Client and UI boundaries:** Inline gallery previews and native chat file attachments depend on host client support. ChatGPT custom MCP connections require a workspace that permits them. The mobile HTML pages for approvals and file exchange are currently in Chinese.

### Optional experimental web adapters

Optional ChatGPT and Gemini adapters use browser automation against an existing signed-in session and can also bring web participants into multi-agent Council runs. Because they operate on the web interface rather than official APIs, availability depends on UI changes, anti-abuse controls, and provider terms; if your setup also routes through a separate reverse proxy, assess that path and the relevant service terms as well. Local agent dispatch runs independently. [Browser adapter setup](./DEPLOYMENT.md#optional-experimental-web-adapters)

</details>

## Explore related tools

- If you want a dedicated interface for your coding threads across desktop, browser and phone, take a look at [T3 Code](https://github.com/pingdotgg/t3code).
- If you prefer an agent IDE for managing parallel worktrees and agents across desktop, mobile and remote runtimes, see [Orca](https://github.com/stablyai/orca).

## Project and license

ArvoBridge is an open-source project driven by daily use. Issues, forks, feedback, and pull requests from people with similar workflows are welcome.

[Contributing](./CONTRIBUTING.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
