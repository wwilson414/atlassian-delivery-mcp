# private-atlassian-mcp

This local VS Code UI extension starts and monitors `private-atlassian-mcp` in
HTTP mode on Windows, including when the active workspace is connected through
Remote-SSH. The VSIX bundles the server and its production dependencies in a
single JavaScript file; users do not need to install them separately.

## Configure

1. Install Node.js on Windows (Node.js 24 recommended). Put `node` on `PATH` or set `private-atlassian-mcp.nodePath` to its absolute path in local Windows User Settings.
2. Install `private-atlassian-mcp-v<version>.vsix` from [GitHub Releases](https://github.com/wwilson414/private-atlassian-mcp/releases) with **Extensions: Install from VSIX...** in local Windows VS Code.
3. Run **private-atlassian-mcp: Configure MCP** from the Command Palette. Enter your Jira email and API token, choose whether to configure Zephyr Squad, and enter a [random HTTP bearer token](../README.md#http-mode-for-local-and-remote-ssh-copilot). Use the same token when configuring Copilot.
4. Configure Copilot to connect by [local HTTP](../README.md#local-http-configuration) or [Remote-SSH](../REMOTE-SSH-SETUP.md). The extension does not modify Copilot settings. Local use requires an entry in the Windows user's `mcp-config.json` with `http://127.0.0.1:3000/mcp` and the same bearer token.

To quickly open the local configuration, press **Ctrl+P** in local Windows
VS Code and paste its absolute path. The default is
`%USERPROFILE%\.copilot\mcp-config.json`; if `COPILOT_HOME` is set, use that
directory instead. See the [local HTTP instructions](../README.md#local-http-configuration)
for a PowerShell alternative and the JSON entry.

Credentials are stored in VS Code SecretStorage, not in `.env` or `settings.json`.
Run **Configure MCP** again to change them. Leave a field blank to keep its saved
value; cancel to discard edits. If the server is already running, use **Restart
Local HTTP Server** from the window that started it.

The extension checks for an existing healthy server before starting one. In the Command Palette, search for `private-atlassian-mcp` to find **Start Local HTTP Server**, **Stop Local HTTP Server**, or **Restart Local HTTP Server**. Restart waits for the process to exit and the new server to become healthy. It only restarts a process started by this VS Code window; if another window owns the server, run the command there instead. Output is available from **View: Toggle Output** > **private-atlassian-mcp**.

Run **private-atlassian-mcp: Show Local HTTP Server Status** to
check the configured local port and see whether this VS Code window owns a
running server process. This does not start or restart the server, and the
health check does not verify Copilot or Atlassian authentication.

If multiple VS Code windows are open, a window that did not start the process will detect and start the server if the owning window closes and its process stops.

## Build from source

To test an unpackaged extension in an Extension Development Host, install the
server dependencies with `npm install` at the repository root. The development
host uses the server in the source checkout.

To build the VSIX from the repository root, run:

```powershell
npm install
npm run package:vsix
```

The generated `.vsix` file is written to this directory and is ignored by Git. To install it into the local VS Code profile, run **Extensions: Install from VSIX...** in the local VS Code window and select the generated file. Do not install it only on the SSH remote.

CI builds the standalone VSIX on Windows and Ubuntu after running tests. Tagged
releases publish one VSIX containing the server and production dependencies;
credentials, Node.js, and the standalone source configuration template are not
included.

## Install updates

Install a newer `private-atlassian-mcp-v<version>.vsix` with **Extensions:
Install from VSIX...** in the same local Windows VS Code profile and reload the
window. No uninstall is needed, and saved credentials are reused. Keep the same
bearer token to leave the local and remote Copilot configurations unchanged.

## Remote-SSH MCP endpoint

Configure the remote Copilot harness to use:

```text
http://127.0.0.1:18765/mcp
```

The SSH host entry must forward remote port `18765` to local Windows port `3000`. If a different local port is configured, keep the extension port, SSH `RemoteForward` target, and server port consistent.
