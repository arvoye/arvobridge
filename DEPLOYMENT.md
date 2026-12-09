# Install and Connect ArvoBridge

[简体中文](./DEPLOYMENT.zh-CN.md) · [Project home](./README.md)

<a id="ai-assisted"></a>

## Start with your coding agent

Paste this prompt into the coding agent or harness you already use. It needs to be able to run local commands and access the internet. Follow its instructions when you need to sign in, approve access, or enter a secret.

> Use the deployment guide at https://github.com/arvoye/arvobridge to install, configure, and verify ArvoBridge based on my needs and local environment. When a step needs my involvement, tell me exactly what to do.

For use on this computer, start the service and connect with [Bearer authentication](#bearer-client). Set up [HTTPS](#remote-https) for ChatGPT web or phone notifications.

## 1. Install and start

You need Node.js 24+ and at least one signed-in local agent that can run tasks on its own (Codex, Antigravity, DeepSeek Harness, or a configured ACP agent). Run the commands from the source checkout. You can also download the source from [Releases](https://github.com/arvoye/arvobridge/releases/latest).

```sh
git clone --branch v0.5.0 https://github.com/arvoye/arvobridge.git
cd arvobridge
npm ci
npm run doctor
npm run smoke
npm start
```

Skip the first two lines if you already have the source. If Windows PowerShell blocks `npm.ps1`, use `npm.cmd`. Check that `doctor` finds the agent you want. The smoke test uses a temporary instance. Once startup shows `READY`, keep that process running.

The execution service and gateway default to `127.0.0.1:38781` and `127.0.0.1:38782`, respectively. If either port is busy, set an unused `WORKBENCH_PORT` or `GATEWAY_PORT` in `.env.local` at the source root. Restart and use the **actual gateway port** from the startup output. For a second instance, set a separate `WORKBENCH_DATA` to keep its state and credentials separate. The default state directory is `.workbench/`.

<a id="workspace-access"></a>

### Workspace access

Set `WORKBENCH_CWD` in `.env.local` to choose the startup project. Connect only clients you trust. They can list, read, preview, and exchange accessible files and dispatch tasks. Direct file reads need no per-call approval. Command approval depends on the agent runtime and the instance’s approval settings.

By default, ArvoBridge can discover sibling projects and accept existing absolute workspace paths. To limit direct access, set `WORKBENCH_PROJECT_ROOTS` to the allowed absolute directories, including the startup project. Separate paths with semicolons on Windows and colons on macOS or Linux. Built-in `scratch` and generated `artifacts` have internal access exceptions. The agent’s own file permissions come from its runtime and OS. This setting does not restrict an agent running with Full permissions. [Workspace details](./docs/DEPLOYMENT-ADVANCED.md#workspace-details)

<a id="remote-https"></a>

## 2. Set up HTTPS for remote access

We recommend [ngrok](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart). With v0.5.0 on Windows and Node.js 24, this setup was used to authorize ChatGPT web via OAuth and read a sample file.

1. Install and sign in to ngrok, then run `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"`. Replace the placeholder with your token and keep it on this machine. Run `ngrok http 127.0.0.1:38782` in a separate process, using the actual gateway port. Forward only the gateway. Check the HTTPS address and use a stable domain from your account. If a tunnel is already using the domain, confirm what it serves before switching it, or use a different domain.
2. Create or edit `.env.local` in the source root with your HTTPS base URL. Include the second line for ChatGPT web. Bearer clients and phone notifications only need the first.

   ```dotenv
   WORKBENCH_PUBLIC_BASE_URL=https://your-domain.ngrok-free.app
   WORKBENCH_OAUTH=1
   ```

3. Restart ArvoBridge and keep the tunnel running. The public `/health` should return `200`. A POST to `/mcp/workbench-bridge` without a token should return `401`. [Check commands and other tunnels](./docs/DEPLOYMENT-ADVANCED.md#https-checks)

Cloudflare Named Tunnel, Tailscale Funnel, and self-hosted reverse proxies are alternatives without the same end-to-end OAuth verification. The proxy needs to preserve the public `Host` and support SSE. Phone notifications also need WebSocket support.

## 3. Connect and verify

<a id="chatgpt-oauth"></a>

### ChatGPT web OAuth

1. In a [ChatGPT workspace](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) that allows custom MCP, add a server. Set its URL to `https://your-domain/mcp/workbench-bridge` and choose **OAuth**. Use the default dynamic client registration (DCR) without entering a Client ID or Secret.
2. On the ArvoBridge consent page, check the domain, resource URL, and [workspace access](#workspace-access). Read the `owner.key` indicated at startup and enter it only on your own gateway’s consent page. If ngrok shows an interstitial, select **Visit Site**.
3. Open a new conversation, select the connection with `@`, and try the read-only task below.

<a id="bearer-client"></a>

### Static Bearer

Use a Streamable HTTP MCP client. On the same machine, connect to `http://127.0.0.1:38782/mcp/workbench-bridge`, using the actual gateway port. For remote access, use the same path on your HTTPS domain. Store the contents of the `bridge.token` file shown at startup in your client’s secret settings and send it as `Authorization: Bearer <token>`. [VS Code example](./docs/DEPLOYMENT-ADVANCED.md#vs-code)

### Verify with a real task

Your client should discover **9 tools**. Confirm the target workspace and available agent, then dispatch a task and check the result after the local agent finishes. For example:

> Dispatch a read-only task to a local agent to read the first few lines of this project’s README. Wait for it to finish, then tell me the project directory and what it read.

<a id="phone-notifications"></a>

## 4. Phone notifications and approvals (optional)

In the [ntfy app](https://docs.ntfy.sh/subscribe/phone/), subscribe to `workbench` (or your `NTFY_TOPIC`) and choose **Use another server**. Enter the same HTTPS base URL. Use the `ntfy.token` shown at startup as the Access Token. If the app asks for a username and password, use `workbench` and that token. Ask the agent to send a test notification and check delivery in the app and on the lock screen. One-time links in notifications let you review and approve or deny requests. For instant iOS lock-screen delivery, see the [advanced settings](./docs/DEPLOYMENT-ADVANCED.md#phone-details).

## Common problems

- **Agent not found**. Confirm it is signed in and can complete a small task in its own environment, then check `doctor`. An existing harness with command and network access can handle the installation.
- **Public URL works but MCP does not**. Check that the domain matches `WORKBENCH_PUBLIC_BASE_URL` exactly, the gateway was restarted, and the tunnel points to this instance’s gateway port.
- **Notifications work in-app but not on the lock screen**. Check phone notification and background settings. Verify one test message in the app before troubleshooting lock-screen delivery.

<a id="web-adapters"></a>
<a id="optional-experimental-web-adapters"></a>

The [advanced guide](./docs/DEPLOYMENT-ADVANCED.md) covers diagnostics, upgrades, OAuth revocation, and [experimental web adapters](./docs/DEPLOYMENT-ADVANCED.md#web-adapters).
