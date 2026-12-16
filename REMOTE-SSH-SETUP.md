# Remote-SSH Deployment and Configuration

This guide explains how to keep Atlassian Delivery MCP running on Windows and let a Copilot Agent in a VS Code Remote-SSH session access it through an SSH reverse tunnel.

## Architecture

```text
Remote Copilot Agent
  -> remote 127.0.0.1:18765
  -> SSH RemoteForward tunnel
  -> Windows 127.0.0.1:3000/mcp
  -> Jira Cloud / Zephyr Squad Cloud
```

- The MCP HTTP service and Jira/Zephyr API credentials stay on Windows.
- The local VS Code UI extension starts and monitors the MCP HTTP service.
- Each remote host needs one SSH tunnel. Multiple windows and Copilot sessions on that host can use the same tunnel without sharing conversation context.
- The remote Copilot user configuration contains the MCP URL; the remote harness supplies a separate MCP bearer token.
- The HTTP service listens only on Windows `127.0.0.1`; do not bind it to a public address.

## 1. Prepare the Windows host

For this Remote-SSH setup, install the `.tgz` into a **fixed Windows directory**.
Do not use the `npx` command for this setup: `npx` uses its own cache and the VS
Code extension does not search that cache. The `.tgz` is the package to install;
`--prefix` is the destination directory:

```powershell
$packageUrl = 'https://github.com/wwilson414/atlassian-delivery-mcp/releases/download/v0.2.2/atlassian-delivery-mcp-0.2.2.tgz'
$mcpHome = Join-Path $HOME '.copilot\mcp\atlassian-delivery-mcp'
$packageName = ([uri]$packageUrl).Segments[-1]
$package = Join-Path $HOME "Downloads\$packageName"

New-Item -ItemType Directory -Force -Path $mcpHome | Out-Null
Invoke-WebRequest $packageUrl -OutFile $package
npm install --prefix $mcpHome $package
```

Replace `$packageUrl` with the `.tgz` download URL from the chosen
[GitHub Release](https://github.com/wwilson414/atlassian-delivery-mcp/releases).
New releases use `atlassian-delivery-mcp-<version>.tgz`; older releases have different filenames.
The MCP script is installed at
`$mcpHome\node_modules\@wwilson414\atlassian-delivery-mcp\atlassian-delivery-mcp.js`.
Create `.env` directly inside `$mcpHome` (alongside `node_modules`), not in the
download folder or inside `node_modules`. If migrating from a ZIP or source
checkout, copy your existing `.env` to `$mcpHome`.

The `.env` file needs Jira and Zephyr credentials, plus the HTTP configuration:

```dotenv
JIRA_EMAIL=...
JIRA_API_TOKEN=...
USER_ACCOUNT_ID=...
ZEPHYR_ACCESS_KEY=...
ZEPHYR_SECRET_KEY=...
MCP_HTTP_TOKEN=<random-secret-at-least-32-bytes>
MCP_HTTP_PORT=3000
```

Generate a random token:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Do not put the token in a repository, synchronized settings, or chat. If it has been exposed, generate a new token and update both sides.

Install the **Atlassian Delivery MCP HTTP Server** VSIX from the same release in
**local Windows VS Code**. This extension starts the HTTP server from the
installed `.tgz`; it does not contain the MCP server itself.
Confirm that it appears under **Local - Installed**, not only under the SSH host.
In local Windows User Settings JSON, set `serverDirectory` to the same `$mcpHome`
used in the install command. This is the parent folder containing `.env` and
`node_modules`, **not** the `.tgz` file and not the package folder inside
`node_modules`:

```json
{
  "atlassian-delivery-mcp.serverDirectory": "C:\\Users\\<WindowsUser>\\.copilot\\mcp\\atlassian-delivery-mcp"
}
```

Merge that setting into the existing `{}` in User Settings JSON; do not replace
other settings. After local Windows VS Code starts, the extension finds the npm
package under `$mcpHome\node_modules`, sets `MCP_ENV_FILE` to `$mcpHome\.env`,
starts the HTTP MCP, and monitors its health. When the VS Code extension host
exits, it stops the MCP process it started. View logs in the Output panel under
**Atlassian Delivery MCP**.

Check local health:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

## 2. Configure the SSH reverse tunnel

Prefer a dedicated tunnel when multiple VS Code windows connect to the same host. Two SSH connections cannot both bind remote `127.0.0.1:18765`.

### One Windows scheduled task for multiple hosts

1. In `%USERPROFILE%\.ssh\config`, keep the normal SSH host aliases and key settings, but remove the MCP `RemoteForward` from the entries the task will manage. Existing SSH connections retain their listeners until they disconnect. Stop any previous per-host tunnel tasks before starting the consolidated task.
2. Verify each alias can connect with public-key authentication without prompts and that its host key is already trusted. Create `%USERPROFILE%\.ssh\atlassian-delivery-mcp-hosts.txt` with one SSH alias or IPv4 address per remote host. Blank lines and lines beginning with `#` are ignored. Do not include passwords or tokens.
3. Create one Windows scheduled task running as the same Windows user, triggered at logon. Set the program to `C:\Windows\System32\wscript.exe` and the arguments to the absolute paths below, substituting your actual install prefix (`C:\path\to\mcp-home`), Node.js, user, and SSH executable paths:

   ```text
   "C:\path\to\mcp-home\node_modules\@wwilson414\atlassian-delivery-mcp\start-ssh-tunnels-hidden.vbs" "C:\Program Files\nodejs\node.exe" "C:\path\to\mcp-home\node_modules\@wwilson414\atlassian-delivery-mcp\start-ssh-tunnels.js" "C:\Users\<WindowsUser>\.ssh\atlassian-delivery-mcp-hosts.txt" "C:\Windows\System32\OpenSSH\ssh.exe"
   ```

   The wrapper keeps the Node.js console hidden and waits for it to exit, so Task Scheduler tracks and can restart the supervisor. Set the task to run only when the user is logged on, remove the execution time limit, and select **Do not start a new instance**. Start the task once to use it immediately. Check Task Scheduler's last run result if the wrapper cannot launch Node.js.

To add or remove a host later, edit only the host list. The task reapplies it within 30 seconds and retries each disconnected tunnel independently. A missing or malformed list does not tear down the last successfully loaded tunnels. Check the adjacent `atlassian-delivery-mcp-hosts.txt.status.json` for configuration errors and the last SSH exit per host. A process ID alone does not prove that the tunnel is connected; verify with `/health` below.

### Alternative: tunnel owned by one VS Code connection

If only one connection will own the tunnel per host, add the reverse forward and keepalive settings to its `Host` block:

```sshconfig
Host delivery-remote
  HostName remote.example.com
  User ssh-user
  RemoteForward 127.0.0.1:18765 127.0.0.1:3000
  ServerAliveInterval 30
  ServerAliveCountMax 3
```

Do not set the same `RemoteForward` on other connections to that host; they can use an alias without the forward. Keep the remote listener bound to `127.0.0.1`; do not use `0.0.0.0`. The remote SSH server must permit TCP forwarding.

With either setup, check from a remote terminal:

```bash
curl -fsS http://127.0.0.1:18765/health
```

The expected response is `{"status":"ok"}`. `/health` does not validate the bearer token; this check confirms only that the service and tunnel are reachable, not that MCP authentication or tool calls work.

## 3. Configure Copilot MCP on the remote host

Create or edit the native Copilot configuration for the **remote harness user**:

- `$COPILOT_HOME/mcp-config.json` if `COPILOT_HOME` is set
- Otherwise, `~/.copilot/mcp-config.json`

If the Remote-SSH Copilot harness runs as `root`, the default path is `/root/.copilot/mcp-config.json`. This is not VS Code `settings.json` or the legacy `.vscode/mcp.json`. Merge this server entry into any existing `mcpServers` object; do not overwrite other entries:

```json
{
  "mcpServers": {
    "atlassian-delivery-mcp": {
      "type": "http",
      "url": "http://127.0.0.1:18765/mcp",
      "headers": {
        "Authorization": "Bearer ${ATLASSIAN_MCP_HTTP_TOKEN}"
      }
    }
  }
}
```

Restrict configuration file permissions:

```bash
mkdir -p ~/.copilot
chmod 700 ~/.copilot
chmod 600 ~/.copilot/mcp-config.json
```

## 4. Provide the access token remotely

`${ATLASSIAN_MCP_HTTP_TOKEN}` must resolve in the **remote Copilot harness process environment** and must match `MCP_HTTP_TOKEN` in the Windows `.env`. It is not a literal token value.

On a remote Linux host using Bash, one option is to store the token in a file readable only by the current user and source it from `~/.bashrc`:

```bash
mkdir -p ~/.config
chmod 700 ~/.config
nano ~/.config/atlassian-delivery-mcp.env
```

File contents:

```bash
export ATLASSIAN_MCP_HTTP_TOKEN='<same-random-token-as-Windows>'
```

Set its permissions:

```bash
chmod 600 ~/.config/atlassian-delivery-mcp.env
```

Add this to `~/.bashrc`:

```bash
if [ -r "$HOME/.config/atlassian-delivery-mcp.env" ]; then
  . "$HOME/.config/atlassian-delivery-mcp.env"
fi
```

Place the loading block before any early `return` for non-interactive shells. Prefer an organization-approved secrets manager when available.

Seeing the variable in a VS Code terminal does not by itself prove that an already-running Copilot harness received it. After changing the environment, restart or recreate the Copilot harness session. If **Remote-SSH: Kill VS Code Server on Host...** is available, use it and reconnect. Otherwise, use the SSH host menu in Remote Explorer to find the VS Code Server stop/restart action, then reconnect. A successful MCP tool call from Copilot is the definitive check. Do not print the token in a terminal or chat.

## 5. End-to-end verification and troubleshooting

Verify in this order:

1. Windows: `http://127.0.0.1:3000/health` returns `ok`.
2. Remote terminal: `http://127.0.0.1:18765/health` returns `ok`.
3. Remote Copilot Agent: successfully lists and calls an Atlassian Delivery MCP tool; prefer a read-only tool for the initial test.

Common causes:

- **Local health check fails:** Ensure the local VS Code UI extension is enabled, `serverDirectory` points to the npm install prefix containing `.env`, and check the extension Output channel.
- **Windows works, remote health check fails:** Check that the SSH `Host` entry for the current connection has the correct `RemoteForward`, and that the SSH server permits forwarding.
- **Health check works, Copilot authentication fails:** Ensure the token exists in the remote harness environment and exactly matches Windows `MCP_HTTP_TOKEN`. `/health` does not test authentication.
- **Tools are missing or calls fail:** Check the `mcp-config.json` path and JSON format used by the remote harness, then restart the Copilot session.

This setup depends on Windows VS Code and the Remote-SSH connection remaining available. Closing VS Code or disconnecting SSH can make the MCP service or tunnel unavailable.
