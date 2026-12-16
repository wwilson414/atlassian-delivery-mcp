# Atlassian Delivery MCP

This local VS Code UI extension starts Atlassian Delivery MCP in HTTP mode on Windows, including when the active workspace is connected through Remote-SSH.

## Configure

1. [Install the MCP package](../README.md#install-from-github-packages) into a dedicated directory on Windows.
2. Install the standalone VSIX from GitHub Releases with **Extensions: Install from VSIX...** in local Windows VS Code. Its manifest sets `extensionKind` to `ui`.
3. Set `atlassian-delivery-mcp.serverDirectory` in local User Settings to the npm install prefix (the directory containing `.env`), for example:

   ```json
   "atlassian-delivery-mcp.serverDirectory": "C:\\Users\\<WindowsUser>\\.copilot\\mcp\\atlassian-delivery-mcp-npm"
   ```

4. Open VS Code. The extension starts the server after startup, monitors its health, and restarts it if it exits.

Existing source or ZIP installations still work with `serverDirectory` set to the
directory containing `atlassian-delivery-mcp.js` and `.env`.

The extension checks for an existing healthy server before starting one. Use **Atlassian Delivery MCP: Start Local HTTP Server** or **Atlassian Delivery MCP: Stop Local HTTP Server** from the Command Palette for manual control. Output is available from **View: Toggle Output** > **Atlassian Delivery MCP**.

If multiple VS Code windows are open, a window that did not start the process will detect and start the server if the owning window closes and its process stops.

## Build from source

Open this directory as an extension project and press F5 to test in an Extension Development Host.

To build the VSIX from the repository root, run:

```powershell
Push-Location .\vscode-extension
npx --yes @vscode/vsce package
Pop-Location
```

The generated `.vsix` file is written to this directory and is ignored by Git. To install it into the local VS Code profile, run **Extensions: Install from VSIX...** in the local VS Code window and select the generated file. Do not install it only on the SSH remote.

If upgrading from `local.jira-zephyr-mcp-local-host`, disable or uninstall it before installing the rebuilt VSIX (`local.atlassian-delivery-mcp`). Rename the `jiraZephyrMcpLocalHost.*` keys in local User Settings to `atlassian-delivery-mcp.*`, keeping their values. If you have custom shortcuts for the old commands, update their command IDs to `atlassian-delivery-mcp.start` or `atlassian-delivery-mcp.stop`.

## Remote-SSH MCP endpoint

Configure the remote Copilot harness to use:

```text
http://127.0.0.1:18765/mcp
```

The SSH host entry must forward remote port `18765` to local Windows port `3000`. If a different local port is configured, keep the extension port, SSH `RemoteForward` target, and server port consistent.
