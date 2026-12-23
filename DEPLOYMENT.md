# Install and Connect ArvoBridge

[简体中文](./DEPLOYMENT.zh-CN.md) · [Project home](./README.md)

<a id="ai-assisted"></a>

## Start with your coding agent

Paste this prompt into a coding agent or harness that can run local commands and access the internet. Follow its prompts when you need to sign in, approve access, or enter a secret.

> Use the deployment guide at https://github.com/arvoye/arvobridge to install, configure, and verify ArvoBridge based on my needs and local environment. When a step needs my involvement, tell me exactly what to do.

For same-machine use, start the service and connect with [Bearer authentication](#bearer-client). For ChatGPT web or phone notifications, set up [HTTPS](#remote-https) first.

Verify tool discovery and write access in your selected host. Phone links open in a browser independently of mobile MCP support.

## 1. Install and start

You need Node.js 24+ and at least one signed-in local agent that can run tasks independently (Codex, Antigravity, DeepSeek Harness, or a configured ACP agent). Run these commands from the source directory (or download the source from [Releases](https://github.com/arvoye/arvobridge/releases/latest)):

```sh
git clone https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

Skip the first two lines if you already have the source. If Windows PowerShell blocks `npm.ps1`, use `npm.cmd`. Confirm `doctor` finds the agent you plan to use. `smoke` runs against a temporary isolated instance. Once `npm start` prints `READY`, keep that process running.

- **Ports**: The execution service and gateway default to `127.0.0.1:38781` and `127.0.0.1:38782`. If either port is in use, set `WORKBENCH_PORT` or `GATEWAY_PORT` in `.env.local` at the source root, restart, and use the **actual gateway port** printed at startup.
- **Multiple instances**: Set a separate `WORKBENCH_DATA` directory (default `.workbench/`) so state and credentials stay isolated.

<a id="workspace-access"></a>

### Workspace access

Set `WORKBENCH_CWD` in `.env.local` to choose the startup project. Connect only clients you trust—they can list, read, preview, and exchange accessible files and dispatch tasks. Direct file reads do not require per-call approval; command approval depends on the agent runtime and the instance's approval mode.

By default, ArvoBridge discovers sibling projects and accepts existing absolute workspace paths. To restrict direct access, set `WORKBENCH_PROJECT_ROOTS` to the allowed absolute directories (including the startup project), separated by `;` on Windows or `:` on macOS/Linux. Built-in `scratch` and generated `artifacts` remain internally accessible. Note that an agent's own file access follows its runtime and OS permissions—this setting does not restrict an agent running with Full permissions. [Workspace details](./docs/DEPLOYMENT-ADVANCED.md#workspace-details)

<a id="remote-https"></a>

## 2. Set up HTTPS for remote access

We recommend [ngrok](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart). On Windows with Node.js 24, v0.5.0 was verified end-to-end with ngrok for ChatGPT web OAuth and sample file reads.

1. Install and sign in to ngrok, then run `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` (keep your token local). In a separate process, run `ngrok http 127.0.0.1:38782` (substituting your actual gateway port—forward only the gateway). Use a stable domain from your account. If another tunnel already uses that domain, verify what it serves before switching or pick a different domain.
2. Create or edit `.env.local` at the source root with your HTTPS origin. Include the second line for ChatGPT web; Bearer clients and phone notifications only need the first:

   ```dotenv
   WORKBENCH_PUBLIC_BASE_URL=https://your-domain.ngrok-free.app
   WORKBENCH_OAUTH=1
   ```

3. Restart ArvoBridge and keep the tunnel running. Public `/health` should return `200`, and an unauthenticated `POST` to `/mcp/workbench-bridge` should return `401`. [Check commands and other tunnels](./docs/DEPLOYMENT-ADVANCED.md#https-checks)

Cloudflare Named Tunnel, Tailscale Funnel, and self-hosted reverse proxies are alternatives to try. They have not undergone the same end-to-end OAuth acceptance. The proxy must preserve the public `Host` header and support SSE (plus WebSocket for phone notifications).

## 3. Connect and verify

<a id="chatgpt-oauth"></a>

### ChatGPT web OAuth

1. In a [ChatGPT workspace](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) that supports custom MCP servers, add a server with URL `https://your-domain/mcp/workbench-bridge` and choose **OAuth**. Leave Client ID and Secret blank to use Dynamic Client Registration (DCR).
2. On the ArvoBridge consent page, check the domain, resource URL, and [workspace access](#workspace-access). Read the `owner.key` file at the path shown at startup. Enter its contents only on your own gateway's consent page. If ngrok shows an interstitial page, click **Visit Site**.
3. Open a new chat, select the connection with `@`, and run the read-only check below.

<a id="bearer-client"></a>

### Static Bearer

Use any Streamable HTTP MCP client:
- **Same machine**: `http://127.0.0.1:38782/mcp/workbench-bridge` (use your actual gateway port).
- **Remote**: `https://your-domain/mcp/workbench-bridge`.

Store the contents of the `bridge.token` file shown at startup in your client's secret settings and send it as `Authorization: Bearer <token>`. [VS Code example](./docs/DEPLOYMENT-ADVANCED.md#vs-code)

### Verify with a real task

Your client should discover **9 tools** by default (the [optional maintenance setup](./docs/DEPLOYMENT-ADVANCED.md#optional-bridge-maintenance) adds 5 tools). Confirm the target workspace and available agent, then dispatch a small read-only task:

> Dispatch a read-only task to a local agent to read the first few lines of this project's README. Wait for it to finish, then tell me the project directory and what it read.

<a id="phone-notifications"></a>

## 4. Phone notifications and approvals (optional)

These steps apply to v0.6.0+. For v0.5.0, see the [v0.5.0 guide](https://github.com/arvoye/arvobridge/blob/v0.5.0/DEPLOYMENT.md).

### Setup and test

1. **Subscribe in ntfy**: Open the [ntfy app](https://docs.ntfy.sh/subscribe/phone/), subscribe to `workbench` (or your `NTFY_TOPIC`), choose **Use another server**, and enter your HTTPS base URL. Use the `ntfy.token` shown at startup as the Access Token (or username `workbench` with that token as password).
2. **Choose preferences in chat**: Ask ChatGPT to apply the recommended notification preset, or pick your own event categories and progress cadence. Review the summary and confirm before saving—saved preferences persist across restarts.
3. **Send a test push**: Ask for a labeled test notification (runs without starting an agent). Confirm it arrives on your phone and opens the test detail page. To verify lock-screen delivery, repeat once while the phone is locked.

### Defaults, link lifetimes, and offline recovery

- **Recommended preset**: Covers queued/started tasks (short queue waits stay quiet), completion, failure/interruption, approvals, agent questions, quota alerts at 20% and 5%, quota recovery, cache anomalies, and maintenance or sustained delivery issues. Cancellation notices are opt-in.
- **Progress cadence**: Defaults to `hybrid` (sends meaningful stage changes and checks every 5 minutes). You can switch to `periodic`, `event`, `hybrid`, or `off`, pick an interval (e.g., 3, 5, 10, or 15 minutes), and toggle silence warnings or read-only details independently.
- **Link lifetimes**:
  - Read-only detail links stay valid for up to 12 hours while the event remains in history. Refresh manually to see live status, activity, and output; files, raw text, and metrics expand on demand.
  - One-time approval and supported non-secret question links apply only to the active request and expire at its deadline (typically 15 minutes).
  - File links follow their ticket expiry.
- **Mobile delivery**: Always use the authenticated private ntfy channel. On Android, allow notifications, background data, and disable battery restrictions if messages only appear when the app is open. For instant iOS lock-screen push, see [background notifications](./docs/DEPLOYMENT-ADVANCED.md#phone-details).
- **Offline & recovery**: If the phone loses connectivity while your PC stays online, ntfy replays retained messages after reconnection. If only the tunnel drops, the built-in receiver caches messages locally; if the sender cannot reach the receiver, it retries a bounded set of important notices. If your PC goes offline, check task status when back—interrupted tasks may be marked as unknown outcome after a restart. [Recovery and retention rules](./docs/DEPLOYMENT-ADVANCED.md#notification-recovery)

## Common problems

- **Agent not found**: Verify the agent is signed in and can complete a small task in its own CLI, then re-run `npm run doctor`.
- **Public URL opens, but MCP fails**: Confirm the domain matches `WORKBENCH_PUBLIC_BASE_URL` exactly, the gateway was restarted after editing `.env.local`, and the tunnel forwards to this instance's gateway port.
- **Notifications appear in-app, not on lock screen**: Check system notification, background networking, and battery settings. Confirm an in-app test message works before debugging lock-screen delivery.

See the [advanced guide](./docs/DEPLOYMENT-ADVANCED.md) for troubleshooting, upgrades, OAuth revocation, document extraction and optional Windows maintenance.
