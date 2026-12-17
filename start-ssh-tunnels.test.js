const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');

async function until(check, description) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  assert.fail(description);
}

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    throw error;
  }
}

test('Windows tunnel launcher replaces a legacy supervisor, rejects duplicates, and reaps its child tree', {
  skip: process.platform !== 'win32',
  timeout: 60000,
}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mcp tunnel launcher '));
  const launcher = path.join(dir, 'start-ssh-tunnels.ps1');
  const supervisor = path.join(dir, 'start-ssh-tunnels.js');
  const hosts = path.join(dir, 'hosts.txt');
  const ssh = process.execPath;
  const powershell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const markers = `${hosts}.pids`;
  const processes = [];
  function start(executable, args, env = process.env) {
    const child = spawn(executable, args, { windowsHide: true, env });
    const result = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', resolve);
    });
    processes.push({ child, result });
    return { child, result };
  }
  function launch() {
    return start(powershell, [
      '-NoProfile', '-NonInteractive', '-File', launcher,
      '-NodePath', process.execPath, '-HostsFile', hosts, '-SshPath', ssh,
    ], { ...process.env, MCP_TEST_CHILD: '1' });
  }
  async function readMarkers() {
    return (await fs.readFile(markers, 'utf8')).split('\n').filter(Boolean).map(JSON.parse);
  }
  try {
    await fs.copyFile(path.join(__dirname, 'start-ssh-tunnels.ps1'), launcher);
    await fs.writeFile(supervisor, `
      const { spawn } = require('node:child_process');
      const { appendFileSync } = require('node:fs');
      const child = process.env.MCP_TEST_CHILD === '1'
        ? spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true })
        : null;
      appendFileSync(process.argv[2] + '.pids', JSON.stringify([process.pid, child?.pid]) + '\\n');
      setInterval(() => {}, 1000);
    `);
    await fs.writeFile(hosts, '');
    await fs.writeFile(markers, '');
    const legacyPaths = [supervisor, hosts, ssh].map((file) => file.replaceAll(path.sep, '/'));
    const legacy = start(process.execPath, legacyPaths);
    const unrelated = start(process.execPath, [supervisor, path.join(dir, 'other hosts.txt'), ssh]);
    await until(async () => (await readMarkers()).length === 1, 'Legacy supervisor did not start');

    const primary = launch();
    const [, [supervisorPid, childPid]] = await until(async () => {
      const entries = await readMarkers();
      return entries.length === 2 ? entries : null;
    }, 'Locked supervisor did not start');
    await until(
      () => legacy.child.exitCode !== null || legacy.child.signalCode !== null,
      'Legacy supervisor did not exit',
    );
    assert.ok(isRunning(unrelated.child.pid));
    assert.ok(isRunning(childPid));

    assert.equal(await launch().result, 0);
    assert.equal((await readMarkers()).length, 2);
    assert.ok(isRunning(supervisorPid));

    primary.child.kill();
    await primary.result;
    await until(() => !isRunning(supervisorPid) && !isRunning(childPid), 'Stopping the launcher left tunnel processes running');
  } finally {
    for (const { child, result } of processes) {
      if (child.pid && isRunning(child.pid)) child.kill();
      await result;
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});
