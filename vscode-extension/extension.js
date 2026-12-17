const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const vscode = require('vscode');

const EXTENSION_NAME = 'private-atlassian-mcp';
const SERVER_FILE = 'private-atlassian-mcp.js';
const CREDENTIALS_KEY = 'mcp.credentials';
const JIRA_FIELDS = [['JIRA_EMAIL', 'Jira email', false], ['JIRA_API_TOKEN', 'Jira API token', true]];
const ZEPHYR_FIELDS = [
  ['USER_ACCOUNT_ID', 'Atlassian account ID', false],
  ['ZEPHYR_ACCESS_KEY', 'Zephyr access key', true],
  ['ZEPHYR_SECRET_KEY', 'Zephyr secret key', true],
];
const HTTP_TOKEN = 'MCP_HTTP_TOKEN';
const CREDENTIAL_KEYS = [...JIRA_FIELDS, ...ZEPHYR_FIELDS, [HTTP_TOKEN]].map(([key]) => key);

let serverScript;
let secrets;
let configuring = false;
let reportedConfiguration = false;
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
    nodePath: config.get('nodePath', 'node').trim() || 'node',
    port: config.get('port', 3000),
    interval: config.get('healthCheckIntervalMs', 10000),
  };
}

function validHttpToken(value) {
  return /^[\x21-\x7e]{32,}$/.test(value);
}

async function readCredentials() {
  const json = await secrets.get(CREDENTIALS_KEY);
  if (json === undefined) return;
  let credentials;
  try {
    credentials = JSON.parse(json);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!credentials || !CREDENTIAL_KEYS.every((key) => typeof credentials[key] === 'string') ||
      !JIRA_FIELDS.every(([key]) => credentials[key].trim()) || !validHttpToken(credentials[HTTP_TOKEN])) {
    if (!reportedConfiguration) {
      output.appendLine('Stored MCP configuration is invalid. Run Configure MCP to replace it.');
    }
    return;
  }
  return Object.fromEntries(CREDENTIAL_KEYS.map((key) => [key, credentials[key]]));
}

async function promptCredential([key, label, password], previous, validate) {
  const old = previous?.[key];
  const value = await vscode.window.showInputBox({
    title: `${EXTENSION_NAME}: Configure MCP`,
    prompt: old ? `${label} (leave blank to keep the saved value)` : label,
    password,
    ignoreFocusOut: true,
    validateInput: (input) => validate(input.trim() || old || ''),
  });
  return value === undefined ? undefined : value.trim() || old;
}

async function configure() {
  if (process.platform !== 'win32') {
    void vscode.window.showErrorMessage('Configure MCP in local Windows VS Code.');
    return;
  }
  if (configuring) {
    void vscode.window.showErrorMessage('MCP configuration is already open in this window.');
    return;
  }
  configuring = true;
  try {
    const previous = await readCredentials();
    const credentials = {};
    const required = (value) => value ? undefined : 'This field is required.';
    for (const field of JIRA_FIELDS) {
      const value = await promptCredential(field, previous, required);
      if (value === undefined) return;
      credentials[field[0]] = value;
    }

    const withZephyr = 'Configure Zephyr';
    const zephyr = await vscode.window.showQuickPick([withZephyr, 'Disable Zephyr'], {
      title: 'Zephyr Squad (optional)',
      ignoreFocusOut: true,
    });
    if (zephyr === undefined) return;
    for (const field of ZEPHYR_FIELDS) {
      const value = zephyr === withZephyr ? await promptCredential(field, previous, required) : '';
      if (value === undefined) return;
      credentials[field[0]] = value;
    }

    const token = await promptCredential([HTTP_TOKEN, 'MCP HTTP bearer token', true], previous, (value) =>
      validHttpToken(value) ? undefined : 'Enter a token of at least 32 ASCII characters without spaces.'
    );
    if (token === undefined) return;
    credentials[HTTP_TOKEN] = token;
    await secrets.store(CREDENTIALS_KEY, JSON.stringify(credentials));
    reportedConfiguration = false;
    void vscode.window.showInformationMessage(
      'MCP configuration saved. If the server is already running, restart it from the VS Code window that started it.'
    );
  } catch {
    output.appendLine('Unable to read or save MCP credentials in VS Code SecretStorage.');
    void vscode.window.showErrorMessage('Unable to configure MCP credentials. Check VS Code SecretStorage and try again.');
    return;
  } finally {
    configuring = false;
  }
  await ensureServer();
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

async function showServerStatus() {
  if (process.platform !== 'win32') {
    void vscode.window.showInformationMessage('MCP server status is available in local Windows VS Code.');
    return;
  }
  const { port } = getSettings();
  const healthy = await isHealthy(port);
  const owned = child && child.exitCode === null && child.signalCode === null;
  const endpoint = `http://127.0.0.1:${port}/health`;
  const status = `${endpoint}: ${healthy ? 'Healthy' : 'Not healthy'}.`;
  const ownership = owned ? 'This VS Code window owns a running server process.'
    : 'This VS Code window does not own a running server process.';
  const message = `${status} ${ownership}`;
  if (healthy) void vscode.window.showInformationMessage(message);
  else void vscode.window.showWarningMessage(message);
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
  if (!fs.existsSync(serverScript)) {
    output.appendLine(`MCP server script not found: ${serverScript}.`);
    return;
  }
  const healthy = await isHealthy(settings.port);
  if (stopping || deactivated) return;
  if (healthy || (child && child.exitCode === null && child.signalCode === null)) return child;

  let credentials;
  try {
    credentials = await readCredentials();
  } catch {
    if (!reportedConfiguration) {
      output.appendLine('Unable to read MCP credentials from VS Code SecretStorage.');
      reportedConfiguration = true;
    }
    return;
  }
  if (stopping || deactivated) return;
  if (!credentials) {
    if (!reportedConfiguration) {
      output.appendLine(`Run ${EXTENSION_NAME}: Configure MCP before starting the server.`);
      reportedConfiguration = true;
    }
    return;
  }
  reportedConfiguration = false;
  const env = {
    ...process.env,
    ...credentials,
    MCP_DISABLE_ENV_FILE: '1',
    MCP_TRANSPORT: 'http',
    MCP_HTTP_PORT: String(settings.port),
  };
  delete env.MCP_ENV_FILE;

  output.appendLine(`Starting local HTTP MCP server on port ${settings.port}.`);
  const processHandle = spawn(settings.nodePath, [serverScript], {
    cwd: path.dirname(serverScript),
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
  reportedConfiguration = false;
  secrets = context.secrets;
  serverScript = context.asAbsolutePath(context.extensionMode === vscode.ExtensionMode.Development
    ? path.join('..', SERVER_FILE)
    : path.join('server', SERVER_FILE));
  output = vscode.window.createOutputChannel(EXTENSION_NAME);
  context.subscriptions.push(output);

  context.subscriptions.push(
    vscode.commands.registerCommand(`${EXTENSION_NAME}.configure`, configure),
    vscode.commands.registerCommand(`${EXTENSION_NAME}.status`, showServerStatus),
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
