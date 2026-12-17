# private-atlassian-mcp-httpserver

This local VS Code UI extension starts and monitors `private-atlassian-mcp` in
HTTP mode on Windows, including when the active workspace is connected through
Remote-SSH. The MCP server itself is installed separately from the `.tgz`.

## Configure

1. Follow [Install to a fixed directory](../README.md#install-to-a-fixed-directory-for-the-vs-code-extension) to download and install the `.tgz` on Windows. Do not use `npx` for extension-managed HTTP startup; the extension does not search the npx cache.
2. Install `private-atlassian-mcp-httpserver-v<version>.vsix` from GitHub Releases with **Extensions: Install from VSIX...** in local Windows VS Code. If upgrading, follow the migration instructions below.
3. Set `private-atlassian-mcp-httpserver.serverDirectory` in local Windows User Settings to the same npm install prefix used by `npm install --prefix`. This is the parent directory containing `.env` and `node_modules`, not the `.tgz` or a directory inside `node_modules`. For example:

   ```json
   "private-atlassian-mcp-httpserver.serverDirectory": "C:\\Users\\<WindowsUser>\\.copilot\\mcp\\private-atlassian-mcp"
   ```

4. Open VS Code. The extension starts the server after startup, monitors its health, and restarts it if it exits.

Existing source or ZIP installations still work with `serverDirectory` set to the
directory containing `private-atlassian-mcp.js` and `.env`.

The extension checks for an existing healthy server before starting one. In the Command Palette, search for `private-atlassian-mcp-httpserver` to find **Start Local HTTP Server**, **Stop Local HTTP Server**, or **Restart Local HTTP Server**. Restart waits for the process to exit and the new server to become healthy. It only restarts a process started by this VS Code window; if another window owns the server, run the command there instead. Output is available from **View: Toggle Output** > **private-atlassian-mcp-httpserver**.

If multiple VS Code windows are open, a window that did not start the process will detect and start the server if the owning window closes and its process stops.

## Build from source

Open this directory as an extension project and press F5 to test in an Extension Development Host.

To build the VSIX from the repository root, run:

```powershell
Push-Location .\vscode-extension
$version = (Get-Content -Raw .\package.json | ConvertFrom-Json).version
npx --yes @vscode/vsce package --out "private-atlassian-mcp-httpserver-v$version.vsix"
Pop-Location
```

The generated `.vsix` file is written to this directory and is ignored by Git. To install it into the local VS Code profile, run **Extensions: Install from VSIX...** in the local VS Code window and select the generated file. Do not install it only on the SSH remote.

## Migrate from a previous extension

1. Disable or uninstall the previous extension so that only one extension manages the HTTP server. Previous IDs include `local.private-atlassian-mcp`, `local.atlassian-private-mcp`, `local.atlassian-delivery-mcp`, `local.atlassian-mcp-httpserver`, and `local.jira-zephyr-mcp-local-host`.
2. Install the new `private-atlassian-mcp` server tarball at the [fixed install prefix](../README.md#install-to-a-fixed-directory-for-the-vs-code-extension). You can use your existing prefix and `.env`.
3. Install `local.private-atlassian-mcp-httpserver`. Change the old settings prefix in local VS Code User Settings to `private-atlassian-mcp-httpserver.`, keeping the values. Update any custom shortcuts to use `private-atlassian-mcp-httpserver.start`, `private-atlassian-mcp-httpserver.stop`, or `private-atlassian-mcp-httpserver.restart`.

The Copilot MCP entry stays `private-atlassian-mcp`. HTTP endpoints, ports, and tokens are unchanged.

## Remote-SSH MCP endpoint

Configure the remote Copilot harness to use:

```text
http://127.0.0.1:18765/mcp
```

The SSH host entry must forward remote port `18765` to local Windows port `3000`. If a different local port is configured, keep the extension port, SSH `RemoteForward` target, and server port consistent.
