const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');

let child;
let monitor;
let output;
let stopping = false;

function getSettings() {
  const config = vscode.workspace.getConfiguration('atlassian-delivery-mcp');
  return {
    directory: config.get('serverDirectory', '').trim(),
    nodePath: config.get('nodePath', 'node').trim() || 'node',
    port: config.get('port', 3000),
    interval: config.get('healthCheckIntervalMs', 10000),
  };
}

function isHealthy(port) {
  return new Promise((resolve) => {
    const request = http.get(
      { host: '127.0.0.1', port, path: '/health', timeout: 1500 },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      }
    );
    request.on('error', () => resolve(false));
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
  });
}

async function ensureServer() {
  if (stopping || process.platform !== 'win32') return;
  const settings = getSettings();
  if (!settings.directory) {
    output.appendLine('Set atlassian-delivery-mcp.serverDirectory to the local MCP folder.');
    return;
  }

  const installedScript = path.join(
    settings.directory, 'node_modules', '@wwilson414', 'atlassian-delivery-mcp', 'atlassian-delivery-mcp.js'
  );
  const script = fs.existsSync(installedScript)
    ? installedScript
    : path.join(settings.directory, 'atlassian-delivery-mcp.js');
  if (!fs.existsSync(script)) {
    output.appendLine(`MCP server script not found. Checked ${installedScript} and ${script}.`);
    return;
  }
  if (await isHealthy(settings.port)) return;
  if (child && child.exitCode === null) return;

  const env = {
    ...process.env,
    MCP_TRANSPORT: 'http',
    MCP_HTTP_PORT: String(settings.port),
  };
  const envFile = path.join(settings.directory, '.env');
  if (!env.MCP_ENV_FILE && fs.existsSync(envFile)) env.MCP_ENV_FILE = envFile;

  output.appendLine(`Starting local HTTP MCP server on port ${settings.port}.`);
  const processHandle = spawn(settings.nodePath, [script], {
    cwd: settings.directory,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  child = processHandle;

  processHandle.stderr.setEncoding('utf8');
  processHandle.stderr.on('data', (data) => output.append(data));
  processHandle.on('error', (error) => {
    output.appendLine(`Unable to start MCP server: ${error.message}`);
    void vscode.window.showErrorMessage(`Atlassian Delivery MCP failed to start: ${error.message}`);
  });
  processHandle.on('exit', (code, signal) => {
    output.appendLine(`MCP server exited (code=${code}, signal=${signal}).`);
    if (child === processHandle) child = undefined;
  });
}

function activate(context) {
  output = vscode.window.createOutputChannel('Atlassian Delivery MCP');
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.commands.registerCommand('atlassian-delivery-mcp.start', () => ensureServer()),
    vscode.commands.registerCommand('atlassian-delivery-mcp.stop', () => {
      stopping = true;
      if (child && child.exitCode === null) {
        child.kill();
        child = undefined;
        output.appendLine('Stopped the MCP server started by this VS Code window.');
      } else {
        output.appendLine('This VS Code window does not own a running MCP server process.');
      }
      stopping = false;
    })
  );

  void ensureServer();
  monitor = setInterval(() => void ensureServer(), getSettings().interval);
}

function deactivate() {
  stopping = true;
  clearInterval(monitor);
  if (child && child.exitCode === null) child.kill();
}

module.exports = { activate, deactivate };
