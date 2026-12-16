# Atlassian Delivery MCP HTTP Server

This local VS Code UI extension starts and monitors Atlassian Delivery MCP in
HTTP mode on Windows, including when the active workspace is connected through
Remote-SSH. The MCP server itself is installed separately from the `.tgz`.

## Configure

1. Follow [Install to a fixed directory](../README.md#install-to-a-fixed-directory-for-the-vs-code-extension) to download and install the `.tgz` on Windows. Do not use `npx` for extension-managed HTTP startup; the extension does not search the npx cache.
2. Install `atlassian-delivery-mcp-http-server-v<version>.vsix` from GitHub Releases with **Extensions: Install from VSIX...** in local Windows VS Code. Older releases use `atlassian-delivery-mcp-v<version>.vsix`.
3. Set `atlassian-delivery-mcp.serverDirectory` in local Windows User Settings to the same npm install prefix used by `npm install --prefix`. This is the parent directory containing `.env` and `node_modules`, not the `.tgz` or a directory inside `node_modules`. For example:

   ```json
   "atlassian-delivery-mcp.serverDirectory": "C:\\Users\\<WindowsUser>\\.copilot\\mcp\\atlassian-delivery-mcp"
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
$version = (Get-Content -Raw .\package.json | ConvertFrom-Json).version
npx --yes @vscode/vsce package --out "atlassian-delivery-mcp-http-server-v$version.vsix"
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
