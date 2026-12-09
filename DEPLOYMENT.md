# Install and Connect ArvoBridge

[中文部署指南](./DEPLOYMENT.zh-CN.md) · [README](./README.md)

This guide walks you through starting ArvoBridge locally, exposing the edge gateway over HTTPS for ChatGPT web (built-in OAuth) or standard MCP clients, and optionally setting up phone notifications and mobile approvals.

<a id="ai-assisted"></a>

## Recommended: deploy with a coding agent

Give this guide and the prompt below to a coding agent that works on your computer. For manual setup, start with section 1.

> Read DEPLOYMENT.md. Inspect my OS, Node.js, signed-in agents, intended workspace and ports. Preserve existing services and configuration. Install from the lockfile, run doctor and smoke, then start ArvoBridge. Start with same-machine access. For ChatGPT web or phone access, guide me through signing in to ngrok, finding the assigned domain and forwarding only the gateway port. Tell me which page, fields and hostname to check so I can complete sign-in, secret entry and OAuth consent myself. Keep credentials local. Verify /health, the unauthenticated MCP 401, tool discovery and a read-only result from my project. Once connected, offer to guide phone setup and testing if I need it.

```mermaid
flowchart TD
  Start["1. Install and start locally<br/>npm ci · doctor · smoke · npm start"] --> Mode{"Usage mode"}
  Mode -->|"Same machine only"| LocalBearer["Connect directly to 127.0.0.1:38782<br/>using .workbench/bridge.token"]
  Mode -->|"Remote access"| Tunnel["2. Run an HTTPS tunnel in a separate process<br/>(ngrok recommended, forwarding 38782)"]
  Tunnel --> Env["Update .env.local and restart<br/>WORKBENCH_PUBLIC_BASE_URL (+ WORKBENCH_OAUTH=1 for ChatGPT web)"]
  Env --> Verify["Verify /health returns 200<br/>and unauthenticated MCP returns 401"]
  Verify -->|"ChatGPT web (OAuth)"| Auth["3A. Add custom MCP server in ChatGPT<br/>DCR + enter owner.key on consent page"]
  Verify -->|"Remote static Bearer client"| RemoteBearer["3B. Point client to HTTPS MCP URL<br/>using .workbench/bridge.token"]
  Auth --> Chat["4. Start a new chat, select plugin with @<br/>and run a natural-language check"]
  RemoteBearer --> VerifyTool["4. Confirm 9 tools are discovered<br/>and run a small read-only task"]
  Chat --> Phone["Optional: subscribe phone ntfy app<br/>using Bearer token for alerts & approvals"]
  VerifyTool --> Phone
```

## 1. Start locally

You need a repository checkout containing `package-lock.json`, **Node.js 24 or later**, and at least one supported local agent (Codex, Antigravity, DeepSeek Harness, or a configured ACP agent). Sign in to that agent first and verify it can run a small read-only task in its own CLI.

From the repository root:

```sh
npm ci
npm run doctor
npm run smoke
npm start
```

On Windows, replace `npm` with `npm.cmd` if PowerShell blocks `npm.ps1`. `doctor` checks your environment and local CLI discovery. `smoke` starts a separate process with temporary storage and loopback ports. It uses its own runtime settings and credentials. Use `doctor` to check the CLI tools installed on your machine.

Keep this terminal running once `READY` appears. By default, the execution daemon listens on `127.0.0.1:38781` and the edge gateway listens on `127.0.0.1:38782`, both bound strictly to loopback. If your MCP client runs on the same computer, you can [skip HTTPS and connect with a static Bearer token](#bearer-client).

Set `WORKBENCH_CWD` in `.env.local` to start with your project as the workspace. Set `WORKBENCH_DATA` and choose unused ports if this installation should run alongside another instance. Without a custom state path, credentials and task state live in this checkout's `.workbench/`.

<a id="workspace-access"></a>

### Choose the workspaces a connected client can use

Connect only clients and accounts you trust with this installation. They can list, read and preview permitted local files without a per-file approval prompt. They can also exchange files and dispatch agents. Command approvals apply when the agent runtime requests them.

- **Default:** With `WORKBENCH_PROJECT_ROOTS` unset, ArvoBridge discovers sibling projects and accepts existing workspaces at absolute paths. It creates missing task directories only under the default project roots.
- **Limit direct ArvoBridge access:** Set `WORKBENCH_PROJECT_ROOTS` to one or more existing absolute directories. Separate entries with semicolons on Windows and colons on macOS or Linux. Include your chosen `WORKBENCH_CWD` in this scope. An empty value allows no ordinary project roots. Registered projects outside the scope stay on disk and become unavailable through project and task tools. Managed project creation roots, if enabled, must also be within the limit.
- **Internal workspace and results:** The built-in `scratch` project stays available under the isolated state directory. Generated `artifacts` stay available to file and attachment tools. In scoped mode, new isolated Git worktrees go under the selected project's `.workbench-worktrees/` and require the Git repository root to be within scope.

The daemon checks the resolved workspace and target paths. Agent process access still follows the runtime's permissions and OS controls. An agent running with Full permissions can reach other files that its OS account can access.

## 2. Expose the gateway over HTTPS (ngrok recommended)

For remote access or ChatGPT web, run an HTTPS tunnel or reverse proxy **in a separate process** forwarding traffic only to the edge gateway at `http://127.0.0.1:38782` (never expose `38781`). Regular use and OAuth require a stable hostname, preserved public `Host` headers, and SSE support for Streamable HTTP. If you use mobile ntfy, the proxy must also support WebSocket upgrades.

### Recommended: ngrok (verified with live ChatGPT OAuth)

ngrok's free tier includes one static domain with minimal setup, and it is the setup verified end-to-end with a live ChatGPT web account in this release:

1. Create or sign in to your [ngrok account](https://ngrok.com/), install the agent on the ArvoBridge computer and find **Your Authtoken** in the dashboard. Replace the quoted placeholder with your token in that computer's terminal. This step is needed once per ngrok installation.

   ```sh
   ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"
   ```

2. Find the assigned dev domain for your account. In a second terminal, forward the gateway and confirm the HTTPS address shown. [ngrok CLI quickstart](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart)

   ```sh
   ngrok http 127.0.0.1:38782
   ```

> Keep only one active tunnel per hostname so traffic is not split across multiple backends.

### Alternative HTTPS options

The alternatives below follow standard reverse-proxy requirements and **have not undergone full end-to-end public OAuth acceptance in this release**. Verify behavior against your provider's documentation; all options forward to `http://127.0.0.1:38782`:

- **Cloudflare Named Tunnel**: Create a named tunnel in Cloudflare Zero Trust and map your Public Hostname to `http://127.0.0.1:38782`. Good for long-term use with a custom domain.
- **Tailscale Funnel**: Run `tailscale funnel 38782` on a Tailscale-connected machine.
- **Self-hosted Caddy / Nginx**: Reverse-proxy your domain to `127.0.0.1:38782`, preserving the original `Host` header and avoiding response buffering for streaming endpoints. With Caddy:

  ```caddyfile
  workbench.example.com {
    reverse_proxy 127.0.0.1:38782
  }
  ```

- **Temporary reachability checks only (Cloudflare Quick Tunnel)**: `cloudflared tunnel --url http://127.0.0.1:38782`. Quick Tunnels shut down with the process, rotate hostnames on restart, and [do not support SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), so they are not suitable for full remote or OAuth workflows.

### Add minimal config to `.env.local` and verify

Copy the example file if `.env.local` does not exist yet:

```powershell
# Windows PowerShell
Copy-Item .env.example .env.local
```

```sh
# macOS / Linux (Bash / Zsh)
cp .env.example .env.local
```

Add two lines to `.env.local` and keep the default ports (`WORKBENCH_PUBLIC_BASE_URL` takes only the HTTPS scheme and hostname, with no `/mcp/...` path):

```dotenv
WORKBENCH_PUBLIC_BASE_URL=https://your-assigned-name.ngrok-free.app
WORKBENCH_OAUTH=1
```

- If you only plan to use static Bearer clients and do not need ChatGPT web, omit `WORKBENCH_OAUTH=1`.
- `WORKBENCH_PUBLIC_BASE_URL` controls the Host allowlist, approval and file ticket URLs, and the OAuth issuer and resource identifier. It must match your tunnel hostname exactly. Local loopback hosts on the listening port are allowed by default; set `GATEWAY_ALLOWED_HOSTS` (comma-separated hostnames, no scheme, path, or wildcard) only if your proxy forwards additional `Host` values.
- The built-in private ntfy server is enabled by default (`NTFY_ENABLE=1`).

Save `.env.local`. Leaving the tunnel up, stop ArvoBridge with `Ctrl+C` and start it again with `npm start`. Startup output prints the OAuth issuer, owner key path, and paths to `bridge.token` and `ntfy.token`.

Verify public reachability and auth enforcement (use `curl.exe` in Windows PowerShell):

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

Expect `200` from `/health` and `401` from the unauthenticated MCP request. When OAuth is enabled, `resource_metadata` should point to the same HTTPS origin. If both `/health` and MCP return `403`, check that the proxy preserves the public `Host` header and that `WORKBENCH_PUBLIC_BASE_URL` matches it exactly. If `/health` returns `200` while MCP returns `403`, check proxy path and method restrictions and the gateway’s `Origin` validation.

For an ngrok agent directly connected to `127.0.0.1:38782`, you can set `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1` to rate-limit OAuth by client IP. This option defaults to off. Enable it only for a trusted local proxy that appends or replaces the client address, with the gateway bound to `127.0.0.1`. It applies only to OAuth rate limiting. [ngrok forwarded headers](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

## 3. Connect an MCP client

<a id="chatgpt-oauth"></a>

### Option A: ChatGPT web (built-in single-owner OAuth)

Make sure `WORKBENCH_OAUTH=1` is enabled in `.env.local` and the checks above succeeded. OAuth and MCP share the same gateway port; your proxy must forward `/.well-known/`, `/oauth/workbench/`, and `/mcp/workbench-bridge`.

1. **Add the custom MCP server**  
   In a ChatGPT web workspace with permission to add custom MCP servers, open **Plugins → Add custom MCP server** and enter:
   - **MCP URL**: `https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge` (replace with your actual hostname)
   - **Authentication**: **OAuth**
   - **Client registration**: The gateway advertises Dynamic Client Registration (DCR) and the `workbench:access` scope. ChatGPT usually auto-detects DCR (and marks CIMD unavailable). Keep DCR selected and leave manual Client ID and Client Secret blank.

   > OpenAI documents full custom MCP support on Business and Enterprise/Edu web plans, governed by workspace permissions. Availability on individual plans can change over time; open the Plugins page in your account to check directly. See [Connecting custom MCP servers in ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) and the [OpenAI custom MCP guide](https://developers.openai.com/api/docs/guides/custom-mcp-server).

2. **Approve access on the ArvoBridge consent page**  
   Submitting the form opens your gateway's consent page in the browser:
   - On ngrok's free tier, the browser shows an ngrok interstitial the first time; click **Visit Site** once to continue (machine-to-machine MCP and OAuth requests are unaffected).
   - Verify the callback URL and resource URL shown on the page, then enter the owner key from the path printed at startup (default `.workbench/.workbench-oauth/owner.key`). Enter this key only on your own gateway's consent page.
   - Once granted, ChatGPT can call ArvoBridge tools using this installation’s [workspace access settings](#workspace-access). Review the scope before entering the owner key.


3. **Run a natural-language first check**  
   Open a new chat, type `@` to select the newly connected plugin, and send a plain-language check such as:

   > Are we connected? List my available local agents, current workspace directory, and recent sessions.

   Or run a small read-only check:

   > List the root directory of the current workspace and read the first few lines of README so I can confirm we're pointed at the right folder.

   Confirm the returned root matches your intended workspace. For follow-up turns that need tools, re-select the plugin with `@` if the composer does not keep it active.


**Managing and revoking OAuth grants**: Keep `.workbench/.workbench-oauth/` private and preserve it across upgrades. To revoke all OAuth grants locally, stop ArvoBridge, delete `.workbench-oauth/oauth-state.json` inside your state directory, restart ArvoBridge, and recreate the connection in ChatGPT so it registers a new client. Rotate `owner.key` separately if exposed. Enabling OAuth does not disrupt existing static Bearer clients.

**Verification scope**: Isolated automated and SDK tests cover OAuth discovery, DCR, PKCE, token refresh, revocation, and file reading. On Windows with Node.js 24, an MCP SDK client verified discovery of all 9 tools over public HTTPS; a live ChatGPT web account completed OAuth linking and a sample file read in the isolated sample workspace. Write actions were not verified with that live client in the isolated environment and also depend on client permissions.

<a id="bearer-client"></a>

### Option B: Static Bearer client (VS Code and other Streamable HTTP clients)

Use this path on the same machine, or remotely if your account does not currently have ChatGPT custom MCP access.

- **Same-machine URL**: `http://127.0.0.1:38782/mcp/workbench-bridge`
- **Remote URL**: `https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge`
- **Auth header**: `Authorization: Bearer <token>`, using the token in `.workbench/bridge.token`

Store the token in your client's secret prompt or an environment variable. The three local credentials stay separate: `api-token` is strictly for loopback daemon communication, `bridge.token` is for static Bearer MCP clients, and `ntfy.token` is for phone notifications.

For VS Code, add the following to your workspace `.vscode/mcp.json` or user profile `mcp.json` (VS Code prompts for the token on connect; switch `url` to the `127.0.0.1` address above for same-machine use). See [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "workbenchToken",
      "description": "ArvoBridge bridge token",
      "password": true
    }
  ],
  "servers": {
    "workbench": {
      "type": "http",
      "url": "https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge",
      "headers": {
        "Authorization": "Bearer ${input:workbenchToken}"
      }
    }
  }
}
```

Once the client discovers all 9 ArvoBridge tools, ask it to list local agents and workspace files, then try a small read-only task. Inline gallery previews and native chat file attachments depend on client support.

<a id="phone-notifications"></a>

## 4. Phone notifications and remote approvals (optional)

1. **Install ntfy.** Android offers [F-Droid](https://f-droid.org/en/packages/io.heckel.ntfy/), [Google Play](https://play.google.com/store/apps/details?id=io.heckel.ntfy) and the [official APK](https://github.com/binwiederhier/ntfy-android/releases). On iPhone, use the [App Store](https://apps.apple.com/us/app/ntfy/id1625396347).
2. **Add a subscription.** Tap **+**, enter `workbench` or your `NTFY_TOPIC`, and use **Use another server** to enter the tunnel's HTTPS origin without a path. On iOS you can also set **Default server** in Settings.
3. **Authenticate.** Use the value from the `ntfy.token` file shown at startup as the **Access Token** if your app offers that field. For username/password login, enter `workbench` as the username and the same `ntfy.token` as the password. Add the user for the same HTTPS origin under **Settings → Users → Add user** if your app stores users separately. HTTP checks passed for Bearer and Basic, and the WebSocket check passed for Basic.
4. **Test delivery.** Ask your connected chat to send a test push (`workbench_notifications(action: "test_push")`). Check the open app first, then repeat with the screen locked or on cellular data.

- **Android** — Allow notifications. Both F-Droid and Google Play builds connect directly to self-hosted servers. If delivery resumes only when you open the app, check battery optimization, background data and device-specific background restrictions.
- **iOS** — In **Settings → Notifications → ntfy**, allow notifications. Check Focus and cellular data. The built-in service supports polling. For instant background push, deploy [official ntfy with an APNs/Firebase upstream](https://docs.ntfy.sh/config/#ios-instant-notifications) separately and set `WORKBENCH_NTFY_URL` and its credentials in ArvoBridge.
- **Connection errors** — For `401/403`, check the exact server address, saved user and matching `ntfy.token`. For a missing topic, check `NTFY_TOPIC`. Open the tunnel's `/health` from the phone to check reachability. For WebSocket errors, verify that the proxy forwards upgrades. [Official ntfy phone guide](https://docs.ntfy.sh/subscribe/phone/)
- **Summaries and approvals** — Progress messages lead with the current stage. To include final results and failure reasons in the message body, set `WORKBENCH_PUSH_DISCLOSURE=detailed` for a trusted delivery channel. Open a one-time `/a/` link from ntfy or chat to review and submit an approval. Strict local operator mode (`WORKBENCH_STRICT_OPERATOR=1`) keeps approvals on the loopback page and disables remote `/a/` and `/f/` routes.

## 5. Troubleshooting

The gateway does not print per-request logs. Diagnose issues using client error messages, `/health`, the `.workbench/.workbench-oauth/` state file, and your tunnel dashboard.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Browser shows a tunnel warning before the consent page | ngrok's free tier inserts an interstitial for browser visits | Click **Visit Site** once; machine requests for MCP and OAuth are unaffected |
| Both `/health` and MCP return `403` | The proxy dropped the public `Host` header, or `WORKBENCH_PUBLIC_BASE_URL` (or `GATEWAY_ALLOWED_HOSTS`) does not match | Configure the proxy to preserve `Host`, put the exact HTTPS origin in `.env.local`, restart ArvoBridge, and re-test `/health` with `curl` |
| `/health` returns `200`, but MCP returns `403` | Proxy path or HTTP method restrictions, or gateway origin validation | Check that the proxy forwards the required MCP requests, then compare a standard MCP client with curl without an `Origin` header and inspect gateway validation |
| `401` challenge points `resource_metadata` at `127.0.0.1` | `WORKBENCH_PUBLIC_BASE_URL` is missing or ArvoBridge was not restarted after editing `.env.local` | Set `WORKBENCH_PUBLIC_BASE_URL` in `.env.local` and restart ArvoBridge |
| Every OAuth path returns `404` | The request `Host` does not match the published OAuth hostname | Access OAuth via the `WORKBENCH_PUBLIC_BASE_URL` hostname; loopback only serves static Bearer |
| `401` and `404` alternate on one hostname and tool calls flap | Multiple tunnels are attached to the same static hostname and split traffic across backends | Keep only one tunnel per hostname; remove or stop old tunnels before switching backends |
| Consent form POST returns `403` | Origin check failed or browser host does not match configuration | Fixed in v0.5.0 via `Referrer-Policy: same-origin`; if it persists, verify the browser hostname matches `WORKBENCH_PUBLIC_BASE_URL` exactly |
| Token exchange returns `invalid_target` | `resource` is not the full `https://<host>/mcp/workbench-bridge` URL | Configure the complete MCP URL in your client; tokens bind strictly to that resource |
| Reusing an authorization code fails | OAuth authorization codes are single-use | Expected behavior; restart the authorization flow from the client |
| Cannot stop an old ngrok process when switching backends | The old agent runs under another account or elevated privileges | Inspect and manage tunnels using the local ngrok Agent API (default `http://127.0.0.1:4040/api/tunnels`; check your actual configuration). Follow the ngrok API documentation for specific operations |

## 6. Running, upgrading, and platform scope

- **Separate processes**: Run ArvoBridge and your HTTPS tunnel as independent processes. If your public hostname changes, update `.env.local`, restart ArvoBridge, and update the URL in your MCP client and ntfy app.
- **Clean upgrades**: Wait for active tasks and pending approvals to finish, stop ArvoBridge, pull the update, run `npm ci`, and start ArvoBridge again. Refresh the tool list in your MCP client if tool definitions changed. Keep your existing state directory and separate credentials intact across upgrades.
- **Platform scope**: Full installation checks, automated tests, and live public OAuth acceptance were completed on Windows with Node.js 24. Equivalent POSIX commands are included here, while background supervision and public routing on macOS and Linux still require verification on the target machine.

<a id="web-adapters"></a>

## 7. Optional add-ons: web adapters and Python extractors

<a id="optional-experimental-web-adapters"></a>

### Optional experimental web adapters (ChatGPT / Gemini)

These adapters use browser automation against an existing signed-in ChatGPT or Gemini web session—the opposite direction from connecting ChatGPT as an MCP client in Section 3. Because they automate web interfaces rather than official APIs, availability depends on UI changes, anti-abuse controls, and provider terms; if your setup also routes through a separate reverse proxy, assess that path and the relevant terms as well. Native local agent dispatch runs independently when this feature is off.

Before enabling CDP mode:
1. Ensure ArvoBridge can locate `playwright-core` and a compatible `webask.mjs` (default path `~/.ai-browser-bridge/webask.mjs`; override with `WORKBENCH_PLAYWRIGHT` and `WEBASK_SCRIPT`).
2. Launch Chrome with a dedicated signed-in profile and a loopback debugging port (default `WEBASK_PORT=9222`).
3. Set `WORKBENCH_WEB_CDP=1` in `.env.local` and restart ArvoBridge.

Known limitations: the legacy `webask` path has a narrower feature set; web tasks may receive provider refusals; editing or regenerating past web replies and explicitly invoking hosted web Skills are outside this release's interface.

### Optional Python document extractors

Node.js handles plain-text reading and original file transfers. Python 3 handles XLSX and PPTX extraction with its standard library. For PDF, DOCX and large-image resizing, install the optional packages with `python -m pip install pypdf python-docx pillow`. Set `WORKBENCH_PYTHON` to that environment's Python executable if needed.
