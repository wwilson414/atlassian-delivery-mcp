const fs = require('node:fs');
const { isBuiltin } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { buildSync } = require('esbuild');

const extension = require('./package.json');
const server = require('../package.json');
const root = path.resolve(__dirname, '..');
const version = process.argv[2] ?? extension.version;
const output = path.resolve(process.argv[3] ?? path.join(__dirname, `${extension.name}-v${version}.vsix`));
const npm = process.env.npm_execpath;

if (!npm || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
  throw new Error('Use npm run package:vsix -- [major.minor.patch] [output.vsix].');
}

function runNpm(args, cwd) {
  const result = spawnSync(process.execPath, [npm, ...args], { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args[0]} failed (${result.signal ?? result.status}).`);
}

function writeDependencyNotices(directory, inputs) {
  const packageDirectories = new Set();
  for (const input of Object.keys(inputs)) {
    const parts = path.resolve(directory, input).split(path.sep);
    const nodeModules = parts.lastIndexOf('node_modules');
    if (nodeModules === -1) continue;
    const end = nodeModules + (parts[nodeModules + 1].startsWith('@') ? 3 : 2);
    packageDirectories.add(parts.slice(0, end).join(path.sep));
  }
  const notices = [...packageDirectories].sort().map((packageDirectory) => {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'));
    const files = fs.readdirSync(packageDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(?:licen[cs]e|copying|notice|copyright)(?:\..+)?$/i.test(entry.name))
      .map((entry) => entry.name).sort();
    return [
      `${pkg.name}@${pkg.version}${pkg.license ? ` (${pkg.license})` : ''}`,
      ...files.map((file) => fs.readFileSync(path.join(packageDirectory, file), 'utf8').trimEnd()),
    ].join('\n\n');
  });
  fs.writeFileSync(path.join(directory, 'THIRD_PARTY_NOTICES.txt'), `${notices.join('\n\n')}\n`);
}

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'private-atlassian-mcp-vsix-'));
try {
  const serverDirectory = path.join(stage, 'server');
  fs.mkdirSync(serverDirectory);
  for (const file of ['extension.js', 'README.md']) {
    fs.copyFileSync(path.join(__dirname, file), path.join(stage, file));
  }
  for (const file of [server.main, 'start-http.ps1', 'start-ssh-tunnels.js', 'start-ssh-tunnels.ps1', 'start-ssh-tunnels-hidden.vbs']) {
    fs.copyFileSync(path.join(root, file), path.join(serverDirectory, file));
  }
  fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ ...extension, version }, null, 2));
  fs.writeFileSync(path.join(serverDirectory, 'package.json'), JSON.stringify({ ...server, version }, null, 2));

  const { metafile } = buildSync({
    absWorkingDir: serverDirectory,
    entryPoints: [server.main],
    outfile: server.main,
    allowOverwrite: true,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    nodePaths: [path.join(root, 'node_modules')],
    legalComments: 'linked',
    metafile: true,
  });
  const unbundled = Object.values(metafile.outputs)
    .flatMap((file) => file.imports)
    .filter((dependency) => dependency.external && !isBuiltin(dependency.path))
    .map((dependency) => dependency.path);
  if (unbundled.length) throw new Error(`Unexpected external server dependencies: ${unbundled.join(', ')}`);
  writeDependencyNotices(serverDirectory, metafile.inputs);

  const repository = server.repository.url.replace(/\.git$/, '');
  const ref = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : 'HEAD';
  runNpm([
    'exec', '--yes', '--package=@vscode/vsce@3.7.1', '--', 'vsce', 'package',
    '--no-dependencies', '--allow-missing-repository', '--skip-license',
    '--baseContentUrl', `${repository}/blob/${ref}/vscode-extension/`,
    '--out', output,
  ], stage);
} finally {
  fs.rmSync(stage, { recursive: true, force: true });
}
