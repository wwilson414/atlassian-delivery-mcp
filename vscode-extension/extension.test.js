const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const manifest = require('./package.json');

const restartCommand = 'private-atlassian-mcp-httpserver.restart';
const installedScript = 'C:\\mcp\\node_modules\\@wwilson414\\private-atlassian-mcp\\private-atlassian-mcp.js';

function createHarness({
  existingServer = false, killSucceeds = true, exitOnRestart = false, serverFile = installedScript,
} = {}) {
  const commands = new Map();
  const processes = [];
  const errors = [];
  const messages = [];
  let healthy = existingServer;
  const vscode = {
    workspace: { getConfiguration: (section) => ({ get: (name, fallback) =>
      section === 'private-atlassian-mcp-httpserver' && name === 'serverDirectory' ? 'C:\\mcp' : fallback }) },
    window: {
      createOutputChannel: () => ({ appendLine() {}, append() {}, dispose() {} }),
      showErrorMessage: (message) => errors.push(message),
      showInformationMessage: (message) => messages.push(message),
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
  const spawn = (_command, [script]) => {
    const proc = new EventEmitter();
    proc.script = script;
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
    fs: { existsSync: (file) => file === serverFile },
    http,
    path: path.win32,
    child_process: { spawn },
    vscode,
  };
  vm.runInNewContext(fs.readFileSync(extensionPath, 'utf8'), {
    require: (name) => dependencies[name],
    module,
    process: { platform: 'win32', env: {} },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
  }, { filename: extensionPath });
  module.exports.activate({ subscriptions: [] });
  return { ...module.exports, commands, processes, errors, messages };
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test('restart waits for the owned server to exit and verifies the replacement', async () => {
  const harness = createHarness();
  try {
    await settle();
    assert.equal(harness.processes.length, 1);
    assert.equal(harness.processes[0].script, installedScript);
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
  const harness = createHarness({ serverFile });
  try {
    await settle();
    assert.equal(harness.processes[0]?.script, serverFile);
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
