# Remote-SSH Deployment and Configuration

Use this guide when Copilot runs on a VS Code Remote-SSH host. The Windows
extension starts one HTTP server. Remote Copilot reaches it through an SSH
reverse tunnel; Windows Copilot can optionally connect directly to the same server.

## Architecture

```text
Remote Copilot -> SSH host 127.0.0.1:18765/mcp -> SSH reverse tunnel -+
                                                                     +-> Windows 127.0.0.1:3000/mcp
Local Copilot -------------------------------------------------------+
```

Jira and Zephyr credentials stay on Windows. The Copilot clients authenticate
with the MCP bearer token, not with Atlassian credentials. Keep both listeners
bound to loopback. If you change ports, update the extension setting, SSH forward,
and affected client URLs together.

## 1. Prepare the Windows host

Follow [Install from GitHub Releases](./README.md#install-from-github-releases)
on Windows. Run **private-atlassian-mcp: Configure MCP** in local
VS Code and enter your credentials and [HTTP bearer token](./README.md#http-mode-for-local-and-remote-ssh-copilot).

Do not put the token in a repository, synchronized settings, or chat. If it has been exposed, generate a new token and update both sides.

Install the **private-atlassian-mcp** VSIX in **local Windows
VS Code**. The VSIX contains the bundled server and does not require `npm install`.
For subsequent updates, follow [Install updates](./vscode-extension/README.md#install-updates).
Confirm that it appears under **Local - Installed**, not only under the SSH host.
After configuration, the extension launches the bundled server and monitors its
health. When the extension host exits, it stops the MCP process it started.
View logs in the Output panel under
**private-atlassian-mcp**.

Check local health:

Run **private-atlassian-mcp: Show Local HTTP Server Status** in local
Windows VS Code, or use PowerShell:

```powershell
Invoke-RestMethod http://127.0.0.1:3000/health
```

For remote-only use, no Windows Copilot MCP entry is needed. To use the same
server from Windows Copilot as well, add the [local HTTP entry](./README.md#local-http-configuration).
That section also explains how to open the local `mcp-config.json` quickly.
The plugin does not add this connection automatically. Do not manually start
a second MCP process. Local Copilot uses `/mcp`, not `/health`; a successful
health check does not validate its bearer token.

## 2. Configure the SSH reverse tunnel

Prefer a dedicated tunnel when multiple VS Code windows connect to the same host. Two SSH connections cannot both bind remote `127.0.0.1:18765`.

### One Windows scheduled task for multiple hosts

1. In `%USERPROFILE%\.ssh\config`, keep the normal SSH host aliases and key settings, but remove the MCP `RemoteForward` from the entries the task will manage. Existing SSH connections retain their listeners until they disconnect. Stop any previous per-host tunnel tasks before starting the consolidated task.
2. Verify each alias can connect with public-key authentication without prompts and that its host key is already trusted. Create `%USERPROFILE%\.ssh\private-atlassian-mcp-hosts.txt` with one SSH alias or IPv4 address per remote host. Blank lines and lines beginning with `#` are ignored. Do not include passwords or tokens.
3. Extract the SSH helper scripts from the downloaded VSIX to a stable location outside the extension install directory, so extension updates do not break the scheduled task:

   ```powershell
   $vsix = 'C:\path\to\downloaded-extension.vsix'
   $mcpHome = Join-Path $HOME '.copilot\mcp\private-atlassian-mcp'
   New-Item -ItemType Directory -Force -Path $mcpHome | Out-Null
   tar.exe -xf $vsix -C $mcpHome --strip-components 2 extension/server/start-ssh-tunnels.js extension/server/start-ssh-tunnels.ps1 extension/server/start-ssh-tunnels-hidden.vbs
   ```

4. Create one Windows scheduled task running as the same Windows user, triggered at logon. If upgrading an existing task, replace its action rather than creating a second task. Set the program to `C:\Windows\System32\wscript.exe` and the arguments to the absolute paths below, substituting your actual paths:

   ```text
   //B "C:\Users\<WindowsUser>\.copilot\mcp\private-atlassian-mcp\start-ssh-tunnels-hidden.vbs" "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -File "C:\Users\<WindowsUser>\.copilot\mcp\private-atlassian-mcp\start-ssh-tunnels.ps1" -NodePath "C:\Program Files\nodejs\node.exe" -HostsFile "C:\Users\<WindowsUser>\.ssh\private-atlassian-mcp-hosts.txt" -SshPath "C:\Windows\System32\OpenSSH\ssh.exe"
   ```

   The VBS wrapper starts PowerShell without displaying a console. The launcher locks the host list, cleans up matching legacy supervisors and their MCP tunnel children, and holds a Windows Job Object so that stopping the task closes its SSH processes. It does not stop regular Remote-SSH sessions or unidentified listeners. Use the same task for all launches; do not run the legacy launcher or Node.js supervisor separately. Set the task to run only when the user is logged on, remove the execution time limit, and select **Do not start a new instance**. Start the task once to use it immediately. For startup failures, check the last task result and the adjacent `private-atlassian-mcp-hosts.txt.launcher-error.log`.

To add or remove a host later, edit only the host list. The task reapplies it within 30 seconds and retries each disconnected tunnel independently. A missing or malformed list does not tear down the last successfully loaded tunnels. Check the adjacent `private-atlassian-mcp-hosts.txt.status.json` for configuration errors and the last SSH exit per host. A process ID alone does not prove that the tunnel is connected; verify with `/health` below.

### Alternative: tunnel owned by one VS Code connection

If only one connection will own the tunnel per host, add the reverse forward and keepalive settings to its `Host` block:

```sshconfig
Host private-atlassian-mcp-remote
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

If the Remote-SSH Copilot harness runs as `root`, the default path is `/root/.copilot/mcp-config.json`. This is not VS Code `settings.json`. Merge this server entry into any existing `mcpServers` object; do not overwrite other entries:

This remote file is separate from the Windows user's `mcp-config.json`. Configure
both only if you want both local and remote Copilot to use the server.

```json
{
  "mcpServers": {
    "private-atlassian-mcp": {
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

`${ATLASSIAN_MCP_HTTP_TOKEN}` must resolve in the **remote Copilot harness process environment** and must match the HTTP bearer token you entered in **Configure MCP** on Windows. It is not a literal token value.

On a remote Linux host using Bash, one option is to store the token in a file readable only by the current user and source it from `~/.bashrc`:

```bash
mkdir -p ~/.config
chmod 700 ~/.config
nano ~/.config/private-atlassian-mcp.env
```

File contents:

```bash
export ATLASSIAN_MCP_HTTP_TOKEN='<same-random-token-as-Windows>'
```

Set its permissions:

```bash
chmod 600 ~/.config/private-atlassian-mcp.env
```

Add this to `~/.bashrc`:

```bash
if [ -r "$HOME/.config/private-atlassian-mcp.env" ]; then
  . "$HOME/.config/private-atlassian-mcp.env"
fi
```

Place the loading block before any early `return` for non-interactive shells. Prefer an organization-approved secrets manager when available.

Seeing the variable in a VS Code terminal does not by itself prove that an already-running Copilot harness received it. After changing the environment, restart or recreate the Copilot harness session. If **Remote-SSH: Kill VS Code Server on Host...** is available, use it and reconnect. Otherwise, use the SSH host menu in Remote Explorer to find the VS Code Server stop/restart action, then reconnect. A successful MCP tool call from Copilot is the definitive check. Do not print the token in a terminal or chat.

## 5. End-to-end verification and troubleshooting

Verify in this order:

1. Windows: `http://127.0.0.1:3000/health` returns `ok`.
2. Remote terminal: `http://127.0.0.1:18765/health` returns `ok`.
3. Remote Copilot Agent: successfully lists and calls a `private-atlassian-mcp` tool; prefer a read-only tool for the initial test.
4. If you configured local HTTP, verify a read-only tool call from Windows Copilot too.

Common causes:

- **Local health check fails:** Ensure the local VS Code UI extension is enabled, Node.js is available, and **Configure MCP** has been completed. Check the extension Output channel.
- **Windows works, remote health check fails:** Check that the SSH `Host` entry for the current connection has the correct `RemoteForward`, and that the SSH server permits forwarding.
- **Health check works, Copilot authentication fails:** Ensure the token exists in the remote harness environment and exactly matches the token entered in **Configure MCP**. `/health` does not test authentication.
- **Tools are missing or calls fail:** Check the `mcp-config.json` path and JSON format used by the remote harness, then restart the Copilot session.

This setup depends on Windows VS Code and the Remote-SSH connection remaining available. Closing VS Code or disconnecting SSH can make the MCP service or tunnel unavailable.
