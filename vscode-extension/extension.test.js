const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const manifest = require('./package.json');

const restartCommand = 'private-atlassian-mcp.restart';
const configureCommand = 'private-atlassian-mcp.configure';
const statusCommand = 'private-atlassian-mcp.status';
const extensionFolder = 'C:\\mcp\\vscode-extension';
const bundledScript = `${extensionFolder}\\server\\private-atlassian-mcp.js`;
const initialCredentials = {
  JIRA_EMAIL: 'test@example.invalid',
  JIRA_API_TOKEN: 'test-jira-token',
  USER_ACCOUNT_ID: 'test-account',
  ZEPHYR_ACCESS_KEY: 'test-access-key',
  ZEPHYR_SECRET_KEY: 'test-secret-key',
  MCP_HTTP_TOKEN: 'a'.repeat(32),
};

function createHarness({
  existingServer = false, killSucceeds = true, exitOnRestart = false,
  files = [bundledScript], development = false, configured = true, inputs = [],
} = {}) {
  const commands = new Map();
  const processes = [];
  const errors = [];
  const messages = [];
  const warnings = [];
  const saved = [];
  const prompts = [];
  let stored = configured ? JSON.stringify(initialCredentials) : undefined;
  let healthy = existingServer;
  const vscode = {
    ExtensionMode: { Production: 1, Development: 2 },
    workspace: { getConfiguration: () => ({ get: (_name, fallback) => fallback }) },
    window: {
      createOutputChannel: () => ({ appendLine() {}, append() {}, dispose() {} }),
      showErrorMessage: (message) => errors.push(message),
      showInformationMessage: (message) => messages.push(message),
      showWarningMessage: (message) => warnings.push(message),
      showInputBox: async (options) => {
        prompts.push(options);
        const input = inputs.shift();
        if (input !== undefined) assert.equal(options.validateInput(input), undefined);
        return input;
      },
      showQuickPick: async () => 'Disable Zephyr',
    },
    commands: { registerCommand: (name, handler) => {
      commands.set(name, handler);
      return { dispose() {} };
    } },
  };
  const http = { get: (_options, callback) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    queueMicrotask(() => {
      if (healthy) callback({ statusCode: 200, resume() {} });
      else request.emit('error', new Error('not running'));
    });
    return request;
  } };
  const spawn = (_command, [script], options) => {
    const proc = new EventEmitter();
    proc.script = script;
    proc.options = options;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.stderr = new EventEmitter();
    proc.stderr.setEncoding = () => {};
    proc.kill = () => {
      proc.killCalled = true;
      return killSucceeds;
    };
    proc.finish = () => {
      healthy = false;
      proc.signalCode = 'SIGTERM';
      proc.emit('exit', null, 'SIGTERM');
    };
    processes.push(proc);
    healthy = true;
    if (exitOnRestart && processes.length === 2) queueMicrotask(() => proc.finish());
    return proc;
  };
  const extensionPath = path.join(__dirname, 'extension.js');
  const module = { exports: {} };
  const dependencies = {
    fs: { existsSync: (file) => files.includes(file) },
    http,
    path: path.win32,
    child_process: { spawn },
    vscode,
  };
  vm.runInNewContext(fs.readFileSync(extensionPath, 'utf8'), {
    require: (name) => dependencies[name],
    module,
    process: {
      platform: 'win32',
      env: { MCP_ENV_FILE: 'C:\\ignored.env', ZEPHYR_SECRET_KEY: 'inherited-key' },
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
  }, { filename: extensionPath });
  module.exports.activate({
    subscriptions: [],
    asAbsolutePath: (file) => path.win32.join(extensionFolder, file),
    extensionMode: development ? vscode.ExtensionMode.Development : vscode.ExtensionMode.Production,
    secrets: {
      get: async () => stored,
      store: async (_key, value) => {
        stored = value;
        saved.push(JSON.parse(value));
      },
    },
  });
  return { ...module.exports, commands, processes, errors, messages, warnings, saved, prompts };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

for (const [label, options, owned, healthy] of [
  ['healthy server owned by this window', {}, true, true],
  ['healthy server not owned by this window', { existingServer: true }, false, true],
  ['unreachable server before configuration', { configured: false }, false, false],
]) {
  test(`status reports ${label} without starting a process`, async () => {
    const harness = createHarness(options);
    try {
      await settle();
      const count = harness.processes.length;
      await harness.commands.get(statusCommand)();
      const feedback = healthy ? harness.messages : harness.warnings;
      assert.match(feedback[0], healthy ? /: Healthy\./ : /: Not healthy\./);
      assert.match(feedback[0], /127\.0\.0\.1:3000\/health/);
      assert.match(feedback[0], owned ? /window owns a running server/ : /window does not own a running server/);
      assert.equal(harness.processes.length, count);
    } finally {
      harness.deactivate();
    }
  });
}

test('restart waits for the owned server to exit and verifies the replacement', async () => {
  const harness = createHarness();
  try {
    await settle();
    assert.equal(harness.processes.length, 1);
    assert.equal(harness.processes[0].script, bundledScript);
    assert.deepEqual([...harness.commands.keys()], manifest.contributes.commands.map(({ command }) => command));
    const restarting = harness.commands.get(restartCommand)();
    await settle();
    assert.equal(harness.processes[0].killCalled, true);
    assert.equal(harness.processes.length, 1);
    await harness.commands.get(restartCommand)();
    assert.match(harness.errors[0], /already in progress/);
    harness.processes[0].finish();
    await restarting;
    assert.equal(harness.processes.length, 2);
    assert.match(harness.messages[0], /restarted/);
  } finally {
    harness.deactivate();
  }
});

test('starts the renamed server from a source checkout', async () => {
  const serverFile = 'C:\\mcp\\private-atlassian-mcp.js';
  const harness = createHarness({ files: [serverFile], development: true });
  try {
    await settle();
    assert.equal(harness.processes[0]?.script, serverFile);
  } finally {
    harness.deactivate();
  }
});

test('waits for configuration and starts the bundled server with saved secrets only', async () => {
  const harness = createHarness({
    configured: false,
    inputs: ['new@example.invalid', 'new-test-jira-token', 'b'.repeat(32)],
  });
  try {
    await settle();
    assert.equal(harness.processes.length, 0);
    await harness.commands.get(configureCommand)();
    assert.equal(harness.errors.length, 0);
    assert.equal(harness.saved.length, 1);
    assert.equal(harness.prompts[1].password, true);
    assert.equal(harness.prompts[2].password, true);
    assert.ok(harness.prompts[2].validateInput('short'));
    const [server] = harness.processes;
    assert.equal(server.script, bundledScript);
    assert.equal(server.options.cwd, `${extensionFolder}\\server`);
    assert.equal(server.options.env.JIRA_EMAIL, 'new@example.invalid');
    assert.equal(server.options.env.JIRA_API_TOKEN, harness.saved[0].JIRA_API_TOKEN);
    assert.equal(server.options.env.MCP_HTTP_TOKEN, harness.saved[0].MCP_HTTP_TOKEN);
    assert.equal(server.options.env.ZEPHYR_SECRET_KEY, '');
    assert.equal(server.options.env.MCP_ENV_FILE, undefined);
    assert.equal(server.options.env.MCP_DISABLE_ENV_FILE, '1');
    assert.equal(server.options.env.MCP_TRANSPORT, 'http');
  } finally {
    harness.deactivate();
  }
});

test('cancelling configuration does not store partial changes', async () => {
  const harness = createHarness({ inputs: ['changed@example.invalid', undefined] });
  try {
    await settle();
    await harness.commands.get(configureCommand)();
    assert.equal(harness.saved.length, 0);
    assert.equal(harness.processes.length, 1);
    assert.equal(harness.processes[0].options.env.JIRA_EMAIL, initialCredentials.JIRA_EMAIL);
  } finally {
    harness.deactivate();
  }
});

test('restart refuses a server owned by another window', async () => {
  const harness = createHarness({ existingServer: true });
  try {
    await settle();
    await harness.commands.get(restartCommand)();
    assert.equal(harness.processes.length, 0);
    assert.match(harness.errors[0], /does not own the running MCP server/);
  } finally {
    harness.deactivate();
  }
});

test('restart reports a failed stop without starting a replacement', async () => {
  const harness = createHarness({ killSucceeds: false });
  try {
    await settle();
    await harness.commands.get(restartCommand)();
    assert.equal(harness.processes.length, 1);
    assert.match(harness.errors[0], /Could not stop/);
  } finally {
    harness.deactivate();
  }
});

test('restart reports when the replacement exits before becoming healthy', async () => {
  const harness = createHarness({ exitOnRestart: true });
  try {
    await settle();
    const restarting = harness.commands.get(restartCommand)();
    await settle();
    harness.processes[0].finish();
    await restarting;
    assert.match(harness.errors[0], /exited before becoming healthy/);
    assert.equal(harness.messages.length, 0);
  } finally {
    harness.deactivate();
  }
});
