# ArvoBridge demos and real records

[Project home](../README.md) · [简体中文](./DEMOS.zh-CN.md)

## ChatGPT interaction demos

These six Chinese-language scenes were generated in ChatGPT from real past workflows and data. See “What you can do” below for original conversations, phone notifications, and approval records. Click any image to view full size.

<p align="center"><a href="./assets/demo-01-quota.png">Agent quotas</a> · <a href="./assets/demo-02-handoff.png">Native-session handoff</a></p>

<p align="center">
  <a href="./assets/demo-01-quota.png"><img src="./assets/demo-01-quota.png" width="392" alt="Agent quotas"></a>
  &emsp;
  <a href="./assets/demo-02-handoff.png"><img src="./assets/demo-02-handoff.png" width="392" alt="Native-session handoff"></a>
</p>

<p align="center"><a href="./assets/demo-03-progress.png">AGY progress and pending approval</a> · <a href="./assets/demo-04-approval.png">Codex remote approval</a></p>

<p align="center">
  <a href="./assets/demo-03-progress.png"><img src="./assets/demo-03-progress.png" width="392" alt="AGY progress and pending approval"></a>
  &emsp;
  <a href="./assets/demo-04-approval.png"><img src="./assets/demo-04-approval.png" width="392" alt="Codex remote approval"></a>
</p>

<p align="center"><a href="./assets/demo-05-diagnosis.png">Past AGY failure diagnosis</a> · <a href="./assets/demo-06-results.png">Earlier verification and payload comparison</a></p>

<p align="center">
  <a href="./assets/demo-05-diagnosis.png"><img src="./assets/demo-05-diagnosis.png" width="392" alt="Past AGY failure diagnosis"></a>
  &emsp;
  <a href="./assets/demo-06-results.png"><img src="./assets/demo-06-results.png" width="392" alt="Earlier verification and payload comparison"></a>
</p>

## What you can do

<details>
<summary>See the original dispatch conversation and full handoff card</summary>

**The complete dispatch conversation**

<p align="center">
  <a href="./assets/native-session-handoff.png"><img src="./assets/native-session-handoff.png" width="480" alt="The original request, tool call, dispatch confirmation and complete handoff card in ChatGPT."></a>
</p>

</details>

### Resume sessions and coordinate agents

Open the same native session from your terminal or IDE. Queue work by workspace or use separate Git worktrees. Resume, fork, steer or cancel where the agent supports it. Share context through handoff files and project todos.

<details>
<summary>See quota comparison and a queued handoff</summary>

**Quota snapshot and dispatch recommendation**

<p align="center">
  <a href="./assets/quota-comparison.png"><img src="./assets/quota-comparison.png" width="480" alt="The user asks for quotas. ChatGPT compares the values, proposes who should take the next task and identifies cached data."></a>
</p>

**Waiting for the workspace**

<p align="center">
  <a href="./assets/agent-handoff.png"><img src="./assets/agent-handoff.png" width="480" alt="ChatGPT explains how it will reuse work in progress. AGY continues running, and Codex waits for the workspace."></a>
</p>

</details>

### Follow progress and approve from your phone

Private ntfy checks for new progress every five minutes by default and sends completion, failure, approval and quota alerts. Approvals default to human confirmation in chat or on a one-time mobile page.

<details>
<summary>See phone notifications and a one-time approval</summary>

**Notifications from one task**

<p align="center">
  <a href="./assets/mobile-notifications.png"><img src="./assets/mobile-notifications.png" width="350" alt="Start, approval request and completion notifications from one remote test."></a>
</p>

**One-time approval page**

<p align="center">
  <a href="./assets/mobile-approval.png"><img src="./assets/mobile-approval.png" width="350" alt="A mobile approval page showing the command, its effects and the choices."></a>
</p>

Quota alerts cover the 20% and 5% thresholds, five-hour window recovery and significant cold-cache anomalies. You can restrict approval to the local operator page.

[Progress and quota alerts from a separate task](./assets/mobile-progress-quota.png) · [Phone setup](../DEPLOYMENT.md#phone-notifications)

</details>

### Review the work in the same chat

Read workspace files, review verification results or exchange originals through short-lived links. Document extraction covers common PDF and Office formats. Clients that support MCP Apps can open a gallery with zoom and annotations.

> Compare the two screenshots and mark a change on each. Review file names and versions together. Confirm the comments reached chat before dispatching edits.
<details>
<summary>Earlier engineering review</summary>

**An earlier optimization report**

<p align="center">
  <a href="./assets/engineering-results.png"><img src="./assets/engineering-results.png" width="480" alt="ChatGPT reads the task result and reports run time, cache hit rate, 101 tests and payload size changes."></a>
</p>

</details>

<details>
<summary>Quota-cache diagnosis</summary>

**Reading back a quota-cache diagnosis**

<p align="center">
  <a href="./assets/diagnosis.png"><img src="./assets/diagnosis.png" width="480" alt="The user asks about an earlier quota failure. ChatGPT explains the stale cache record and reports targeted verification."></a>
</p>

</details>

## v0.5.0 verification records

The **101/101** figure in the results image is from the optimization task shown. A later v0.5.0 acceptance run recorded **111/111**, and the pre-rename candidate passed **113/113** regression tests. On Windows with Node.js 24, the SDK discovered all 9 tools over public HTTPS, and ChatGPT web completed ngrok OAuth and a sample file read.
