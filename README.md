<p align="center">
  <a href="./docs/assets/cover.png"><img src="./docs/assets/cover.png" width="520" alt="ArvoBridge connects your AI chat to local coding agents"></a>
</p>
<p align="center"><strong>Think in chat. Build locally.</strong> · <a href="#quick-start">Quick start</a> · <a href="./README.zh-CN.md">简体中文</a></p>

<p align="center"><strong>v0.8.0</strong> · Node.js 24+ · <a href="./LICENSE">AGPL-3.0-only</a></p>

Talk through an idea in ChatGPT. Once you’ve picked a plan, tell it what to do next, right there in the conversation. ArvoBridge uses MCP to send the work to **Codex, Antigravity (AGY) or DeepSeek Harness (DSH)** on your computer and bring progress and results back to chat.

<p align="center">
  <a href="./docs/assets/dispatch.png"><img src="./docs/assets/dispatch.png" width="410" alt="The user chooses plan B. ChatGPT dispatches Codex to resume its session and review AGY’s work."></a>
  <br><sub>“Go with plan B.” Codex resumes its session to review AGY’s work. Excerpt from ChatGPT.</sub>
</p>

Your local CLIs keep using your existing accounts, subscriptions and quotas. The bridge needs no extra model API key. On Windows, optional MCP tools let your chat read files, list directories and check Git status directly. That saves an agent call and the quota it would use.

## Quick start

**Platforms:** Windows is the primary tested environment. macOS and Linux can be tried, but background services and public routing have not been fully verified. Node.js 24+ is required.

Sign in to at least one local agent and check that it works on its own. Your chat client and account must allow custom MCP tools and task dispatch.

Give this prompt to a coding agent with internet access and permission to run local commands.

> Use the deployment guide at https://github.com/arvoye/arvobridge to install, configure and verify ArvoBridge on this computer. First ask which client I plan to use. Walk me through any authorization steps I need to complete myself.

<details>
<summary>Install and start manually</summary>

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

Check that `doctor` finds your agent and the isolated smoke test passes. Leave the process running after `READY` appears. If PowerShell blocks `npm.ps1`, use `npm.cmd`.

</details>

For a client on the same computer, use [Bearer authentication](./DEPLOYMENT.md#bearer-client). Set up [HTTPS](./DEPLOYMENT.md#remote-https) first for [ChatGPT OAuth](./DEPLOYMENT.md#chatgpt-oauth) or [phone notifications](./DEPLOYMENT.md#phone-notifications).

**Try a read-only task.** The default connection lists nine tools. Choose a project and agent, send this request in chat, then check the path and text against your local copy.

> Ask the local agent to read the README in this project. Return the project directory and the first three lines exactly as written. Leave all files unchanged.

## From plan to review

### Check capacity before assigning work

Ask “How much quota do I have left?” ChatGPT can turn the numbers from your computer into a chart and use reset times to suggest an agent. Which limits and balances you can see depends on the agent and your setup.

Two separate ChatGPT conversations show how the view changes with the question. ChatGPT generated a quota chart in one and a task queue in the other.

<p align="center">
  <a href="./docs/assets/availability.png"><img src="./docs/assets/availability.png" width="410" alt="ChatGPT compares AGY and Codex quotas and reset times, with a note about cached data."></a>
  <br><sub>“How much quota is left?” AGY’s cached figures show 5.7% left for Gemini this week. ChatGPT suggests Codex.</sub>
</p>

### Queue a review while work is still running

While AGY finishes the UI, you can add an instruction to its running session. Queue an independent review by Codex to start when AGY releases the workspace.

<p align="center">
  <a href="./docs/assets/queue.png"><img src="./docs/assets/queue.png" width="410" alt="AGY continues after a new instruction. Codex waits for the workspace."></a>
  <br><sub>Separate chat · AGY is finishing the UI. Codex will review it once the workspace is free.</sub>
</p>

### Check the command on your phone

Private ntfy notifications cover progress, completion, failures and quota alerts. Open a notification to see what changed and what the agent delivered, even if your mobile chat client lacks MCP support. For supported requests, a one-time link lets you inspect a command and its scope, approve or decline it, or answer the agent’s question.

<p align="center">
  <a href="./docs/assets/permission.png"><img src="./docs/assets/permission.png" width="410" alt="An archived approval alert and a separate test page showing the Node.js version check and approval choices."></a>
  <br><sub>“Approval needed” in an archived alert. A separate offline test offers “Allow once” or “Deny.”</sub>
</p>

### Review the work in chat

Ask “What changed, and which tests ran?” Your chat can summarize task records in a table. Clients with interactive views can also show progress cards and charts. Open the code, images or supported documents for a closer look, or transfer original files in either direction.

Suppose you like the type size on the first cover and the colors on the second. In a client that supports MCP Apps, set the first image as a reference, switch to the second and hold to compare. Leave a note on each, check the versions and send both comments back to chat together.

<p align="center">
  <a href="./docs/assets/gallery.png"><img src="./docs/assets/gallery.png" width="410" alt="Two cover drafts with the first pinned for comparison and feedback on both ready to discuss."></a>
  <br><sub>“Use this sea and sunset. Move the title down a little.” Two draft comments, ready to send in a simulated host.</sub>
</p>

### Keep going or ask another agent to review

Stay in the agent’s native session for follow-up work. When switching agents, choose excerpts or files to pass along. The handoff receipt flags gaps so the next agent can retrieve omitted passages. Support for resuming, steering a running task, branching and image input varies by CLI.

[More conversations and demos](./docs/DEMOS.md)

## What runs locally

The gateway handles authentication, private notifications and temporary links. The execution service connects to local agents through Codex App Server or ACP. Both listen on loopback by default. For remote access, forward only the gateway port through an HTTPS tunnel or reverse proxy. Custom ACP agents use the local REST API.

**Quick checks on Windows.** Optional [Coding Tools MCP](./docs/DEPLOYMENT-ADVANCED.md#optional-bridge-maintenance) is off by default and unavailable in strict operator mode. Configure local MCPHub and enable the tools on the gateway to apply patches or run Git, PowerShell and CMD commands over your authenticated connection. Direct file operations stay within the configured workspace. The upstream Safe or Trusted mode governs which commands can run.

## Why I built ArvoBridge

I’m Arvoye. I came to software development through vibe coding, without a computer science background. I usually work out what I want in ChatGPT or Gemini, let an agent on my computer do the work, then bring the results back to the conversation. In my dorm I could live with the copying and pasting. Out with just my tablet, I’d switch windows over remote desktop, scroll back through the terminal and select a screenful of output, only to lose the selection with one stray tap.

So I wrote v0.1, just enough to get me through that routine. I’ve built most of ArvoBridge through the bridge itself since then. I talk through a change, send it to one local agent and ask another to review it. From debugging to checking a release, I keep fixing the things that trip me up along the way.

## Documentation and compatibility

[Deployment](./DEPLOYMENT.md) · [Advanced setup](./docs/DEPLOYMENT-ADVANCED.md) · [Architecture and agent support](./docs/ARCHITECTURE.md) · [Changelog](./CHANGELOG.md)

- Upgrading from v0.7.0 keeps the same 9-tool MCP schema (refresh the MCP tool list if upgrading from v0.6.x or earlier). AGY quota readback uses read-only `agy usage --json` (AGY CLI >= 1.5.22) and degrades to `QUOTA_UNSUPPORTED` on older versions without invoking model inference. Inline galleries and chat attachments depend on the host. Mobile approval and file exchange pages are currently in Chinese.
- Full Windows isolated clean-checkout checks (`npm ci`, `doctor`, `smoke`, `135/135` tests, and `v0.7.0` state upgrade) passed on the functionally identical pre-rename candidate before the `v0.8.0` version bump, followed by syntax and version checks on `v0.8.0`. Earlier Windows checks covered public ChatGPT OAuth on v0.5.0 and isolated OAuth testing on v0.6.0. Live external CLIs, public OAuth on v0.8.0, and macOS/Linux background services and public routing still need verification on the target machine.

[Contributing](./CONTRIBUTING.md) · [Third-party notices](./THIRD_PARTY_NOTICES.md) · [AGPL-3.0-only](./LICENSE)
