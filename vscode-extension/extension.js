const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');

const EXTENSION_NAME = 'private-atlassian-mcp-httpserver';

let child;
let monitor;
let output;
let stopping = false;
let restarting = false;
let ensuring;
let deactivated = false;

function getSettings() {
  const config = vscode.workspace.getConfiguration(EXTENSION_NAME);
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

function ensureServer() {
  if (!ensuring) {
    ensuring = startServer().finally(() => { ensuring = undefined; });
  }
  return ensuring;
}

async function startServer() {
  if (stopping || process.platform !== 'win32') return;
  const settings = getSettings();
  if (!settings.directory) {
    output.appendLine(`Set ${EXTENSION_NAME}.serverDirectory to the local MCP folder.`);
    return;
  }

  const installedScript = path.join(
    settings.directory, 'node_modules', '@wwilson414', 'private-atlassian-mcp', 'private-atlassian-mcp.js'
  );
  const script = fs.existsSync(installedScript)
    ? installedScript
    : path.join(settings.directory, 'private-atlassian-mcp.js');
  if (!fs.existsSync(script)) {
    output.appendLine(`MCP server script not found. Checked ${installedScript} and ${script}.`);
    return;
  }
  const healthy = await isHealthy(settings.port);
  if (stopping || deactivated) return;
  if (healthy || (child && child.exitCode === null && child.signalCode === null)) return child;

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
    void vscode.window.showErrorMessage(`${EXTENSION_NAME} failed to start: ${error.message}`);
  });
  processHandle.on('exit', (code, signal) => {
    output.appendLine(`MCP server exited (code=${code}, signal=${signal}).`);
    if (child === processHandle) child = undefined;
  });
  return processHandle;
}

async function restartServer() {
  if (stopping || restarting || deactivated) {
    throw new Error('An MCP server stop or restart is already in progress.');
  }
  restarting = true;
  stopping = true;
  try {
    if (ensuring) await ensuring;
    const previous = child;
    if (!previous || previous.exitCode !== null || previous.signalCode !== null) {
      throw new Error(
        'This VS Code window does not own the running MCP server. Restart it from the window that started it.'
      );
    }

    await new Promise((resolve, reject) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        previous.removeListener('exit', onExit);
        reject(new Error('Timed out waiting for the MCP server to stop.'));
      }, 5000);
      previous.once('exit', onExit);
      try {
        if (!previous.kill()) {
          previous.removeListener('exit', onExit);
          clearTimeout(timer);
          reject(new Error('Could not stop the MCP server process.'));
        }
      } catch (error) {
        previous.removeListener('exit', onExit);
        clearTimeout(timer);
        reject(error);
      }
    });

    if (deactivated) throw new Error('The extension was deactivated during restart.');
    stopping = false;
    const restarted = await ensureServer();
    if (!restarted || restarted === previous) {
      throw new Error('Another process is serving the MCP port; this window cannot restart it.');
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (deactivated || child !== restarted || restarted.exitCode !== null || restarted.signalCode !== null) {
        throw new Error('The MCP server exited before becoming healthy.');
      }
      if (await isHealthy(getSettings().port)) {
        if (deactivated || child !== restarted || restarted.exitCode !== null || restarted.signalCode !== null) {
          throw new Error('The MCP server exited before becoming healthy.');
        }
        output.appendLine('Restarted the local HTTP MCP server.');
        void vscode.window.showInformationMessage(`${EXTENSION_NAME} restarted.`);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error('Timed out waiting for the MCP server health check after restart.');
  } finally {
    if (!deactivated) stopping = false;
    restarting = false;
  }
}

function activate(context) {
  deactivated = false;
  output = vscode.window.createOutputChannel(EXTENSION_NAME);
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.commands.registerCommand(`${EXTENSION_NAME}.start`, () => ensureServer()),
    vscode.commands.registerCommand(`${EXTENSION_NAME}.stop`, () => {
      if (stopping || restarting) {
        void vscode.window.showErrorMessage('An MCP server stop or restart is already in progress.');
        return;
      }
      stopping = true;
      if (child && child.exitCode === null) {
        child.kill();
        child = undefined;
        output.appendLine('Stopped the MCP server started by this VS Code window.');
      } else {
        output.appendLine('This VS Code window does not own a running MCP server process.');
      }
      stopping = false;
    }),
    vscode.commands.registerCommand(`${EXTENSION_NAME}.restart`, async () => {
      try {
        await restartServer();
      } catch (error) {
        output.appendLine(`Unable to restart MCP server: ${error.message}`);
        void vscode.window.showErrorMessage(`${EXTENSION_NAME} restart failed: ${error.message}`);
      }
    })
  );

  void ensureServer();
  monitor = setInterval(() => void ensureServer(), getSettings().interval);
}

function deactivate() {
  deactivated = true;
  stopping = true;
  clearInterval(monitor);
  if (child && child.exitCode === null) child.kill();
}

module.exports = { activate, deactivate };
