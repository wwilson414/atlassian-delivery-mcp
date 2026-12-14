const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const [hostsFile, ssh = 'ssh.exe'] = process.argv.slice(2);
if (!hostsFile) {
  console.error('Usage: node start-ssh-tunnels.js <hosts-file> [ssh-executable]');
  process.exitCode = 1;
} else {
  runTunnels(hostsFile, ssh);
}

function runTunnels(hostsFile, ssh) {
  const statusFile = `${path.resolve(hostsFile)}.status.json`;
  const children = new Map();
  const lastExits = new Map();
  let hosts = new Set();
  let configError = null;
  let previousStatus;

  function writeStatus() {
    const status = JSON.stringify({
      configError,
      hosts: [...hosts].map((host) => ({
        host,
        pid: children.get(host)?.pid ?? null,
        lastExit: lastExits.get(host) ?? null,
      })),
    }, null, 2);
    if (status === previousStatus) return;
    try {
      fs.writeFileSync(statusFile, `${status}\n`);
      previousStatus = status;
    } catch (error) {
      console.error(`Cannot write SSH tunnel status: ${error.message}`);
    }
  }

  function startTunnel(host) {
    const child = spawn(ssh, [
      '-NT', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
      '-o', 'ServerAliveInterval=30', '-o', 'ServerAliveCountMax=3',
      '-R', '127.0.0.1:18765:127.0.0.1:3000', host,
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    children.set(host, child);
    let details = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => { details = (details + text).slice(-2000); });
    child.on('error', (error) => { details = error.message; });
    child.once('close', (code, signal) => {
      children.delete(host);
      if (hosts.has(host)) {
        lastExits.set(host, { code, signal, message: details.trim(), at: new Date().toISOString() });
      }
      writeStatus();
    });
  }

  function reconcile() {
    try {
      const entries = fs.readFileSync(hostsFile, 'utf8').split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      if (entries.some((host) => !/^[a-z0-9][a-z0-9._-]*$/i.test(host))) {
        throw new Error('Use one SSH Host alias or IPv4 address per line');
      }
      hosts = new Set(entries.map((host) => host.toLowerCase()));
      configError = null;
    } catch (error) {
      const message = `Cannot load SSH hosts: ${error.message}`;
      if (configError !== message) console.error(message);
      configError = message;
    }

    for (const [host, child] of children) {
      if (!hosts.has(host)) child.kill();
    }
    for (const host of lastExits.keys()) {
      if (!hosts.has(host)) lastExits.delete(host);
    }
    for (const host of hosts) {
      if (!children.has(host)) startTunnel(host);
    }
    writeStatus();
  }

  const timer = setInterval(reconcile, 30000);
  const stop = () => {
    clearInterval(timer);
    hosts.clear();
    for (const child of children.values()) child.kill();
    writeStatus();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  reconcile();
}
