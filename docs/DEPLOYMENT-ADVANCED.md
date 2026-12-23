# Advanced ArvoBridge Deployment

[Quick deployment](../DEPLOYMENT.md) · [简体中文](./DEPLOYMENT-ADVANCED.zh-CN.md)

<a id="workspace-details"></a>

## Workspace scope details

- **Default**: With `WORKBENCH_PROJECT_ROOTS` unset, ArvoBridge discovers sibling projects and accepts existing workspaces by absolute path. Missing task directories are created only under the default project roots.
- **Scoped access**: Set `WORKBENCH_PROJECT_ROOTS` to one or more existing absolute directories, separated by `;` on Windows or `:` on macOS/Linux. Include your `WORKBENCH_CWD` in this list. An explicit empty value allows no regular project roots. Registered projects outside the scope stay on disk but become inaccessible to project and task tools. Managed project creation roots, if enabled, must also fall inside this scope.
- **Internal exceptions**: The built-in `scratch` workspace stays available under the state directory, and generated `artifacts` stay accessible to file and attachment tools. In scoped mode, isolated Git worktrees are created under `<project>/.workbench-worktrees/` and require the Git repository root to be within scope.

The execution service validates resolved workspace and target paths after authentication. Agent processes still follow their own runtime and OS permissions—an agent running with Full permissions can access any file its OS account can reach.

<a id="https-checks"></a>

## HTTPS checks and tunnel alternatives

Run `ngrok config add-authtoken "YOUR_NGROK_AUTHTOKEN"` to save your token locally. Substitute your actual domain and gateway port in the commands below.

Verify public reachability and authentication (use `curl.exe` in Windows PowerShell):

```sh
curl -i https://your-assigned-name.ngrok-free.app/health
curl -i -X POST https://your-assigned-name.ngrok-free.app/mcp/workbench-bridge
```

Expect `200` from `/health` and `401` from the unauthenticated MCP request. With OAuth enabled, `resource_metadata` should point to the same HTTPS origin. If both endpoints return `403`, verify that the proxy preserves the public `Host` header and matches `WORKBENCH_PUBLIC_BASE_URL` exactly. If `/health` returns `200` while MCP returns `403`, check proxy path/method rules and gateway `Origin` validation.

For a local ngrok agent connected directly to `127.0.0.1:38782`, you can set `GATEWAY_OAUTH_TRUST_LOOPBACK_PROXY=1` (off by default) to rate-limit OAuth by client IP. Enable this only when the gateway is bound to `127.0.0.1` behind a trusted local proxy that appends or replaces the real client IP. It affects OAuth rate limiting only. [ngrok forwarded headers](https://ngrok.com/docs/gateway/endpoints/http#upstream-headers)

### Alternative HTTPS options

These options follow standard reverse-proxy requirements and **have not undergone full end-to-end public OAuth acceptance in this release**. All forward to `http://127.0.0.1:38782`:

- **Cloudflare Named Tunnel**: Create a named tunnel in Cloudflare Zero Trust and map your Public Hostname to `http://127.0.0.1:38782`. Well suited for long-term use with a custom domain.
- **Tailscale Funnel**: Run `tailscale funnel 38782` on a Tailscale-connected machine.
- **Self-hosted Caddy / Nginx**: Proxy your domain to `127.0.0.1:38782`, preserving the `Host` header and disabling response buffering for streaming endpoints. With Caddy:

  ```caddyfile
  workbench.example.com {
    reverse_proxy 127.0.0.1:38782
  }
  ```

- **Temporary reachability checks only (Cloudflare Quick Tunnel)**: `cloudflared tunnel --url http://127.0.0.1:38782`. Quick Tunnels exit with the process, rotate hostnames on restart, and [do not support SSE](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/), so they cannot be used for full remote or OAuth workflows.

<a id="oauth-revocation"></a>

## Revoke OAuth access

Keep `.workbench/.workbench-oauth/` private and preserve it across upgrades. To revoke all OAuth grants locally:

1. Stop ArvoBridge.
2. Delete `.workbench-oauth/oauth-state.json` inside your state directory.
3. Restart ArvoBridge and recreate the connection in ChatGPT so it registers a new client.

Rotate `owner.key` separately if exposed. Enabling or revoking OAuth does not affect static Bearer clients.

<a id="vs-code"></a>

## VS Code Bearer example

Add this to your workspace `.vscode/mcp.json` or user `mcp.json` (VS Code prompts for the token on connect; for same-machine use, swap `url` to `http://127.0.0.1:38782/mcp/workbench-bridge`). See [VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration).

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

- **Android**: Allow notifications. Both F-Droid and Google Play builds connect directly to self-hosted servers. If messages only arrive when you open the app, check battery optimization, background data, and vendor-specific background restrictions.
- **iOS**: In **Settings → Notifications → ntfy**, allow notifications and check Focus and cellular data. The built-in receiver supports polling. For instant background push with the official iOS app, deploy a separate private ntfy server and set its [`upstream-base-url` to `https://ntfy.sh`](https://docs.ntfy.sh/config/#ios-instant-notifications). Point `WORKBENCH_NTFY_URL` and its credentials at your private server.
- **Connection errors**: For `401/403`, verify the server URL, saved username, and `ntfy.token`. For a missing topic, check `NTFY_TOPIC`. Open your tunnel's `/health` from the phone browser to test reachability; for WebSocket errors, verify your proxy forwards upgrade requests. [Official ntfy phone guide](https://docs.ntfy.sh/subscribe/phone/)
- **Summaries and approvals**: Progress notifications lead with the current stage. On a trusted delivery channel, set `WORKBENCH_PUSH_DISCLOSURE=detailed` to include final results and failure reasons in the notification body. Open a one-time `/a/` link from ntfy or chat to review and submit an approval. Strict local operator mode (`WORKBENCH_STRICT_OPERATOR=1`) restricts approvals to the loopback page and disables remote `/a/` and `/f/` routes.

## Troubleshooting

The gateway does not print per-request logs. Diagnose issues using client errors, `/health`, `.workbench/.workbench-oauth/`, and your tunnel dashboard.

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Browser shows a tunnel warning before the consent page | ngrok's free tier shows an interstitial for browser visits | Click **Visit Site** once; MCP and OAuth machine requests are unaffected |
| Both `/health` and MCP return `403` | Proxy dropped the public `Host` header, or `WORKBENCH_PUBLIC_BASE_URL` / `GATEWAY_ALLOWED_HOSTS` does not match | Preserve `Host` in your proxy, set the exact HTTPS origin in `.env.local`, restart ArvoBridge, and re-test `/health` |
| `/health` returns `200`, but MCP returns `403` | Proxy path/method restrictions or gateway `Origin` validation | Confirm the proxy allows MCP requests, then compare a standard MCP client against `curl` without an `Origin` header |
| `401` challenge points `resource_metadata` at `127.0.0.1` | `WORKBENCH_PUBLIC_BASE_URL` is unset or ArvoBridge was not restarted | Set `WORKBENCH_PUBLIC_BASE_URL` in `.env.local` and restart ArvoBridge |
| Every OAuth path returns `404` | Request `Host` does not match the published OAuth hostname | Access OAuth via the `WORKBENCH_PUBLIC_BASE_URL` host; loopback serves static Bearer only |
| `401` and `404` alternate on one hostname and calls flap | Multiple tunnels share one static hostname and split traffic across backends | Keep only one tunnel per hostname; stop old tunnels before switching backends |
| Consent form POST returns `403` | Origin check failed or browser host mismatches config | Fixed in v0.5.0 via `Referrer-Policy: same-origin`; if it persists, verify the browser hostname matches `WORKBENCH_PUBLIC_BASE_URL` exactly |
| Token exchange returns `invalid_target` | `resource` is not the full `https://<host>/mcp/workbench-bridge` URL | Configure the complete MCP URL in your client; tokens bind strictly to that resource |
| Reusing an authorization code fails | OAuth authorization codes are single-use | Expected behavior; restart authorization from the client |
| Cannot stop an old ngrok process when switching backends | The old agent runs under another account or elevated privileges | Inspect and manage tunnels via the local ngrok Agent API (default `http://127.0.0.1:4040/api/tunnels`) |
| ACP task stops with `ACP_PROMPT_TIMEOUT` (`retry_safe: false`) | Idle or max-turn timeout hit while waiting for an ACP agent (`session/cancel` requested) | Inspect session history and `git status` before resuming instead of blindly retrying; adjust `WORKBENCH_ACP_IDLE_TIMEOUT_MS` or `WORKBENCH_TURN_MAX_MS` in `.env.local` if long silent steps are expected |
| AGY quota reports `QUOTA_UNSUPPORTED` | Installed AGY CLI is older than `1.5.22` and lacks read-only `agy usage --json` | Upgrade AGY CLI to `>= 1.5.22` for zero-inference quota reads; AGY task execution itself is unaffected |

## Running, upgrading, and platform scope

- **Separate processes**: Run ArvoBridge and your HTTPS tunnel independently. If your public hostname changes, update `.env.local`, restart ArvoBridge, and update the URL in your MCP client and ntfy app.
- **Clean upgrades and rollback**: Wait for active tasks and pending approvals to finish, stop ArvoBridge, pull the update, run `npm ci`, and start again. Upgrading from `v0.7.0` to `v0.8.0` preserves the state directory, credentials, and MCP tool schema; refresh the tool list in your MCP client when upgrading from `v0.6.x` or earlier. To roll back, stop ArvoBridge, check out the previous tag (for example `git checkout v0.7.0`), run `npm ci`, and restart.
- **Platform scope**: Full installation checks, automated tests, and live public OAuth acceptance were verified on Windows with Node.js 24. Equivalent POSIX commands are provided, while macOS/Linux background supervision and public routing still require verification on the target machine.

## Optional Python document extractors

Node.js handles plain-text reading and original file transfers directly. Python 3 handles XLSX and PPTX extraction via its standard library. For PDF, DOCX, and large-image resizing, install optional packages with `python -m pip install pypdf python-docx pillow`. Set `WORKBENCH_PYTHON` to specify a particular Python executable.

<a id="notification-recovery"></a>

## Notification recovery and retention

- **Retention limits**: v0.6.0+ queues up to 64 important pending ntfy notices for up to 12 hours (subject to shorter action deadlines and a finite retry budget). The built-in receiver retains up to 200 messages for up to 12 hours.
- **Deduplication & links**: Each delivery uses a stable receipt key on the built-in private receiver (external ntfy servers may ignore it). Open links only inside your trusted private channel, and use a cursor for offline replay. Read-only details reuse bounded event history; closed or expired approvals and questions cannot be resumed from old links.
- **Diagnostics**: Check sender status, the receiver's `/v1/health`, the phone's subscription and VPN route, and lock-screen delivery separately. An HTTP receipt confirms server acceptance. Sustained delivery issues are logged locally and can alert over other configured channels, then report recovery once acceptance resumes—with no extra monitor process or model calls.

## Conversation receipts

- For a quick check, call `workbench_poll` with `task_id` and `detail: "status"`. After a dispatch timeout, poll with the original `client_request_id` alone. If no receipt appears, inspect the original session before retrying.
- Only explicit fieldless MCP confirmations qualify for mobile replies. Handle forms with fields, URLs or uncertain schemas in the original session.
- **Progress polling**: Save the returned `next_seq` and pass it as `after_seq` on the next poll. Always inspect the current task snapshot even when the event page is empty.
- **Cards & receipts**: ArvoBridge returns structured receipts for live steering and queued instructions (a queue receipt confirms acceptance, not execution). In compatible hosts, dispatch, controls, settings, and todos render as compact native cards or tables. Task cards include one or two state-specific quick actions (such as polling the exact task, viewing output, or opening an approval) while preserving existing authorization rules.

<a id="optional-bridge-maintenance"></a>
<a id="optional-bridge-maintenance-on-windows"></a>

## Optional Bridge maintenance on Windows

Maintenance tools run over your existing authenticated MCP URL. They are disabled by default and unavailable in strict operator mode.

1. **Register in local MCPHub**: Add an internal stdio server named `workbench-maintenance` using Python with Coding Tools MCP 0.5.0 and arguments `-m coding_tools_mcp --stdio --workspace <absolute-workspace> --permission-mode safe`. Set `startOnDemand: true` and an `idleTimeoutMs` such as `30000`. Keep this server on the local Hub.
2. **Windows service-account note**: If MCPHub runs under a Windows service account, both the absolute Python path and its underlying base interpreter must be executable by **that service account**, and `PATH` must point to accessible directories. If MCPHub overrides child `PATH`, set a service-safe `PATH` in the launch command before loading Python. Verify with both a directory listing and a read-only shell command. User-profile state and control scripts still require the owning account.
3. **Enable on Bridge gateway**: Set `WORKBENCH_MAINTENANCE=1`, `WORKBENCH_MAINTENANCE_ROOT` (matching the workspace above), and `WORKBENCH_MAINTENANCE_HUB_TOKEN_FILE` (pointing to the Hub credential file; Hub defaults to loopback port `18767`). For ordinary PowerShell scripts, shell expressions, or local dev networking, switch both the Hub command and `WORKBENCH_MAINTENANCE_PERMISSION_MODE` to `trusted`. The bridge verifies upstream workspace and mode before every call.
4. **Reload and verify**: Reload the gateway and refresh your host's tool schema. Test with `workbench_shell(cmd="echo ARVOBRIDGE_OK", workdir=".")`, `workbench_read_file(path="README.md")`, or `workbench_list_dir(path=".")`. Use `workbench_apply_patch` for authorized patches. Poll long-running commands with `workbench_shell_io` using the original `command_id` and empty `chars` before the Hub's idle timeout expires.

Commands follow upstream policy and direct file tools stay within the configured workspace, though Windows does not enforce an OS filesystem sandbox for child shells. Confirm side effects (file writes, service control scripts) in the host. In split deployments, these tools stay usable even if only the execution service is offline; gateway, Hub, or tunnel outages still rely on local maintenance.
