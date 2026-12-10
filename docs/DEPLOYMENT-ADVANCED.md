# Advanced ArvoBridge deployment

[Quick deployment](../DEPLOYMENT.md) · [简体中文](./DEPLOYMENT-ADVANCED.zh-CN.md)

<a id="workspace-details"></a>

## Workspace scope details

- **Default:** With `WORKBENCH_PROJECT_ROOTS` unset, ArvoBridge discovers sibling projects and accepts existing workspaces at absolute paths. It creates missing task directories only under the default project roots.
- **Limit direct ArvoBridge access:** Set `WORKBENCH_PROJECT_ROOTS` to one or more existing absolute directories. Separate entries with semicolons on Windows and colons on macOS or Linux. Include your chosen `WORKBENCH_CWD` in this scope. An empty value allows no ordinary project roots. Registered projects outside the scope stay on disk and become unavailable through project and task tools. Managed project creation roots, if enabled, must also be within the limit.
- **Internal workspace and results:** The built-in `scratch` project stays available under the isolated state directory. Generated `artifacts` stay available to file and attachment tools. In scoped mode, new isolated Git worktrees go under the selected project's `.workbench-worktrees/` and require the Git repository root to be within scope.

The daemon checks the resolved workspace and target paths. Agent process access still follows the runtime's permissions and OS controls. An agent running with Full permissions can reach other files that its OS account can access.

<a id="https-checks"></a>

## HTTPS checks and tunnel alternatives

Run `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` to configure ngrok locally. Substitute your actual domain and gateway port in the examples.

Verify public reachability and auth enforcement (use `curl.exe` in Windows PowerShell):

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

Expect `200` from `/health` and `401` from the unauthenticated MCP request. When OAuth is enabled, `resource_metadata` should point to the same HTTPS origin. If both `/health` and MCP return `403`, check that the proxy preserves the public `Host` header and that `WORKBENCH_PUBLIC_BASE_URL` matches it exactly. If `/health` returns `200` while MCP returns `403`, check proxy path and method restrictions and the gateway’s `Origin` validation.

For an ngrok agent directly connected to `127.0.0.1:38782`, you can set `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1` to rate-limit OAuth by client IP. This option defaults to off. Enable it only for a trusted local proxy that appends or replaces the client address, with the gateway bound to `127.0.0.1`. It applies only to OAuth rate limiting. [ngrok forwarded headers](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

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

<a id="oauth-revocation"></a>

## Revoke OAuth access

**Managing and revoking OAuth grants**: Keep `.workbench/.workbench-oauth/` private and preserve it across upgrades. To revoke all OAuth grants locally, stop ArvoBridge, delete `.workbench-oauth/oauth-state.json` inside your state directory, restart ArvoBridge, and recreate the connection in ChatGPT so it registers a new client. Rotate `owner.key` separately if exposed. Enabling OAuth does not disrupt existing static Bearer clients.

<a id="vs-code"></a>

## VS Code Bearer example

For VS Code, add the following to your workspace `.vscode/mcp.json` or user profile `mcp.json` (VS Code prompts for the token on connect; switch `url` to the same-machine URL in the quick guide for same-machine use). See [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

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

<a id="phone-details"></a>

## Background notifications and approvals

- **Android** — Allow notifications. Both F-Droid and Google Play builds connect directly to self-hosted servers. If delivery resumes only when you open the app, check battery optimization, background data and device-specific background restrictions.
- **iOS** — In **Settings → Notifications → ntfy**, allow notifications. Check Focus and cellular data. The built-in service supports polling. For instant background push, deploy [official ntfy with an APNs/Firebase upstream](https://docs.ntfy.sh/config/#ios-instant-notifications) separately and set `WORKBENCH_NTFY_URL` and its credentials in ArvoBridge.
- **Connection errors** — For `401/403`, check the exact server address, saved user and matching `ntfy.token`. For a missing topic, check `NTFY_TOPIC`. Open the tunnel's `/health` from the phone to check reachability. For WebSocket errors, verify that the proxy forwards upgrades. [Official ntfy phone guide](https://docs.ntfy.sh/subscribe/phone/)
- **Summaries and approvals** — Progress messages lead with the current stage. To include final results and failure reasons in the message body, set `WORKBENCH_PUSH_DISCLOSURE=detailed` for a trusted delivery channel. Open a one-time `/a/` link from ntfy or chat to review and submit an approval. Strict local operator mode (`WORKBENCH_STRICT_OPERATOR=1`) keeps approvals on the loopback page and disables remote `/a/` and `/f/` routes.

## Troubleshooting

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

## Running, upgrading, and platform scope

- **Separate processes**: Run ArvoBridge and your HTTPS tunnel as independent processes. If your public hostname changes, update `.env.local`, restart ArvoBridge, and update the URL in your MCP client and ntfy app.
- **Clean upgrades**: Wait for active tasks and pending approvals to finish, stop ArvoBridge, pull the update, run `npm ci`, and start ArvoBridge again. Refresh the tool list in your MCP client if tool definitions changed. Keep your existing state directory and separate credentials intact across upgrades.
- **Platform scope**: Full installation checks, automated tests, and live public OAuth acceptance were completed on Windows with Node.js 24. Equivalent POSIX commands are included here, while background supervision and public routing on macOS and Linux still require verification on the target machine.

<a id="web-adapters"></a>

## Optional add-ons: web adapters and Python extractors

Browser execution agents and automatic Council are archived and disabled by default. Existing history and implementation are retained. To restore them, set `WORKBENCH_ARCHIVED_FEATURES=1` on both the execution service and gateway before an approved restart, then refresh the host's tool schema. Native local dispatch, parallel tasks, session continuation and handoffs are available by default.

<a id="optional-experimental-web-adapters"></a>

### Optional experimental web adapters (ChatGPT / Gemini)

These adapters use browser automation against an existing signed-in ChatGPT or Gemini web session—the opposite direction from connecting ChatGPT as an MCP client in the [quick guide](../DEPLOYMENT.md#chatgpt-oauth). Because they automate web interfaces rather than official APIs, availability depends on UI changes, anti-abuse controls, and provider terms; if your setup also routes through a separate reverse proxy, assess that path and the relevant terms as well. Native local agent dispatch runs independently when this feature is off.

Before enabling CDP mode:
1. Ensure ArvoBridge can locate `playwright-core` and a compatible `webask.mjs` (default path `~/.ai-browser-bridge/webask.mjs`; override with `WORKBENCH_PLAYWRIGHT` and `WEBASK_SCRIPT`).
2. Launch Chrome with a dedicated signed-in profile and a loopback debugging port (default `WEBASK_PORT=9222`).
3. Set `WORKBENCH_WEB_CDP=1` in `.env.local` and restart ArvoBridge.

Known limitations: the legacy `webask` path has a narrower feature set; web tasks may receive provider refusals; editing or regenerating past web replies and explicitly invoking hosted web Skills are outside this release's interface.

### Optional Python document extractors

Node.js handles plain-text reading and original file transfers. Python 3 handles XLSX and PPTX extraction with its standard library. For PDF, DOCX and large-image resizing, install the optional packages with `python -m pip install pypdf python-docx pillow`. Set `WORKBENCH_PYTHON` to that environment's Python executable if needed.
<a id="notification-recovery"></a>

## Notification recovery and retention

The v0.6.0 development source keeps at most 64 important pending ntfy notices for up to 12 hours, subject to shorter action deadlines and a finite retry budget. The built-in receiver keeps up to 200 messages for up to 12 hours. Each send has a stable receipt key on the private receiver. External ntfy servers may ignore that key. Open links only in your trusted private channel, and use a cursor for offline replay. Read-only details use the existing bounded event history. Closed or expired approvals and questions cannot be resumed from a prior link.

Compare the sender status, the receiver's /v1/health, the phone’s current subscription and VPN route, and the lock-screen result. Receiving an HTTP receipt confirms the server accepted the message. A degraded notification route is recorded locally and can alert through other configured channels. After acceptance resumes, the private route can report recovery. No separate monitor or model request runs.

## Conversation receipts

For progress, save the returned `next_seq` and send it as `after_seq` on the next poll. The current snapshot can change even when the event page is empty.

ArvoBridge supplies structured receipts for live steering and queued instructions. In a compatible host, the instructions prefer compact native cards or tables for dispatch, task controls, settings and to-dos. A queue receipt confirms acceptance into the queue. Task cards suggest one or two actions for the current state, such as polling the exact task, viewing its result, or opening an approval. The host chooses native controls or short follow-up commands. Existing authorization still applies.

## Optional Bridge maintenance on Windows

Maintenance uses the existing authenticated MCP URL. It is off by default and unavailable in strict operator mode. Register an internal stdio server named `workbench-maintenance` in your local MCPHub. Use Python with Coding Tools MCP 0.5.0 and arguments `-m coding_tools_mcp --stdio --workspace <absolute-workspace> --permission-mode safe`. Set `startOnDemand: true` and an `idleTimeoutMs` such as 30000. Keep this server on the local Hub.

If MCPHub runs as a Windows service account, use an absolute Python path and a base interpreter the **service account** can execute. Use a PATH that account can read. If MCPHub replaces the child PATH, set a service-safe PATH in its launch command before importing the Python module. Verify with both directory listing and a read-only shell command. User-profile state and control scripts still require the account that owns them.

On the Bridge gateway, set `WORKBENCH_MAINTENANCE=1`, `WORKBENCH_MAINTENANCE_ROOT` to the same workspace, and `WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE` to the existing Hub credential file. The Hub must listen on loopback, port 18767 by default. If you want the upstream `trusted` profile for ordinary PowerShell scripts, shell expressions and development networking, set it in both the Hub command and `WORKBENCH_MAINTENANCE_PERMISSION_MODE`. The bridge checks the upstream workspace and profile before calling a tool.

After an approved gateway reload, refresh the existing tool schema. Try `workbench_shell(cmd="echo ARVOBRIDGE_OK", workdir=".")`, `workbench_read_file(path="README.md")` or `workbench_list_dir(path=".")`. Use `workbench_apply_patch` for an authorized patch. A running command can be polled using `workbench_shell_io` with the original `command_id` and empty `chars`. The command ID belongs to the Hub's current Python process. Poll before its idle deadline.

The upstream policy applies to commands. Direct file tools use the configured workspace. Windows does not enforce an OS filesystem sandbox for the child shell. Confirm side effects in the host, including file edits and the use of existing service control scripts. Split deployments can keep the tools available when only the executor is offline. Gateway, Hub or tunnel outages use the existing local maintenance path.

## Gemini planning

For Gemini planning, try the existing authenticated HTTPS MCP endpoint in Developer Mode. Check initialization, static schemas and a read-only status call before dispatch. Account access, OAuth and rendering need client verification. [Gemini Developer Mode](https://developers.google.com/connected-apps/mcp/dev-mode)
